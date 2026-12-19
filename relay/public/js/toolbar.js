// The source toolbar between the picture and the docks, like OBS's: the selected
// source's name, Properties and Filters, and quick controls for its type (camera
// on/off and device, media playback, browser refresh, text, picture).

import { $, esc, toast } from './util.js';
import { attempt, audioDialog, filtersDialog, propertiesDialog } from './dialogs.js';
import { DEVICE_KEY, listOptions, readOption, valueOf } from './fields.js';
import { pickFiles, sendFile } from './files.js';

const MEDIA = new Set(['ffmpeg_source', 'vlc_source', 'slideshow', 'slideshow_v2']);
const clock = (ms) => { const s = Math.max(0, Math.floor((ms || 0) / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

export class Toolbar {
  /** getCtx() gives { conn, state, select } as they are now */
  constructor({ conn, getCtx }) {
    this.conn = conn;
    this.getCtx = getCtx;
    this.el = $('source-bar');
    this.key = '';
    this.item = null;
    this.info = null;
    this.seeking = false;
    this.el.addEventListener('click', (e) => this.click(e));
    this.el.addEventListener('change', (e) => this.change(e));
    this.el.addEventListener('input', (e) => { if (e.target.id === 'bar-seek') this.seeking = true; });
    setInterval(() => this.pollMedia(), 1000);
  }

  /** item: the selected scene item, or null. canEdit: full control. */
  update(item, canEdit) {
    const state = this.getCtx().state;
    const active = state?.inputs.find((i) => i.name === item?.name)?.active;
    const key = item && canEdit ? `${item.name}|${item.kind}|${active}` : canEdit ? 'none' : 'off';
    this.item = item;
    if (key === this.key) return;
    this.key = key;
    this.draw(item, canEdit, active);
  }

  async draw(item, canEdit, active) {
    if (!item || !canEdit) {
      this.el.innerHTML = `<span class="muted small">${canEdit ? 'No source selected. Click one on the picture or in Sources, or drop a picture or video here to add it.' : ''}</span>`;
      return;
    }
    const key = this.key;
    const isInput = item.kind !== 'scene' && !item.isGroup;
    const name = `<b class="bar-name" title="${esc(item.name)}">${esc(item.name)}</b>`;
    const base = `${isInput ? '<button data-bar="props">Properties</button>' : ''}${item.isGroup ? '' : '<button data-bar="filters">Filters</button>'}`;
    let extra = '';
    if (item.kind === 'dshow_input') extra += `<button data-bar="camera" class="${active === false ? 'primary' : ''}">${active === false ? 'Activate' : 'Deactivate'}</button>`;
    if (item.kind === 'browser_source') extra += '<button data-bar="refresh">Refresh</button>';
    if (item.kind === 'image_source') extra += '<button data-bar="picture">Change picture…</button>';
    if (item.kind === 'ffmpeg_source') extra += '<button data-bar="media-file">Change file…</button>';
    if (MEDIA.has(item.kind)) {
      extra += `<span class="bar-media">
        <button class="icon-btn" data-media="play" title="Play" id="bar-play">▶</button>
        <button class="icon-btn" data-media="restart" title="Restart">⟲</button>
        <button class="icon-btn" data-media="stop" title="Stop">■</button>
        ${item.kind === 'ffmpeg_source' ? '' : '<button class="icon-btn" data-media="previous" title="Previous">⏮</button><button class="icon-btn" data-media="next" title="Next">⏭</button>'}
        <input type="range" id="bar-seek" min="0" max="1000" value="0" aria-label="Position in the video" disabled><span class="mono small" id="bar-time"></span></span>`;
    }
    if (this.getCtx().state?.audio.some((a) => a.name === item.name)) extra += '<button data-bar="audio">Audio</button>';
    this.el.innerHTML = name + base + extra + '<span id="bar-more"></span>';

    // the device list and text need asking OBS for
    const deviceKey = DEVICE_KEY[item.kind];
    const isText = /^text_/.test(item.kind);
    if (!deviceKey && !isText) return;
    try {
      const [info, lists] = await Promise.all([
        this.conn.call('getInputSettings', { input: item.name }),
        deviceKey ? this.conn.call('getLists', { input: item.name, properties: [deviceKey] }) : {},
      ]);
      if (this.key !== key) return; // something else was selected meanwhile
      if (deviceKey && lists[deviceKey]) {
        $('bar-more').innerHTML = `<select id="bar-device" aria-label="Device">${listOptions(lists[deviceKey], valueOf(info.settings, info.defaults, deviceKey))}</select>`;
      } else if (isText) {
        $('bar-more').innerHTML = `<input type="text" id="bar-text" aria-label="Text" value="${esc((info.settings.text || '').replace(/\n/g, ' ⏎ '))}">`;
      }
    } catch { /* the buttons still work */ }
  }

  async change(e) {
    const input = this.item?.name;
    if (!input) return;
    if (e.target.id === 'bar-device') {
      const v = readOption(e.target);
      if (v !== undefined) attempt(this.conn.call('setInputSettings', { input, settings: { [DEVICE_KEY[this.item.kind]]: v } }), 'Device changed');
    } else if (e.target.id === 'bar-text') {
      attempt(this.conn.call('setInputSettings', { input, settings: { text: e.target.value.replace(/ ?⏎ ?/g, '\n') } }), 'Saved');
    } else if (e.target.id === 'bar-seek') {
      this.seeking = false;
      attempt(this.conn.call('mediaSeek', { input, ms: (Number(e.target.value) / 1000) * (this.duration || 0) }));
    }
  }

  async click(e) {
    const b = e.target.closest('button');
    const item = this.item;
    if (!b || !item) return;
    const ctx = this.getCtx();
    if (b.dataset.media) {
      const act = b.dataset.media === 'play' && this.playing ? 'pause' : b.dataset.media;
      await attempt(this.conn.call('mediaAction', { input: item.name, do: act }));
      return setTimeout(() => this.pollMedia(), 150);
    }
    switch (b.dataset.bar) {
      case 'props': propertiesDialog(ctx, item.name); break;
      case 'filters': filtersDialog(ctx, item.name); break;
      case 'audio': audioDialog(ctx, item.name); break;
      case 'refresh': attempt(this.conn.call('refreshBrowser', { input: item.name }), 'Refreshed'); break;
      case 'camera': {
        const off = ctx.state.inputs.find((i) => i.name === item.name)?.active === false;
        b.disabled = true;
        if (!await attempt(this.conn.call('setCameraActive', { input: item.name, active: off }), off ? 'Camera on' : 'Camera off')) b.disabled = false;
        break;
      }
      case 'picture': case 'media-file': {
        const media = b.dataset.bar === 'media-file';
        const [file] = await pickFiles(media ? 'video/*,audio/*,.mkv,.flv,.ts' : 'image/*');
        if (!file) return;
        try {
          const got = await sendFile(this.conn, file, { needPath: !media });
          const settings = !media ? { file: got.path } : got.path ? { is_local_file: true, local_file: got.path } : { is_local_file: false, input: got.url };
          await this.conn.call('setInputSettings', { input: item.name, settings });
          toast(got.temporary ? 'Changed, but only until this site restarts' : 'Changed');
        } catch (err) { toast(err.message, true, 7000); }
        break;
      }
    }
  }

  async pollMedia() {
    const item = this.item;
    if (!item || !MEDIA.has(item.kind) || !$('bar-seek') || document.hidden) return;
    const m = await this.conn.call('getMedia', { input: item.name }).catch(() => null);
    const seek = $('bar-seek');
    if (!m || !seek || this.item?.name !== item.name) return;
    this.playing = m.state === 'OBS_MEDIA_STATE_PLAYING';
    this.duration = m.duration;
    $('bar-play').textContent = this.playing ? '⏸' : '▶';
    $('bar-play').title = this.playing ? 'Pause' : 'Play';
    seek.disabled = !m.duration || m.duration < 0;
    if (!this.seeking && m.duration > 0) seek.value = Math.round(((m.cursor || 0) / m.duration) * 1000);
    $('bar-time').textContent = m.duration > 0 ? `${clock(m.cursor)} / ${clock(m.duration)}` : '';
  }
}
