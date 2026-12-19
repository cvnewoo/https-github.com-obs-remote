// Settings forms for sources, filters and transitions.
//
// OBS's WebSocket hands out setting values but not how OBS's own windows lay them
// out, so the common types are described here. Anything else a source has is still
// offered under "More settings", guessed from the type of its value.
//
// type: text | textarea | number | range | checkbox | color | select (choices below)
//       | list (choices come from OBS) | file | files
// key may be "font.size" for a value inside an object setting

import { esc, obsColorToHex, hexToObsColor, toast } from './util.js';
import { pickFiles, sendFile } from './files.js';

const text = (key, label) => ({ key, label, type: 'text' });
const area = (key, label) => ({ key, label, type: 'textarea' });
const num = (key, label) => ({ key, label, type: 'number' });
const range = (key, label, min, max, step) => ({ key, label, type: 'range', min, max, step });
const check = (key, label) => ({ key, label, type: 'checkbox' });
const color = (key, label) => ({ key, label, type: 'color' });
const list = (key, label) => ({ key, label, type: 'list' });
const select = (key, label, options) => ({ key, label, type: 'select', options });
const file = (key, label, accept) => ({ key, label, type: 'file', accept });

// ---------- sources ----------

const GDI_TEXT = [
  area('text', 'Text'), text('font.face', 'Font'), num('font.size', 'Font size'), text('font.style', 'Font style'),
  color('color', 'Colour'), range('opacity', 'Opacity (%)', 0, 100, 1),
  color('bk_color', 'Background colour'), range('bk_opacity', 'Background opacity (%)', 0, 100, 1),
  select('align', 'Align', [['left', 'Left'], ['center', 'Centre'], ['right', 'Right']]),
  select('valign', 'Vertical align', [['top', 'Top'], ['center', 'Centre'], ['bottom', 'Bottom']]),
  check('outline', 'Outline'), num('outline_size', 'Outline size'), color('outline_color', 'Outline colour'),
  check('read_from_file', 'Read from file'), file('file', 'Text file', '.txt'),
];
const AUDIO_DEVICE = [list('device_id', 'Device')];
const SLIDES = [
  { key: 'files', label: 'Pictures', type: 'files', accept: 'image/*' },
  num('slide_time', 'Time between slides (ms)'), num('transition_speed', 'Transition speed (ms)'),
  select('transition', 'Transition', [['cut', 'Cut'], ['fade', 'Fade'], ['swipe', 'Swipe'], ['slide', 'Slide']]),
  check('loop', 'Loop'), check('hide', 'Hide when the slideshow is done'),
];

export const FIELDS = {
  browser_source: [
    text('url', 'URL'), num('width', 'Width'), num('height', 'Height'), area('css', 'Custom CSS'),
    check('reroute_audio', 'Control audio via OBS'), check('shutdown', 'Shut down source when not visible'),
    check('restart_when_active', 'Refresh browser when scene becomes active'),
  ],
  text_gdiplus_v3: GDI_TEXT,
  text_gdiplus_v2: GDI_TEXT,
  text_ft2_source_v2: [area('text', 'Text'), text('font.face', 'Font'), num('font.size', 'Font size'), color('color1', 'Colour'), color('color2', 'Colour 2'), check('outline', 'Outline'), check('drop_shadow', 'Drop shadow')],
  color_source_v3: [color('color', 'Colour'), num('width', 'Width'), num('height', 'Height')],
  image_source: [file('file', 'Picture', 'image/*'), check('unload', 'Unload image when not showing')],
  slideshow: SLIDES,
  slideshow_v2: SLIDES,
  ffmpeg_source: [
    file('local_file', 'Video or sound file', 'video/*,audio/*,.mkv,.flv,.ts'),
    check('is_local_file', 'Use the file (turn off to use a URL)'), text('input', 'URL'),
    check('looping', 'Loop'), check('restart_on_activate', 'Restart playback when source becomes active'),
    check('clear_on_media_end', 'Show nothing when playback ends'), check('close_when_inactive', 'Close file when inactive'),
    check('hw_decode', 'Use hardware decoding when available'), range('speed_percent', 'Speed (%)', 1, 200, 1),
  ],
  dshow_input: [
    list('video_device_id', 'Camera'),
    list('res_type', 'Resolution/FPS type'), list('resolution', 'Resolution'), list('frame_interval', 'FPS'), list('video_format', 'Video format'),
    list('color_space', 'Colour space'), list('color_range', 'Colour range'), list('buffering', 'Buffering'),
    check('flip_vertically', 'Flip vertically'), check('deactivate_when_not_showing', 'Turn the camera off when not showing'),
    list('audio_output_mode', 'Audio output mode'), check('use_custom_audio_device', 'Use custom audio device'), list('audio_device_id', 'Audio device'),
  ],
  av_capture_input: [list('device', 'Device'), list('preset', 'Preset')],
  av_capture_input_v2: [list('device', 'Device'), list('preset', 'Preset')],
  v4l2_input: [list('device_id', 'Device'), list('input', 'Input'), list('pixelformat', 'Video format'), list('resolution', 'Resolution'), list('framerate', 'FPS')],
  wasapi_input_capture: AUDIO_DEVICE,
  wasapi_output_capture: AUDIO_DEVICE,
  coreaudio_input_capture: AUDIO_DEVICE,
  coreaudio_output_capture: AUDIO_DEVICE,
  pulse_input_capture: AUDIO_DEVICE,
  pulse_output_capture: AUDIO_DEVICE,
  wasapi_process_output_capture: [list('window', 'Application'), list('priority', 'Window match priority')],
  game_capture: [
    list('capture_mode', 'Mode'), list('window', 'Window'), list('priority', 'Window match priority'),
    check('capture_cursor', 'Capture cursor'), check('limit_framerate', 'Limit capture frame rate'), check('allow_transparency', 'Allow transparency'),
    check('capture_audio', 'Capture audio'), check('anti_cheat_hook', 'Use anti-cheat compatibility hook'), list('hook_rate', 'Hook rate'),
  ],
  window_capture: [
    list('window', 'Window'), list('method', 'Capture method'), list('priority', 'Window match priority'),
    check('cursor', 'Capture cursor'), check('client_area', 'Client area'), check('capture_audio', 'Capture audio'),
  ],
  monitor_capture: [list('monitor_id', 'Display'), list('method', 'Capture method'), check('capture_cursor', 'Capture cursor')],
};

// The setting that says which camera, microphone, window… a source uses. Shown on the toolbar and in the mixer.
export const DEVICE_KEY = {
  dshow_input: 'video_device_id', av_capture_input: 'device', av_capture_input_v2: 'device', v4l2_input: 'device_id',
  wasapi_input_capture: 'device_id', wasapi_output_capture: 'device_id', coreaudio_input_capture: 'device_id', coreaudio_output_capture: 'device_id',
  pulse_input_capture: 'device_id', pulse_output_capture: 'device_id',
  wasapi_process_output_capture: 'window', window_capture: 'window', monitor_capture: 'monitor_id',
};

// ---------- filters ----------

const ATTACK = [num('attack_time', 'Attack (ms)'), num('release_time', 'Release (ms)')];
const KEY_TUNE = [
  range('opacity', 'Opacity', 0, 1, 0.01), range('contrast', 'Contrast', -4, 4, 0.01),
  range('brightness', 'Brightness', -1, 1, 0.0001), range('gamma', 'Gamma', -1, 1, 0.01),
];
const KEY_COLOR = (withRed) => select('key_color_type', 'Key colour', [['green', 'Green'], ['blue', 'Blue'], ...(withRed ? [['red', 'Red']] : []), ['magenta', 'Magenta'], ['custom', 'Custom']]);
const DELAY = [num('delay_ms', 'Delay (ms)')];

export const FILTERS = {
  color_filter_v2: { label: 'Color Correction', fields: [
    range('gamma', 'Gamma', -3, 3, 0.01), range('contrast', 'Contrast', -4, 4, 0.01), range('brightness', 'Brightness', -1, 1, 0.0001),
    range('saturation', 'Saturation', -1, 5, 0.01), range('hue_shift', 'Hue shift', -180, 180, 0.01), range('opacity', 'Opacity', 0, 1, 0.0001),
    color('color_multiply', 'Colour multiply'), color('color_add', 'Colour add')] },
  chroma_key_filter_v2: { label: 'Chroma Key (green screen)', fields: [
    KEY_COLOR(false), color('key_color', 'Custom key colour'), range('similarity', 'Similarity', 1, 1000, 1), range('smoothness', 'Smoothness', 1, 1000, 1),
    range('spill', 'Key colour spill reduction', 1, 1000, 1), ...KEY_TUNE] },
  color_key_filter_v2: { label: 'Color Key', fields: [
    KEY_COLOR(true), color('key_color', 'Custom key colour'), range('similarity', 'Similarity', 1, 1000, 1), range('smoothness', 'Smoothness', 1, 1000, 1), ...KEY_TUNE] },
  luma_key_filter_v2: { label: 'Luma Key', fields: [
    range('luma_max', 'Luma max', 0, 1, 0.0001), range('luma_max_smooth', 'Luma max smooth', 0, 1, 0.0001),
    range('luma_min', 'Luma min', 0, 1, 0.0001), range('luma_min_smooth', 'Luma min smooth', 0, 1, 0.0001)] },
  crop_filter: { label: 'Crop/Pad', fields: [
    check('relative', 'Relative'), num('left', 'Left'), num('top', 'Top'), num('right', 'Right'), num('bottom', 'Bottom'), num('cx', 'Width (when not relative)'), num('cy', 'Height (when not relative)')] },
  scale_filter: { label: 'Scaling/Aspect Ratio', fields: [
    text('resolution', 'Resolution (e.g. 1280x720 or 16:9)'),
    select('sampling', 'Scale filtering', [['point', 'Point'], ['bilinear', 'Bilinear'], ['bicubic', 'Bicubic'], ['lanczos', 'Lanczos'], ['area', 'Area']])] },
  scroll_filter: { label: 'Scroll', fields: [range('speed_x', 'Horizontal speed', -500, 500, 1), range('speed_y', 'Vertical speed', -500, 500, 1), check('loop', 'Loop')] },
  sharpness_filter_v2: { label: 'Sharpen', fields: [range('sharpness', 'Sharpness', 0, 1, 0.01)] },
  mask_filter_v2: { label: 'Image Mask/Blend', fields: [
    select('type', 'Type', [['mask_color_filter.effect', 'Alpha mask (colour channel)'], ['mask_alpha_filter.effect', 'Alpha mask (alpha channel)'], ['blend_mul_filter.effect', 'Blend (multiply)'], ['blend_add_filter.effect', 'Blend (addition)'], ['blend_sub_filter.effect', 'Blend (subtraction)']]),
    file('image_path', 'Picture', 'image/*'), color('color', 'Colour'), range('opacity', 'Opacity', 0, 1, 0.0001), check('stretch', 'Stretch picture')] },
  clut_filter: { label: 'Apply LUT', fields: [file('image_path', 'LUT (.cube or .png)', '.cube,.png'), range('clut_amount', 'Amount', 0, 1, 0.0001)] },
  gpu_delay: { label: 'Render Delay', fields: DELAY },
  async_delay_filter: { label: 'Video Delay (Async)', fields: DELAY, audioToo: true },

  gain_filter: { label: 'Gain', audio: true, fields: [range('db', 'Gain (dB)', -30, 30, 0.1)] },
  noise_suppress_filter_v2: { label: 'Noise Suppression', audio: true, fields: [
    select('method', 'Method', [['rnnoise', 'RNNoise (good quality, more CPU)'], ['speex', 'Speex (low CPU, low quality)'], ['nvafx', 'NVIDIA Noise Removal']]),
    range('suppress_level', 'Suppression level (Speex only, dB)', -60, 0, 1)] },
  noise_gate_filter: { label: 'Noise Gate', audio: true, fields: [
    range('close_threshold', 'Close threshold (dB)', -96, 0, 1), range('open_threshold', 'Open threshold (dB)', -96, 0, 1),
    num('attack_time', 'Attack (ms)'), num('hold_time', 'Hold (ms)'), num('release_time', 'Release (ms)')] },
  compressor_filter: { label: 'Compressor', audio: true, fields: [
    range('ratio', 'Ratio (x:1)', 1, 32, 0.1), range('threshold', 'Threshold (dB)', -60, 0, 0.1), ...ATTACK, range('output_gain', 'Output gain (dB)', -32, 32, 0.1)] },
  limiter_filter: { label: 'Limiter', audio: true, fields: [range('threshold', 'Threshold (dB)', -60, 0, 0.1), num('release_time', 'Release (ms)')] },
  expander_filter: { label: 'Expander', audio: true, fields: [
    range('ratio', 'Ratio (x:1)', 1, 20, 0.1), range('threshold', 'Threshold (dB)', -60, 0, 0.1), ...ATTACK, range('output_gain', 'Output gain (dB)', -32, 32, 0.1),
    select('detector', 'Detection', [['RMS', 'RMS'], ['peak', 'Peak']])] },
  upward_compressor_filter: { label: 'Upward Compressor', audio: true, fields: [
    range('ratio', 'Ratio (x:1)', 0, 1, 0.1), range('threshold', 'Threshold (dB)', -60, 0, 0.1), ...ATTACK, range('output_gain', 'Output gain (dB)', -32, 32, 0.1)] },
  basic_eq_filter: { label: '3-Band Equalizer', audio: true, fields: [range('high', 'High (dB)', -20, 20, 0.1), range('mid', 'Mid (dB)', -20, 20, 0.1), range('low', 'Low (dB)', -20, 20, 0.1)] },
  invert_polarity_filter: { label: 'Invert Polarity', audio: true, fields: [] },
  vst_filter: { label: 'VST 2.x Plug-in', audio: true, fields: [] },
};

// ---------- transitions ----------

export const TRANSITIONS = {
  obs_stinger_transition: [
    file('path', 'Video file', 'video/*,.mkv'),
    select('tp_type', 'Transition point type', [[0, 'Time (ms)'], [1, 'Frame']]), num('transition_point', 'Transition point'),
    select('audio_fade_style', 'Audio fade style', [[0, 'Fade out to the middle, then in'], [1, 'Crossfade']]),
    check('hw_decode', 'Use hardware decoding when available'),
  ],
  fade_to_color_transition: [color('color', 'Colour'), range('switch_point', 'Switch point (%)', 0, 100, 1)],
  swipe_transition: [select('direction', 'Direction', [['left', 'Left'], ['right', 'Right'], ['up', 'Up'], ['down', 'Down']]), check('swipe_in', 'Swipe in')],
  slide_transition: [select('direction', 'Direction', [['left', 'Left'], ['right', 'Right'], ['up', 'Up'], ['down', 'Down']])],
  wipe_transition: [text('luma_image', 'Pattern'), check('luma_invert', 'Invert'), range('luma_softness', 'Softness', 0, 1, 0.01)],
};

// ---------- building a form ----------

const getPath = (obj, key) => key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

export function valueOf(settings, defaults, key) {
  const v = getPath(settings, key);
  return v === undefined ? getPath(defaults, key) : v;
}

const humanize = (key) => { const t = key.replace(/_/g, ' ').trim(); return t.charAt(0).toUpperCase() + t.slice(1); };
const HIDDEN = new Set(['last_video_device_id', 'last_resolution', 'active', 'chunk_data']);

/** Fields for settings the descriptions above don't cover, judged by what's in them. */
export function autoFields(known, settings, defaults, lists = {}) {
  const covered = new Set(known.flatMap((f) => [f.key, f.key.split('.')[0]]));
  return [...new Set([...Object.keys(lists), ...Object.keys(defaults || {}), ...Object.keys(settings || {})])]
    .filter((k) => !covered.has(k) && !HIDDEN.has(k))
    .sort()
    .map((key) => {
      const v = valueOf(settings, defaults, key);
      const label = humanize(key);
      if (lists[key]) return list(key, label);
      if (typeof v === 'boolean') return check(key, label);
      if (typeof v === 'number') return /color/i.test(key) && v > 1000 ? color(key, label) : num(key, label);
      if (typeof v === 'string') return text(key, label);
      return null; // objects and lists: only in the JSON view
    }).filter(Boolean);
}

/** Every setting that might be a drop-down in OBS, to ask about in one go. */
export function listCandidates(known, settings, defaults) {
  const guess = Object.entries({ ...defaults, ...settings }).filter(([k, v]) => ['string', 'number'].includes(typeof v) && !HIDDEN.has(k)).map(([k]) => k);
  return [...new Set([...known.filter((f) => f.type === 'list').map((f) => f.key), ...guess])];
}

const fileNameOf = (p) => String(p || '').split(/[\\/]/).pop();

// Drop-down values can be numbers or text, so each option keeps its value as JSON.
function optionsHtml(items, value) {
  const has = items.some(([v]) => v === value);
  const none = value == null || value === '';
  return `${has ? '' : none ? '<option value="" selected>Choose…</option>' : `<option value="${esc(JSON.stringify(value))}" selected>${esc(value)} (not found)</option>`}
    ${items.map(([v, label, off]) => `<option value="${esc(JSON.stringify(v))}" ${v === value ? 'selected' : ''} ${off ? 'disabled' : ''}>${esc(label)}</option>`).join('')}`;
}
export const listOptions = (items, value) => optionsHtml((items || []).map((i) => [i.itemValue, i.itemName || i.itemValue, i.itemEnabled === false]), value);
export const readOption = (el) => (el.value === '' ? undefined : JSON.parse(el.value));

export function fieldHtml(f, value, listItems) {
  const id = `f-${f.key.replace(/\W/g, '_')}`;
  const attrs = `id="${id}" data-key="${esc(f.key)}" data-type="${f.type}"`;
  const label = `<span>${esc(f.label)}</span>`;
  switch (f.type) {
    case 'checkbox':
      return `<label class="check"><input type="checkbox" ${attrs} ${value ? 'checked' : ''}>${label}</label>`;
    case 'textarea':
      return `<label class="field">${label}<textarea ${attrs} rows="3">${esc(value ?? '')}</textarea></label>`;
    case 'number':
      return `<label class="field">${label}<input type="number" step="any" ${attrs} value="${esc(value ?? '')}"></label>`;
    case 'range':
      return `<label class="field range">${label}<input type="range" min="${f.min}" max="${f.max}" step="${f.step}" ${attrs} value="${esc(value ?? 0)}"><output>${esc(value ?? 0)}</output></label>`;
    case 'color':
      return `<label class="field">${label}<input type="color" ${attrs} value="${obsColorToHex(value ?? 0xffffffff)}"></label>`;
    case 'select':
      return `<label class="field">${label}<select ${attrs}>${optionsHtml(f.options, value)}</select></label>`;
    case 'list':
      if (!listItems) return ''; // OBS doesn't offer this choice here
      return `<label class="field">${label}<select ${attrs}>${listOptions(listItems, value)}</select></label>`;
    case 'file':
      return `<div class="field">${label}<div class="file-row">
        <input type="text" ${attrs} value="${esc(value ?? '')}" aria-label="${esc(f.label)}" placeholder="No file yet">
        <button type="button" data-browse="${esc(f.key)}" data-accept="${esc(f.accept)}">Choose from my files…</button></div></div>`;
    case 'files': {
      const files = Array.isArray(value) ? value : [];
      return `<div class="field">${label}<input type="hidden" ${attrs} value="${esc(JSON.stringify(files))}">
        <ul class="file-list">${files.map((x, i) => `<li><span>${esc(fileNameOf(x.value))}</span><button type="button" data-drop="${i}" data-for="${id}">Remove</button></li>`).join('') || '<li class="muted">None yet</li>'}</ul>
        <button type="button" data-add-files="${id}" data-accept="${esc(f.accept)}">Add from my files…</button></div>`;
    }
    default:
      if (typeof value === 'string' && value.startsWith('data:')) return `<div class="field">${label}<p class="hint">A picture added from a helper's files. To change it, add a new one and remove this.</p></div>`;
      return `<label class="field">${label}<input type="text" ${attrs} value="${esc(value ?? '')}"></label>`;
  }
}

const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** Reads the fields back, returning only settings that changed. */
export function readFields(root, settings, defaults) {
  const out = {};
  for (const el of root.querySelectorAll('[data-key]')) {
    const key = el.dataset.key;
    const before = valueOf(settings, defaults, key);
    let v;
    switch (el.dataset.type) {
      case 'checkbox': v = el.checked; break;
      case 'range': if (!el.dataset.touched) continue; v = Number(el.value); break;
      case 'number': v = el.value === '' ? before : Number(el.value); break;
      case 'color': if (el.value === obsColorToHex(before ?? 0xffffffff)) continue; v = hexToObsColor(el.value, before); break;
      case 'list': case 'select': v = readOption(el); if (v === undefined) continue; break;
      case 'files': v = JSON.parse(el.value); break;
      default: v = el.value;
    }
    if (same(v, before) || (before == null && (v === '' || v === false || (Array.isArray(v) && !v.length)))) continue;
    if (key.includes('.')) {
      const [top, sub] = key.split('.');
      out[top] = { ...(getPath(defaults, top) || {}), ...(getPath(settings, top) || {}), ...(out[top] || {}), [sub]: v };
    } else {
      out[key] = v;
    }
  }
  return out;
}

/**
 * Makes sliders show their value and "Choose from my files" buttons work inside root.
 * Call once per container; it keeps working when the fields inside are replaced.
 */
export function wireFields(root, conn) {
  const changed = (el) => el.dispatchEvent(new Event('change', { bubbles: true }));
  const setKey = (key, v) => {
    const el = root.querySelector(`[data-key="${key}"]`);
    if (!el) return;
    if (el.type === 'checkbox') el.checked = v; else el.value = v;
  };
  root.addEventListener('input', (e) => {
    if (e.target.dataset.type !== 'range') return;
    e.target.dataset.touched = '1';
    e.target.parentElement.querySelector('output').textContent = e.target.value;
  });
  root.addEventListener('click', async (e) => {
    const browse = e.target.closest('[data-browse]');
    const add = e.target.closest('[data-add-files]');
    const drop = e.target.closest('[data-drop]');
    if (drop) {
      const el = root.querySelector(`#${drop.dataset.for}`);
      const files = JSON.parse(el.value);
      files.splice(Number(drop.dataset.drop), 1);
      redrawFiles(el, files);
      return changed(el);
    }
    const button = browse || add;
    if (!button) return;
    const picked = await pickFiles(button.dataset.accept, !!add);
    if (!picked.length) return;
    button.disabled = true;
    try {
      if (browse) {
        const key = browse.dataset.browse;
        // only a Media Source can play a link; everything else needs the file itself
        const canLink = key === 'local_file' && !!root.querySelector('[data-key="input"]');
        const got = await sendFile(conn, picked[0], { needPath: !canLink });
        const el = root.querySelector(`[data-key="${key}"]`);
        if (got.path) { el.value = got.path; if (canLink) setKey('is_local_file', true); }
        else { setKey('is_local_file', false); setKey('input', got.url); }
        setKey('read_from_file', true);
        changed(el);
      } else {
        const el = root.querySelector(`#${add.dataset.addFiles}`);
        for (const f of picked) {
          const got = await sendFile(conn, f, { needPath: true });
          redrawFiles(el, [...JSON.parse(el.value), { value: got.path, hidden: false, selected: false }]);
        }
        changed(el);
      }
    } catch (err) { toast(err.message, true); }
    button.disabled = false;
  });
}

function redrawFiles(el, files) {
  el.value = JSON.stringify(files);
  el.parentElement.querySelector('.file-list').innerHTML = files.map((x, i) =>
    `<li><span>${esc(fileNameOf(x.value))}</span><button type="button" data-drop="${i}" data-for="${el.id}">Remove</button></li>`).join('') || '<li class="muted">None yet</li>';
}
