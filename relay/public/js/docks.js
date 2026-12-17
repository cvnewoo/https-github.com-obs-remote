// The docks along the bottom, laid out like OBS: Scenes, Sources, Audio Mixer,
// Scene Transitions and Controls. Each render function rebuilds its dock from
// the latest OBS state, unless you're in the middle of typing in it.

import { $, esc, isBusy, fmtDb, shortTime, KIND_TAG } from './util.js';

const svg = (d, extra = '') => `<svg viewBox="0 0 24 24" aria-hidden="true" ${extra}>${d}</svg>`;
export const ICON = {
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  minus: svg('<path d="M5 12h14"/>'),
  gear: svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
  up: svg('<path d="M6 15l6-6 6 6"/>'),
  down: svg('<path d="M6 9l6 6 6-6"/>'),
  eye: svg('<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
  eyeOff: svg('<path d="M3 3l18 18M10.6 5.1A10.4 10.4 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.1M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2"/>'),
  lock: svg('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
  unlock: svg('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/>'),
  pencil: svg('<path d="M4 20h4L19 9l-4-4L4 16v4z"/>'),
  speaker: svg('<path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/>'),
  speakerOff: svg('<path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M17 9l5 6M22 9l-5 6"/>'),
};

// ---------- Scenes ----------

export function renderScenes(s, can) {
  const list = $('scene-list');
  list.innerHTML = s.scenes.map((name) => {
    const live = name === s.programScene;
    const prev = s.studioMode && name === s.previewScene;
    return `<li class="row scene-row${live ? ' live' : ''}${prev ? ' prev' : ''}${name === s.editScene ? ' current' : ''}" data-scene="${esc(name)}" tabindex="0">
      <span class="label">${esc(name)}</span>
      ${live ? '<span class="pill live">LIVE</span>' : prev ? '<span class="pill prev">PREVIEW</span>' : ''}
    </li>`;
  }).join('') || '<li class="empty">No scenes</li>';
  for (const b of $('dock-scenes').querySelectorAll('.dock-tools button')) b.disabled = !can(2);
  $('scene-list').classList.toggle('readonly', !can(1));
}

// ---------- Sources ----------

export function renderSources(s, selectedId, can) {
  const full = can(2);
  $('sources-scene').textContent = s.editScene ? `in “${s.editScene}”` : '';
  const list = $('source-list');
  if (!s.items) {
    list.innerHTML = '<li class="empty">Loading…</li>';
  } else {
    list.innerHTML = s.items.map((it) => `
      <li class="row src-row${it.id === selectedId ? ' selected' : ''}${it.enabled ? '' : ' off'}" data-item="${it.id}" tabindex="0">
        <button class="icon-btn" data-eye="${it.id}" title="${it.enabled ? 'Hide' : 'Show'}" ${full ? '' : 'disabled'}>${it.enabled ? ICON.eye : ICON.eyeOff}</button>
        <button class="icon-btn" data-lock="${it.id}" title="${it.locked ? 'Unlock' : 'Lock'}" ${full ? '' : 'disabled'}>${it.locked ? ICON.lock : ICON.unlock}</button>
        <span class="label" title="${esc(it.name)}">${esc(it.name)}</span>
        <span class="kind">${esc(KIND_TAG[it.kind] || '')}</span>
      </li>`).join('') || '<li class="empty">No sources. Click + to add one.</li>';
  }
  const sel = s.items?.find((i) => i.id === selectedId);
  const tools = $('dock-sources').querySelectorAll('.dock-tools button');
  for (const b of tools) {
    const needsSel = b.dataset.needsSel === '1';
    b.disabled = !full || (needsSel && !sel) || (b.dataset.needsUnlocked === '1' && sel?.locked);
  }
}

// ---------- Audio Mixer ----------

export function renderMixer(s, can) {
  const list = $('mixer-list');
  if (isBusy(list)) return;
  const full = can(2);
  list.innerHTML = s.audio.map((a) => `
    <li class="mix-row" data-input="${esc(a.name)}">
      <div class="mix-top">
        <span class="label" title="${esc(a.name)}">${esc(a.name)}</span>
        <span class="db">${fmtDb(a.volumeDb)}</span>
      </div>
      <div class="meter${a.muted ? ' muted' : ''}"><b></b></div>
      <div class="mix-controls">
        <input type="range" min="-60" max="0" step="0.1" value="${Math.max(a.volumeDb, -60)}" data-volume="${esc(a.name)}" ${full ? '' : 'disabled'} aria-label="Volume for ${esc(a.name)}">
        <button class="icon-btn mute${a.muted ? ' on' : ''}" data-mute="${esc(a.name)}" data-muted="${a.muted}" title="${a.muted ? 'Unmute' : 'Mute'}" ${full ? '' : 'disabled'}>${a.muted ? ICON.speakerOff : ICON.speaker}</button>
      </div>
    </li>`).join('') || '<li class="empty">No audio sources.</li>';
}

export function renderMeters(m) {
  const levels = new Map(m.map(([name, mag]) => [name, mag]));
  for (const row of $('mixer-list').querySelectorAll('.mix-row')) {
    const mag = levels.get(row.dataset.input) || 0;
    const db = mag > 0 ? 20 * Math.log10(mag) : -60;
    const pct = Math.min(Math.max((db + 60) / 60, 0), 1) * 100;
    row.querySelector('.meter b').style.width = `${100 - pct}%`;
  }
}

// ---------- Scene Transitions ----------

export function renderTransitions(s, can) {
  const dock = $('dock-transitions');
  if (isBusy(dock)) return;
  const full = can(2);
  const sel = $('transition-select');
  sel.innerHTML = (s.transitions || []).map((t) => `<option value="${esc(t.name)}" ${t.name === s.transition?.name ? 'selected' : ''}>${esc(t.name)}</option>`).join('');
  sel.disabled = !full;
  const dur = $('transition-duration');
  const fixed = !s.transition || s.transition.fixed || s.transition.durationMs == null;
  dur.value = fixed ? '' : s.transition.durationMs;
  dur.placeholder = fixed ? '—' : '';
  dur.disabled = !full || fixed;
}

// ---------- Controls ----------

export function renderControls(s, can) {
  const full = can(2);
  const set = (id, on, text, title) => {
    const b = $(id);
    b.classList.toggle('on', !!on);
    b.querySelector('span').innerHTML = text;
    b.disabled = !full;
    b.title = full ? title : 'Needs full control';
  };
  set('btn-stream', s.streaming, s.streaming ? `Stop Streaming <em>${esc(shortTime(s.streamTimecode))}</em>` : 'Start Streaming', '');
  set('btn-record', s.recording, s.recording ? `Stop Recording <em>${esc(shortTime(s.recordTimecode))}</em>` : 'Start Recording', '');
  const pause = $('btn-pause');
  pause.classList.toggle('hidden', !s.recording);
  pause.textContent = s.recordPaused ? 'Resume Recording' : 'Pause Recording';
  pause.disabled = !full;
  const vc = $('btn-vcam');
  vc.classList.toggle('hidden', s.virtualCam == null);
  set('btn-vcam', s.virtualCam, s.virtualCam ? 'Stop Virtual Camera' : 'Start Virtual Camera', '');
  set('btn-studio', s.studioMode, 'Studio Mode', 'Edit a preview scene, then send it live with Transition');

  // header status
  $('status-live').classList.toggle('hidden', !s.streaming);
  $('status-live').querySelector('em').textContent = shortTime(s.streamTimecode);
  $('status-rec').classList.toggle('hidden', !s.recording);
  $('status-rec').querySelector('em').textContent = s.recordPaused ? 'paused' : shortTime(s.recordTimecode);
}
