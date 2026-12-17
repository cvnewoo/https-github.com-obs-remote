// Relay server: pairs streamers ("hosts") with moderators using a short code,
// passes messages between them, and serves the moderator dashboard.
//
// The relay never talks to OBS. It only forwards messages. The streamer's app
// decides who gets in and what each moderator may do.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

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
    send(ws, { t: 'room', code: room.code, secret: room.secret });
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
      send(ws, { t: 'error', error: 'No streamer is online with that code.', code: 'NO_ROOM' });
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
    const mod = { id: modId, ws, name, token, approved: false, role: null };
    room.mods.set(modId, mod);
    ws.room = room;
    ws.modId = modId;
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
      const out = JSON.stringify(msg.msg);
      for (const m of room.mods.values()) {
        if (!m.approved) continue;
        // video frames and meters are skipped for anyone whose connection can't keep up
        if (msg.drop && m.ws.bufferedAmount > 1_000_000) continue;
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
    case 'new-code': {
      closeRoom(room, 'The streamer changed their code.');
      const fresh = createRoom(ws, null);
      ws.room = fresh;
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
  if (msg.t === 'cmd' && mod.approved && room.host) {
    // modId is stamped here, so a moderator can never pretend to be someone else.
    send(room.host, { t: 'cmd', modId: mod.id, id: msg.id, action: msg.action, args: msg.args });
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

server.listen(PORT, () => {
  console.log(`OBS Remote relay listening on http://localhost:${PORT}`);
});
