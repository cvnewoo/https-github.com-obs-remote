// Moderator dashboard. Talks only to the relay; the relay passes everything
// to the streamer's app, which checks the moderator's role and runs it in OBS.

import { $, ROLE_LEVEL, ROLE_LABEL, fmtCode, fmtDb, toast } from './util.js';
import { Connection } from './conn.js';
import { Editor } from './editor.js';
import { ICON, renderScenes, renderSources, renderMixer, renderMeters, renderTransitions, renderControls } from './docks.js';
import { addSourceDialog, propertiesDialog, confirmDialog, promptDialog } from './dialogs.js';

let state = null;
let role = null;
let obsConnected = true;
let selectedId = null;
let lastEditScene = null;

const can = (level) => obsConnected && ROLE_LEVEL[role] >= level;

// ---------- screens ----------

function show(screen) {
  for (const id of ['screen-join', 'screen-waiting', 'screen-control']) $(id).classList.toggle('hidden', id !== screen);
}
function banner(text) {
  $('banner').textContent = text || '';
  $('banner').classList.toggle('hidden', !text);
}

const conn = new Connection({
  onWaiting(wasIn) {
    if (wasIn) banner('Reconnected. Waiting for the streamer to let you back in…');
    else show('screen-waiting');
  },
  onApproved(r, code) {
    role = r;
    banner('');
    $('code-tag').textContent = fmtCode(code);
    $('role-tag').textContent = ROLE_LABEL[r] || r;
    history.replaceState(null, '', `?code=${code}`);
    show('screen-control');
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
      case 'state': state = msg.state; render(); break;
      case 'frame': showFrame(msg.which, msg.img); break;
      case 'meters': renderMeters(msg.m); break;
      case 'obs':
        obsConnected = msg.connected;
        banner(obsConnected ? '' : "The streamer's OBS isn't connected right now. Controls will come back when it is.");
        render();
        break;
    }
  },
  onLost(text) { show('screen-control'); banner(text); },
  onEnded(text) {
    state = null; role = null; selectedId = null;
    for (const id of ['stage-preview', 'stage-program']) {
      $(id).querySelector('img').removeAttribute('src');
      $(id).classList.remove('has-video');
    }
    banner('');
    $('join-error').textContent = text || '';
    show('screen-join');
  },
});

// ---------- rendering ----------

const editor = new Editor({
  onSelect(id) {
    selectedId = id;
    if (state) renderSources(state, selectedId, can);
    $('source-list').querySelector(`[data-item="${id}"]`)?.scrollIntoView({ block: 'nearest' });
  },
  onChange(id, patch) {
    if (state) conn.act('setItemTransform', { scene: state.editScene, itemId: id, transform: patch });
  },
  onOpen(id) { openProperties(id); },
});

function render() {
  if (!state) return;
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

  renderScenes(s, can);
  renderSources(s, selectedId, can);
  renderMixer(s, can);
  renderTransitions(s, can);
  renderControls(s, can);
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

const selectedItem = () => state?.items?.find((i) => i.id === selectedId);

function openProperties(id) {
  const it = state?.items?.find((i) => i.id === id);
  if (!it || !can(2)) return;
  if (it.kind === 'scene' || it.isGroup) return toast(`“${it.name}” is a scene. Rename it in the Scenes dock.`);
  propertiesDialog({ conn, state }, it.name);
}

async function removeSelected() {
  const it = selectedItem();
  if (!it || !can(2)) return;
  if (await confirmDialog('Remove source?', `Remove “${it.name}” from “${state.editScene}”? The source itself stays, so you can add it back.`, { ok: 'Remove', danger: true })) {
    conn.act('removeItem', { scene: state.editScene, itemId: it.id, name: it.name });
  }
}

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
  if (state.studioMode) conn.act('setPreviewScene', { scene });
  else conn.act('setScene', { scene });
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
    const scene = state.editScene;
    if (await confirmDialog('Delete scene?', `Delete “${scene}”? This can't be undone.`, { ok: 'Delete', danger: true })) conn.act('removeScene', { scene });
  } else if (act === 'scene-rename') {
    renameScene(state.editScene);
  }
});

// Sources dock
$('source-list').addEventListener('click', (e) => {
  if (!state) return;
  const eye = e.target.closest('[data-eye]');
  const lock = e.target.closest('[data-lock]');
  if (eye) {
    const it = state.items.find((i) => i.id === Number(eye.dataset.eye));
    if (it) conn.act('setItemEnabled', { scene: state.editScene, itemId: it.id, name: it.name, enabled: !it.enabled });
    return;
  }
  if (lock) {
    const it = state.items.find((i) => i.id === Number(lock.dataset.lock));
    if (it) conn.act('setItemLocked', { scene: state.editScene, itemId: it.id, locked: !it.locked });
    return;
  }
  const row = e.target.closest('[data-item]');
  if (row) editor.select(Number(row.dataset.item));
});
$('source-list').addEventListener('dblclick', (e) => {
  const row = e.target.closest('[data-item]');
  if (row && !e.target.closest('button')) openProperties(Number(row.dataset.item));
});
$('dock-sources').querySelector('.dock-tools').addEventListener('click', (e) => {
  const act = e.target.closest('button')?.dataset.act;
  if (!act || !state || !can(2)) return;
  switch (act) {
    case 'src-add': addSourceDialog({ conn, state }); break;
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
$('mixer-list').addEventListener('input', (e) => {
  const el = e.target;
  if (el.dataset.volume === undefined) return;
  const v = Number(el.value);
  el.closest('.mix-row').querySelector('.db').textContent = fmtDb(v);
  volLast = { input: el.dataset.volume, db: v <= -60 ? -100 : v };
  if (!volTimer) volTimer = setTimeout(() => { volTimer = null; conn.act('setVolume', volLast); }, 100);
});
$('mixer-list').addEventListener('change', (e) => { if (e.target.dataset.volume !== undefined) e.target.blur(); });
$('mixer-list').addEventListener('click', (e) => {
  const b = e.target.closest('[data-mute]');
  if (b && !b.disabled) conn.act('setMute', { input: b.dataset.mute, muted: b.dataset.muted !== 'true' });
});

// Scene transitions
$('transition-select').addEventListener('change', (e) => { conn.act('setTransition', { name: e.target.value }); e.target.blur(); });
$('transition-duration').addEventListener('change', (e) => { conn.act('setTransitionDuration', { ms: Number(e.target.value) }); e.target.blur(); });
$('btn-transition').addEventListener('click', () => conn.act('transition'));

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

$('leave').addEventListener('click', async () => {
  if (await confirmDialog('Leave this stream?', 'You can rejoin with the same code.', { ok: 'Leave' })) conn.leave();
});

// Keyboard: arrows nudge the selected source (Shift = 10 px), Delete removes it, Esc deselects
document.addEventListener('keydown', (e) => {
  if (!state || $('screen-control').classList.contains('hidden') || $('dialog').open) return;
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
  (code ? $('name') : $('code')).focus();
})();
