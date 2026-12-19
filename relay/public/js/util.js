// Small helpers shared by the dashboard.

export const $ = (id) => document.getElementById(id);

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const ROLE_LEVEL = { view: 0, scenes: 1, full: 2 };
export const ROLE_LABEL = { view: 'View only', scenes: 'Scenes only', full: 'Full control' };

// Friendly names for OBS source types (the ones OBS shows in its + menu).
export const KIND_LABEL = {
  browser_source: 'Browser', image_source: 'Image', color_source: 'Color Source', color_source_v2: 'Color Source', color_source_v3: 'Color Source',
  text_gdiplus: 'Text (GDI+)', text_gdiplus_v2: 'Text (GDI+)', text_gdiplus_v3: 'Text (GDI+)', text_ft2_source: 'Text (FreeType 2)', text_ft2_source_v2: 'Text (FreeType 2)',
  ffmpeg_source: 'Media Source', vlc_source: 'VLC Video Source', slideshow: 'Image Slide Show', slideshow_v2: 'Image Slide Show',
  dshow_input: 'Video Capture Device', av_capture_input: 'Video Capture Device', av_capture_input_v2: 'Video Capture Device', v4l2_input: 'Video Capture Device',
  game_capture: 'Game Capture', window_capture: 'Window Capture', monitor_capture: 'Display Capture', screen_capture: 'macOS Screen Capture',
  xshm_input: 'Screen Capture (XSHM)', 'pipewire-screen-capture-source': 'Screen Capture (PipeWire)', 'pipewire-window-capture-source': 'Window Capture (PipeWire)',
  wasapi_input_capture: 'Audio Input Capture', wasapi_output_capture: 'Audio Output Capture', wasapi_process_output_capture: 'Application Audio Capture',
  coreaudio_input_capture: 'Audio Input Capture', coreaudio_output_capture: 'Audio Output Capture', pulse_input_capture: 'Audio Input Capture', pulse_output_capture: 'Audio Output Capture',
  sck_audio_capture: 'macOS Audio Capture', scene: 'Scene', group: 'Group',
};
export const kindLabel = (k) => KIND_LABEL[k] || k || '';

// Short tag shown next to a source's name
export const KIND_TAG = {
  browser_source: 'Browser', image_source: 'Image', slideshow: 'Slides', slideshow_v2: 'Slides', color_source_v3: 'Color', text_gdiplus_v3: 'Text', text_gdiplus_v2: 'Text', text_ft2_source_v2: 'Text',
  ffmpeg_source: 'Media', vlc_source: 'Playlist', dshow_input: 'Camera', av_capture_input: 'Camera', av_capture_input_v2: 'Camera', v4l2_input: 'Camera',
  game_capture: 'Game', window_capture: 'Window', monitor_capture: 'Display', screen_capture: 'Display', scene: 'Scene', group: 'Group',
  wasapi_input_capture: 'Mic', wasapi_output_capture: 'Desktop audio', wasapi_process_output_capture: 'App audio', coreaudio_input_capture: 'Mic', pulse_input_capture: 'Mic',
};

export function fmtCode(c) { return c ? c.slice(0, 3) + ' ' + c.slice(3) : ''; }
export function shortTime(tc) { return tc ? tc.split('.')[0] : ''; }
export function fmtDb(db) { return db <= -60 ? '-∞ dB' : `${db.toFixed(1)} dB`; }

// OBS stores colours as integers in ABGR order (0xAABBGGRR).
export function obsColorToHex(n) {
  const v = Number(n) >>> 0;
  const r = v & 0xff, g = (v >>> 8) & 0xff, b = (v >>> 16) & 0xff;
  return '#' + [r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
export function hexToObsColor(hex, previous) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return previous;
  const [r, g, b] = m.slice(1).map((x) => parseInt(x, 16));
  const alpha = previous === undefined ? 0xff000000 : (Number(previous) >>> 0) & 0xff000000;
  return (alpha | (b << 16) | (g << 8) | r) >>> 0;
}

let toastTimer = null;
export function toast(text, bad = false, ms = bad ? 4000 : 1800) {
  const t = $('toast');
  t.textContent = text;
  t.className = 'toast show' + (bad ? ' bad' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = 'toast' + (bad ? ' bad' : ''); }, ms);
}

// Is the user typing or dragging in this element right now? Re-rendering it would interrupt them.
const drawn = new WeakMap();
/** Sets an element's contents only when they changed, so buttons aren't swapped out mid-click. */
export function setHtml(el, html) {
  if (drawn.get(el) === html) return;
  drawn.set(el, html);
  el.innerHTML = html;
}
/** Makes the next setHtml redraw even if nothing changed (after the user altered a control by hand). */
export const forgetHtml = (el) => drawn.delete(el);

export function isBusy(container) {
  const a = document.activeElement;
  return !!a && container.contains(a) && (a.tagName === 'INPUT' || a.tagName === 'SELECT' || a.tagName === 'TEXTAREA');
}

export function uniqueName(base, taken) {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base} ${i}`)) return `${base} ${i}`;
}
