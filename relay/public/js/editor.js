// The canvas editor: draws a box over each visible source on top of the live
// picture, and lets you select, drag and resize them like in OBS.
//
// All maths is in OBS canvas pixels (e.g. 1920×1080). A source's on-screen box
// comes from its transform: its position is the point given by its alignment
// (top-left by default), and its size is either its bounding box or its source
// size (minus crop) times its scale.

import { esc } from './util.js';

const hasBounds = (t) => t.boundsType && t.boundsType !== 'OBS_BOUNDS_NONE';

function contentSize(t) {
  return {
    cw: Math.max(0, (t.sourceWidth || 0) - (t.cropLeft || 0) - (t.cropRight || 0)),
    ch: Math.max(0, (t.sourceHeight || 0) - (t.cropTop || 0) - (t.cropBottom || 0)),
  };
}

// How far the box's top-left corner is from the position point. A mirrored source
// (minus scale, no bounding box) is drawn on the other side of that point.
function anchorOffset(t, w, h) {
  const a = t.alignment ?? 5;
  const flipX = !hasBounds(t) && t.scaleX < 0, flipY = !hasBounds(t) && t.scaleY < 0;
  const ax = a & 1 ? 0 : a & 2 ? w : w / 2, ay = a & 4 ? 0 : a & 8 ? h : h / 2;
  return { ax: flipX ? w - ax : ax, ay: flipY ? h - ay : ay };
}

/** Where the middle of a source is on the canvas, with its rotation. */
function middleOf(t) {
  const b = boxOf(t);
  const r = ((t.rotation || 0) * Math.PI) / 180;
  const x = b.x + b.w / 2 - t.positionX, y = b.y + b.h / 2 - t.positionY;
  return { x: t.positionX + x * Math.cos(r) - y * Math.sin(r), y: t.positionY + x * Math.sin(r) + y * Math.cos(r) };
}

/** Adds to a change whatever move keeps the source's middle where it was. */
function keepMiddle(t, patch) {
  const before = middleOf(t), after = middleOf({ ...t, ...patch });
  return { ...patch, positionX: t.positionX + before.x - after.x, positionY: t.positionY + before.y - after.y };
}

/** The box a source covers on the canvas (ignoring rotation). */
export function boxOf(t) {
  const { cw, ch } = contentSize(t);
  const w = hasBounds(t) ? t.boundsWidth : Math.abs(cw * (t.scaleX ?? 1));
  const h = hasBounds(t) ? t.boundsHeight : Math.abs(ch * (t.scaleY ?? 1));
  const { ax, ay } = anchorOffset(t, w, h);
  return { x: t.positionX - ax, y: t.positionY - ay, w, h };
}

/** The transform changes that put a source's box at x, y with size w × h. */
export function transformForBox(t, x, y, w, h) {
  const out = {};
  if (hasBounds(t)) {
    out.boundsWidth = Math.max(1, w);
    out.boundsHeight = Math.max(1, h);
  } else {
    const { cw, ch } = contentSize(t);
    if (cw > 0) out.scaleX = (w / cw) * Math.sign(t.scaleX || 1);
    if (ch > 0) out.scaleY = (h / ch) * Math.sign(t.scaleY || 1);
  }
  const { ax, ay } = anchorOffset(t, w, h);
  out.positionX = x + ax;
  out.positionY = y + ay;
  return out;
}

const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
const SNAP_PX = 8;          // snap distance, in screen pixels
const SEND_EVERY_MS = 50;   // how often to send changes while dragging
const HOLD_MS = 600;        // keep our own position this long after OBS accepted it, while its own update arrives

export class Editor {
  /**
   * onSelect(id|null)      selection changed
   * onChange(id, patch)    send a transform change to OBS
   *                        (returns a promise that settles once OBS has answered)
   * onOpen(id)             double-clicked a source
   * onSettled()            OBS caught up with our change: draw its own state again
   */
  constructor({ onSelect, onChange, onOpen, onSettled }) {
    this.onSelect = onSelect;
    this.onChange = onChange;
    this.onOpen = onOpen;
    this.onSettled = onSettled;
    this.overlay = null;
    this.items = [];
    this.canvas = { width: 1920, height: 1080 };
    this.scene = null;
    this.canEdit = false;
    this.selected = null;
    this.drag = null;
    this.hold = null;
    this.sendTimer = null;
    this.pendingPatch = null;
  }

  attach(overlay) {
    if (this.overlay === overlay) return;
    if (this.overlay) this.overlay.replaceChildren();
    this.overlay = overlay;
    if (!overlay) return;
    if (!overlay.dataset.wired) {
      overlay.dataset.wired = '1';
      overlay.addEventListener('pointerdown', (e) => this.overlay === overlay && this.pointerDown(e));
      overlay.addEventListener('pointermove', (e) => this.overlay === overlay && this.pointerMove(e));
      overlay.addEventListener('pointerup', (e) => this.overlay === overlay && this.pointerUp(e));
      overlay.addEventListener('pointercancel', (e) => this.overlay === overlay && this.pointerUp(e));
      overlay.addEventListener('dblclick', (e) => {
        const box = e.target.closest('.box');
        if (box && this.overlay === overlay) this.onOpen(Number(box.dataset.id));
      });
    }
    this.render();
  }

  setState(scene, items, canvas, canEdit) {
    if (scene !== this.scene) { this.selected = null; this.hold = null; }
    this.scene = scene;
    this.canvas = canvas;
    this.canEdit = canEdit;
    this.items = (items || []).map((it) => {
      if (this.drag && this.drag.id === it.id) return { ...it, transform: this.drag.t };
      if (this.hold && this.hold.id === it.id) return { ...it, transform: this.hold.t };
      return it;
    });
    if (this.selected != null && !this.items.some((i) => i.id === this.selected)) this.selected = null;
    if (!this.drag) this.render();
  }

  select(id) {
    if (this.selected === id) return;
    this.selected = id;
    this.render();
    this.onSelect(id);
  }

  item(id) { return this.items.find((i) => i.id === id); }

  // ---------- drawing ----------

  render() {
    if (!this.overlay) return;
    const { width: cw, height: ch } = this.canvas;
    const pct = (v, of) => `${(v / of) * 100}%`;
    // bottom-most first, so the top source is last and gets the click
    const drawn = [...this.items].reverse().filter((it) => it.enabled && it.transform && boxOf(it.transform).w > 0);
    this.overlay.innerHTML = drawn.map((it) => {
      const t = it.transform;
      const b = boxOf(t);
      const sel = it.id === this.selected;
      const resizable = sel && this.canEdit && !it.locked && !t.rotation;
      const origin = `${pct(t.positionX - b.x, b.w || 1)} ${pct(t.positionY - b.y, b.h || 1)}`;
      return `<div class="box${sel ? ' selected' : ''}${it.locked ? ' locked' : ''}" data-id="${it.id}"
        style="left:${pct(b.x, cw)};top:${pct(b.y, ch)};width:${pct(b.w, cw)};height:${pct(b.h, ch)};${t.rotation ? `transform:rotate(${t.rotation}deg);transform-origin:${origin};` : ''}">
        ${sel ? `<span class="box-label">${esc(it.name)}${it.locked ? ' · locked' : ''}</span>` : ''}
        ${resizable ? HANDLES.map((h) => `<i class="handle h-${h}" data-h="${h}"></i>`).join('') : ''}
      </div>`;
    }).join('') + '<div class="guide guide-v hidden"></div><div class="guide guide-h hidden"></div>';
  }

  moveBox(id, t) {
    const el = this.overlay?.querySelector(`.box[data-id="${id}"]`);
    if (!el) return;
    const b = boxOf(t);
    const { width: cw, height: ch } = this.canvas;
    el.style.left = `${(b.x / cw) * 100}%`;
    el.style.top = `${(b.y / ch) * 100}%`;
    el.style.width = `${(b.w / cw) * 100}%`;
    el.style.height = `${(b.h / ch) * 100}%`;
  }

  showGuides(x, y) {
    const v = this.overlay.querySelector('.guide-v');
    const h = this.overlay.querySelector('.guide-h');
    if (!v || !h) return;
    v.classList.toggle('hidden', x == null);
    h.classList.toggle('hidden', y == null);
    if (x != null) v.style.left = `${(x / this.canvas.width) * 100}%`;
    if (y != null) h.style.top = `${(y / this.canvas.height) * 100}%`;
  }

  // ---------- pointer ----------

  toCanvas(e) {
    const r = this.overlay.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) / r.width) * this.canvas.width,
      y: ((e.clientY - r.top) / r.height) * this.canvas.height,
      perPx: this.canvas.width / r.width, // canvas pixels per screen pixel
    };
  }

  pointerDown(e) {
    if (e.button !== 0) return;
    const handle = e.target.closest('.handle');
    const boxEl = e.target.closest('.box');
    if (!boxEl) { this.select(null); return; }
    const id = Number(boxEl.dataset.id);
    this.select(id);
    const it = this.item(id);
    if (!it || !this.canEdit || it.locked) return;
    if (handle && it.transform.rotation) return;
    e.preventDefault();
    this.overlay.setPointerCapture(e.pointerId);
    this.drag = {
      id,
      mode: handle ? 'resize' : 'move',
      handle: handle?.dataset.h,
      start: this.toCanvas(e),
      t0: { ...it.transform },
      box0: boxOf(it.transform),
      t: { ...it.transform },
      moved: false,
    };
  }

  pointerMove(e) {
    const d = this.drag;
    if (!d) return;
    const p = this.toCanvas(e);
    const dx = p.x - d.start.x, dy = p.y - d.start.y;
    if (!d.moved && Math.hypot(dx / p.perPx, dy / p.perPx) < 3) return; // ignore tiny wobbles on click
    d.moved = true;
    const snapDist = e.altKey ? 0 : SNAP_PX * p.perPx;
    const { width: cw, height: ch } = this.canvas;
    let patch;

    if (d.mode === 'move') {
      let x = d.box0.x + dx, y = d.box0.y + dy;
      const { w, h } = d.box0;
      const sx = snap1D(x, w, cw, snapDist), sy = snap1D(y, h, ch, snapDist);
      x += sx.delta; y += sy.delta;
      this.showGuides(sx.line, sy.line);
      patch = { positionX: d.t0.positionX + (x - d.box0.x), positionY: d.t0.positionY + (y - d.box0.y) };
    } else {
      let { x, y, w, h } = d.box0;
      const hd = d.handle;
      let right = x + w, bottom = y + h;
      if (hd.includes('e')) right = snapEdge(right + dx, cw, snapDist);
      if (hd.includes('w')) x = snapEdge(x + dx, cw, snapDist);
      if (hd.includes('s')) bottom = snapEdge(bottom + dy, ch, snapDist);
      if (hd.includes('n')) y = snapEdge(y + dy, ch, snapDist);
      let nw = Math.max(4, right - x), nh = Math.max(4, bottom - y);
      // corners keep the shape unless Shift is held, like OBS
      if (hd.length === 2 && !e.shiftKey && d.box0.w > 0 && d.box0.h > 0) {
        const s = Math.max(nw / d.box0.w, nh / d.box0.h);
        nw = d.box0.w * s; nh = d.box0.h * s;
      }
      if (hd.includes('w')) x = d.box0.x + d.box0.w - nw;
      if (hd.includes('n')) y = d.box0.y + d.box0.h - nh;
      patch = transformForBox(d.t0, x, y, nw, nh);
    }

    d.t = { ...d.t0, ...patch };
    this.moveBox(d.id, d.t);
    this.queueSend(d.id, patch);
  }

  pointerUp() {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    this.showGuides(null, null);
    if (d.moved) {
      this.flushSend();
      this.keep(d.id, d.t, this.lastSend);
      const it = this.item(d.id);
      if (it) it.transform = d.t;
    }
    this.render();
  }

  queueSend(id, patch) {
    this.pendingPatch = { id, patch };
    if (!this.sendTimer) this.sendTimer = setTimeout(() => this.flushSend(), SEND_EVERY_MS);
  }

  flushSend() {
    clearTimeout(this.sendTimer);
    this.sendTimer = null;
    if (this.pendingPatch) {
      const { id, patch } = this.pendingPatch;
      this.pendingPatch = null;
      this.lastSend = this.onChange(id, patch);
    }
  }

  /** Shows our own position, not what OBS last said, until OBS has answered and caught up. */
  keep(id, t, answered) {
    const hold = this.hold = { id, t };
    Promise.resolve(answered).finally(() => setTimeout(() => {
      if (this.hold !== hold) return;
      this.hold = null;
      this.onSettled();
    }, HOLD_MS));
  }

  // ---------- tools (keyboard and the Sources dock buttons) ----------

  /** Applies a change computed from the selected source's box; returns false if nothing is selected. */
  apply(fn) {
    const it = this.item(this.selected);
    if (!it || !this.canEdit || it.locked || !it.transform) return false;
    const patch = fn(it.transform, boxOf(it.transform));
    if (!patch) return false;
    it.transform = { ...it.transform, ...patch };
    this.render();
    this.keep(it.id, it.transform, this.onChange(it.id, patch));
    return true;
  }

  nudge(dx, dy) {
    return this.apply((t) => ({ positionX: t.positionX + dx, positionY: t.positionY + dy }));
  }

  fit() {
    const { width: cw, height: ch } = this.canvas;
    return this.apply((t, b) => {
      if (!b.w || !b.h) return null;
      const s = Math.min(cw / b.w, ch / b.h);
      const w = b.w * s, h = b.h * s;
      return transformForBox(t, (cw - w) / 2, (ch - h) / 2, w, h);
    });
  }

  stretch() {
    const { width: cw, height: ch } = this.canvas;
    return this.apply((t) => transformForBox(t, 0, 0, cw, ch));
  }

  /** Mirrors the source in place. axis: 'x' or 'y' */
  flip(axis) {
    const key = axis === 'x' ? 'scaleX' : 'scaleY';
    return this.apply((t) => keepMiddle(t, { [key]: -(t[key] ?? 1) }));
  }

  /** Turns the source around its own middle. */
  rotate(deg) {
    return this.apply((t) => keepMiddle(t, { rotation: ((((t.rotation || 0) + deg + 180) % 360) + 360) % 360 - 180 }));
  }

  center() {
    const { width: cw, height: ch } = this.canvas;
    return this.apply((t, b) => transformForBox(t, (cw - b.w) / 2, (ch - b.h) / 2, b.w, b.h));
  }

  reset() {
    return this.apply(() => ({
      positionX: 0, positionY: 0, rotation: 0, scaleX: 1, scaleY: 1, alignment: 5,
      boundsType: 'OBS_BOUNDS_NONE', cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0,
    }));
  }
}

// Snaps a box's left/centre/right edges to the canvas edges and centre line.
function snap1D(start, size, total, dist) {
  if (!dist) return { delta: 0, line: null };
  let best = null;
  for (const [edge, line] of [[start, 0], [start + size, total], [start + size / 2, total / 2], [start, total / 2], [start + size, total / 2]]) {
    const diff = line - edge;
    if (Math.abs(diff) <= dist && (!best || Math.abs(diff) < Math.abs(best.delta))) best = { delta: diff, line };
  }
  return best || { delta: 0, line: null };
}

function snapEdge(v, total, dist) {
  for (const line of [0, total / 2, total]) if (dist && Math.abs(v - line) <= dist) return line;
  return v;
}
