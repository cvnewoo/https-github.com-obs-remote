// Breaks things on purpose while nobody is at the streamer's computer, and checks the
// moderator gets control back without anyone clicking anything. Uses real Chrome, the
// real Share page and dashboard, a local relay and a pretend OBS.
// Run: npm run test:recovery        (needs Chrome; CHROME=path to use another browser)

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { startMockObs } from './mock-obs.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const OBS = 14655, RELAY = 18280, DEBUG = 18281, SHARE_LINK = 18282, DASH_LINK = 18283;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A pass-through that can go silent without closing, like wifi dropping out.
function startLink(port) {
  const link = { dead: false, pairs: new Set() };
  net.createServer((a) => {
    const b = net.connect(RELAY, '127.0.0.1');
    const pair = { a, b, dead: link.dead };
    link.pairs.add(pair);
    a.on('data', (d) => pair.dead || b.write(d)); b.on('data', (d) => pair.dead || a.write(d));
    for (const [x, y] of [[a, b], [b, a]]) { x.on('error', () => {}); x.on('close', () => { link.pairs.delete(pair); if (!pair.dead) y.destroy(); }); }
  }).listen(port, '127.0.0.1');
  // connections that were open during the outage stay dead afterwards, new ones work
  link.drop = () => { link.dead = true; for (const p of link.pairs) p.dead = true; };
  link.restore = () => { link.dead = false; };
  return link;
}

let mock = startMockObs({ port: OBS, frameKB: 30 });
const startRelay = () => spawn(process.execPath, ['relay/server.js'], { cwd: root, env: { ...process.env, PORT: String(RELAY) }, stdio: 'ignore' });
let relay = startRelay();
const shareLink = startLink(SHARE_LINK), dashLink = startLink(DASH_LINK);

const dir = mkdtempSync(path.join(os.tmpdir(), 'obs-recovery-'));
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${DEBUG}`, `--user-data-dir=${dir}`, '--no-first-run', '--mute-audio', 'about:blank'], { stdio: 'ignore' });
let version; for (let i = 0; i < 40 && !version; i++) { await sleep(250); version = await fetch(`http://127.0.0.1:${DEBUG}/json/version`).then((r) => r.json(), () => null); }
const open = async (url) => {
  const w = new WebSocket(url); await new Promise((r) => w.on('open', r));
  let n = 0; const waiting = new Map();
  const send = (method, params = {}) => new Promise((r) => { const id = ++n; waiting.set(id, r); w.send(JSON.stringify({ id, method, params })); });
  w.on('message', (d) => { const m = JSON.parse(d); waiting.get(m.id)?.(m); if (m.method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', { accept: true }); });
  return send;
};
const browser = await open(version.webSocketDebuggerUrl);
const tab = async (url) => {
  const { result } = await browser('Target.createTarget', { url });
  const send = await open(`ws://127.0.0.1:${DEBUG}/devtools/page/${result.targetId}`);
  await send('Page.enable');
  return { send, js: async (code) => (await Promise.race([send('Runtime.evaluate', { expression: `(async()=>{${code}})()`, awaitPromise: true, returnByValue: true }), sleep(8000)]))?.result?.result?.value };
};

const share = await tab(`http://localhost:${SHARE_LINK}/share`); await sleep(1000);
await share.js(`document.getElementById('obs-url').value='ws://127.0.0.1:${OBS}';document.getElementById('obs-form').requestSubmit()`); await sleep(2000);
const code = await share.js("return document.getElementById('code').innerText.replace(/\\W/g,'')");
const dash = await tab(`http://localhost:${DASH_LINK}/?code=${code}`); await sleep(1000);
const join = () => dash.js("for(const i of document.querySelectorAll('#join-form input'))if(!i.value)i.value='Tester';document.querySelector('#join-form button').click()");
await join(); await sleep(1000);
await share.js("document.querySelector('[data-as=full]').click()"); await sleep(1500);

// "in control" means a click on the dashboard really changes the scene in OBS
async function inControl() {
  const want = mock.current === 'BRB' ? 'Main' : 'BRB';
  await dash.js(`if(!document.getElementById('screen-control').classList.contains('hidden'))[...document.querySelectorAll('.scene-row')].find(l=>l.dataset.scene==='${want}')?.click()`);
  await sleep(600);
  return mock.current === want;
}
let failed = 0;
async function scenario(name, breakIt, limitS) {
  if (!await inControl()) { failed++; return console.log(`  ✗ ${name}: not in control before starting`); }
  await breakIt();
  const from = Date.now();
  let back = false;
  while (Date.now() - from < limitS * 1000 && !(back = await inControl())) await sleep(700);
  if (back) return console.log(`  ✓ ${name}: control back ${((Date.now() - from) / 1000).toFixed(0)} s later, nobody touched the streamer's computer`);
  failed++;
  const why = await dash.js("return [...document.querySelectorAll('#banner:not(.hidden),#screen-waiting:not(.hidden),#join-error')].map(e=>e.innerText.replace(/\\s+/g,' ')).join(' | ')");
  console.log(`  ✗ ${name}: still locked out after ${limitS} s. Moderator sees: ${why || 'nothing wrong'}`);
  // let them back in by hand so the next check starts clean
  await share.js("document.querySelector('[data-as=full]')?.click()"); await sleep(1500);
  if (!await inControl()) { await dash.send('Page.reload'); await sleep(1500); await join(); await sleep(1000); await share.js("document.querySelector('[data-as=full]')?.click()"); await sleep(1500); }
}

await scenario('the website restarts', async () => { relay.kill(); await sleep(4000); relay = startRelay(); await sleep(500); }, 45);
await scenario('OBS closes and opens again', async () => { await mock.close(); await sleep(4000); mock = startMockObs({ port: OBS, frameKB: 30 }); }, 30);
await scenario("the moderator's page reloads", async () => { await dash.send('Page.reload'); await sleep(1500); }, 20);
await scenario('the moderator closes the tab and opens the plain website again', async () => { await dash.send('Page.navigate', { url: `http://localhost:${DASH_LINK}/` }); await sleep(1500); }, 20);
await scenario("the streamer's page is gone for 25 s", async () => { await share.send('Page.navigate', { url: 'about:blank' }); await sleep(25000); await share.send('Page.navigate', { url: `http://localhost:${SHARE_LINK}/share` }); await sleep(1500); }, 45);
await scenario("the streamer's page reloads", async () => { await share.send('Page.reload'); await sleep(1500); }, 45);
await scenario("the moderator's internet drops for 10 s", async () => { dashLink.drop(); await sleep(10000); dashLink.restore(); }, 75);
await scenario("the streamer's internet drops for 10 s", async () => { shareLink.drop(); await sleep(10000); shareLink.restore(); }, 75);

// knowing the code must still not be enough for anyone else
await dash.js('localStorage.clear()'); await dash.send('Page.navigate', { url: `http://localhost:${DASH_LINK}/?code=${code}` }); await sleep(1500); await join(); await sleep(3000);
const stranger = await dash.js("return !document.getElementById('screen-waiting').classList.contains('hidden')") && !await inControl();
if (!stranger) failed++;
console.log(`  ${stranger ? '✓' : '✗'} a different browser with the right code still has to ask`);

await browser('Browser.close'); relay.kill(); await sleep(1500);
try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch {}
console.log(failed ? `${failed} failed` : 'all recovered');
process.exit(failed ? 1 : 0);
