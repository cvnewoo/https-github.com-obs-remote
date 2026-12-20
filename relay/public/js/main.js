// Moderator dashboard. Talks only to the relay; the relay passes everything
// to the streamer's app, which checks the moderator's role and runs it in OBS.

import { $, ROLE_LEVEL, ROLE_LABEL, fmtCode, fmtDb, toast } from './util.js';
import { Connection } from './conn.js';
import { Editor } from './editor.js';
import { ICON, renderScenes, renderSources, renderMixer, renderMeters, renderTransitions, renderControls, renderStats } from './docks.js';
import { addSourceDialog, attempt, audioDialog, confirmDialog, filtersDialog, promptDialog, propertiesDialog, renameSource, transformDialog } from './dialogs.js';
import { hotkeysDialog, openMenu, projectorDialog, saveScreenshot, sceneTransitionDialog, settingsDialog, transitionDialog } from './tools.js';
import { Toolbar } from './toolbar.js';
import { addFilesToScene } from './files.js';

let state = null;
let role = null;
let obsConnected = true;
let selectedId = null;
let lastEditScene = null;
let selectWhenReady = null; // a source we just made, selected once it shows up in the state

const can = (level) => obsConnected && ROLE_LEVEL[role] >= level;

// ---------- screens ----------

function show(screen) {
  for (const id of ['screen-join', 'screen-waiting', 'screen-control']) $(id).classList.toggle('hidden', id !== screen);
}
function banner(text) {
  $('banner').textContent = text || '';
  $('banner').classList.toggle('hidden', !text);
}

function waiting(title = 'Waiting for the streamer', text = "They'll see your name on their page and choose whether to let you in.") {
  $('waiting-title').textContent = title;
  $('waiting-text').textContent = text;
  show('screen-waiting');
}

const conn = new Connection({
  onWaiting(wasIn) {
    if (wasIn && state) banner('Reconnected. Waiting for the streamer to let you back in…');
    else waiting();
  },
  onApproved(r, code) {
    role = r;
    banner('');
    $('code-tag').textContent = fmtCode(code);
    $('role-tag').textContent = ROLE_LABEL[r] || r;
    history.replaceState(null, '', `?code=${code}`);
    show('screen-control');
    localStorage.setItem('obsremote.code', code); // so opening this site again goes straight back in
    render();
  },
  onRole(r) {
    role = r;
    $('role-tag').textContent = ROLE_LABEL[r] || r;
    toast(`The streamer changed your role to ${ROLE_LABEL[r]}.`);
    render();
  },
  onMessage(msg) {
    switch (msg.t) {
      case 'state': latest = msg.state; applyExpected(); break;
      case 'frame': showFrame(msg.which, msg.img); break;
      case 'meters': renderMeters(msg.m); break;
      case 'stats': renderStats(msg.s); break;
      case 'obs':
        obsConnected = msg.connected;
        banner(obsConnected ? '' : "The streamer's OBS isn't connected right now. Controls will come back when it is.");
        render();
        break;
    }
  },
  onLost(text) {
    if (!state) return waiting('Getting you back in', text); // the page was just opened: nothing to show yet
    show('screen-control');
    banner(text);
  },
  onEnded(text) {
    localStorage.removeItem('obsremote.code');
    state = latest = null; expected.clear(); role = null; selectedId = null;
    for (const id of ['stage-preview', 'stage-program']) {
      $(id).querySelector('img').removeAttribute('src');
      $(id).classList.remove('has-video');
    }
    banner('');
    $('join-error').textContent = text || '';
    show('screen-join');
  },
});

// ---------- instant controls ----------
// A click shows its result straight away instead of waiting for OBS's answer to
// travel back. Until OBS has caught up, the change is laid over whatever state
// arrives, so an older update can't make the control jump back.

let latest = null;          // the state as OBS last sent it
const expected = new Map(); // what was changed -> the change, for changes OBS hasn't confirmed yet
const CATCH_UP_MS = 600;    // OBS's own update follows its answer within this

function applyExpected() {
  if (!latest) return;
  state = expected.size ? structuredClone(latest) : latest;
  for (const change of expected.values()) change(state);
  render();
}

/** Runs a command and shows its effect now. key: what it changes; change(state): the effect. */
function doNow(key, action, args, change) {
  expected.set(key, change);
  applyExpected();
  const done = () => { if (expected.get(key) === change) { expected.delete(key); applyExpected(); } };
  return conn.call(action, args).then(() => setTimeout(done, CATCH_UP_MS), (err) => { toast(err.message, true); done(); });
}
const itemIn = (s, scene, id) => (scene === s.editScene ? s.items : s.items?.find((i) => i.isGroup && i.name === scene)?.children)?.find((i) => i.id === id);
const changeItem = (scene, it, action, args, values) => doNow(`${action}|${scene}|${it.id}`, action, { scene, itemId: it.id, ...args }, (s) => Object.assign(itemIn(s, scene, it.id) || {}, values));
const changeAudio = (what, action, args, values) => doNow(`${what}|${args.input}`, action, args, (s) => Object.assign(s.audio.find((a) => a.name === args.input) || {}, values));
const setCamera = (input, active) => doNow(`camera|${input}`, 'setCameraActive', { input, active }, (s) => Object.assign(s.inputs.find((i) => i.name === input) || {}, { active }));

// Never redraw the docks while a mouse button is down on them: the click would be lost.
let pressed = false, drawAfterPress = false, pressTimer = null;
document.addEventListener('pointerdown', (e) => {
  pressed = !!e.target.closest('.dock, #source-bar') && e.target.tagName !== 'SELECT'; // a drop-down never reports the release
  clearTimeout(pressTimer);
  if (pressed) pressTimer = setTimeout(released, 5000); // in case the release is missed
}, true);
function released() {
  if (!pressed) return;
  pressed = false;
  if (drawAfterPress) setTimeout(() => { drawAfterPress = false; render(); }); // after the click itself
}
for (const ev of ['pointerup', 'pointercancel', 'dragend']) document.addEventListener(ev, released, true);
window.addEventListener('blur', released);

// ---------- rendering ----------

const editor = new Editor({
  onSelect(id) {
    selectedId = id;
    if (state) renderSources(state, selectedId, can);
    toolbar.update(selectedItem(), can(2));
    $('source-list').querySelector(`[data-item="${id}"]`)?.scrollIntoView({ block: 'nearest' });
  },
  onChange(id, patch) {
    if (state) return conn.act('setItemTransform', { scene: state.editScene, itemId: id, transform: patch });
  },
  onSettled() { render(); },
  onOpen(id) { openProperties(id); },
});

/** What the dialogs and toolbar need: the connection, the latest state, and a way to select a new source. */
const getCtx = () => ({ conn, state, select: (id) => { selectWhenReady = id; render(); } });
const toolbar = new Toolbar({ conn, getCtx });

function render() {
  if (!state) return;
  if (pressed) { drawAfterPress = true; return; }
  const s = state;
  const studio = !!s.studioMode;
  const canvases = $('canvases');
  canvases.classList.toggle('studio', studio);
  canvases.style.setProperty('--ar', `${s.canvas.width} / ${s.canvas.height}`);
  canvases.style.setProperty('--arn', String(s.canvas.width / s.canvas.height));
  $('label-preview').textContent = s.previewScene || '';
  $('label-program').textContent = s.programScene || '';
  $('transition-name').textContent = s.transition ? `${s.transition.name}${s.transition.durationMs ? ` · ${s.transition.durationMs} ms` : ''}` : '';
  $('btn-transition').disabled = !can(1);

  // edit on the Preview in Studio Mode, otherwise straight on the Program, like OBS
  const editStage = $(studio ? 'stage-preview' : 'stage-program');
  const otherStage = $(studio ? 'stage-program' : 'stage-preview');
  otherStage.querySelector('.overlay').replaceChildren();
  otherStage.classList.remove('editing');
  editStage.classList.add('editing');
  // source ids are only unique within a scene, so a new scene starts with nothing selected
  if (s.editScene !== lastEditScene || (selectedId != null && !s.items?.some((i) => i.id === selectedId))) selectedId = null;
  lastEditScene = s.editScene;
  editor.attach(editStage.querySelector('.overlay'));
  editor.setState(s.editScene, s.items, s.canvas, can(2));
  if (selectWhenReady != null && s.items?.some((i) => i.id === selectWhenReady)) {
    const id = selectWhenReady;
    selectWhenReady = null;
    editor.select(id);
  }

  renderScenes(s, can);
  renderSources(s, selectedId, can);
  renderMixer(s, can);
  renderTransitions(s, can);
  renderControls(s, can);
  toolbar.update(selectedItem(), can(2));
  $('tbar').disabled = !can(1);
  $('btn-tools').disabled = $('btn-settings').disabled = !can(2);
}

// preview frames, and a frames-per-second counter in the header
let frames = 0;
function showFrame(which, img) {
  const stage = $(which === 'preview' ? 'stage-preview' : 'stage-program');
  stage.querySelector('img').src = img;
  stage.classList.add('has-video');
  if (which === 'program') frames++;
}
setInterval(() => {
  $('fps-tag').textContent = state ? `${frames} fps` : '';
  frames = 0;
}, 1000);

// dock tool icons
for (const [act, icon] of Object.entries({
  'scene-add': ICON.plus, 'scene-remove': ICON.minus, 'scene-rename': ICON.pencil,
  'src-add': ICON.plus, 'src-remove': ICON.minus, 'src-props': ICON.gear, 'src-up': ICON.up, 'src-down': ICON.down,
})) document.querySelector(`[data-act="${act}"]`).innerHTML = icon;

// ---------- actions ----------

const selectedItem = () => state?.items?.find((i) => i.id === selectedId) || null;

function openProperties(id, it = state?.items?.find((i) => i.id === id)) {
  if (!it || !can(2)) return;
  if (it.isGroup) return toast(`“${it.name}” is a group. Its sources are listed under it.`);
  if (it.kind === 'scene') return filtersDialog(getCtx(), it.name); // scenes have no properties, only filters
  propertiesDialog(getCtx(), it.name);
}

// the source a row in the Sources dock stands for: [scene or group name, item]
function rowItem(el) {
  const row = el.closest('[data-item]');
  if (!row || !state?.items) return [];
  const id = Number(row.dataset.item);
  const group = row.dataset.group;
  if (!group) return [state.editScene, state.items.find((i) => i.id === id)];
  return [group, state.items.find((i) => i.isGroup && i.name === group)?.children.find((i) => i.id === id)];
}

const BLENDS = [['NORMAL', 'Normal'], ['ADDITIVE', 'Additive'], ['SUBTRACT', 'Subtract'], ['SCREEN', 'Screen'], ['MULTIPLY', 'Multiply'], ['LIGHTEN', 'Lighten'], ['DARKEN', 'Darken']];

function sourceMenu(x, y, scene, it) {
  if (!it || !can(2)) return;
  const ctx = getCtx();
  const top = scene === state.editScene;
  const isInput = it.kind !== 'scene' && !it.isGroup;
  const cam = state.inputs.find((i) => i.name === it.name)?.active;
  const move = (index) => conn.act('setItemIndex', { scene, itemId: it.id, index });
  const others = state.scenes.filter((s) => s !== scene);
  openMenu(x, y, [
    ...(isInput ? [['Properties', () => propertiesDialog(ctx, it.name)]] : []),
    ...(it.isGroup ? [] : [['Filters', () => filtersDialog(ctx, it.name)]]),
    ...(cam === undefined ? [] : [[cam ? 'Deactivate camera' : 'Activate camera', () => setCamera(it.name, !cam)]]),
    ...(state.audio.some((a) => a.name === it.name) ? [['Audio settings', () => audioDialog(ctx, it.name)]] : []),
    null,
    ['Edit transform…', () => transformDialog(ctx, scene, it), { disabled: it.locked }],
    ...(top ? [
      ['Flip horizontally', () => editor.flip('x'), { disabled: it.locked }],
      ['Flip vertically', () => editor.flip('y'), { disabled: it.locked }],
      ['Rotate 90° right', () => editor.rotate(90), { disabled: it.locked }],
      ['Rotate 90° left', () => editor.rotate(-90), { disabled: it.locked }],
    ] : []),
    ['Blending mode…', () => openMenu(x, y, BLENDS.map(([m, l]) => [l, () => conn.act('setItemBlend', { scene, itemId: it.id, mode: `OBS_BLEND_${m}` }), { checked: it.blend === `OBS_BLEND_${m}` }]))],
    null,
    ['Move to top', () => move(Math.max(...(top ? state.items : state.items.find((i) => i.name === scene).children).map((i) => i.index)))],
    ['Move to bottom', () => move(0)],
    ...(top && !it.isGroup ? [
      ['Duplicate', () => conn.act('duplicateItem', { scene, itemId: it.id, name: it.name })],
      ['Copy to another scene…', () => openMenu(x, y, others.map((to) => [to, () => attempt(conn.call('duplicateItem', { scene, itemId: it.id, name: it.name, to }), `Copied to “${to}”`)])), { disabled: !others.length }],
    ] : []),
    null,
    ...(it.isGroup ? [] : [
      ['Save a screenshot of it', () => saveScreenshot(ctx, it.name)],
      ["Open on the streamer's screen…", () => projectorDialog(ctx, it.name)],
    ]),
    ...(isInput ? [['Rename', () => renameSource(ctx, it.name)]] : []),
    ['Remove', () => removeItem(scene, it), { danger: true }],
  ]);
}

function sceneMenu(x, y, scene) {
  if (!can(2)) return;
  const ctx = getCtx();
  openMenu(x, y, [
    ['Rename', () => renameScene(scene)],
    ['Duplicate', () => duplicateScene(scene)],
    ['Filters', () => filtersDialog(ctx, scene)],
    ['Transition for this scene…', () => sceneTransitionDialog(ctx, scene)],
    null,
    ['Save a screenshot of it', () => saveScreenshot(ctx, scene)],
    ["Open on the streamer's screen…", () => projectorDialog(ctx, scene)],
    null,
    ['Delete', () => deleteScene(scene), { danger: true, disabled: state.scenes.length < 2 }],
  ]);
}

async function duplicateScene(scene) {
  let name = `${scene} 2`;
  for (let n = 3; state.scenes.includes(name); n++) name = `${scene} ${n}`;
  const to = await promptDialog('Duplicate scene', 'Name for the copy', name, { ok: 'Duplicate' });
  if (!to) return;
  const r = await conn.act('duplicateScene', { scene, name: to });
  if (r) toast(r.skipped ? `Copied, but ${r.skipped} source${r.skipped > 1 ? 's' : ''} (groups) couldn't be copied` : `Copied to “${to}”`, !!r.skipped);
}

async function deleteScene(scene) {
  if (await confirmDialog('Delete scene?', `Delete “${scene}”? This can't be undone.`, { ok: 'Delete', danger: true })) conn.act('removeScene', { scene });
}

async function removeItem(scene, it) {
  if (!it || !can(2)) return;
  if (await confirmDialog('Remove source?', `Remove “${it.name}” from “${scene}”? If it isn't used anywhere else, OBS deletes it.`, { ok: 'Remove', danger: true })) {
    conn.act('removeItem', { scene, itemId: it.id, name: it.name });
  }
}
const removeSelected = () => removeItem(state.editScene, selectedItem());

function moveSelected(dir) {
  const it = selectedItem();
  if (!it) return;
  const top = Math.max(...state.items.map((i) => i.index));
  const index = Math.min(Math.max(it.index + dir, 0), top);
  if (index !== it.index) conn.act('setItemIndex', { scene: state.editScene, itemId: it.id, index });
}

// Scenes dock
$('scene-list').addEventListener('click', (e) => {
  const row = e.target.closest('[data-scene]');
  if (!row || !state || !can(1)) return;
  const scene = row.dataset.scene;
  const edit = (s) => { if (s.editScene !== scene) Object.assign(s, { editScene: scene, items: null }); };
  if (state.studioMode) doNow('scene', 'setPreviewScene', { scene }, (s) => { s.previewScene = scene; edit(s); });
  else doNow('scene', 'setScene', { scene }, (s) => { s.programScene = scene; edit(s); });
});
$('scene-list').addEventListener('contextmenu', (e) => {
  const row = e.target.closest('[data-scene]');
  if (!row || !can(2)) return;
  e.preventDefault();
  sceneMenu(e.clientX, e.clientY, row.dataset.scene);
});
$('scene-list').addEventListener('dblclick', (e) => {
  const row = e.target.closest('[data-scene]');
  if (row && can(2)) renameScene(row.dataset.scene);
});
async function renameScene(scene) {
  const name = await promptDialog('Rename scene', 'New name', scene, { ok: 'Rename' });
  if (name && name !== scene) conn.act('renameScene', { scene, name });
}
$('dock-scenes').querySelector('.dock-tools').addEventListener('click', async (e) => {
  const act = e.target.closest('button')?.dataset.act;
  if (!act || !state || !can(2)) return;
  if (act === 'scene-add') {
    const taken = new Set(state.scenes);
    let n = state.scenes.length + 1;
    while (taken.has(`Scene ${n}`)) n++;
    const name = await promptDialog('Add scene', 'Scene name', `Scene ${n}`, { ok: 'Add' });
    if (name) conn.act('createScene', { scene: name });
  } else if (act === 'scene-remove') {
    deleteScene(state.editScene);
  } else if (act === 'scene-more') {
    const r = e.target.getBoundingClientRect();
    sceneMenu(r.left, r.top, state.editScene);
  } else if (act === 'scene-rename') {
    renameScene(state.editScene);
  }
});

// Sources dock
$('source-list').addEventListener('click', (e) => {
  if (!state) return;
  const [scene, it] = rowItem(e.target);
  if (!it) return;
  if (e.target.closest('[data-eye]')) return changeItem(scene, it, 'setItemEnabled', { name: it.name, enabled: !it.enabled }, { enabled: !it.enabled });
  if (e.target.closest('[data-lock]')) return changeItem(scene, it, 'setItemLocked', { locked: !it.locked }, { locked: !it.locked });
  const cam = e.target.closest('[data-cam]');
  if (cam) return setCamera(cam.dataset.cam, cam.dataset.on !== 'true');
  if (scene === state.editScene) editor.select(it.id);
});
$('source-list').addEventListener('contextmenu', (e) => {
  const [scene, it] = rowItem(e.target);
  if (!it || !can(2)) return;
  e.preventDefault();
  if (scene === state.editScene) editor.select(it.id);
  sourceMenu(e.clientX, e.clientY, scene, it);
});
for (const id of ['stage-preview', 'stage-program']) {
  $(id).addEventListener('contextmenu', (e) => {
    const box = e.target.closest('.box');
    if (!box || !can(2)) return;
    e.preventDefault();
    editor.select(Number(box.dataset.id));
    sourceMenu(e.clientX, e.clientY, state.editScene, selectedItem());
  });
}
$('source-list').addEventListener('dblclick', (e) => {
  const [, it] = rowItem(e.target);
  if (it && !e.target.closest('button')) openProperties(it.id, it);
});
$('dock-sources').querySelector('.dock-tools').addEventListener('click', (e) => {
  const act = e.target.closest('button')?.dataset.act;
  if (!act || !state || !can(2)) return;
  switch (act) {
    case 'src-add': addSourceDialog(getCtx()); break;
    case 'src-more': { const r = e.target.getBoundingClientRect(); sourceMenu(r.left, r.top, state.editScene, selectedItem()); break; }
    case 'src-remove': removeSelected(); break;
    case 'src-props': openProperties(selectedId); break;
    case 'src-up': moveSelected(+1); break;
    case 'src-down': moveSelected(-1); break;
    case 'src-fit': editor.fit(); break;
    case 'src-stretch': editor.stretch(); break;
    case 'src-center': editor.center(); break;
    case 'src-reset': editor.reset(); break;
  }
});

// Audio mixer: volume sends while dragging, at most ~10 times a second
let volTimer = null, volLast = null;
function sendVolume() {
  clearTimeout(volTimer);
  volTimer = null;
  if (volLast) changeAudio('volume', 'setVolume', volLast, { volumeDb: volLast.db });
  volLast = null;
}
$('mixer-list').addEventListener('input', (e) => {
  const el = e.target;
  if (el.dataset.volume === undefined) return;
  const v = Number(el.value);
  el.closest('.mix-row').querySelector('.db').textContent = fmtDb(v);
  volLast = { input: el.dataset.volume, db: v <= -60 ? -100 : v };
  if (!volTimer) volTimer = setTimeout(sendVolume, 100);
});
$('mixer-list').addEventListener('change', (e) => { if (e.target.dataset.volume !== undefined) { e.target.blur(); sendVolume(); } });
$('mixer-list').addEventListener('click', (e) => {
  const gear = e.target.closest('[data-audio]');
  if (gear && !gear.disabled) return audioDialog(getCtx(), gear.dataset.audio);
  const b = e.target.closest('[data-mute]');
  const muted = b?.dataset.muted !== 'true';
  if (b && !b.disabled) changeAudio('mute', 'setMute', { input: b.dataset.mute, muted }, { muted });
});

// Scene transitions
$('transition-select').addEventListener('change', (e) => { conn.act('setTransition', { name: e.target.value }); e.target.blur(); });
$('transition-duration').addEventListener('change', (e) => { conn.act('setTransitionDuration', { ms: Number(e.target.value) }); e.target.blur(); });
$('btn-transition').addEventListener('click', () => conn.act('transition'));
$('btn-transition-settings').addEventListener('click', () => state && transitionDialog(getCtx()));

// T-bar: dragging it all the way across finishes the transition; letting go early goes back
let tbarTimer = null;
$('tbar').addEventListener('input', () => {
  if (!tbarTimer) tbarTimer = setTimeout(() => { tbarTimer = null; conn.act('setTBar', { position: Number($('tbar').value) / 1000 }); }, 60);
});
$('tbar').addEventListener('change', () => {
  clearTimeout(tbarTimer);
  tbarTimer = null;
  conn.act('setTBar', { position: Number($('tbar').value) / 1000 >= 0.98 ? 1 : 0, release: true });
  $('tbar').value = 0;
});

// Controls
$('btn-stream').addEventListener('click', async () => {
  if (!state) return;
  if (state.streaming) {
    if (await confirmDialog('Stop streaming?', 'Viewers will see the stream end.', { ok: 'Stop Streaming', danger: true })) conn.act('stopStream');
  } else if (await confirmDialog('Start streaming?', 'The stream will go live now.', { ok: 'Start Streaming' })) conn.act('startStream');
});
$('btn-record').addEventListener('click', () => state && conn.act(state.recording ? 'stopRecord' : 'startRecord'));
$('btn-pause').addEventListener('click', () => state && conn.act(state.recordPaused ? 'resumeRecord' : 'pauseRecord'));
$('btn-vcam').addEventListener('click', () => state && conn.act(state.virtualCam ? 'stopVirtualCam' : 'startVirtualCam'));
$('btn-studio').addEventListener('click', () => state && conn.act('setStudioMode', { enabled: !state.studioMode }));

$('btn-replay').addEventListener('click', () => state && conn.act(state.replayBuffer ? 'stopReplay' : 'startReplay'));
$('btn-save-replay').addEventListener('click', () => attempt(conn.call('saveReplay'), 'Replay saved on the streamer’s PC'));
$('btn-settings').addEventListener('click', () => state && settingsDialog(getCtx()));
$('btn-tools').addEventListener('click', (e) => {
  if (!state) return;
  const ctx = getCtx();
  const r = e.target.getBoundingClientRect();
  openMenu(r.left, r.bottom + 4, [
    ['Hotkey actions…', () => hotkeysDialog(ctx)],
    ['Save a screenshot', () => saveScreenshot(ctx, state.programScene)],
    ["Open on the streamer's screen…", () => projectorDialog(ctx)],
    null,
    ['Split recording into a new file', () => attempt(conn.call('splitRecord'), 'Started a new file'), { disabled: !state.recording }],
    ['Add a chapter marker to the recording', () => attempt(conn.call('chapter'), 'Chapter marker added'), { disabled: !state.recording }],
  ]);
});

// drop files from this computer anywhere on the page to add them to the scene
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
let dragDepth = 0;
const dropReady = () => state && can(2) && !$('screen-control').classList.contains('hidden') && !$('dialog').open;
document.addEventListener('dragenter', (e) => { if (hasFiles(e) && dropReady()) { dragDepth++; $('drop-hint').classList.remove('hidden'); } });
document.addEventListener('dragleave', (e) => { if (hasFiles(e) && dragDepth && --dragDepth === 0) $('drop-hint').classList.add('hidden'); });
document.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
document.addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault(); // otherwise the browser would open the file instead of this page
  dragDepth = 0;
  $('drop-hint').classList.add('hidden');
  if (!dropReady()) return;
  const id = await addFilesToScene(getCtx(), [...e.dataTransfer.files]);
  if (id != null) getCtx().select(id);
});

$('leave').addEventListener('click', async () => {
  if (await confirmDialog('Leave this stream?', 'You can rejoin with the same code.', { ok: 'Leave' })) conn.leave();
});

// Keyboard: arrows nudge the selected source (Shift = 10 px), Delete removes it, Esc deselects
document.addEventListener('keydown', (e) => {
  if (!state || $('screen-control').classList.contains('hidden') || $('dialog').open || $('menu')) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  const step = e.shiftKey ? 10 : 1;
  const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
  if (moves[e.key] && selectedId != null) {
    if (editor.nudge(...moves[e.key])) e.preventDefault();
  } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId != null) {
    e.preventDefault();
    removeSelected();
  } else if (e.key === 'Escape') {
    editor.select(null);
  }
});

// ---------- join screen ----------

$('join-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = $('code').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const name = $('name').value.trim();
  if (code.length !== 6) return ($('join-error').textContent = 'The code has 6 letters and numbers.');
  if (!name) return ($('join-error').textContent = 'Add your name so the streamer knows who you are.');
  localStorage.setItem('obsremote.name', name);
  $('join-error').textContent = '';
  conn.join(code, name);
});
$('code').addEventListener('input', (e) => {
  const raw = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  e.target.value = raw.length > 3 ? raw.slice(0, 3) + ' ' + raw.slice(3) : raw;
});
$('cancel-wait').addEventListener('click', () => conn.leave());

(function init() {
  const params = new URLSearchParams(location.search);
  const code = (params.get('code') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (code) $('code').value = code.length > 3 ? code.slice(0, 3) + ' ' + code.slice(3) : code;
  $('name').value = localStorage.getItem('obsremote.name') || '';
  // let in before on this computer: go straight back (the streamer's page lets trusted people in by itself)
  const last = localStorage.getItem('obsremote.code');
  if (last && $('name').value && (!code || code === last)) {
    waiting('Getting you back in', 'Connecting…');
    return conn.join(last, $('name').value, true);
  }
  (code ? $('name') : $('code')).focus();
})();
