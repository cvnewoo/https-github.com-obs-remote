// How does it feel on a slow or busy internet connection? Pretend OBS with realistic
// picture sizes + real relay + real streamer app, with the streamer's upload squeezed.
// Run: npm run test:slow        (or: node test/slow-link.js --serve 1500 to try it by hand)

import { spawn } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { startMockObs } from './mock-obs.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELAY = 18180, OBS = 14555, UI = 14560, LINK = 18181;
const DELAY_MS = 80; // each way, about what a hosted relay adds
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (a, p) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : Infinity);

// A TCP pass-through that adds delay both ways and limits how fast the streamer can send.
function startLink(kbps) {
  const server = net.createServer((a) => {
    const b = net.connect(RELAY, '127.0.0.1');
    a.setNoDelay(true); b.setNoDelay(true);
    const pass = (from, to, bytesPerMs) => {
      let freeAt = 0;
      from.on('data', (d) => {
        const now = Date.now();
        freeAt = Math.max(freeAt, now) + (bytesPerMs ? d.length / bytesPerMs : 0);
        setTimeout(() => to.writable && to.write(d), freeAt - now + DELAY_MS);
        if (freeAt - now > 50) { from.pause(); setTimeout(() => from.resume(), freeAt - now - 50); } // a router holds only a little
      });
      from.on('close', () => to.destroy()); from.on('error', () => to.destroy());
    };
    pass(a, b, kbps / 8); pass(b, a, 0);
  });
  return new Promise((r) => server.listen(LINK, '127.0.0.1', () => r(server)));
}

export async function measure({ kbps, frameKB, seconds = 8, serve = false }) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'obs-slow-'));
  const cfg = path.join(tmp, 'c.json');
  writeFileSync(cfg, JSON.stringify({ relayUrl: `ws://127.0.0.1:${LINK}`, obsUrl: `ws://127.0.0.1:${OBS}`, obsPassword: '', uiPort: UI, previewFps: 15, openBrowser: false, filesDir: path.join(tmp, 'f') }));
  const mock = startMockObs({ port: OBS, frameKB });
  const run = (file, env) => spawn(process.execPath, [file], { cwd: root, env: { ...process.env, ...env }, stdio: 'ignore' });
  const relay = run('relay/server.js', { PORT: String(RELAY) });
  const link = await startLink(kbps);
  await sleep(700);
  const host = run('host/host.js', { OBS_REMOTE_CONFIG: cfg, OBS_REMOTE_STATE: path.join(tmp, 's.json'), OBS_REMOTE_NO_BROWSER: '1' });
  await sleep(1500);
  const ui = new WebSocket(`ws://localhost:${UI}/ui`, { origin: `http://localhost:${UI}` });
  let code; ui.on('message', (d) => { const s = JSON.parse(d); code = s.code || code; for (const m of s.mods || []) if (!m.approved) ui.send(JSON.stringify({ t: 'approve', modId: m.id, role: 'full' })); });
  while (!code) await sleep(50);
  if (serve) { console.log(`Open http://localhost:${RELAY}/?code=${code}`); await new Promise(() => {}); }

  const mod = new WebSocket(`ws://127.0.0.1:${RELAY}/ws`);
  const wait = new Map(), rtt = []; let n = 0, frames = 0, last = 0, freeze = 0, ok;
  const approved = new Promise((r) => { ok = r; });
  mod.on('open', () => mod.send(JSON.stringify({ t: 'join', code, name: 'Slow', token: 'slow' })));
  mod.on('message', (d) => {
    const m = JSON.parse(d);
    if (m.t === 'approved') ok();
    if (m.t === 'frame') { frames++; if (m.seq) mod.send(JSON.stringify({ t: 'seen', seq: m.seq })); if (last) freeze = Math.max(freeze, Date.now() - last); last = Date.now(); }
    if (m.t === 'result') { rtt.push(Date.now() - wait.get(m.id)); wait.delete(m.id); }
  });
  await approved;
  await sleep(4000); // let any queue build up
  frames = 0; freeze = 0; last = 0;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(250)) {
    const id = ++n; wait.set(id, Date.now());
    mod.send(JSON.stringify({ t: 'cmd', id, action: 'setScene', args: { scene: id % 2 ? 'BRB' : 'Main' } }));
  }
  const fps = frames / seconds;
  for (const end = Date.now() + 15000; wait.size && Date.now() < end;) await sleep(50);
  for (const p of [host, relay]) p.kill();
  for (const ws of [mod, ui]) ws.terminate();
  link.close(); mock.close?.();
  await sleep(300);
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  return { typical: pct(rtt, 0.5), worst: pct(rtt, 1), unanswered: wait.size, fps, freeze };
}

const serveAt = process.argv.indexOf('--serve');
if (serveAt > 0) await measure({ kbps: Number(process.argv[serveAt + 1]) || 1500, frameKB: 50, serve: true });
let failed = 0;
for (const [name, kbps, frameKB, limit] of [['good upload (20 Mbps)', 20000, 50, 700], ['busy upload (3 Mbps)', 3000, 50, 1000], ['slow upload (1 Mbps)', 1000, 50, 1800]]) {
  const r = await measure({ kbps, frameKB });
  const good = r.worst <= limit && !r.unanswered;
  if (!good) failed++;
  console.log(`  ${good ? '✓' : '✗'} ${name}: buttons answer in ${r.typical} ms, ${r.worst} at worst (limit ${limit}), ${r.unanswered} never | picture ${r.fps.toFixed(1)} fps, longest freeze ${r.freeze} ms`);
}
process.exit(failed ? 1 : 0);
