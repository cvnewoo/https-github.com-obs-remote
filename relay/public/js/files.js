// Getting files from this computer into the streamer's OBS: pick (or drop) a
// file, send it to the relay, and have the streamer's side fetch it.

import { $, esc, toast, uniqueName } from './util.js';
import { fileExt, fileKind, MAX_FILE_BYTES } from './obs-control.js';

/** Opens the computer's file picker. Resolves with the chosen files, or [] if cancelled. */
export function pickFiles(accept, multiple = false) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept || '';
    input.multiple = multiple;
    input.onchange = () => resolve([...input.files]);
    input.oncancel = () => resolve([]);
    input.click();
  });
}

function progress(name, fraction) {
  const box = $('upload');
  box.classList.toggle('hidden', fraction == null);
  if (fraction == null) return;
  box.querySelector('span').innerHTML = fraction < 1 ? `Sending “${esc(name)}” · ${Math.round(fraction * 100)}%` : `Adding “${esc(name)}” to OBS…`;
  box.querySelector('b').style.width = `${fraction * 100}%`;
}

function put(url, ticket, file, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest(); // fetch can't report upload progress
    x.open('PUT', url);
    x.setRequestHeader('X-Upload-Ticket', ticket);
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    x.onload = () => (x.status === 200 ? resolve() : reject(new Error('The upload failed. Try again.')));
    x.onerror = () => reject(new Error('The upload was cut off. Check your connection and try again.'));
    x.send(file);
  });
}

/**
 * Sends one file. Resolves with { path } when it's saved on the streamer's computer,
 * or { url, width?, height?, temporary? } when their browser couldn't save it.
 * needPath: fail instead of giving a url.
 */
export async function sendFile(conn, file, { needPath = false } = {}) {
  if (!fileKind(file.name)) throw new Error(`“${file.name}” isn't a type of file OBS can use here.`);
  if (file.size > MAX_FILE_BYTES) throw new Error(`“${file.name}” is too big. The limit is ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
  progress(file.name, 0);
  try {
    const { fileId, ticket, name } = await conn.request({ t: 'file', name: file.name, size: file.size });
    await put(`/files/${fileId}`, ticket, file, (f) => progress(file.name, Math.min(f, 0.99)));
    progress(file.name, 1);
    return await conn.call('importFile', { fileId, name, needPath }, 10 * 60 * 1000);
  } finally {
    progress(null, null);
  }
}

/** Adds pictures, videos and sounds to a scene as new sources. Returns the last new scene item's id. */
export async function addFilesToScene({ conn, state }, files) {
  const scene = state.editScene;
  const taken = new Set([...state.inputs.map((i) => i.name), ...state.scenes]);
  let itemId = null;
  for (const file of files) {
    const kind = fileKind(file.name);
    if (kind !== 'image' && kind !== 'media') { toast(`“${file.name}” isn't a picture, video or sound.`, true); continue; }
    try {
      const got = await sendFile(conn, file);
      const name = uniqueName(file.name.slice(0, -fileExt(file.name).length - 1).slice(0, 100) || 'File', taken);
      taken.add(name);
      itemId = (await conn.call('createInput', { scene, name, ...sourceFor(kind, got) }))?.sceneItemId ?? itemId;
      if (got.temporary) toast(`Added “${name}”, but only for now: it stops working when this site restarts. To keep it, ask the streamer to choose a folder on their Share page, then add it again.`, true, 10000);
      else toast(`Added “${name}”`);
    } catch (err) { toast(err.message, true, 7000); }
  }
  return itemId;
}

function sourceFor(kind, got) {
  if (kind === 'media') {
    return { kind: 'ffmpeg_source', settings: got.path ? { is_local_file: true, local_file: got.path } : { is_local_file: false, input: got.url } };
  }
  if (got.path) return { kind: 'image_source', settings: { file: got.path } };
  return { kind: 'browser_source', settings: { url: got.url, width: got.width, height: got.height, css: '' } };
}
