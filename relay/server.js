// Relay server: pairs streamers ("hosts") with moderators using a short code,
// passes messages between them, and serves the moderator dashboard.
//
// The relay never talks to OBS. It only forwards messages. The streamer's app
// decides who gets in and what each moderator may do.

import http from 'node:http';
import os from 'node:os';
import { createReadStream, createWriteStream, mkdtempSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { createGate, MAX_FILE_BYTES, safeFileName } from '../host/obs-control.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const SHARED_OBS_CONTROL = path.join(__dirname, '..', 'host', 'obs-control.js');
const PORT = Number(process.env.PORT) || 8080;

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const CODE_LENGTH = 6;
const ROOM_HOLD_MS = 10 * 60 * 1000;     // keep a room for the streamer to reconnect
const MAX_MODS_PER_ROOM = 20;
const MAX_PENDING_PER_ROOM = 5;
const JOIN_LIMIT = 30;                    // wrong-code join attempts per IP...
const JOIN_WINDOW_MS = 10 * 60 * 1000;    // ...per 10 minutes
const ROLES = new Set(['view', 'scenes', 'full']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// ---------- static files ----------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  if (url.pathname.startsWith('/files/')) return handleFile(req, res, url.pathname.split('/')[2]);
  const rel = url.pathname === '/' ? 'index.html' : url.pathname === '/share' ? 'share.html' : url.pathname.slice(1);
  // the "Share my OBS" page runs the streamer app's OBS code in the browser
  const file = rel === 'js/obs-control.js' ? SHARED_OBS_CONTROL : path.normalize(path.join(PUBLIC_DIR, rel));
  if (file !== SHARED_OBS_CONTROL && !file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(404);
    return res.end('Not found');
  }
  try {
    const data = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
});

// ---------- files ----------
// A picture or video on its way from a moderator's computer to the streamer's.
// The moderator announces it over their WebSocket (so only approved, full-control
// moderators can), sends the bytes with the ticket they get back, and the
// streamer's side fetches it by its unguessable id. Normally it's deleted as soon
// as the streamer has it. The share page can't always save files, and then OBS
// plays it from here, so it stays until nobody has fetched it for a day.

const FILES_DIR = mkdtempSync(path.join(os.tmpdir(), 'obs-remote-files-'));
const MAX_ROOM_BYTES = 500 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1500 * 1024 * 1024;
const FILE_IDLE_MS = 24 * 60 * 60 * 1000;
const UPLOAD_MS = 60 * 60 * 1000;
/** id -> { id, room, name, size, ticket, path, state: 'new'|'sending'|'ready'|'failed', usedAt } */
const files = new Map();

const bytesHeld = (room) => [...files.values()].reduce((n, f) => n + (!room || f.room === room ? f.size : 0), 0);

function dropFile(f) {
  files.delete(f.id);
  rm(f.path, { force: true }).catch(() => {});
}

function announceFile(room, msg) {
  const name = safeFileName(msg.name);
  const size = Number(msg.size);
  if (!Number.isInteger(size) || size < 1) throw new Error('That file is empty.');
  if (size > MAX_FILE_BYTES) throw new Error(`That file is too big. The limit is ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
  if (bytesHeld(room.code) + size > MAX_ROOM_BYTES || bytesHeld() + size > MAX_TOTAL_BYTES) throw new Error('Too many files are waiting here right now. Try again later.');
  const id = crypto.randomBytes(16).toString('hex');
  const f = { id, room: room.code, name, size, ticket: crypto.randomBytes(16).toString('hex'), path: path.join(FILES_DIR, id), state: 'new', usedAt: Date.now() };
  files.set(id, f);
  return { fileId: id, ticket: f.ticket, name };
}

function handleFile(req, res, id) {
  const f = files.get(id);
  const end = (code, text) => { res.writeHead(code, { 'Content-Type': 'text/plain' }); res.end(text); };
  if (!f) return end(404, 'Not found');

  if (req.method === 'PUT') {
    if (f.state !== 'new' || req.headers['x-upload-ticket'] !== f.ticket) return end(403, 'Not allowed');
    f.state = 'sending';
    let got = 0;
    const out = createWriteStream(f.path);
    const abort = (code, text) => {
      if (f.state !== 'sending') return;
      f.state = 'failed';
      req.unpipe(out);
      out.once('close', () => dropFile(f)); // Windows can't delete it while it's open
      out.destroy();
      if (!res.headersSent && !res.destroyed) end(code, text);
    };
    req.on('data', (d) => { got += d.length; if (got > f.size) abort(413, 'Too big'); });
    req.on('close', () => { if (!req.complete) abort(400, 'Upload stopped'); });
    out.on('error', () => abort(500, 'Could not save the file'));
    out.on('finish', () => {
      if (got !== f.size) return abort(400, 'Upload was cut short');
      f.state = 'ready';
      f.usedAt = Date.now();
      end(200, 'ok');
    });
    return req.pipe(out);
  }

  if ((req.method !== 'GET' && req.method !== 'HEAD') || f.state !== 'ready') return end(404, 'Not found');
  f.usedAt = Date.now();
  const headers = {
    'Content-Type': 'application/octet-stream',
    // never let an uploaded file open as a page on this site
    'Content-Disposition': `attachment; filename="${f.name}"`,
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=86400',
    'Accept-Ranges': 'bytes',
  };
  // OBS asks for parts of a video (ranges) to seek in it
  let start = 0, stop = f.size - 1, code = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    start = m[1] ? Number(m[1]) : Math.max(0, f.size - Number(m[2]));
    if (m[1] && m[2]) stop = Math.min(stop, Number(m[2]));
    if (start > stop) { res.writeHead(416, { 'Content-Range': `bytes */${f.size}` }); return res.end(); }
    code = 206;
    headers['Content-Range'] = `bytes ${start}-${stop}/${f.size}`;
  }
  headers['Content-Length'] = stop - start + 1;
  res.writeHead(code, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = createReadStream(f.path, { start, end: stop });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

setInterval(() => {
  const now = Date.now();
  for (const f of files.values()) if (now - f.usedAt > (f.state === 'ready' ? FILE_IDLE_MS : UPLOAD_MS)) dropFile(f);
}, 5 * 60_000).unref();

// ---------- rooms ----------

/** code -> { code, secret, host, mods: Map<modId, Mod>, holdTimer } */
const rooms = new Map();

function makeCode() {
  for (;;) {
    let code = '';
    const bytes = crypto.randomBytes(CODE_LENGTH);
    for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    if (!rooms.has(code)) return code;
  }
}

function normalizeCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CODE_LENGTH);
}

function isValidCode(code) {
  return code.length === CODE_LENGTH && [...code].every((c) => CODE_ALPHABET.includes(c));
}

function send(ws, msg) {
  if (ws && ws.readyState === ws.OPEN) ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
}

function createRoom(host, wanted) {
  const code = wanted && isValidCode(wanted.code) && !rooms.has(wanted.code) ? wanted.code : makeCode();
  const secret = wanted && code === wanted.code && typeof wanted.secret === 'string' && wanted.secret.length >= 16
    ? wanted.secret
    : crypto.randomBytes(24).toString('hex');
  const room = { code, secret, host, mods: new Map(), holdTimer: null };
  rooms.set(code, room);
  return room;
}

function closeRoom(room, reason) {
  for (const mod of room.mods.values()) {
    send(mod.ws, { t: 'ended', reason });
    mod.ws.close(4000, 'room closed');
  }
  room.mods.clear();
  clearTimeout(room.holdTimer);
  rooms.delete(room.code);
}

// ---------- rate limiting ----------
// Only joins with a code that doesn't exist count, since that's what guessing
// codes looks like. Rejoining a real stream (reconnects, page reloads) is free,
// so moderators sharing one network can't lock each other out.

const joinAttempts = new Map(); // ip -> { count, resetAt }

function isBlocked(ip) {
  const entry = joinAttempts.get(ip);
  return !!entry && entry.resetAt > Date.now() && entry.count >= JOIN_LIMIT;
}

function recordFailedJoin(ip) {
  const now = Date.now();
  let entry = joinAttempts.get(ip);
  if (!entry || entry.resetAt < now) {
    entry = { count: 0, resetAt: now + JOIN_WINDOW_MS };
    joinAttempts.set(ip, entry);
  }
  entry.count++;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, e] of joinAttempts) if (e.resetAt < now) joinAttempts.delete(ip);
}, 60_000).unref();

// Behind a host's proxy (TRUST_PROXY=1, set in render.yaml) every connection comes
// from the proxy, so the visitor's address is read from the proxy's headers. Only
// headers the proxy writes itself are used: a visitor can put anything at the
// start of X-Forwarded-For, but proxies add the real address at the end.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
function clientIp(req) {
  if (TRUST_PROXY) {
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf) return cf.trim();
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd) return fwd.split(',').pop().trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

// ---------- websocket ----------

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4 * 1024 * 1024 });

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.ip = clientIp(req);
  ws.kind = null; // 'host' | 'mod'

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (!msg || typeof msg.t !== 'string') return;
    try {
      if (ws.kind === null) onFirstMessage(ws, msg);
      else if (ws.kind === 'host') onHostMessage(ws, msg);
      else onModMessage(ws, msg);
    } catch (err) {
      console.error('message error', err);
    }
  });

  ws.on('close', () => {
    if (ws.kind === 'host') onHostClose(ws);
    else if (ws.kind === 'mod') onModClose(ws);
  });
  ws.on('error', () => {});
});

function onFirstMessage(ws, msg) {
  if (msg.t === 'host-hello') {
    ws.kind = 'host';
    let room = null;
    const resume = msg.resume && typeof msg.resume === 'object' ? msg.resume : null;
    if (resume) {
      const code = normalizeCode(resume.code);
      const existing = rooms.get(code);
      if (existing && existing.secret === resume.secret) {
        if (existing.host && existing.host !== ws) existing.host.close(4001, 'replaced');
        existing.host = ws;
        clearTimeout(existing.holdTimer);
        room = existing;
      } else if (!existing) {
        room = createRoom(ws, { code, secret: resume.secret });
      }
    }
    if (!room) room = createRoom(ws, null);
    ws.room = room;
    send(ws, { t: 'ping' }); // tells it this relay pings, see the end of this file
    send(ws, { t: 'room', code: room.code, secret: room.secret });
    // The streamer's old connection died without closing, so moderators are still here but
    // the new one knows nobody. Introduce them again; people it trusts get straight back in.
    for (const mod of room.mods.values()) {
      mod.approved = false;
      mod.role = null;
      mod.pictures.reset();
      send(mod.ws, { t: 'waiting' });
      send(ws, { t: 'join-request', modId: mod.id, name: mod.name, token: mod.token });
    }
    console.log(`host online   room=${room.code}`);
    return;
  }

  if (msg.t === 'join') {
    ws.kind = 'mod';
    if (isBlocked(ws.ip)) {
      send(ws, { t: 'error', error: 'Too many wrong codes. Wait 10 minutes and try again.', code: 'RATE_LIMITED' });
      return ws.close(4029, 'rate limited');
    }
    const code = normalizeCode(msg.code);
    const room = rooms.get(code);
    if (!room) recordFailedJoin(ws.ip);
    if (!room || !room.host) {
      // HOST_AWAY: the code is right, the streamer just isn't connected this moment
      send(ws, { t: 'error', error: 'No streamer is online with that code.', code: room ? 'HOST_AWAY' : 'NO_ROOM' });
      return ws.close(4004, 'no room');
    }
    const pending = [...room.mods.values()].filter((m) => !m.approved).length;
    if (room.mods.size >= MAX_MODS_PER_ROOM || pending >= MAX_PENDING_PER_ROOM) {
      send(ws, { t: 'error', error: 'This stream has too many people connecting right now.' });
      return ws.close(4008, 'room full');
    }
    const name = (typeof msg.name === 'string' ? msg.name : '').trim().slice(0, 32) || 'Moderator';
    const token = typeof msg.token === 'string' ? msg.token.slice(0, 64) : '';
    const modId = crypto.randomBytes(8).toString('hex');
    const mod = { id: modId, ws, name, token, approved: false, role: null, pictures: createGate() };
    room.mods.set(modId, mod);
    ws.room = room;
    ws.modId = modId;
    send(ws, { t: 'ping' });
    send(ws, { t: 'waiting' });
    send(room.host, { t: 'join-request', modId, name, token });
    return;
  }

  ws.close(4400, 'bad hello');
}

function onHostMessage(ws, msg) {
  const room = ws.room;
  if (!room || room.host !== ws) return;
  const mod = typeof msg.modId === 'string' ? room.mods.get(msg.modId) : null;

  switch (msg.t) {
    case 'broadcast': {
      if (!msg.msg) return;
      if (msg.seq) send(ws, { t: 'got', seq: msg.seq }); // so the streamer's side knows when to send the next one
      const out = JSON.stringify(msg.msg);
      for (const m of room.mods.values()) {
        if (!m.approved) continue;
        // video frames and meters are skipped for anyone whose connection can't keep up
        if (msg.drop && m.ws.bufferedAmount > 1_000_000) continue;
        if (msg.msg.t === 'frame' && msg.seq) {
          if (!m.pictures.open) continue;
          m.pictures.sent(msg.seq);
        }
        send(m.ws, out);
      }
      break;
    }
    case 'send':
      if (mod && mod.approved && msg.msg) send(mod.ws, msg.msg);
      break;
    case 'approve':
      if (mod && ROLES.has(msg.role)) {
        mod.approved = true;
        mod.role = msg.role;
        send(mod.ws, { t: 'approved', role: msg.role, code: room.code });
      }
      break;
    case 'set-role':
      if (mod && mod.approved && ROLES.has(msg.role)) {
        mod.role = msg.role;
        send(mod.ws, { t: 'role', role: msg.role });
      }
      break;
    case 'deny':
      if (mod) {
        send(mod.ws, { t: 'denied' });
        room.mods.delete(mod.id);
        mod.ws.close(4003, 'denied');
      }
      break;
    case 'kick':
      if (mod) {
        send(mod.ws, { t: 'kicked' });
        room.mods.delete(mod.id);
        mod.ws.close(4003, 'kicked');
      }
      break;
    case 'file-done': { // the streamer's side has its own copy now
      const f = files.get(msg.id);
      if (f && f.room === room.code) dropFile(f);
      break;
    }
    case 'new-code': {
      closeRoom(room, 'The streamer changed their code.');
      const fresh = createRoom(ws, null);
      ws.room = fresh;
      for (const f of files.values()) if (f.room === room.code) f.room = fresh.code;
      send(ws, { t: 'room', code: fresh.code, secret: fresh.secret });
      console.log(`host new code room=${fresh.code}`);
      break;
    }
  }
}

function onModMessage(ws, msg) {
  const room = ws.room;
  const mod = room && room.mods.get(ws.modId);
  if (!mod) return;
  if (msg.t === 'seen') return mod.pictures.confirmed(msg.seq);
  if (msg.t === 'cmd' && mod.approved && room.host) {
    // modId is stamped here, so a moderator can never pretend to be someone else.
    send(room.host, { t: 'cmd', modId: mod.id, id: msg.id, action: msg.action, args: msg.args });
  } else if (msg.t === 'file' && mod.approved) {
    try {
      if (mod.role !== 'full') throw new Error('You need Full control to add files.');
      send(ws, { t: 'result', id: msg.id, ok: true, data: announceFile(room, msg) });
    } catch (err) {
      send(ws, { t: 'result', id: msg.id, ok: false, error: err.message });
    }
  }
}

function onHostClose(ws) {
  const room = ws.room;
  if (!room || room.host !== ws) return;
  room.host = null;
  console.log(`host offline  room=${room.code}`);
  for (const mod of room.mods.values()) {
    send(mod.ws, { t: 'host-offline' });
    mod.ws.close(4000, 'host offline');
  }
  room.mods.clear();
  room.holdTimer = setTimeout(() => {
    if (!room.host) rooms.delete(room.code);
  }, ROOM_HOLD_MS);
}

function onModClose(ws) {
  const room = ws.room;
  if (!room) return;
  if (room.mods.delete(ws.modId)) send(room.host, { t: 'mod-left', modId: ws.modId });
}

// Keep connections alive through proxies and drop dead ones.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 25_000).unref();

// Browsers can't see the pings above, so say something they can: silence then means
// the connection is dead, and they connect again instead of waiting forever.
setInterval(() => {
  for (const ws of wss.clients) if (ws.kind && ws.bufferedAmount < 1_000_000) send(ws, { t: 'ping' });
}, 10_000).unref();

server.listen(PORT, () => {
  console.log(`OBS Remote relay listening on http://localhost:${PORT}`);
});
