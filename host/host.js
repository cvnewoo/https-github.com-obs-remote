// Streamer app: runs on the streamer's PC next to OBS.
//  - connects to OBS through OBS's built-in WebSocket server (see obs-control.js)
//  - connects out to the relay and gets a join code
//  - shows a small control page at http://localhost:4460 where the streamer
//    sees the code and lets moderators in (or removes them)
//  - carries out moderators' commands, checking each one against their role

import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';
import WebSocket, { WebSocketServer } from 'ws';
import OBSWebSocket from 'obs-websocket-js/json'; // JSON, not the default msgpack build
import { createObsControl, createOutbox, createWatchdog } from './obs-control.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = process.env.OBS_REMOTE_CONFIG || path.join(__dirname, 'config.json');
const STATE_PATH = process.env.OBS_REMOTE_STATE || path.join(__dirname, 'state.json');

const DEFAULT_CONFIG = {
  relayUrl: 'ws://localhost:8080',
  obsUrl: 'ws://127.0.0.1:4455',
  obsPassword: '',
  uiPort: 4460,
  previewFps: 15,
  previewWidth: 640,
  previewQuality: 60,
  openBrowser: true,
  filesDir: path.join(os.homedir(), 'OBS Remote files'), // where pictures and videos from moderators are saved
};
const FPS_CHOICES = [2, 5, 10, 15, 20, 30];
const WIDTH_CHOICES = [480, 640, 960, 1280];

// ---------- config ----------

function loadJson(file, fallback) {
  // strip a byte-order mark: Notepad and PowerShell add one when saving
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { return fallback; }
}

let config = { ...DEFAULT_CONFIG, ...loadJson(CONFIG_PATH, {}) };
if (!existsSync(CONFIG_PATH)) writeFile(CONFIG_PATH, JSON.stringify(config, null, 2)).catch(() => {});
let saved = loadJson(STATE_PATH, {}); // { code, secret } so the code survives restarts

function relayWsUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (!/^[a-z]+:\/\//i.test(s)) s = (/^(localhost|127\.)/.test(s) ? 'ws://' : 'wss://') + s;
  const u = new URL(s);
  if (u.protocol === 'http:') u.protocol = 'ws:';
  if (u.protocol === 'https:') u.protocol = 'wss:';
  if (u.pathname === '/' || u.pathname === '') u.pathname = '/ws';
  return u.toString();
}

function relayHttpUrl(raw) {
  try {
    const u = new URL(relayWsUrl(raw));
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
    u.pathname = '/';
    return u.toString();
  } catch { return ''; }
}

// ---------- state ----------

const status = {
  obs: { connected: false, error: '' },
  relay: { connected: false, error: '' },
  code: '',
};
/** modId -> { id, name, token, role, approved, joinedAt } */
const mods = new Map();
/** token -> { name, role }  moderators let in this session, re-admitted automatically on reconnect */
const trusted = new Map();
const activity = []; // newest first

const ROLE_LEVEL = { view: 0, scenes: 1, full: 2 };
const ROLE_LABEL = { view: 'View only', scenes: 'Scenes only', full: 'Full control' };

function log(text) {
  activity.unshift({ at: Date.now(), text });
  activity.length = Math.min(activity.length, 100);
  console.log(text);
  pushUi();
}

// ---------- OBS ----------

const obs = createObsControl({
  getConfig: () => config,
  broadcast,
  audienceSize: approvedCount,
  canSendPicture: () => outbox.canSendPicture,
  client: new OBSWebSocket(),
  importFile,
  debug: !!process.env.OBS_REMOTE_DEBUG,
  onStatus: (s) => {
    status.obs = s;
    pushUi();
    if (s.connected) broadcast({ t: 'obs', connected: true });
  },
  log,
});

// Saves a file a moderator uploaded to the relay, so OBS can use it like any file on this PC.
async function importFile({ id, name }) {
  const res = await fetch(`${relayHttpUrl(config.relayUrl)}files/${id}`);
  if (!res.ok) throw new Error("The file didn't arrive. Try again.");
  await mkdir(config.filesDir, { recursive: true });
  const ext = path.extname(name);
  const file = path.join(config.filesDir, `${path.basename(name, ext)}-${crypto.randomBytes(3).toString('hex')}${ext}`);
  try {
    await pipeline(Readable.fromWeb(res.body), createWriteStream(file));
  } catch (err) {
    await rm(file, { force: true });
    throw new Error(`Couldn't save the file on the streamer's PC: ${err.message}`);
  }
  relaySend({ t: 'file-done', id });
  return { path: file.replaceAll('\\', '/') };
}

async function handleCommand(msg) {
  const mod = mods.get(msg.modId);
  if (!mod || !mod.approved) return;
  const reply = (ok, extra) => relaySend({ t: 'send', modId: msg.modId, msg: { t: 'result', id: msg.id, ok, ...extra } });
  try {
    const { data, label } = await obs.run(msg.action, msg.args, ROLE_LEVEL[mod.role]);
    if (label) log(`${mod.name} ${label}.`);
    reply(true, data === undefined ? {} : { data });
  } catch (err) {
    reply(false, { error: err.notAllowed ? `Your role (${ROLE_LABEL[mod.role]}) can't do that.` : String(err.message || err) });
  }
}

// ---------- relay ----------

let relay = null;
let relayRetry = null;
let relayBackoff = 1000;

function relaySend(msg) {
  if (relay && relay.readyState === WebSocket.OPEN) relay.send(JSON.stringify(msg));
}
// what every moderator sees; droppable messages (pictures, meters) are skipped when the connection is busy
const outbox = createOutbox(relaySend, () => relay?.bufferedAmount || 0);
function broadcast(msg, droppable = false) {
  if (approvedCount() > 0) outbox.broadcast(msg, droppable);
}
function approvedCount() { let n = 0; for (const m of mods.values()) if (m.approved) n++; return n; }

// a dead connection is cut off here, which makes it reconnect below
const watchdog = createWatchdog();
setInterval(() => { if (relay && watchdog.check()) relay.terminate(); }, 3000);

function connectRelay() {
  clearTimeout(relayRetry);
  let url;
  try { url = relayWsUrl(config.relayUrl); } catch { url = ''; }
  if (!url) {
    status.relay = { connected: false, error: 'Set the relay address in Settings.' };
    return pushUi();
  }
  const ws = new WebSocket(url);
  relay = ws;

  watchdog.start();
  ws.on('open', () => {
    relayBackoff = 1000;
    outbox.reset();
    ws.send(JSON.stringify({ t: 'host-hello', resume: saved.code ? { code: saved.code, secret: saved.secret } : undefined }));
  });

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    watchdog.heard(msg);
    switch (msg.t) {
      case 'room':
        status.relay = { connected: true, error: '' };
        if (status.code && status.code !== msg.code) log(`New join code: ${msg.code}`);
        else if (!status.code) log(`Online. Join code: ${msg.code}`);
        status.code = msg.code;
        saved = { code: msg.code, secret: msg.secret };
        writeFile(STATE_PATH, JSON.stringify(saved)).catch(() => {});
        pushUi();
        break;
      case 'join-request': {
        const mod = { id: msg.modId, name: msg.name, token: msg.token, role: null, approved: false, joinedAt: Date.now() };
        mods.set(mod.id, mod);
        const known = msg.token && trusted.get(msg.token);
        if (known) approve(mod.id, known.role, true);
        else log(`${mod.name} is asking to join.`);
        pushUi();
        break;
      }
      case 'mod-left': {
        const mod = mods.get(msg.modId);
        if (mod) {
          mods.delete(msg.modId);
          log(mod.approved ? `${mod.name} disconnected.` : `${mod.name} stopped waiting.`);
        }
        break;
      }
      case 'got': outbox.confirmed(msg.seq); break;
      case 'cmd':
        handleCommand(msg);
        break;
    }
  });

  ws.on('close', () => {
    if (relay !== ws) return;
    const wasConnected = status.relay.connected;
    status.relay = { connected: false, error: wasConnected ? 'Lost connection to the relay. Retrying…' : `Can't reach the relay at ${url}. Retrying…` };
    if (mods.size) mods.clear();
    pushUi();
    relayRetry = setTimeout(connectRelay, relayBackoff);
    relayBackoff = Math.min(relayBackoff * 2, 15000);
  });
  ws.on('error', () => {});
}

function approve(modId, role, automatic = false) {
  const mod = mods.get(modId);
  if (!mod || !Object.hasOwn(ROLE_LEVEL, role)) return;
  mod.approved = true;
  mod.role = role;
  if (mod.token) trusted.set(mod.token, { name: mod.name, role });
  relaySend({ t: 'approve', modId, role });
  relaySend({ t: 'send', modId, msg: { t: 'obs', connected: obs.connected } });
  if (obs.state) relaySend({ t: 'send', modId, msg: { t: 'state', state: obs.state } });
  log(automatic ? `${mod.name} reconnected (${ROLE_LABEL[role]}).` : `Let ${mod.name} in (${ROLE_LABEL[role]}).`);
}

// ---------- the streamer's control page (localhost only) ----------

function snapshot() {
  return {
    t: 'status',
    obs: status.obs,
    relay: status.relay,
    code: status.code,
    joinUrl: status.code ? `${relayHttpUrl(config.relayUrl)}?code=${status.code}` : '',
    mods: [...mods.values()].map(({ id, name, role, approved, joinedAt }) => ({ id, name, role, approved, joinedAt })),
    activity: activity.slice(0, 50),
    config: {
      relayUrl: config.relayUrl,
      obsUrl: config.obsUrl,
      hasPassword: !!config.obsPassword,
      previewFps: config.previewFps,
      previewWidth: config.previewWidth,
      fpsChoices: FPS_CHOICES,
      widthChoices: WIDTH_CHOICES,
    },
  };
}

const uiClients = new Set();
let uiPushQueued = false;
function pushUi() {
  if (uiPushQueued) return;
  uiPushQueued = true;
  queueMicrotask(() => {
    uiPushQueued = false;
    const out = JSON.stringify(snapshot());
    for (const c of uiClients) if (c.readyState === WebSocket.OPEN) c.send(out);
  });
}

const uiServer = http.createServer(async (req, res) => {
  if (!hostAllowed(req.headers.host)) { res.writeHead(403); return res.end(); }
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/' && url.pathname !== '/index.html') { res.writeHead(404); return res.end(); }
  const html = await readFile(path.join(__dirname, 'public', 'index.html'));
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY' });
  res.end(html);
});

// Only this PC may use the control page. Checking Host and Origin stops other
// websites open in your browser from talking to it.
function hostAllowed(host) {
  return [`localhost:${config.uiPort}`, `127.0.0.1:${config.uiPort}`].includes(host);
}
function originAllowed(origin) {
  return [`http://localhost:${config.uiPort}`, `http://127.0.0.1:${config.uiPort}`].includes(origin);
}

const uiWss = new WebSocketServer({
  server: uiServer,
  path: '/ui',
  verifyClient: ({ req }) => hostAllowed(req.headers.host) && originAllowed(req.headers.origin),
});

uiWss.on('connection', (ws) => {
  uiClients.add(ws);
  ws.send(JSON.stringify(snapshot()));
  ws.on('close', () => uiClients.delete(ws));
  ws.on('message', async (data) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    const mod = typeof msg.modId === 'string' ? mods.get(msg.modId) : null;
    switch (msg.t) {
      case 'approve':
        if (mod && !mod.approved) approve(mod.id, msg.role);
        break;
      case 'deny':
        if (mod) { relaySend({ t: 'deny', modId: mod.id }); mods.delete(mod.id); log(`Turned away ${mod.name}.`); }
        break;
      case 'kick':
        if (mod) {
          relaySend({ t: 'kick', modId: mod.id });
          mods.delete(mod.id);
          if (mod.token) trusted.delete(mod.token);
          log(`Removed ${mod.name}.`);
        }
        break;
      case 'set-role':
        if (mod && mod.approved && Object.hasOwn(ROLE_LEVEL, msg.role)) {
          mod.role = msg.role;
          if (mod.token) trusted.set(mod.token, { name: mod.name, role: msg.role });
          relaySend({ t: 'set-role', modId: mod.id, role: msg.role });
          log(`${mod.name} is now ${ROLE_LABEL[msg.role]}.`);
        }
        break;
      case 'new-code':
        mods.clear();
        trusted.clear();
        relaySend({ t: 'new-code' });
        break;
      case 'save-config':
        await saveConfig(msg.config || {});
        break;
    }
    pushUi();
  });
});

async function saveConfig(next) {
  const before = { ...config };
  if (typeof next.relayUrl === 'string') config.relayUrl = next.relayUrl.trim();
  if (typeof next.obsUrl === 'string') config.obsUrl = next.obsUrl.trim() || DEFAULT_CONFIG.obsUrl;
  if (typeof next.obsPassword === 'string') config.obsPassword = next.obsPassword;
  if (next.clearPassword) config.obsPassword = '';
  if (next.previewFps !== undefined) config.previewFps = Math.min(Math.max(Number(next.previewFps) || 15, 1), 30);
  if (next.previewWidth !== undefined) config.previewWidth = Math.min(Math.max(Number(next.previewWidth) || 640, 160), 1920);
  await writeFile(CONFIG_PATH, JSON.stringify(config, null, 2));
  log('Settings saved.');

  if (config.relayUrl !== before.relayUrl) {
    saved = {};
    status.code = '';
    mods.clear();
    trusted.clear();
    const old = relay;
    relay = null;
    if (old) old.close();
    connectRelay();
  }
  if (config.obsUrl !== before.obsUrl || config.obsPassword !== before.obsPassword) obs.reconnect();
}

// ---------- start ----------

uiServer.listen(config.uiPort, '127.0.0.1', () => {
  const url = `http://localhost:${config.uiPort}`;
  console.log(`\nOBS Remote is running. Open ${url} to see your code and let moderators in.\n`);
  if (config.openBrowser && !process.env.OBS_REMOTE_NO_BROWSER) {
    const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
    exec(cmd, () => {});
  }
});
uiServer.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${config.uiPort} is busy. Is OBS Remote already running? Close it first, or change "uiPort" in host/config.json.`);
    process.exit(1);
  }
  throw err;
});

obs.connect();
connectRelay();
