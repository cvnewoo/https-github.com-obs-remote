// The dashboard's connection to the relay: joining with a code, reconnecting,
// and sending commands to the streamer's app.

import { toast } from './util.js';

const GIVE_UP_MS = 12 * 60 * 1000;

// token lets the streamer's app recognise you after a dropped connection
const token = localStorage.getItem('obsremote.token') || (() => {
  const t = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
  localStorage.setItem('obsremote.token', t);
  return t;
})();

export class Connection {
  /**
   * handlers: onWaiting(), onApproved(role, code), onRole(role), onMessage(msg),
   *           onLost(text), onEnded(text)   (onEnded: back to the join screen)
   */
  constructor(handlers) {
    this.h = handlers;
    this.ws = null;
    this.session = null;
    this.everApproved = false;
    this.leaving = false;
    this.retryDelay = 2000;
    this.lostSince = 0;
    this.timer = null;
    this.seq = 0;
    this.pending = new Map();
  }

  join(code, name) {
    this.session = { code, name };
    this.leaving = false;
    clearTimeout(this.timer);
    const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    this.ws = sock;
    let endReason = null;

    sock.onopen = () => sock.send(JSON.stringify({ t: 'join', code, name, token }));
    sock.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      switch (msg.t) {
        case 'waiting': this.h.onWaiting(this.everApproved); break;
        case 'approved':
          this.everApproved = true;
          this.lostSince = 0;
          this.retryDelay = 2000;
          this.h.onApproved(msg.role, code);
          break;
        case 'role': this.h.onRole(msg.role); break;
        case 'result': {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (p) msg.ok ? p.resolve(msg.data) : p.reject(new Error(msg.error || 'That did not work.'));
          break;
        }
        case 'error': endReason = { kind: msg.code === 'NO_ROOM' ? 'no-room' : 'error', code: msg.code, text: msg.error }; break;
        case 'denied': endReason = { kind: 'final', text: 'The streamer said no.' }; break;
        case 'kicked': endReason = { kind: 'final', text: 'The streamer removed you.' }; break;
        case 'ended': endReason = { kind: 'final', text: msg.reason || 'The session ended.' }; break;
        case 'host-offline': endReason = { kind: 'offline' }; break;
        case 'frame':
          if (msg.seq) sock.send(JSON.stringify({ t: 'seen', seq: msg.seq })); // lets the relay pace the pictures to this connection
          this.h.onMessage(msg);
          break;
        default: this.h.onMessage(msg);
      }
    };
    sock.onclose = () => {
      if (this.ws !== sock || this.leaving) return;
      this.ws = null;
      for (const p of this.pending.values()) p.reject(new Error('Connection lost.'));
      this.pending.clear();
      if (endReason?.kind === 'final') return this.end(endReason.text);
      if (!this.everApproved) return this.end(endReason?.text || "Couldn't reach the server. Check your connection and try again.");
      // we were in: keep trying, slowing down, and give up once the stream has clearly gone away
      if (endReason?.code === 'RATE_LIMITED') return this.end(endReason.text);
      if (!this.lostSince) this.lostSince = Date.now();
      if (Date.now() - this.lostSince > GIVE_UP_MS) {
        return this.end("The streamer's app has been offline for a while. Ask them for the code again when they're back.");
      }
      this.h.onLost(endReason?.kind === 'offline' || endReason?.kind === 'no-room'
        ? "The streamer's app went offline. Reconnecting when it's back…"
        : 'Connection lost. Reconnecting…');
      this.retryDelay = Math.min(this.retryDelay * 1.6, 30000);
      this.timer = setTimeout(() => this.join(this.session.code, this.session.name), this.retryDelay);
    };
  }

  leave() {
    this.leaving = true;
    clearTimeout(this.timer);
    if (this.ws) this.ws.close();
    this.ws = null;
    this.end('');
  }

  end(text) {
    clearTimeout(this.timer);
    this.session = null;
    this.everApproved = false;
    this.lostSince = 0;
    this.retryDelay = 2000;
    this.h.onEnded(text);
  }

  /** Runs a command in OBS. Resolves with any data it returns; rejects with a readable error. */
  call(action, args = {}, timeoutMs = 15000) {
    return this.request({ t: 'cmd', action, args }, timeoutMs);
  }

  /** Sends any message that gets a 'result' back (t: 'cmd' goes to OBS, t: 'file' to the relay). */
  request(msg, timeoutMs = 15000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Not connected right now.'));
    const id = ++this.seq;
    this.ws.send(JSON.stringify({ ...msg, id }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('OBS took too long to answer.'));
      }, timeoutMs);
    });
  }

  /** Like call(), but shows a message instead of throwing when it fails. */
  act(action, args = {}) {
    return this.call(action, args).catch((err) => { toast(err.message, true); throw err; }).catch(() => undefined);
  }
}
