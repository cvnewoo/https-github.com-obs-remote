// OBS-wide windows (Settings, Hotkeys, Projector, transition settings) and the pop-up menu.

import { $, esc, toast } from './util.js';
import { attempt, closeDialog, openDialog, promptDialog } from './dialogs.js';
import { TRANSITIONS, autoFields, fieldHtml, listOptions, readFields, readOption, valueOf, wireFields } from './fields.js';

// ---------- pop-up menu ----------

/**
 * Shows a menu at a point. items: [label, run, { danger, disabled, checked }] or null for a line.
 */
export function openMenu(x, y, items) {
  closeMenu();
  const menu = document.createElement('div');
  menu.id = 'menu';
  menu.className = 'menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = items.map((it, i) => (it === null ? '<hr>'
    : `<button role="menuitem" data-i="${i}" class="${it[2]?.danger ? 'danger' : ''}" ${it[2]?.disabled ? 'disabled' : ''}>${it[2]?.checked ? '✓ ' : ''}${esc(it[0])}</button>`)).join('');
  document.body.append(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  menu.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    closeMenu();
    items[Number(b.dataset.i)][1]();
  });
  menu.querySelector('button:not(:disabled)')?.focus();
}
export function closeMenu() { $('menu')?.remove(); }
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#menu')) closeMenu(); }, true);
document.addEventListener('keydown', (e) => {
  const menu = $('menu');
  if (!menu) return;
  if (e.key === 'Escape') { closeMenu(); e.stopPropagation(); }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault(); e.stopPropagation();
    const all = [...menu.querySelectorAll('button:not(:disabled)')];
    const at = all.indexOf(document.activeElement);
    all[(at + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus();
  }
}, true);

// ---------- Settings ----------

const SLOT = { desktop1: 'Desktop audio', desktop2: 'Desktop audio 2', mic1: 'Mic/auxiliary audio', mic2: 'Mic/auxiliary audio 2', mic3: 'Mic/auxiliary audio 3', mic4: 'Mic/auxiliary audio 4' };
const SIZES = ['3840x2160', '2560x1440', '1920x1080', '1664x936', '1600x900', '1536x864', '1280x720', '1096x616', '960x540', '852x480', '1080x1920', '720x1280'];
const FPS = [['10/1', '10'], ['20/1', '20'], ['24000/1001', '23.976'], ['24/1', '24'], ['25/1', '25'], ['30000/1001', '29.97'], ['30/1', '30'], ['48/1', '48'], ['50/1', '50'], ['60000/1001', '59.94'], ['60/1', '60'], ['120/1', '120']];
const REC_FORMAT = [['mkv', 'Matroska (.mkv)'], ['hybrid_mp4', 'Hybrid MP4 (.mp4)'], ['hybrid_mov', 'Hybrid MOV (.mov)'], ['mp4', 'MP4 (.mp4)'], ['mov', 'QuickTime (.mov)'], ['fragmented_mp4', 'Fragmented MP4 (.mp4)'], ['fragmented_mov', 'Fragmented MOV (.mov)'], ['flv', 'Flash Video (.flv)'], ['mpegts', 'MPEG-TS (.ts)']];
const REC_QUALITY = [['Stream', 'Same as stream'], ['Small', 'High quality, medium file size'], ['HQ', 'Indistinguishable quality, large file size'], ['Lossless', 'Lossless, tremendously large file size']];

const opts = (pairs, value) => {
  const all = value == null || pairs.some(([v]) => v === value) ? pairs : [[value, value], ...pairs];
  return all.map(([v, l]) => `<option value="${esc(v)}" ${v === value ? 'selected' : ''}>${esc(l)}</option>`).join('');
};

export async function settingsDialog(ctx, tab = 'General') {
  const { conn, state } = ctx;
  let s;
  try { s = await conn.call('getObsSettings'); } catch (e) { return toast(e.message, true); }
  const busy = state.streaming || state.recording || state.virtualCam || state.replayBuffer;
  const tabs = {
    General: `
      ${s.profiles ? `<label class="field"><span>Profile (stream and recording settings)</span><div class="file-row"><select id="set-profile">${opts(s.profiles.all.map((p) => [p, p]), s.profiles.current)}</select><button type="button" id="set-profile-new">New…</button></div></label>` : ''}
      ${s.collections ? `<label class="field"><span>Scene collection (all scenes and sources)</span><div class="file-row"><select id="set-collection">${opts(s.collections.all.map((p) => [p, p]), s.collections.current)}</select><button type="button" id="set-collection-new">New…</button></div></label>` : ''}
      <p class="hint">Switching either one changes what viewers see, so avoid it while live.</p>`,
    Output: `
      ${s.outputMode === 'Advanced' ? "<p class=\"hint\">This OBS uses Advanced output mode, so its bitrate, encoder and recording format can only be changed on the streamer's PC.</p>" : `
      <label class="field"><span>Video bitrate (Kbps)</span><input type="number" id="set-vb" min="200" max="100000" value="${esc(s.output.videoBitrate ?? '')}"></label>
      <label class="field"><span>Audio bitrate (Kbps)</span><select id="set-ab">${opts(['64', '96', '128', '160', '192', '224', '256', '320'].map((v) => [v, v]), s.output.audioBitrate)}</select></label>
      <label class="field"><span>Recording quality</span><select id="set-rq">${opts(REC_QUALITY, s.output.recQuality)}</select></label>
      <label class="field"><span>Recording format</span><select id="set-rf">${opts(REC_FORMAT, s.output.recFormat)}</select></label>`}
      <label class="field"><span>Recording folder on the streamer's PC</span><input type="text" id="set-dir" value="${esc(s.recordDirectory ?? '')}"></label>
      <p class="hint">These take effect the next time a stream or recording starts.</p>`,
    Audio: `${s.audio.map((a) => `<label class="field"><span>${SLOT[a.slot]} (${esc(a.name)})</span><select data-slot="${esc(a.name)}">${listOptions(a.devices, a.device)}</select></label>`).join('')
      || '<p class="hint">No global audio devices are turned on in this OBS.</p>'}
      <p class="hint">To add another microphone or desktop sound, use + in Sources and pick Audio Input Capture or Audio Output Capture.</p>`,
    Video: s.video ? `
      ${busy ? '<p class="hint warn">OBS only allows changing these when nothing is streaming or recording and the virtual camera is off.</p>' : ''}
      <datalist id="sizes">${SIZES.map((v) => `<option value="${v}">`).join('')}</datalist>
      <label class="field"><span>Base (canvas) resolution</span><input type="text" id="set-base" list="sizes" value="${s.video.baseWidth}x${s.video.baseHeight}"></label>
      <label class="field"><span>Output (scaled) resolution</span><input type="text" id="set-out" list="sizes" value="${s.video.outputWidth}x${s.video.outputHeight}"></label>
      <label class="field"><span>Frames per second</span><select id="set-fps">${opts(FPS, `${s.video.fpsNumerator}/${s.video.fpsDenominator}`)}</select></label>
      <button type="button" class="primary" id="set-video" ${busy ? 'disabled' : ''}>Apply</button>` : '<p class="hint">Not available.</p>',
  };
  const dlg = openDialog(`
    <div class="dlg">
      <h3>Settings</h3>
      <div class="tabs" role="tablist">${Object.keys(tabs).map((t) => `<button class="tab" role="tab" data-tab="${t}">${t}</button>`).join('')}</div>
      ${Object.entries(tabs).map(([t, html]) => `<div data-page="${t}">${html}</div>`).join('')}
      <p class="hint">The stream key and service aren't here on purpose: only the streamer can change where their stream goes.</p>
      <div class="dlg-actions"><button type="button" data-close>Close</button></div>
    </div>`, { wide: true });
  const q = (id) => dlg.querySelector(id);
  const showTab = (t) => {
    dlg.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
    dlg.querySelectorAll('[data-page]').forEach((p) => p.classList.toggle('hidden', p.dataset.page !== t));
  };
  dlg.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
  showTab(tab);

  const on = (id, fn) => q(id)?.addEventListener('change', (e) => fn(e.target.value, e.target));
  on('#set-profile', (name) => attempt(conn.call('setProfile', { name }), 'Profile switched'));
  on('#set-collection', async (name, el) => {
    if (state.streaming && !confirm('You are live. Viewers will see every scene change. Switch anyway?')) { el.value = s.collections.current; return; }
    attempt(conn.call('setCollection', { name }, 60000), 'Scene collection switched');
  });
  q('#set-profile-new')?.addEventListener('click', async () => {
    const name = await promptDialog('New profile', 'Profile name', '', { ok: 'Create' });
    if (name) attempt(conn.call('createProfile', { name }), 'Profile created');
  });
  q('#set-collection-new')?.addEventListener('click', async () => {
    const name = await promptDialog('New scene collection', 'Name. OBS switches to it, and it starts empty', '', { ok: 'Create' });
    if (name) attempt(conn.call('createCollection', { name }, 60000), 'Scene collection created');
  });
  for (const [id, key] of [['#set-vb', 'videoBitrate'], ['#set-ab', 'audioBitrate'], ['#set-rq', 'recQuality'], ['#set-rf', 'recFormat']]) {
    on(id, (value) => { if (value) attempt(conn.call('setOutputParam', { key, value }), 'Saved'); });
  }
  on('#set-dir', (path) => { if (path.trim()) attempt(conn.call('setRecordDirectory', { path: path.trim() }), 'Saved'); });
  dlg.querySelectorAll('[data-slot]').forEach((sel) => sel.addEventListener('change', () => {
    const v = readOption(sel);
    if (v !== undefined) attempt(conn.call('setInputSettings', { input: sel.dataset.slot, settings: { device_id: v } }), 'Device changed');
  }));
  q('#set-video')?.addEventListener('click', () => {
    const size = (v) => /^\s*(\d+)\s*[x×]\s*(\d+)\s*$/i.exec(v)?.slice(1).map(Number);
    const base = size(q('#set-base').value), out = size(q('#set-out').value);
    if (!base || !out) return toast('Write resolutions like 1920x1080.', true);
    const [fpsNumerator, fpsDenominator] = q('#set-fps').value.split('/').map(Number);
    attempt(conn.call('setVideo', { baseWidth: base[0], baseHeight: base[1], outputWidth: out[0], outputHeight: out[1], fpsNumerator, fpsDenominator }), 'Video settings applied');
  });
}

// ---------- Hotkeys ----------

// OBS names its hotkeys like "OBSBasic.StartStreaming"
const hotkeyLabel = (n) => n.replace(/^(OBSBasic|libobs|ObsBrowser)\./, '').replace(/[._-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');

export async function hotkeysDialog({ conn }) {
  let keys;
  try { keys = [...new Set(await conn.call('getHotkeys'))]; } catch (e) { return toast(e.message, true); }
  const dlg = openDialog(`
    <div class="dlg">
      <h3>Hotkey actions</h3>
      <p class="hint">Runs an action in OBS as if its hotkey was pressed, even if no key is set for it. Plug-ins add theirs here too.</p>
      <input type="text" id="hk-find" placeholder="Search" aria-label="Search hotkeys">
      <ul class="filter-list tall" id="hk-list">${keys.map((k) => `<li class="row" data-key-name="${esc(k)}"><span class="label" title="${esc(k)}">${esc(hotkeyLabel(k))}</span><button type="button">Run</button></li>`).join('')}</ul>
      <div class="dlg-actions"><button type="button" data-close>Close</button></div>
    </div>`, { wide: true });
  dlg.querySelector('#hk-find').addEventListener('input', (e) => {
    const want = e.target.value.toLowerCase();
    for (const li of dlg.querySelectorAll('#hk-list li')) li.classList.toggle('hidden', !li.textContent.toLowerCase().includes(want));
  });
  dlg.querySelector('#hk-list').addEventListener('click', (e) => {
    if (e.target.tagName === 'BUTTON') attempt(conn.call('triggerHotkey', { name: e.target.closest('li').dataset.keyName }), 'Done');
  });
}

// ---------- Projector ----------

/** source: a scene or source name, or '' for the program output */
export async function projectorDialog({ conn }, source = '') {
  let monitors;
  try { monitors = await conn.call('getMonitors'); } catch (e) { return toast(e.message, true); }
  const dlg = openDialog(`
    <div class="dlg">
      <h3>Open a projector</h3>
      <p>Shows ${source ? `“${esc(source)}”` : 'the live output'} on the streamer's own screen.</p>
      <label class="field"><span>Where</span><select id="prj">${[['-1', 'In a window'], ...monitors.map((m) => [String(m.index), `Full screen on ${m.name}`])].map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</select></label>
      <div class="dlg-actions"><button type="button" data-close>Cancel</button><button type="button" class="primary" id="prj-open">Open</button></div>
    </div>`);
  dlg.querySelector('#prj-open').addEventListener('click', async () => {
    if (await attempt(conn.call('openProjector', { source, monitor: Number(dlg.querySelector('#prj').value) }), 'Opened')) closeDialog();
  });
}

// ---------- transitions ----------

export async function transitionDialog({ conn }) {
  let t;
  try { t = await conn.call('getTransitionSettings'); } catch (e) { return toast(e.message, true); }
  const known = TRANSITIONS[t.kind] || [];
  const extra = autoFields(known, t.settings, {});
  if (!known.length && !extra.length) return toast(`“${t.name}” has no settings.`);
  const html = (fs) => fs.map((f) => fieldHtml(f, valueOf(t.settings, {}, f.key))).join('');
  const dlg = openDialog(`
    <form class="dlg">
      <h3>Settings for “${esc(t.name)}”</h3>
      <div id="tr-fields">${html(known)}${extra.length ? `<details class="advanced"><summary>More settings</summary>${html(extra)}</details>` : ''}</div>
      <div class="dlg-actions"><button type="button" data-close>Cancel</button><button type="submit" class="primary">Save</button></div>
    </form>`, { wide: true });
  const box = dlg.querySelector('#tr-fields');
  wireFields(box, conn);
  dlg.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const settings = readFields(box, t.settings, {});
    if (!Object.keys(settings).length || await attempt(conn.call('setTransitionSettings', { settings }), 'Saved')) closeDialog();
  });
}

/** A scene can always come in with its own transition, whatever is picked in the dock. */
export async function sceneTransitionDialog({ conn, state }, scene) {
  let o;
  try { o = await conn.call('getSceneTransition', { scene }); } catch (e) { return toast(e.message, true); }
  const dlg = openDialog(`
    <form class="dlg">
      <h3>Transition for “${esc(scene)}”</h3>
      <p class="hint">Used every time this scene goes live, instead of the one in the Scene Transitions dock.</p>
      <label class="field"><span>Transition</span><select name="name"><option value="">Same as the dock</option>${opts(state.transitions.map((t) => [t.name, t.name]), o.transitionName)}</select></label>
      <label class="field"><span>Duration (ms)</span><input type="number" name="ms" min="50" max="20000" value="${esc(o.transitionDuration ?? 300)}"></label>
      <div class="dlg-actions"><button type="button" data-close>Cancel</button><button type="submit" class="primary">Save</button></div>
    </form>`);
  dlg.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const { name, ms } = Object.fromEntries(new FormData(e.target));
    if (await attempt(conn.call('setSceneTransition', { scene, name, ms: Number(ms) }), 'Saved')) closeDialog();
  });
}

// ---------- screenshot ----------

export async function saveScreenshot({ conn }, source) {
  try {
    const a = document.createElement('a');
    a.href = await conn.call('screenshot', { source });
    a.download = `${source.replace(/[^\w -]+/g, '') || 'OBS'} ${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.jpg`;
    a.click();
    toast('Screenshot saved to your downloads');
  } catch (e) { toast(e.message, true); }
}
