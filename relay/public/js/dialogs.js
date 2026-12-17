// Pop-up dialogs: simple prompts, Add Source, and source Properties.

import { $, esc, kindLabel, obsColorToHex, hexToObsColor, toast, uniqueName } from './util.js';

// ---------- generic ----------

function openDialog(html, { wide = false } = {}) {
  const dlg = $('dialog');
  dlg.className = wide ? 'wide' : '';
  dlg.returnValue = ''; // so closing with Escape counts as Cancel
  dlg.innerHTML = html;
  if (!dlg.open) dlg.showModal();
  return dlg;
}

export function closeDialog() {
  const dlg = $('dialog');
  if (dlg.open) dlg.close();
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
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok' ? input.value.trim() || null : null), { once: true });
  });
}

// ---------- settings fields per source type ----------
// type: text | textarea | number | checkbox | color | list (choices come from OBS)
// key may be "font.size" for a value inside an object setting

const TEXT_FIELDS = [
  { key: 'text', label: 'Text', type: 'textarea' },
  { key: 'font.face', label: 'Font', type: 'text' },
  { key: 'font.size', label: 'Font size', type: 'number' },
];
const AUDIO_DEVICE = [{ key: 'device_id', label: 'Device', type: 'list' }];

export const FIELDS = {
  browser_source: [
    { key: 'url', label: 'URL', type: 'text' },
    { key: 'width', label: 'Width', type: 'number' },
    { key: 'height', label: 'Height', type: 'number' },
    { key: 'css', label: 'Custom CSS', type: 'textarea' },
    { key: 'reroute_audio', label: 'Control audio via OBS', type: 'checkbox' },
    { key: 'shutdown', label: 'Shut down source when not visible', type: 'checkbox' },
    { key: 'restart_when_active', label: 'Refresh browser when scene becomes active', type: 'checkbox' },
  ],
  text_gdiplus_v3: [...TEXT_FIELDS, { key: 'color', label: 'Colour', type: 'color' }, { key: 'opacity', label: 'Opacity (%)', type: 'number' }],
  text_gdiplus_v2: [...TEXT_FIELDS, { key: 'color', label: 'Colour', type: 'color' }, { key: 'opacity', label: 'Opacity (%)', type: 'number' }],
  text_ft2_source_v2: [...TEXT_FIELDS, { key: 'color1', label: 'Colour', type: 'color' }],
  color_source_v3: [
    { key: 'color', label: 'Colour', type: 'color' },
    { key: 'width', label: 'Width', type: 'number' },
    { key: 'height', label: 'Height', type: 'number' },
  ],
  image_source: [
    { key: 'file', label: "Image file (a path on the streamer's PC)", type: 'text' },
    { key: 'unload', label: 'Unload image when not showing', type: 'checkbox' },
  ],
  ffmpeg_source: [
    { key: 'is_local_file', label: 'Local file', type: 'checkbox' },
    { key: 'local_file', label: "File (a path on the streamer's PC)", type: 'text' },
    { key: 'input', label: 'Or a URL (when Local file is off)', type: 'text' },
    { key: 'looping', label: 'Loop', type: 'checkbox' },
    { key: 'restart_on_activate', label: 'Restart playback when source becomes active', type: 'checkbox' },
    { key: 'close_when_inactive', label: 'Close file when inactive', type: 'checkbox' },
  ],
  dshow_input: [{ key: 'video_device_id', label: 'Device', type: 'list' }],
  av_capture_input: [{ key: 'device', label: 'Device', type: 'list' }],
  av_capture_input_v2: [{ key: 'device', label: 'Device', type: 'list' }],
  v4l2_input: [{ key: 'device_id', label: 'Device', type: 'list' }],
  wasapi_input_capture: AUDIO_DEVICE,
  wasapi_output_capture: AUDIO_DEVICE,
  coreaudio_input_capture: AUDIO_DEVICE,
  coreaudio_output_capture: AUDIO_DEVICE,
  pulse_input_capture: AUDIO_DEVICE,
  pulse_output_capture: AUDIO_DEVICE,
  wasapi_process_output_capture: [{ key: 'window', label: 'Application', type: 'list' }],
  game_capture: [{ key: 'capture_mode', label: 'Mode', type: 'list' }, { key: 'window', label: 'Window', type: 'list' }],
  window_capture: [{ key: 'window', label: 'Window', type: 'list' }],
  monitor_capture: [{ key: 'monitor_id', label: 'Display', type: 'list' }],
};

// The source types offered first in Add Source, in OBS's order.
const COMMON_KINDS = [
  'browser_source', 'color_source_v3', 'monitor_capture', 'game_capture', 'image_source', 'ffmpeg_source',
  'text_gdiplus_v3', 'text_ft2_source_v2', 'dshow_input', 'av_capture_input_v2', 'v4l2_input', 'window_capture',
  'wasapi_input_capture', 'wasapi_output_capture', 'wasapi_process_output_capture',
  'coreaudio_input_capture', 'coreaudio_output_capture', 'pulse_input_capture', 'pulse_output_capture',
];

function getPath(obj, key) {
  return key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function valueOf(settings, defaults, key) {
  const v = getPath(settings, key);
  return v === undefined ? getPath(defaults, key) : v;
}

function fieldHtml(f, value, listItems) {
  const id = `f-${f.key.replace(/\W/g, '_')}`;
  const attrs = `id="${id}" data-key="${esc(f.key)}" data-type="${f.type}"`;
  switch (f.type) {
    case 'checkbox':
      return `<label class="check"><input type="checkbox" ${attrs} ${value ? 'checked' : ''}><span>${esc(f.label)}</span></label>`;
    case 'textarea':
      return `<label class="field"><span>${esc(f.label)}</span><textarea ${attrs} rows="3">${esc(value ?? '')}</textarea></label>`;
    case 'number':
      return `<label class="field"><span>${esc(f.label)}</span><input type="number" ${attrs} value="${esc(value ?? '')}"></label>`;
    case 'color':
      return `<label class="field"><span>${esc(f.label)}</span><input type="color" ${attrs} value="${obsColorToHex(value ?? 0xffffffff)}"></label>`;
    case 'list': {
      if (!listItems) return ''; // OBS doesn't offer this choice here
      const has = listItems.some((i) => i.itemValue === value);
      return `<label class="field"><span>${esc(f.label)}</span><select ${attrs}>
        ${has || value == null || value === '' ? '' : `<option value="${esc(value)}" selected>${esc(value)} (not found)</option>`}
        ${value == null || value === '' ? '<option value="" selected>Choose…</option>' : ''}
        ${listItems.map((i) => `<option value="${esc(i.itemValue)}" ${i.itemValue === value ? 'selected' : ''} ${i.itemEnabled === false ? 'disabled' : ''}>${esc(i.itemName || i.itemValue)}</option>`).join('')}
      </select></label>`;
    }
    default:
      return `<label class="field"><span>${esc(f.label)}</span><input type="text" ${attrs} value="${esc(value ?? '')}"></label>`;
  }
}

/** Reads the fields back, returning only settings that changed. */
function readFields(root, settings, defaults) {
  const out = {};
  for (const el of root.querySelectorAll('[data-key]')) {
    const key = el.dataset.key;
    const before = valueOf(settings, defaults, key);
    let v;
    switch (el.dataset.type) {
      case 'checkbox': v = el.checked; break;
      case 'number': v = el.value === '' ? before : Number(el.value); break;
      case 'color': v = hexToObsColor(el.value, before); break;
      default: v = el.value;
    }
    if (v === before || (v === '' && before == null)) continue;
    if (key.includes('.')) {
      const [top, sub] = key.split('.');
      out[top] = { ...(getPath(defaults, top) || {}), ...(getPath(settings, top) || {}), ...(out[top] || {}), [sub]: v };
    } else {
      out[key] = v;
    }
  }
  return out;
}

// ---------- Add Source ----------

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
        <label class="field"><span>Name</span><input id="add-name" maxlength="120" required></label>
        <div id="add-fields"></div>
        <p class="hint" id="add-hint"></p>
        <div class="dlg-actions">
          <button type="button" data-close>Cancel</button>
          <button type="submit" class="primary">Create</button>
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
  let defaults = {};
  let nameTouched = false;
  nameIn.addEventListener('input', () => { nameTouched = true; });

  async function showKind() {
    const kind = kindSel.value;
    if (!nameTouched) nameIn.value = uniqueName(kindLabel(kind), taken);
    defaults = await conn.call('getKindDefaults', { kind }).catch(() => ({}));
    if (kindSel.value !== kind) return;
    const fields = (FIELDS[kind] || []).filter((f) => f.type !== 'list');
    const hasLists = (FIELDS[kind] || []).some((f) => f.type === 'list');
    dlg.querySelector('#add-fields').innerHTML = fields.map((f) => fieldHtml(f, valueOf({}, defaults, f.key))).join('');
    dlg.querySelector('#add-hint').textContent = hasLists
      ? "After it's created, its Properties open so you can pick the device or window."
      : fields.length ? '' : 'This type has no quick settings here. Use Properties → Advanced after creating it.';
  }
  kindSel.addEventListener('change', showKind);
  showKind();

  dlg.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
    dlg.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    dlg.querySelector('#add-new').classList.toggle('hidden', tab.dataset.tab !== 'new');
    dlg.querySelector('#add-existing').classList.toggle('hidden', tab.dataset.tab !== 'existing');
  }));
  dlg.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeDialog));

  dlg.querySelector('#add-new').addEventListener('submit', async (e) => {
    e.preventDefault();
    const kind = kindSel.value;
    const name = nameIn.value.trim();
    if (taken.has(name)) return toast('A source or scene already has that name.', true);
    const settings = readFields(dlg.querySelector('#add-fields'), {}, defaults);
    try {
      await conn.call('createInput', { scene, name, kind, settings });
      closeDialog();
      toast(`Added “${name}”`);
      if ((FIELDS[kind] || []).some((f) => f.type === 'list')) setTimeout(() => propertiesDialog(ctx, name), 300);
    } catch (err) { toast(err.message, true); }
  });

  dlg.querySelector('#add-existing').addEventListener('submit', async (e) => {
    e.preventDefault();
    const source = dlg.querySelector('#add-source').value;
    if (!source) return;
    try {
      await conn.call('addExisting', { scene, source });
      closeDialog();
      toast(`Added “${source}”`);
    } catch (err) { toast(err.message, true); }
  });
}

// ---------- Properties ----------

export async function propertiesDialog(ctx, inputName) {
  const { conn } = ctx;
  let info, filters = [];
  try {
    [info, filters] = await Promise.all([
      conn.call('getInputSettings', { input: inputName }),
      conn.call('getFilters', { source: inputName }).catch(() => []),
    ]);
  } catch (e) { return toast(e.message, true); }

  const { kind, settings, defaults } = info;
  const fields = FIELDS[kind] || [];
  const lists = {};
  await Promise.all(fields.filter((f) => f.type === 'list').map(async (f) => {
    lists[f.key] = await conn.call('getListItems', { input: inputName, property: f.key }).catch(() => null);
  }));
  const shown = fields.filter((f) => f.type !== 'list' || lists[f.key]);

  const dlg = openDialog(`
    <div class="dlg">
      <h3>Properties for “${esc(inputName)}”</h3>
      <p class="muted small">${esc(kindLabel(kind))}</p>
      <form id="props-form">
        <div id="props-fields">${shown.map((f) => fieldHtml(f, valueOf(settings, defaults, f.key), lists[f.key])).join('')
          || '<p class="hint">No quick settings for this source type. Use Advanced below.</p>'}</div>
        ${filters.length ? `<h4>Filters</h4><div class="filters">${filters.map((f) => `
          <label class="check"><input type="checkbox" data-filter="${esc(f.name)}" ${f.enabled ? 'checked' : ''}><span>${esc(f.name)}</span></label>`).join('')}</div>` : ''}
        <details class="advanced">
          <summary>Advanced: all settings as JSON</summary>
          <textarea id="props-raw" rows="10" spellcheck="false">${esc(JSON.stringify(settings, null, 2))}</textarea>
          <p class="hint">Only settings that differ from the defaults are listed. Saving this replaces them all.</p>
          <button type="button" id="props-raw-save">Save JSON</button>
        </details>
        <div class="dlg-actions spread">
          <div class="left">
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

  dlg.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeDialog));

  dlg.querySelector('#props-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const changed = readFields(dlg.querySelector('#props-fields'), settings, defaults);
    if (!Object.keys(changed).length) return closeDialog();
    try {
      await conn.call('setInputSettings', { input: inputName, settings: changed });
      toast('Saved');
      closeDialog();
    } catch (err) { toast(err.message, true); }
  });

  dlg.querySelectorAll('[data-filter]').forEach((cb) => cb.addEventListener('change', () => {
    conn.act('setFilterEnabled', { source: inputName, filter: cb.dataset.filter, enabled: cb.checked });
  }));

  dlg.querySelector('#props-raw-save').addEventListener('click', async () => {
    let parsed;
    try { parsed = JSON.parse(dlg.querySelector('#props-raw').value); } catch { return toast("That isn't valid JSON.", true); }
    try {
      await conn.call('setInputSettings', { input: inputName, settings: parsed, replace: true });
      toast('Saved');
      closeDialog();
    } catch (err) { toast(err.message, true); }
  });

  dlg.querySelector('#props-refresh')?.addEventListener('click', () => conn.act('refreshBrowser', { input: inputName }).then(() => toast('Refreshed')));

  dlg.querySelector('#props-rename').addEventListener('click', async () => {
    const name = await promptDialog('Rename source', 'New name', inputName, { ok: 'Rename' });
    if (!name || name === inputName) return;
    try { await conn.call('renameInput', { input: inputName, name }); toast('Renamed'); } catch (err) { toast(err.message, true); }
  });

  dlg.querySelector('#props-delete').addEventListener('click', async () => {
    const ok = await confirmDialog('Delete source?', `“${inputName}” will be removed from every scene that uses it. This can't be undone.`, { ok: 'Delete', danger: true });
    if (!ok) return;
    try { await conn.call('deleteInput', { input: inputName }); toast('Deleted'); } catch (err) { toast(err.message, true); }
  });
}
