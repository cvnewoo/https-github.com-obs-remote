// End-to-end test: pretend OBS + real relay + real streamer app + scripted moderators.
// Run: npm test

import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { startMockObs } from './mock-obs.js';
import { createGate, createOutbox, createWatchdog } from '../host/obs-control.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELAY_PORT = 18080, OBS_PORT = 14455, UI_PORT = 14460, OBS_PW = 'test-password';
const tmp = mkdtempSync(path.join(os.tmpdir(), 'obs-remote-test-'));
const configPath = path.join(tmp, 'config.json');
const statePath = path.join(tmp, 'state.json');
writeFileSync(configPath, JSON.stringify({
  relayUrl: `ws://localhost:${RELAY_PORT}`, obsUrl: `ws://127.0.0.1:${OBS_PORT}`, obsPassword: OBS_PW,
  uiPort: UI_PORT, previewFps: 15, openBrowser: false, filesDir: path.join(tmp, 'files'),
}));

let passed = 0, failed = 0;
const procs = [];
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name} ${extra}`); }
}

function startProc(file, env = {}) {
  const p = spawn(process.execPath, [file], { cwd: root, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.output = '';
  p.stdout.on('data', (d) => { p.output += d; });
  p.stderr.on('data', (d) => { p.output += d; });
  procs.push(p);
  return p;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- pacing: pictures must never queue up in front of button presses ----------
{
  let t = 0;
  const gate = createGate({ now: () => t });
  gate.sent(1); gate.sent(2);
  check('only a couple of pictures may be on their way at first', !gate.open);
  t = 50; gate.confirmed(1);
  check('a confirmed picture makes room for the next', gate.open);
  for (let i = 3; i < 60; i++) { gate.sent(i); t += 50; gate.confirmed(i); }
  gate.sent(100); gate.sent(101); gate.sent(102);
  check('a quick connection may have several on their way', gate.open);
  for (let i = 200; i < 220; i++) { gate.sent(i); t += 400; gate.confirmed(i); }
  t += 6000; void gate.open;
  gate.sent(300);
  check('a slow connection gets one at a time', !gate.open);
  t += 6000;
  check('a lost confirmation does not stop the picture for good', gate.open);

  const dog = createWatchdog({ now: () => t });
  dog.start(); t += 26_000;
  check('no answer at all means the connection is dead', dog.check());
  dog.start(); dog.heard({ t: 'room' }); t += 60_000;
  check('silence from an older relay is not taken for a dead connection', !dog.check());
  dog.heard({ t: 'ping' }); t += 20_000;
  check('a short silence is fine', !dog.check());
  t += 6_000;
  check('a long silence means the connection is dead, reported once', dog.check() && !dog.check());

  const out = [], box = createOutbox((m) => out.push(m));
  for (let n = 1; n <= 5; n++) box.broadcast({ t: 'state', state: n });
  check('only the newest state waits while the connection is busy', out.length === 2);
  box.confirmed(out[0].seq);
  check('the newest state is sent as soon as there is room', out.length === 3 && out[2].msg.state === 5);
  box.broadcast({ t: 'obs', connected: false });
  check('important messages are never held back', out.at(-1).msg.t === 'obs');
}

// a websocket that records every message so tests can wait for one
function client(url, opts) {
  const ws = new WebSocket(url, opts);
  ws.msgs = [];
  ws.allMsgs = [];
  ws.waiters = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    if (m.t === 'frame' && m.seq) ws.send(JSON.stringify({ t: 'seen', seq: m.seq })); // like the dashboard does
    ws.msgs.push(m);
    ws.allMsgs.push(m);
    ws.waiters = ws.waiters.filter((w) => !(w.pred(m) && (w.resolve(m), true)));
  });
  ws.opened = new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); ws.once('unexpected-response', (_q, r) => rej(new Error('HTTP ' + r.statusCode))); });
  ws.closed = new Promise((res) => ws.once('close', (code) => res(code)));
  ws.next = (pred, ms = 4000) => {
    const hit = ws.msgs.find(pred);
    if (hit) { ws.msgs.splice(ws.msgs.indexOf(hit), 1); return Promise.resolve(hit); }
    return new Promise((resolve, reject) => {
      const w = { pred, resolve: (m) => { clearTimeout(timer); ws.msgs.splice(ws.msgs.indexOf(m), 1); resolve(m); } };
      const timer = setTimeout(() => { ws.waiters = ws.waiters.filter((x) => x !== w); reject(new Error('timeout')); }, ms);
      ws.waiters.push(w);
    });
  };
  ws.json = (m) => ws.send(JSON.stringify(m));
  return ws;
}
const tryNext = (ws, pred, ms) => ws.next(pred, ms).catch(() => null);

async function waitFor(fn, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(100); }
  return null;
}

// waits until the newest status from the streamer app matches
async function uiStatus(ui, pred, ms = 6000) {
  return waitFor(() => {
    const statuses = ui.allMsgs.filter((m) => m.t === 'status');
    const latest = statuses.at(-1);
    return latest && pred(latest) ? latest : null;
  }, ms);
}

async function joinMod(code, name, token) {
  const mod = client(`ws://localhost:${RELAY_PORT}/ws`);
  await mod.opened;
  mod.json({ t: 'join', code, name, token });
  return mod;
}

let cmdId = 0;
async function cmd(mod, action, args = {}) {
  const id = ++cmdId;
  mod.json({ t: 'cmd', id, action, args });
  return tryNext(mod, (m) => m.t === 'result' && m.id === id, 3000);
}

// what the dashboard does with a picked file: announce it, then send the bytes
async function upload(mod, name, bytes, { ticket } = {}) {
  const id = ++cmdId;
  mod.json({ t: 'file', id, name, size: bytes.length });
  const r = await tryNext(mod, (m) => m.t === 'result' && m.id === id, 3000);
  if (!r?.ok) return r;
  const res = await fetch(`http://localhost:${RELAY_PORT}/files/${r.data.fileId}`, { method: 'PUT', headers: { 'X-Upload-Ticket': ticket ?? r.data.ticket }, body: bytes });
  return { ...r, status: res.status };
}

async function main() {
  const mock = startMockObs({ port: OBS_PORT, password: OBS_PW });
  startProc('relay/server.js', { PORT: String(RELAY_PORT) });
  await sleep(400);
  let host = startProc('host/host.js', { OBS_REMOTE_CONFIG: configPath, OBS_REMOTE_STATE: statePath, OBS_REMOTE_NO_BROWSER: '1' });
  await sleep(600);

  console.log('\nStreamer app');
  const ui = client(`ws://localhost:${UI_PORT}/ui`, { origin: `http://localhost:${UI_PORT}` });
  await ui.opened;
  const ready = await uiStatus(ui, (s) => s.code && s.obs.connected && s.relay.connected);
  check('connects to OBS (with password) and the relay, gets a code', !!ready, JSON.stringify(ui.msgs.at(-1)?.obs));
  const code = ready?.code;
  check('code is 6 characters', /^[A-Z2-9]{6}$/.test(code || ''), code);
  check('join link points at the relay', ready?.joinUrl === `http://localhost:${RELAY_PORT}/?code=${code}`, ready?.joinUrl);

  const evil = client(`ws://localhost:${UI_PORT}/ui`, { origin: 'https://evil.example' });
  check('control page refuses other websites', await evil.opened.then(() => false, () => true));

  console.log('\nJoining');
  const wrong = await joinMod('ZZZZZZ', 'Nobody', 'x');
  const err = await tryNext(wrong, (m) => m.t === 'error');
  check('wrong code is rejected', err?.code === 'NO_ROOM');

  const alex = await joinMod(code.toLowerCase().slice(0, 3) + '-' + code.slice(3), 'Alex', 'token-alex');
  check('moderator waits for approval', !!(await tryNext(alex, (m) => m.t === 'waiting')));
  const pendingStatus = await uiStatus(ui, (s) => s.mods.some((m) => m.name === 'Alex' && !m.approved));
  check('streamer sees the request', !!pendingStatus);
  const alexId = pendingStatus?.mods.find((m) => m.name === 'Alex').id;

  const before = mock.log.length;
  alex.json({ t: 'cmd', id: 999, action: 'setScene', args: { scene: 'BRB' } });
  await sleep(300);
  check('commands before approval are ignored', mock.current === 'Main' && !mock.log.slice(before).some((l) => l.requestType === 'SetCurrentProgramScene'));

  ui.json({ t: 'approve', modId: alexId, role: 'scenes' });
  const approved = await tryNext(alex, (m) => m.t === 'approved');
  check('approved as Scenes only', approved?.role === 'scenes');
  const st = await tryNext(alex, (m) => m.t === 'state');
  check('receives OBS state', st?.state.scenes.join(',') === 'Starting Soon,Main,Just Chatting,BRB,Ending' && st.state.currentScene === 'Main',
    JSON.stringify(st?.state.scenes));
  check('state lists sources and audio', st?.state.items.length === 4 && st.state.audio.map((a) => a.name).sort().join() === 'Desktop Audio,Gameplay,Mic/Aux,Music',
    JSON.stringify(st?.state.audio.map((a) => a.name)));
  check('state has the canvas size and source positions', st?.state.canvas.width === 1920 && st.state.items.find((i) => i.name === 'Webcam')?.transform.positionX === 1440);

  console.log('\nControlling');
  let r = await cmd(alex, 'setScene', { scene: 'BRB' });
  check('scene switch works', r?.ok && mock.current === 'BRB', JSON.stringify(r));
  check('everyone gets the new scene', !!(await tryNext(alex, (m) => m.t === 'state' && m.state.currentScene === 'BRB')));
  r = await cmd(alex, 'setMute', { input: 'Music', muted: false });
  check('Scenes-only role cannot mute', r && !r.ok && mock.audio.Music.muted === true, JSON.stringify(r));
  r = await cmd(alex, 'createScene', { scene: 'Sneaky' });
  check('Scenes-only role cannot edit', r && !r.ok && !('Sneaky' in mock.scenes));
  r = await cmd(alex, 'toString', {});
  check('unknown commands are refused', r && !r.ok);
  check('gets live preview images', !!(await tryNext(alex, (m) => m.t === 'frame' && m.which === 'program' && m.img.startsWith('data:image/'), 3000)));
  check('gets audio meters', !!(await tryNext(alex, (m) => m.t === 'meters' && m.m.length === 4, 3000)));
  const before15 = alex.allMsgs.filter((m) => m.t === 'frame').length;
  await sleep(1000);
  const fps = alex.allMsgs.filter((m) => m.t === 'frame').length - before15;
  check('preview runs at about the set frame rate (15)', fps >= 10, `${fps} fps`);

  ui.json({ t: 'set-role', modId: alexId, role: 'full' });
  check('streamer can upgrade the role', (await tryNext(alex, (m) => m.t === 'role'))?.role === 'full');
  r = await cmd(alex, 'setMute', { input: 'Music', muted: false });
  check('Full control can unmute', r?.ok && mock.audio.Music.muted === false, JSON.stringify(r));
  r = await cmd(alex, 'setVolume', { input: 'Mic/Aux', db: -12 });
  check('volume change works', r?.ok && mock.audio['Mic/Aux'].db === -12);
  r = await cmd(alex, 'setItemEnabled', { scene: 'BRB', itemId: 1, name: 'BRB Text', enabled: false });
  check('hide a source works', r?.ok && mock.scenes.BRB[0].sceneItemEnabled === false);
  r = await cmd(alex, 'refreshBrowser', { input: 'Chat' });
  check('refresh browser source works', r?.ok);
  r = await cmd(alex, 'startStream');
  check('start stream works', r?.ok && mock.streaming);
  check('state shows the stream is live', !!(await tryNext(alex, (m) => m.t === 'state' && m.state.streaming)));
  r = await cmd(alex, 'stopStream');
  check('stop stream works', r?.ok && !mock.streaming);
  r = await cmd(alex, 'setScene', { scene: 'Nope' });
  check('OBS errors come back to the moderator', r && !r.ok && /scene/i.test(r.error), JSON.stringify(r));

  console.log('\nEditing sources');
  const webcam = () => mock.item('Main', 'Webcam');
  const camId = webcam().sceneItemId;
  r = await cmd(alex, 'setItemTransform', { scene: 'Main', itemId: camId, transform: { positionX: 100, positionY: 50, scaleX: 0.5, scaleY: 0.5, width: 9999 } });
  check('move and resize a source', r?.ok && webcam().sceneItemTransform.positionX === 100 && webcam().sceneItemTransform.scaleX === 0.5, JSON.stringify(r));
  r = await cmd(alex, 'setItemTransform', { scene: 'Main', itemId: camId, transform: { boundsType: 'OBS_BOUNDS_SCALE_INNER', boundsWidth: 0 } });
  check('bad transform values are cleaned up', r?.ok && webcam().sceneItemTransform.boundsWidth === 1, JSON.stringify(r));
  r = await cmd(alex, 'setItemLocked', { scene: 'Main', itemId: camId, locked: true });
  check('lock a source', r?.ok && webcam().sceneItemLocked === true);
  r = await cmd(alex, 'setItemIndex', { scene: 'Main', itemId: camId, index: 3 });
  check('reorder sources', r?.ok && mock.scenes.Main.at(-1).sourceName === 'Webcam');

  r = await cmd(alex, 'getInputKinds');
  check('list source types', r?.ok && r.data.includes('browser_source'));
  const textKind = r?.data?.find((k) => k.startsWith('text_gdiplus'));
  check('source types are the versioned names OBS can create', textKind === 'text_gdiplus_v3', textKind);
  r = await cmd(alex, 'createInput', { scene: 'Main', name: 'New Text', kind: textKind, settings: { text: 'hi' } });
  check('create a new source', r?.ok && mock.inputs.get('New Text')?.settings.text === 'hi' && !!mock.item('Main', 'New Text'));
  r = await cmd(alex, 'getInputSettings', { input: 'New Text' });
  check('read source settings with defaults', r?.ok && r.data.kind === 'text_gdiplus_v3' && r.data.settings.text === 'hi' && r.data.defaults.font.face === 'Arial');
  r = await cmd(alex, 'setInputSettings', { input: 'New Text', settings: { text: 'bye' } });
  check('change source settings', r?.ok && mock.inputs.get('New Text').settings.text === 'bye');
  r = await cmd(alex, 'getListItems', { input: 'Webcam', property: 'video_device_id' });
  check('list devices for a camera', r?.ok && r.data.length === 2 && r.data[0].itemName === 'USB Camera');
  r = await cmd(alex, 'renameInput', { input: 'New Text', name: 'Renamed Text' });
  check('rename a source', r?.ok && mock.inputs.has('Renamed Text'));
  r = await cmd(alex, 'addExisting', { scene: 'BRB', source: 'Renamed Text' });
  check('add an existing source to another scene', r?.ok && !!mock.item('BRB', 'Renamed Text'));
  r = await cmd(alex, 'removeItem', { scene: 'BRB', itemId: mock.item('BRB', 'Renamed Text').sceneItemId });
  check('remove a source from a scene', r?.ok && !mock.item('BRB', 'Renamed Text') && mock.inputs.has('Renamed Text'));
  r = await cmd(alex, 'deleteInput', { input: 'Renamed Text' });
  check('delete a source everywhere', r?.ok && !mock.inputs.has('Renamed Text') && !mock.item('Main', 'Renamed Text'));
  r = await cmd(alex, 'getFilters', { source: 'Webcam' });
  check('list filters', r?.ok && r.data[0]?.name === 'Color Correction');
  r = await cmd(alex, 'setFilterEnabled', { source: 'Webcam', filter: 'Color Correction', enabled: false });
  check('turn a filter off', r?.ok && mock.inputs.get('Webcam').filters[0].filterEnabled === false);
  const editState = await tryNext(alex, (m) => m.t === 'state' && m.state.editScene === 'BRB' && m.state.items?.length === 3, 3000);
  check('state follows edits', !!editState);

  console.log('\nScenes, Studio Mode and outputs');
  r = await cmd(alex, 'createScene', { scene: 'Test Scene' });
  check('add a scene', r?.ok && 'Test Scene' in mock.scenes);
  r = await cmd(alex, 'renameScene', { scene: 'Test Scene', name: 'Test 2' });
  check('rename a scene', r?.ok && 'Test 2' in mock.scenes && !('Test Scene' in mock.scenes));
  r = await cmd(alex, 'removeScene', { scene: 'Test 2' });
  check('delete a scene', r?.ok && !('Test 2' in mock.scenes));
  r = await cmd(alex, 'setStudioMode', { enabled: true });
  check('turn on Studio Mode', r?.ok && mock.studio && !!(await tryNext(alex, (m) => m.t === 'state' && m.state.studioMode, 3000)));
  r = await cmd(alex, 'setPreviewScene', { scene: 'Ending' });
  const pst = await tryNext(alex, (m) => m.t === 'state' && m.state.previewScene === 'Ending' && m.state.editScene === 'Ending' && m.state.programScene === 'BRB', 3000);
  check('pick a preview scene without changing what is live', r?.ok && mock.current === 'BRB' && !!pst, JSON.stringify(r));
  check('Studio Mode sends preview frames too', !!(await tryNext(alex, (m) => m.t === 'frame' && m.which === 'preview', 3000)));
  r = await cmd(alex, 'transition');
  check('Transition sends the preview live', r?.ok && mock.current === 'Ending');
  r = await cmd(alex, 'setStudioMode', { enabled: false });
  check('turn off Studio Mode', r?.ok && !mock.studio);
  r = await cmd(alex, 'setTransition', { name: 'Cut' });
  check('change transition', r?.ok && mock.transition.name === 'Cut');
  await cmd(alex, 'setTransition', { name: 'Fade' });
  r = await cmd(alex, 'setTransitionDuration', { ms: 750 });
  check('change transition length', r?.ok && mock.transition.duration === 750);
  r = await cmd(alex, 'startVirtualCam');
  check('start virtual camera', r?.ok && mock.vcam);
  await cmd(alex, 'stopVirtualCam');
  await cmd(alex, 'startRecord');
  r = await cmd(alex, 'pauseRecord');
  check('pause recording', r?.ok && mock.recordPaused);
  r = await cmd(alex, 'resumeRecord');
  check('resume recording', r?.ok && !mock.recordPaused);
  await cmd(alex, 'stopRecord');
  await cmd(alex, 'setScene', { scene: 'BRB' });
  const logged = await uiStatus(ui, (s) => s.activity.some((a) => a.text === 'Alex switched to scene "BRB".'));
  check('streamer activity log records who did what', !!logged);

  console.log('\nFiles from the moderator');
  const bytes = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
  const fileUrl = (id) => `http://localhost:${RELAY_PORT}/files/${id}`;
  let up = await upload(alex, '../../My Pic!.PNG', bytes);
  check('send a picture', up?.ok && up.status === 200 && up.data.name === 'My Pic.png', JSON.stringify(up));
  const part = await fetch(fileUrl(up.data.fileId), { headers: { Range: 'bytes=100-199' } });
  check('parts of a file can be fetched (OBS seeks in videos)', part.status === 206 && Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(100, 200)));
  check("uploaded files can't run as a page on the site", /sandbox/.test(part.headers.get('content-security-policy')) && /attachment/.test(part.headers.get('content-disposition')));
  r = await cmd(alex, 'importFile', { fileId: up.data.fileId, name: up.data.name });
  check("it's saved on the streamer's PC", r?.ok && r.data.path.startsWith(path.join(tmp, 'files').replaceAll('\\', '/')) && readFileSync(r.data.path).equals(bytes), JSON.stringify(r));
  await sleep(150);
  check('the relay deletes its copy afterwards', (await fetch(fileUrl(up.data.fileId))).status === 404);
  r = await cmd(alex, 'createInput', { scene: 'Main', name: 'My Pic', kind: 'image_source', settings: { file: r.data.path } });
  check('and becomes a new source', r?.ok && Number.isInteger(r.data.sceneItemId) && /My Pic-[0-9a-f]{6}\.png$/.test(mock.inputs.get('My Pic').settings.file));
  up = await upload(alex, 'virus.exe', bytes);
  check('programs are refused', up && !up.ok, JSON.stringify(up));
  up = await upload(alex, 'a.png', bytes, { ticket: 'wrong' });
  check('an upload needs its ticket', up?.status === 403);
  r = await cmd(alex, 'importFile', { fileId: '../../secret', name: 'a.png' });
  check('made-up file ids are refused', r && !r.ok);
  alex.json({ t: 'file', id: 5001, name: 'big.mp4', size: 300 * 1024 * 1024 });
  check('files over the limit are refused', (await tryNext(alex, (m) => m.id === 5001))?.ok === false);

  console.log('\nCamera, audio and media');
  r = await cmd(alex, 'setCameraActive', { input: 'Webcam', active: false });
  check('deactivate the camera', r?.ok && mock.inputs.get('Webcam').settings.active === false);
  check('everyone sees the camera is off', !!(await tryNext(alex, (m) => m.t === 'state' && m.state.inputs.find((i) => i.name === 'Webcam').active === false)));
  r = await cmd(alex, 'setCameraActive', { input: 'Webcam', active: false });
  check("asking twice doesn't turn it back on", r?.ok && mock.inputs.get('Webcam').settings.active === false);
  r = await cmd(alex, 'setCameraActive', { input: 'Webcam', active: true });
  check('activate the camera again', r?.ok && mock.inputs.get('Webcam').settings.active === true);
  r = await cmd(alex, 'getLists', { input: 'Mic/Aux', properties: ['device_id', 'nonsense'] });
  check('list the audio devices', r?.ok && r.data.device_id.length > 1 && !('nonsense' in r.data), JSON.stringify(r));
  const newMic = r.data.device_id[1].itemValue;
  r = await cmd(alex, 'setInputSettings', { input: 'Mic/Aux', settings: { device_id: newMic } });
  check('change the audio device', r?.ok && mock.inputs.get('Mic/Aux').settings.device_id === newMic);
  r = await cmd(alex, 'setAudio', { input: 'Mic/Aux', balance: 0.25, syncOffset: 120, monitorType: 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT', tracks: { 2: false } });
  const mic = mock.audio['Mic/Aux'];
  check('balance, sync, monitoring and tracks', r?.ok && mic.balance === 0.25 && mic.sync === 120 && /AND_OUTPUT/.test(mic.monitor) && mic.tracks[2] === false && mic.tracks[1] === true, JSON.stringify(r));
  r = await cmd(alex, 'mediaAction', { input: 'Music', do: 'pause' });
  check('pause a video or sound', r?.ok && (await cmd(alex, 'getMedia', { input: 'Music' })).data.state === 'OBS_MEDIA_STATE_PAUSED');
  r = await cmd(alex, 'mediaSeek', { input: 'Music', ms: 30000 });
  check('skip to a point in it', r?.ok && (await cmd(alex, 'getMedia', { input: 'Music' })).data.cursor === 30000);

  console.log('\nFilters');
  r = await cmd(alex, 'createFilter', { source: 'Webcam', filter: 'Green', kind: 'chroma_key_filter_v2' });
  check('add a filter', r?.ok && mock.filters('Webcam').at(-1).filterName === 'Green');
  r = await cmd(alex, 'setFilterSettings', { source: 'Webcam', filter: 'Green', settings: { similarity: 300 } });
  check('change its settings', r?.ok && mock.filters('Webcam').at(-1).filterSettings.similarity === 300);
  r = await cmd(alex, 'setFilterIndex', { source: 'Webcam', filter: 'Green', index: 0 });
  check('reorder filters', r?.ok && mock.filters('Webcam')[0].filterName === 'Green');
  r = await cmd(alex, 'getFilters', { source: 'Webcam' });
  check('filters come with their settings and defaults', r?.data[0].settings.similarity === 300 && r.data[0].defaults.smoothness === 80);
  r = await cmd(alex, 'renameFilter', { source: 'Webcam', filter: 'Green', name: 'Key' });
  r = await cmd(alex, 'removeFilter', { source: 'Webcam', filter: 'Key' });
  check('rename and remove a filter', r?.ok && mock.filters('Webcam').length === 1);
  r = await cmd(alex, 'createFilter', { source: 'Main', filter: 'Tint', kind: 'color_filter_v2' });
  check('scenes can have filters too', r?.ok && mock.filters('Main').length === 1);

  console.log('\nMore OBS tools');
  const groupState = await waitFor(() => alex.allMsgs.filter((m) => m.t === 'state').at(-1)?.state.items?.find((i) => i.isGroup));
  check('groups list the sources inside them', groupState?.children?.map((c) => c.name).sort().join() === 'Alerts,Chat', JSON.stringify(groupState));
  r = await cmd(alex, 'setItemEnabled', { scene: 'Overlay', itemId: groupState.children[0].id, enabled: false });
  check('hide a source inside a group', r?.ok && mock.scenes.Overlay.find((i) => i.sceneItemId === groupState.children[0].id).sceneItemEnabled === false);
  r = await cmd(alex, 'setItemBlend', { scene: 'BRB', itemId: 1, mode: 'OBS_BLEND_SCREEN' });
  check('change the blending mode', r?.ok && mock.scenes.BRB[0].blend === 'OBS_BLEND_SCREEN');
  r = await cmd(alex, 'duplicateScene', { scene: 'Main', name: 'Main copy' });
  check('duplicate a scene, sources in the same order', r?.ok && mock.scenes['Main copy'].map((i) => i.sourceName).join() === mock.scenes.Main.map((i) => i.sourceName).join(), JSON.stringify(r));
  r = await cmd(alex, 'setSceneTransition', { scene: 'Main', name: 'Stinger', ms: 900 });
  check('give a scene its own transition', r?.ok && mock.override('Main').transitionName === 'Stinger' && mock.override('Main').transitionDuration === 900);
  r = await cmd(alex, 'setTransition', { name: 'Stinger' });
  r = await cmd(alex, 'getTransitionSettings');
  check('read transition settings', r?.data.kind === 'obs_stinger_transition' && r.data.settings.transition_point === 500, JSON.stringify(r));
  await cmd(alex, 'setTransitionSettings', { settings: { transition_point: 800 } });
  check('change transition settings', mock.transitionSettings.transition_point === 800 && !!mock.transitionSettings.path);
  await cmd(alex, 'setTransition', { name: 'Fade' });
  r = await cmd(alex, 'getObsSettings');
  check('read OBS settings', r?.data.video.baseWidth === 1920 && r.data.profiles.all.length === 2 && r.data.audio.length === 2 && r.data.output.videoBitrate === '6000', JSON.stringify(r));
  check('the stream key is never sent', !/key/i.test(JSON.stringify(r.data)) && !(await cmd(alex, 'getStreamServiceSettings')).ok);
  r = await cmd(alex, 'setVideo', { baseWidth: 1920, baseHeight: 1080, outputWidth: 1280, outputHeight: 720, fpsNumerator: 30, fpsDenominator: 1 });
  check('change the video settings', r?.ok && mock.video.outputWidth === 1280 && mock.video.fpsNumerator === 30);
  r = await cmd(alex, 'setOutputParam', { key: 'videoBitrate', value: '4500' });
  check('change the bitrate', r?.ok && mock.params.SimpleOutput.VBitrate === '4500');
  r = await cmd(alex, 'setOutputParam', { key: '__proto__', value: 'x' });
  check('only known output settings can be changed', r && !r.ok);
  r = await cmd(alex, 'setProfile', { name: 'IRL' });
  check('switch profile', r?.ok && mock.profile === 'IRL');
  r = await cmd(alex, 'setCollection', { name: 'Podcast' });
  check('switch scene collection', r?.ok && mock.collection === 'Podcast');
  r = await cmd(alex, 'startReplay');
  check('start the replay buffer and save a replay', r?.ok && mock.replay && (await cmd(alex, 'saveReplay')).ok);
  await cmd(alex, 'stopReplay');
  r = await cmd(alex, 'getHotkeys');
  check('list and run hotkeys', r?.data.length === 4 && (await cmd(alex, 'triggerHotkey', { name: r.data[0] })).ok);
  r = await cmd(alex, 'openProjector', { source: 'Main', monitor: 0 });
  check('open a projector', r?.ok);
  r = await cmd(alex, 'screenshot', { source: 'Main' });
  check('take a screenshot', r?.ok && r.data.startsWith('data:image/'));
  check('gets performance numbers', !!(await tryNext(alex, (m) => m.t === 'stats' && m.s.fps === 60 && m.s.cpu === 4.2, 5000)));

  console.log('\nOther people');
  const sam = await joinMod(code, 'Sam', 'token-sam');
  await tryNext(sam, (m) => m.t === 'waiting');
  const samReq = await uiStatus(ui, (s) => s.mods.some((m) => m.name === 'Sam'));
  ui.json({ t: 'deny', modId: samReq.mods.find((m) => m.name === 'Sam').id });
  check('denied moderator is told no', !!(await tryNext(sam, (m) => m.t === 'denied')));

  alex.close();
  await sleep(200);
  const alex2 = await joinMod(code, 'Alex', 'token-alex');
  const re = await tryNext(alex2, (m) => m.t === 'approved');
  check('approved moderator reconnects without asking again', re?.role === 'full');

  const alex2Id = (await uiStatus(ui, (s) => s.mods.some((m) => m.name === 'Alex' && m.approved))).mods.find((m) => m.name === 'Alex').id;
  ui.json({ t: 'kick', modId: alex2Id });
  check('removed moderator is told', !!(await tryNext(alex2, (m) => m.t === 'kicked')));
  const alex3 = await joinMod(code, 'Alex', 'token-alex');
  await tryNext(alex3, (m) => m.t === 'waiting');
  const sneaky = await tryNext(alex3, (m) => m.t === 'approved', 800);
  check('removed moderator must ask again', !sneaky && !!(await uiStatus(ui, (s) => s.mods.some((m) => m.name === 'Alex' && !m.approved))));
  alex3.close();

  console.log('\nRestarts');
  const jo = await joinMod(code, 'Jo', 'token-jo');
  const joReq = await uiStatus(ui, (s) => s.mods.some((m) => m.name === 'Jo'));
  ui.json({ t: 'approve', modId: joReq.mods.find((m) => m.name === 'Jo').id, role: 'view' });
  await tryNext(jo, (m) => m.t === 'approved');
  r = await cmd(jo, 'setScene', { scene: 'Main' });
  check('View-only role cannot switch scenes', r && !r.ok);
  up = await upload(jo, 'a.png', Buffer.from('x'));
  check('View-only role cannot send files', up && !up.ok);

  host.kill();
  check('moderators hear when the streamer app goes offline', !!(await tryNext(jo, (m) => m.t === 'host-offline')));
  ui.close();
  await sleep(300);
  host = startProc('host/host.js', { OBS_REMOTE_CONFIG: configPath, OBS_REMOTE_STATE: statePath, OBS_REMOTE_NO_BROWSER: '1' });
  await sleep(600);
  const ui2 = client(`ws://localhost:${UI_PORT}/ui`, { origin: `http://127.0.0.1:${UI_PORT}` });
  await ui2.opened;
  const again = await uiStatus(ui2, (s) => s.code && s.relay.connected);
  check('code stays the same after restarting the streamer app', again?.code === code, `${again?.code} vs ${code}`);

  ui2.json({ t: 'new-code' });
  const fresh = await uiStatus(ui2, (s) => s.code && s.code !== code);
  check('New code gives a different code', !!fresh);
  const old = await joinMod(code, 'Late', 'token-late');
  check('old code stops working', (await tryNext(old, (m) => m.t === 'error'))?.code === 'NO_ROOM');

  console.log('\nRate limit');
  let allWaited = true;
  for (let i = 0; i < 40; i++) {
    const m = await joinMod(fresh.code, `R${i}`, `token-r${i}`);
    if (!(await tryNext(m, (x) => x.t === 'waiting'))) allWaited = false;
    m.close();
    await m.closed;
    await sleep(10);
  }
  check('joining a real code many times is never limited', allWaited);
  // 2 wrong codes so far (ZZZZZZ and the old code); 28 more reaches the limit of 30
  for (let i = 0; i < 28; i++) {
    const m = await joinMod('QQQQQQ', 'Guess', 'g');
    await tryNext(m, (x) => x.t === 'error');
  }
  const blocked = await joinMod(fresh.code, 'Guesser', 'g');
  check('30 wrong codes blocks that address', (await tryNext(blocked, (m) => m.t === 'error'))?.code === 'RATE_LIMITED');

  ui2.close();
  await mock.close();
}

main()
  .catch((e) => { failed++; console.error('\nTest crashed:', e); })
  .finally(() => {
    for (const p of procs) p.kill();
    rmSync(tmp, { recursive: true, force: true });
    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed) {
      console.log('\n--- process output ---');
      for (const p of procs) console.log(p.output);
    }
    process.exit(failed ? 1 : 0);
  });
