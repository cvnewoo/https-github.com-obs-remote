// Where files from helpers end up when the streamer only has the share page open.
//
// A web page can't save to your PC on its own, so there are three ways, best first:
//  1. The streamer picked their recordings folder on the share page: files are
//     saved there, and OBS uses them like any other file. (Chrome, Edge, Opera.)
//  2. Pictures: the picture itself is packed into the source, so it keeps working
//     with nothing saved anywhere.
//  3. Video and sound: OBS plays it from the relay. That stops working once the
//     relay restarts, so the helper is told it's temporary.

import { fileExt, fileKind } from './obs-control.js';

const SUBFOLDER = 'OBS Remote files';
const MAX_EMBED = 1_400_000;                // Chromium (inside OBS) refuses addresses over 2 MB
const MAX_LINKED = 50 * 1024 * 1024;        // keep temporary videos small: OBS re-downloads them as they loop
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
const randomHex = () => [...crypto.getRandomValues(new Uint8Array(3))].map((b) => b.toString(16).padStart(2, '0')).join('');

// ---------- remembering the folder (IndexedDB can store a folder handle; localStorage can't) ----------

function db(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('obsremote', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => { resolve(req.result); open.result.close(); };
      tx.onerror = () => { reject(tx.error); open.result.close(); };
    };
  });
}

export class FileSaver {
  /** client: the OBS connection; getScene: a scene name that exists; onChange: redraw */
  constructor({ client, getScene, onChange }) {
    this.client = client;
    this.getScene = getScene;
    this.onChange = onChange;
    this.supported = 'showDirectoryPicker' in window;
    this.handle = null;
    this.path = '';
    this.state = this.supported ? 'none' : 'unsupported'; // none | ask-again | ready | unsupported
    this.error = '';
  }

  async restore() {
    if (!this.supported) return;
    const saved = await db('readonly', (s) => s.get('folder')).catch(() => null);
    if (!saved) return;
    this.handle = saved.handle;
    this.path = saved.path;
    const p = await this.handle.queryPermission({ mode: 'readwrite' }).catch(() => 'denied');
    this.state = p === 'granted' ? 'ready' : 'ask-again';
    this.onChange();
  }

  /** The folder the streamer has to pick: OBS can tell us where that one is, and no other. */
  async wantedPath() {
    const { recordDirectory } = await this.client.call('GetRecordDirectory');
    return recordDirectory.replace(/[\\/]+$/, '');
  }

  /** Must run from a click: browsers only show the folder picker then. */
  async choose(path) {
    this.error = '';
    try {
      const handle = await window.showDirectoryPicker({ id: 'obsremote', mode: 'readwrite', startIn: 'videos' });
      // Pages aren't told where a picked folder is. So have OBS save a tiny picture
      // in the folder we mean, and check it turned up in the one that was picked.
      const probe = `obs-remote-check-${randomHex()}.png`;
      await this.client.call('SaveSourceScreenshot', { sourceName: this.getScene(), imageFormat: 'png', imageFilePath: `${path}/${probe}`, imageWidth: 16 });
      const same = await handle.getFileHandle(probe).then(() => true, () => false);
      if (!same) {
        this.error = `That's a different folder. Pick ${path}`;
        return this.onChange();
      }
      await handle.removeEntry(probe).catch(() => {});
      this.handle = handle;
      this.path = path;
      this.state = 'ready';
      await db('readwrite', (s) => s.put({ handle, path }, 'folder')).catch(() => {});
    } catch (err) {
      if (err.name !== 'AbortError') this.error = `Couldn't use that folder: ${err.message}`;
    }
    this.onChange();
  }

  async allowAgain() {
    const p = await this.handle.requestPermission({ mode: 'readwrite' }).catch(() => 'denied');
    if (p === 'granted') this.state = 'ready';
    this.onChange();
  }

  async save(blob, name) {
    const ext = fileExt(name);
    const unique = `${name.slice(0, -ext.length - 1)}-${randomHex()}.${ext}`;
    const dir = await this.handle.getDirectoryHandle(SUBFOLDER, { create: true });
    const out = await (await dir.getFileHandle(unique, { create: true })).createWritable();
    await out.write(blob);
    await out.close();
    return `${this.path}/${SUBFOLDER}/${unique}`;
  }

  /** What createObsControl calls when a helper sends a file. done(id) tells the relay it can delete its copy. */
  async importFile({ id, name, needPath }, done) {
    const link = `${location.origin}/files/${id}/${encodeURIComponent(name)}`;
    if (this.state !== 'ready' && needPath) {
      done(id);
      throw new Error(this.supported
        ? 'This needs the file saved on the streamer’s PC. Ask them to choose a folder under “Files from your helpers” on their Share page.'
        : 'This needs the file saved on the streamer’s PC, which their browser can’t do. Ask them to open the Share page in Chrome or Edge.');
    }
    if (this.state !== 'ready' && fileKind(name) === 'media') {
      const head = await fetch(link, { method: 'HEAD' });
      if (Number(head.headers.get('content-length')) > MAX_LINKED) {
        done(id);
        throw new Error('Videos over 50 MB need saving on the streamer’s PC. Ask them to choose a folder under “Files from your helpers” on their Share page.');
      }
      return { url: link, temporary: true };
    }

    const res = await fetch(link);
    if (!res.ok) throw new Error("The file didn't arrive. Try again.");
    const blob = new Blob([await res.arrayBuffer()], { type: MIME[fileExt(name)] || 'application/octet-stream' });
    if (this.state === 'ready') {
      try {
        const path = await this.save(blob, name);
        done(id);
        return { path };
      } catch (err) {
        throw new Error(`Couldn't save the file on the streamer's PC: ${err.message}`);
      }
    }
    const packed = await embedImage(blob);
    if (packed) { done(id); return packed; }
    return { ...await pageFor(link, blob), temporary: true }; // a big animated GIF
  }
}

// ---------- pictures packed into a browser source ----------

function dataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

const page = (src) => `data:text/html;charset=utf-8,<!DOCTYPE html><body style="margin:0;overflow:hidden;background:transparent"><img style="width:100vw;height:100vh;object-fit:contain;display:block" src="${src}">`;

async function sizeOf(blob) {
  const bmp = await createImageBitmap(blob).catch(() => { throw new Error("That picture can't be opened. Try saving it as PNG or JPG."); });
  return bmp;
}

async function pageFor(src, blob) {
  const { width, height } = await sizeOf(blob);
  return { url: page(src), width, height };
}

/** The picture as a self-contained address for a browser source, or null if it can't be made small enough. */
async function embedImage(blob) {
  const bmp = await sizeOf(blob);
  const { width, height } = bmp;
  if (blob.size <= MAX_EMBED) return { url: page(await dataUrl(blob)), width, height };
  if (blob.type === 'image/gif') return null; // redrawing it would lose the animation
  for (let scale = Math.min(1, 1920 / Math.max(width, height)); scale > 0.1; scale *= 0.75) {
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
    const small = await canvas.convertToBlob({ type: 'image/webp', quality: 0.9 });
    if (small.size <= MAX_EMBED) return { url: page(await dataUrl(small)), width: w, height: h };
  }
  return null;
}
