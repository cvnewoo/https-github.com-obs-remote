// Pop-up windows about sources: simple prompts, Add Source, Properties, Filters,
// Edit Transform and Advanced Audio. OBS-wide ones (settings, hotkeys…) are in tools.js.

import { $, esc, fmtDb, kindLabel, toast, uniqueName } from './util.js';
import { FIELDS, FILTERS, DEVICE_KEY, autoFields, fieldHtml, listCandidates, listOptions, readFields, readOption, valueOf, wireFields } from './fields.js';
import { addFilesToScene, pickFiles } from './files.js';

// ---------- generic ----------

export function openDialog(html, { wide = false, huge = false } = {}) {
  let dlg = $('dialog');
  if (dlg.open) dlg.close();
  // a fresh element each time, so listeners from the last dialog are gone
  const fresh = dlg.cloneNode(false);
  dlg.replaceWith(fresh);
  dlg = fresh;
  dlg.className = huge ? 'huge' : wide ? 'wide' : '';
  dlg.returnValue = ''; // so closing with Escape counts as Cancel
  dlg.innerHTML = html;
  dlg.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeDialog));
  dlg.showModal();
  return dlg;
}

export function closeDialog() {
  const dlg = $('dialog');
  if (dlg.open) dlg.close();
}

/** Runs an action and says what went wrong, if anything. Resolves true if it worked. */
export async function attempt(promise, okText) {
  try {
    await promise;
    if (okText) toast(okText);
    return true;
  } catch (err) {
    toast(err.message, true);
    return false;
  }
}

export function confirmDialog(title, text, { ok = 'OK', danger = false } = {}) {
  return new Promise((resolve) => {
    const dlg = openDialog(`
      <form method="dialog" class="dlg">
        <h3>${esc(title)}</h3>
        <p>${esc(text)}</p>
        <div class="dlg-actions">
          <button value="cancel" type="submit">Cancel</button>
          <button value="ok" type="submit" class="${danger ? 'danger-fill' : 'primary'}">${esc(ok)}</button>
        </div>
      </form>`);
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
  });
}

export function promptDialog(title, label, value = '', { ok = 'OK' } = {}) {
  return new Promise((resolve) => {
    const dlg = openDialog(`
      <form method="dialog" class="dlg">
        <h3>${esc(title)}</h3>
        <label class="field"><span>${esc(label)}</span><input name="v" value="${esc(value)}" maxlength="200" required></label>
        <div class="dlg-actions">
          <button value="cancel" type="submit" formnovalidate>Cancel</button>
          <button value="ok" type="submit" class="primary">${esc(ok)}</button>
        </div>
      </form>`);
    const input = dlg.querySelector('input');
    input.select();
    // Enter presses a form's first button, which would be Cancel
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && input.value.trim()) { e.preventDefault(); dlg.close('ok'); }
    });
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok' ? input.value.trim() || null : null), { once: true });
  });
}

// ---------- Add Source ----------

// The source types offered first in Add Source, in OBS's order.
const COMMON_KINDS = [
  'browser_source', 'color_source_v3', 'monitor_capture', 'game_capture', 'image_source', 'slideshow_v2', 'slideshow', 'ffmpeg_source',
  'text_gdiplus_v3', 'text_ft2_source_v2', 'dshow_input', 'av_capture_input_v2', 'v4l2_input', 'window_capture',
  'wasapi_input_capture', 'wasapi_output_capture', 'wasapi_process_output_capture',
  'coreaudio_input_capture', 'coreaudio_output_capture', 'pulse_input_capture', 'pulse_output_capture',
];
const FILE_KINDS = { image_source: 'image/*', ffmpeg_source: 'video/*,audio/*,.mkv,.flv,.ts' };

/** ctx: { conn, state, select(itemId) } */
export async function addSourceDialog(ctx) {
  const { conn, state } = ctx;
  const scene = state.editScene;
  const taken = new Set([...state.inputs.map((i) => i.name), ...state.scenes]);
  let kinds = [];
  try { kinds = await conn.call('getInputKinds'); } catch (e) { toast(e.message, true); return; }
  const common = COMMON_KINDS.filter((k) => kinds.includes(k));
  const other = kinds.filter((k) => !common.includes(k)).sort();
  const existing = [
    ...state.inputs.map((i) => ({ name: i.name, kind: i.kind })),
    ...state.scenes.filter((s) => s !== scene).map((s) => ({ name: s, kind: 'scene' })),
  ];

  const dlg = openDialog(`
    <div class="dlg">
      <h3>Add a source to “${esc(scene)}”</h3>
      <div class="tabs" role="tablist">
        <button class="tab active" data-tab="new" role="tab">Create new</button>
        <button class="tab" data-tab="existing" role="tab" ${existing.length ? '' : 'disabled'}>Add existing</button>
      </div>
      <form id="add-new" class="tab-body">
        <label class="field"><span>Type</span><select id="add-kind">
          ${common.map((k) => `<option value="${k}">${esc(kindLabel(k))}</option>`).join('')}
          ${other.length ? `<optgroup label="Other types">${other.map((k) => `<option value="${k}">${esc(kindLabel(k))}</option>`).join('')}</optgroup>` : ''}
        </select></label>
        <div id="add-file" class="file-drop hidden">
          <button type="button" class="primary" id="add-pick">Choose from my files…</button>
          <p class="hint">It's sent from this computer to the streamer's OBS. Up to 200 MB. You can also drop files straight onto the picture.</p>
        </div>
        <label class="field"><span>Name</span><input id="add-name" maxlength="120" required></label>
        <div id="add-fields"></div>
        <p class="hint" id="add-hint"></p>
        <div class="dlg-actions">
          <button type="button" data-close>Cancel</button>
          <button type="submit" class="primary" id="add-create">Create</button>
        </div>
      </form>
      <form id="add-existing" class="tab-body hidden">
        <label class="field"><span>Source</span><select id="add-source" size="8">
          ${existing.map((s, i) => `<option value="${esc(s.name)}" ${i === 0 ? 'selected' : ''}>${esc(s.name)} — ${esc(kindLabel(s.kind))}</option>`).join('')}
        </select></label>
        <p class="hint">Adds the same source again, so changes to its settings show everywhere it's used.</p>
        <div class="dlg-actions">
          <button type="button" data-close>Cancel</button>
          <button type="submit" class="primary">Add</button>
        </div>
      </form>
    </div>`, { wide: true });

  const kindSel = dlg.querySelector('#add-kind');
  const nameIn = dlg.querySelector('#add-name');
  const fieldsBox = dlg.querySelector('#add-fields');
  let defaults = {};
  let nameTouched = false;
  nameIn.addEventListener('input', () => { nameTouched = true; });
  wireFields(fieldsBox, conn);

  async function showKind() {
    const kind = kindSel.value;
    if (!nameTouched) nameIn.value = uniqueName(kindLabel(kind), taken);
    const isFile = kind in FILE_KINDS;
    dlg.querySelector('#add-file').classList.toggle('hidden', !isFile);
    // pictures and videos are made by picking the file, so there's nothing else to fill in
    nameIn.closest('.field').classList.toggle('hidden', isFile);
    dlg.querySelector('#add-create').textContent = isFile ? 'Create empty' : 'Create';
    dlg.querySelector('#add-create').classList.toggle('primary', !isFile);
    fieldsBox.innerHTML = '';
    defaults = await conn.call('getKindDefaults', { kind }).catch(() => ({}));
    if (kindSel.value !== kind) return;
    const all = FIELDS[kind] || autoFields([], {}, defaults);
    const fields = isFile ? [] : all.filter((f) => f.type !== 'list').slice(0, 8);
    fieldsBox.innerHTML = fields.map((f) => fieldHtml(f, valueOf({}, defaults, f.key))).join('');
    dlg.querySelector('#add-hint').textContent = all.some((f) => f.type === 'list')
      ? "After it's created, its Properties open so you can pick the device or window."
      : all.length > 8 ? 'More settings are in Properties after creating it.' : '';
  }
  kindSel.addEventListener('change', showKind);
  showKind();

  dlg.querySelector('#add-pick').addEventListener('click', async () => {
    const files = await pickFiles(FILE_KINDS[kindSel.value], true);
    if (!files.length) return;
    closeDialog();
    const id = await addFilesToScene(ctx, files);
    if (id != null) ctx.select(id);
  });

  dlg.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
    dlg.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    dlg.querySelector('#add-new').classList.toggle('hidden', tab.dataset.tab !== 'new');
    dlg.querySelector('#add-existing').classList.toggle('hidden', tab.dataset.tab !== 'existing');
  }));

  dlg.querySelector('#add-new').addEventListener('submit', async (e) => {
    e.preventDefault();
    const kind = kindSel.value;
    const name = nameIn.value.trim();
    if (taken.has(name)) return toast('A source or scene already has that name.', true);
    const settings = readFields(fieldsBox, {}, defaults);
    try {
      const made = await conn.call('createInput', { scene, name, kind, settings });
      closeDialog();
      toast(`Added “${name}”`);
      if (made?.sceneItemId != null) ctx.select(made.sceneItemId);
      if ((FIELDS[kind] || []).some((f) => f.type === 'list')) setTimeout(() => propertiesDialog(ctx, name), 300);
    } catch (err) { toast(err.message, true); }
  });

  dlg.querySelector('#add-existing').addEventListener('submit', async (e) => {
    e.preventDefault();
    const source = dlg.querySelector('#add-source').value;
    if (source && await attempt(conn.call('addExisting', { scene, source }), `Added “${source}”`)) closeDialog();
  });
}

// ---------- Properties ----------

export async function propertiesDialog(ctx, inputName) {
  const { conn } = ctx;
  let info, lists;
  try {
    info = await conn.call('getInputSettings', { input: inputName });
    lists = await conn.call('getLists', { input: inputName, properties: listCandidates(FIELDS[info.kind] || [], info.settings, info.defaults) });
  } catch (e) { return toast(e.message, true); }

  const { kind, settings, defaults } = info;
  const known = (FIELDS[kind] || []).filter((f) => f.type !== 'list' || lists[f.key]);
  const extra = autoFields(FIELDS[kind] || [], settings, defaults, lists);
  const html = (fields) => fields.map((f) => fieldHtml(f, valueOf(settings, defaults, f.key), lists[f.key])).join('');
  const raw = JSON.stringify(settings, null, 2);
  const isCamera = kind === 'dshow_input';
  const camOn = settings.active !== false;

  const dlg = openDialog(`
    <div class="dlg">
      <h3>Properties for “${esc(inputName)}”</h3>
      <p class="muted small">${esc(kindLabel(kind))}</p>
      <form id="props-form">
        <div id="props-fields">
          ${isCamera ? `<button type="button" id="props-camera">${camOn ? 'Deactivate camera' : 'Activate camera'}</button>` : ''}
          ${html(known) || (extra.length ? '' : '<p class="hint">This source has no settings.</p>')}
          ${extra.length ? `<details class="advanced" ${known.length ? '' : 'open'}><summary>More settings</summary>${html(extra)}</details>` : ''}
        </div>
        ${raw.length < 50000 ? `<details class="advanced">
          <summary>All settings as JSON</summary>
          <textarea id="props-raw" rows="10" spellcheck="false">${esc(raw)}</textarea>
          <p class="hint">Only settings that differ from the defaults are listed. Saving this replaces them all.</p>
          <button type="button" id="props-raw-save">Save JSON</button>
        </details>` : ''}
        <div class="dlg-actions spread">
          <div class="left">
            <button type="button" id="props-filters">Filters</button>
            <button type="button" id="props-rename">Rename</button>
            ${kind === 'browser_source' ? '<button type="button" id="props-refresh">Refresh</button>' : ''}
            <button type="button" class="danger" id="props-delete">Delete</button>
          </div>
          <div>
            <button type="button" data-close>Close</button>
            <button type="submit" class="primary">Save</button>
          </div>
        </div>
      </form>
    </div>`, { wide: true });

  const box = dlg.querySelector('#props-fields');
  wireFields(box, conn);

  dlg.querySelector('#props-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const changed = readFields(box, settings, defaults);
    if (!Object.keys(changed).length) return closeDialog();
    if (await attempt(conn.call('setInputSettings', { input: inputName, settings: changed }), 'Saved')) closeDialog();
  });

  dlg.querySelector('#props-camera')?.addEventListener('click', async () => {
    if (await attempt(conn.call('setCameraActive', { input: inputName, active: !camOn }), camOn ? 'Camera off' : 'Camera on')) closeDialog();
  });

  dlg.querySelector('#props-raw-save')?.addEventListener('click', async () => {
    let parsed;
    try { parsed = JSON.parse(dlg.querySelector('#props-raw').value); } catch { return toast("That isn't valid JSON.", true); }
    if (await attempt(conn.call('setInputSettings', { input: inputName, settings: parsed, replace: true }), 'Saved')) closeDialog();
  });

  dlg.querySelector('#props-filters').addEventListener('click', () => filtersDialog(ctx, inputName));
  dlg.querySelector('#props-refresh')?.addEventListener('click', () => attempt(conn.call('refreshBrowser', { input: inputName }), 'Refreshed'));
  dlg.querySelector('#props-rename').addEventListener('click', () => renameSource(ctx, inputName));
  dlg.querySelector('#props-delete').addEventListener('click', async () => {
    const ok = await confirmDialog('Delete source?', `“${inputName}” will be removed from every scene that uses it. This can't be undone.`, { ok: 'Delete', danger: true });
    if (ok) attempt(conn.call('deleteInput', { input: inputName }), 'Deleted');
  });
}

export async function renameSource({ conn }, inputName) {
  const name = await promptDialog('Rename source', 'New name', inputName, { ok: 'Rename' });
  if (name && name !== inputName) attempt(conn.call('renameInput', { input: inputName, name }), 'Renamed');
}

// ---------- Filters ----------

const AUDIO_ONLY = /^(wasapi|coreaudio|pulse|alsa|jack)_|sck_audio_capture/;
const versionOf = (k) => Number(/_v(\d+)$/.exec(k)?.[1] || 1);
const filterLabel = (k) => FILTERS[k]?.label || kindLabel(k).replace(/_v\d+$/, '').replace(/_filter$/, '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** The filter types that make sense for a source, newest version of each, as [kind, label]. */
function filterChoices(kinds, isScene, hasAudio, audioOnly) {
  const newest = new Map();
  for (const k of kinds) {
    const base = k.replace(/_v\d+$/, '');
    if (!newest.has(base) || versionOf(k) > versionOf(newest.get(base))) newest.set(base, k);
  }
  return [...newest.values()]
    .filter((k) => { const f = FILTERS[k]; return !f || (f.audio ? hasAudio && !isScene : !audioOnly); })
    .map((k) => [k, filterLabel(k)])
    .sort((a, b) => a[1].localeCompare(b[1]));
}

export async function filtersDialog(ctx, source) {
  const { conn } = ctx;
  const state = ctx.state;
  const isScene = state.scenes.includes(source);
  const kind = state.inputs.find((i) => i.name === source)?.kind || '';
  let filters, kinds;
  try {
    [filters, kinds] = await Promise.all([conn.call('getFilters', { source }), conn.call('getFilterKinds')]);
  } catch (e) { return toast(e.message, true); }
  const choices = filterChoices(kinds, isScene, state.audio.some((a) => a.name === source), AUDIO_ONLY.test(kind));
  let selected = filters[0]?.name ?? null;

  const dlg = openDialog(`
    <div class="dlg">
      <h3>Filters for “${esc(source)}”</h3>
      <p class="muted small">Changes show in OBS straight away.</p>
      <div class="filters-grid">
        <div>
          <ul class="filter-list" id="flt-list"></ul>
          <select id="flt-add" aria-label="Add a filter"><option value="">+ Add a filter…</option>${choices.map(([k, l]) => `<option value="${esc(k)}">${esc(l)}</option>`).join('')}</select>
        </div>
        <div id="flt-edit"></div>
      </div>
      <div class="dlg-actions"><button type="button" class="primary" data-close>Done</button></div>
    </div>`, { huge: true });
  const listEl = dlg.querySelector('#flt-list');
  const edit = dlg.querySelector('#flt-edit');
  wireFields(edit, conn);
  const current = () => filters.find((f) => f.name === selected);

  function drawList() {
    listEl.innerHTML = filters.map((f) => `<li class="row${f.name === selected ? ' selected' : ''}" data-name="${esc(f.name)}" tabindex="0">
      <input type="checkbox" data-enable="${esc(f.name)}" ${f.enabled ? 'checked' : ''} aria-label="Turn on ${esc(f.name)}"><span class="label">${esc(f.name)}</span></li>`).join('') || '<li class="empty">No filters yet</li>';
  }
  function drawEdit() {
    const f = current();
    if (!f) { edit.innerHTML = '<p class="hint">Add a filter to change how this looks or sounds: green screen, colour, crop, noise suppression and more.</p>'; return; }
    const known = FILTERS[f.kind]?.fields || [];
    const extra = autoFields(known, f.settings, f.defaults);
    const html = (fs) => fs.map((x) => fieldHtml(x, valueOf(f.settings, f.defaults, x.key))).join('');
    edit.innerHTML = `
      <p class="small muted">${esc(filterLabel(f.kind))}</p>
      ${html(known) || (extra.length ? '' : '<p class="hint">This filter has no settings.</p>')}
      ${extra.length ? `<details class="advanced" ${known.length ? '' : 'open'}><summary>More settings</summary>${html(extra)}</details>` : ''}
      <div class="dlg-actions left-align">
        <button type="button" data-do="up">Move up</button><button type="button" data-do="down">Move down</button>
        <button type="button" data-do="rename">Rename</button><button type="button" class="danger" data-do="remove">Remove</button>
      </div>`;
  }
  async function reload(select = selected) {
    filters = await conn.call('getFilters', { source }).catch(() => filters);
    selected = filters.some((f) => f.name === select) ? select : filters[0]?.name ?? null;
    drawList(); drawEdit();
  }
  drawList(); drawEdit();

  listEl.addEventListener('click', (e) => {
    if (e.target.dataset.enable !== undefined) return;
    const row = e.target.closest('[data-name]');
    if (row) { selected = row.dataset.name; drawList(); drawEdit(); }
  });
  listEl.addEventListener('change', (e) => {
    const name = e.target.dataset.enable;
    const f = filters.find((x) => x.name === name);
    if (!f) return;
    f.enabled = e.target.checked;
    attempt(conn.call('setFilterEnabled', { source, filter: name, enabled: f.enabled }));
  });
  dlg.querySelector('#flt-add').addEventListener('change', async (e) => {
    const k = e.target.value;
    e.target.value = '';
    if (!k) return;
    const name = uniqueName(filterLabel(k), new Set(filters.map((f) => f.name)));
    if (await attempt(conn.call('createFilter', { source, filter: name, kind: k }))) reload(name);
  });

  // send changes while dragging a slider, at most ~10 times a second
  let timer = null;
  const push = () => {
    timer = null;
    const f = current();
    if (!f) return;
    const changed = readFields(edit, f.settings, f.defaults);
    if (!Object.keys(changed).length) return;
    f.settings = { ...f.settings, ...changed };
    attempt(conn.call('setFilterSettings', { source, filter: f.name, settings: changed }));
  };
  const queue = () => { if (!timer) timer = setTimeout(push, 100); };
  edit.addEventListener('input', queue);
  edit.addEventListener('change', queue);

  edit.addEventListener('click', async (e) => {
    const what = e.target.dataset.do;
    const f = current();
    if (!what || !f) return;
    const at = filters.indexOf(f);
    if (what === 'remove') { if (await attempt(conn.call('removeFilter', { source, filter: f.name }))) reload(null); }
    else if (what === 'rename') {
      // a plain prompt, because a second dialog would close this one
      const name = prompt('New name for this filter', f.name)?.trim();
      if (name && name !== f.name && await attempt(conn.call('renameFilter', { source, filter: f.name, name }))) reload(name);
    } else {
      const index = at + (what === 'up' ? -1 : 1);
      if (index >= 0 && index < filters.length && await attempt(conn.call('setFilterIndex', { source, filter: f.name, index }))) reload();
    }
  });
}

// ---------- Edit Transform ----------

const ALIGN = [[5, 'Top left'], [4, 'Top centre'], [6, 'Top right'], [1, 'Centre left'], [0, 'Centre'], [2, 'Centre right'], [9, 'Bottom left'], [8, 'Bottom centre'], [10, 'Bottom right']];
const BOUNDS = [['NONE', 'No bounds'], ['STRETCH', 'Stretch to bounds'], ['SCALE_INNER', 'Scale to inner bounds'], ['SCALE_OUTER', 'Scale to outer bounds'], ['SCALE_TO_WIDTH', 'Scale to width'], ['SCALE_TO_HEIGHT', 'Scale to height'], ['MAX_ONLY', 'Maximum size only']];

export function transformDialog({ conn }, scene, item) {
  const t = item.transform;
  const n = (key, label, value = t[key]) => `<label class="field"><span>${label}</span><input type="number" step="any" name="${key}" value="${esc(Math.round((value ?? 0) * 1000) / 1000)}"></label>`;
  const opts = (pairs, value) => pairs.map(([v, l]) => `<option value="${v}" ${v === value ? 'selected' : ''}>${l}</option>`).join('');
  const dlg = openDialog(`
    <form class="dlg">
      <h3>Transform for “${esc(item.name)}”</h3>
      <div class="grid2">
        ${n('positionX', 'Position X')}${n('positionY', 'Position Y')}
        ${n('w', 'Width', t.sourceWidth * t.scaleX)}${n('h', 'Height', t.sourceHeight * t.scaleY)}
        ${n('rotation', 'Rotation (°)')}
        <label class="field"><span>Position alignment</span><select name="alignment">${opts(ALIGN, t.alignment)}</select></label>
        <label class="field"><span>Bounding box</span><select name="boundsType">${opts(BOUNDS.map(([v, l]) => [`OBS_BOUNDS_${v}`, l]), t.boundsType)}</select></label>
        <label class="field"><span>Alignment in box</span><select name="boundsAlignment">${opts(ALIGN, t.boundsAlignment)}</select></label>
        ${n('boundsWidth', 'Box width')}${n('boundsHeight', 'Box height')}
        ${n('cropLeft', 'Crop left')}${n('cropRight', 'Crop right')}${n('cropTop', 'Crop top')}${n('cropBottom', 'Crop bottom')}
      </div>
      <p class="hint">Width and height are before cropping. Minus values flip the source.</p>
      <div class="dlg-actions"><button type="button" data-close>Cancel</button><button type="submit" class="primary">Save</button></div>
    </form>`, { wide: true });
  dlg.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(e.target));
    const transform = { boundsType: v.boundsType };
    for (const k of ['positionX', 'positionY', 'rotation', 'alignment', 'boundsAlignment', 'cropLeft', 'cropRight', 'cropTop', 'cropBottom']) transform[k] = Number(v[k]) || 0;
    if (v.boundsType !== 'OBS_BOUNDS_NONE') Object.assign(transform, { boundsWidth: Number(v.boundsWidth) || 1, boundsHeight: Number(v.boundsHeight) || 1 });
    if (t.sourceWidth && Number(v.w)) transform.scaleX = Number(v.w) / t.sourceWidth;
    if (t.sourceHeight && Number(v.h)) transform.scaleY = Number(v.h) / t.sourceHeight;
    if (await attempt(conn.call('setItemTransform', { scene, itemId: item.id, transform }), 'Saved')) closeDialog();
  });
}

// ---------- Advanced audio ----------

const MONITOR = [['OBS_MONITORING_TYPE_NONE', 'Monitor off'], ['OBS_MONITORING_TYPE_MONITOR_ONLY', 'Monitor only (mute output)'], ['OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT', 'Monitor and output']];

export async function audioDialog(ctx, input) {
  const { conn, state } = ctx;
  const entry = state.audio.find((a) => a.name === input);
  const kind = state.inputs.find((i) => i.name === input)?.kind;
  const key = DEVICE_KEY[kind];
  let a, info, lists = {};
  try {
    [a, info, lists] = await Promise.all([
      conn.call('getAudio', { input }),
      key ? conn.call('getInputSettings', { input }) : null,
      key ? conn.call('getLists', { input, properties: [key] }) : {},
    ]);
  } catch (e) { return toast(e.message, true); }
  const device = key && lists[key] ? valueOf(info.settings, info.defaults, key) : null;

  const dlg = openDialog(`
    <div class="dlg">
      <h3>Audio settings for “${esc(input)}”</h3>
      ${key && lists[key] ? `<label class="field"><span>${kind === 'wasapi_process_output_capture' ? 'Application' : 'Audio device'}</span><select id="aud-device">${listOptions(lists[key], device)}</select></label>` : ''}
      <label class="field range"><span>Volume (dB)</span><input type="range" id="aud-vol" min="-60" max="26" step="0.1" value="${Math.max(-60, entry?.volumeDb ?? 0)}"><output>${fmtDb(entry?.volumeDb ?? 0)}</output></label>
      <label class="field range"><span>Balance (left – right)</span><input type="range" id="aud-bal" min="0" max="1" step="0.01" value="${a.balance}"><output>${balanceText(a.balance)}</output></label>
      <label class="field"><span>Sync offset (ms). Use it to line the sound up with the picture</span><input type="number" id="aud-sync" min="-950" max="20000" value="${a.syncOffset}"></label>
      <label class="field"><span>Audio monitoring (what the streamer hears)</span><select id="aud-mon">${MONITOR.map(([v, l]) => `<option value="${v}" ${v === a.monitorType ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <div class="field"><span>Tracks</span><div class="tracks">${[1, 2, 3, 4, 5, 6].map((n) => `<label class="check"><input type="checkbox" data-track="${n}" ${a.tracks[n] ? 'checked' : ''}><span>${n}</span></label>`).join('')}</div></div>
      <p class="hint">Changes happen in OBS straight away.</p>
      <div class="dlg-actions spread">
        <div class="left"><button type="button" id="aud-filters">Filters</button><button type="button" id="aud-props">Properties</button></div>
        <button type="button" class="primary" data-close>Done</button>
      </div>
    </div>`, { wide: true });
  const q = (id) => dlg.querySelector(id);
  q('#aud-device')?.addEventListener('change', (e) => {
    const v = readOption(e.target);
    if (v !== undefined) attempt(conn.call('setInputSettings', { input, settings: { [key]: v } }), 'Device changed');
  });
  const throttled = (send) => { let timer = null, last; return (v) => { last = v; if (!timer) timer = setTimeout(() => { timer = null; send(last); }, 100); }; };
  const sendVol = throttled((db) => attempt(conn.call('setVolume', { input, db })));
  const sendBal = throttled((balance) => attempt(conn.call('setAudio', { input, balance })));
  q('#aud-vol').addEventListener('input', (e) => { const v = Number(e.target.value); e.target.nextElementSibling.textContent = fmtDb(v); sendVol(v <= -60 ? -100 : v); });
  q('#aud-bal').addEventListener('input', (e) => { const v = Number(e.target.value); e.target.nextElementSibling.textContent = balanceText(v); sendBal(v); });
  q('#aud-sync').addEventListener('change', (e) => attempt(conn.call('setAudio', { input, syncOffset: Number(e.target.value) }), 'Saved'));
  q('#aud-mon').addEventListener('change', (e) => attempt(conn.call('setAudio', { input, monitorType: e.target.value }), 'Saved'));
  q('.tracks').addEventListener('change', (e) => attempt(conn.call('setAudio', { input, tracks: { [e.target.dataset.track]: e.target.checked } })));
  q('#aud-filters').addEventListener('click', () => filtersDialog(ctx, input));
  q('#aud-props').addEventListener('click', () => propertiesDialog(ctx, input));
}

function balanceText(v) {
  const n = Math.round((v - 0.5) * 200);
  return n === 0 ? 'Centre' : n < 0 ? `${-n}% left` : `${n}% right`;
}
