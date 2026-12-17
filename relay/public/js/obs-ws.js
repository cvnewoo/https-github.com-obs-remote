// A small OBS WebSocket (v5) client for the browser, with the same shape as
// obs-websocket-js: connect(url, password, { eventSubscriptions }), call(type, data),
// on(event, fn), disconnect(). Emits 'ConnectionClosed' when the link drops.

async function sha256base64(text) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export class ObsClient {
  constructor() {
    this.ws = null;
    this.handlers = new Map();
    this.pending = new Map();
    this.nextId = 1;
    this.identified = false;
  }

  on(event, fn) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event).add(fn);
  }

  emit(event, data) {
    for (const fn of this.handlers.get(event) || []) {
      try { fn(data); } catch (e) { console.error(e); }
    }
  }

  connect(url, password, { eventSubscriptions } = {}) {
    if (this.ws) this.drop();
    return new Promise((resolve, reject) => {
      let ws;
      try {
        ws = new WebSocket(url, 'obswebsocket.json');
      } catch (e) {
        return reject(Object.assign(new Error(`Can't connect to OBS at ${url}`), { code: 0 }));
      }
      this.ws = ws;
      this.identified = false;
      let settled = false;
      const fail = (err) => { if (!settled) { settled = true; reject(err); } };

      ws.onmessage = async (e) => {
        let msg;
        try { msg = JSON.parse(e.data); } catch { return; }
        const { op, d } = msg;
        if (op === 0) { // Hello
          const identify = { rpcVersion: 1, eventSubscriptions };
          if (d.authentication) {
            if (!password) { fail(Object.assign(new Error('Authentication required'), { code: 4009 })); ws.close(); return; }
            const secret = await sha256base64(password + d.authentication.salt);
            identify.authentication = await sha256base64(secret + d.authentication.challenge);
          }
          ws.send(JSON.stringify({ op: 1, d: identify }));
        } else if (op === 2) { // Identified
          this.identified = true;
          settled = true;
          resolve(d);
        } else if (op === 5) { // Event
          this.emit(d.eventType, d.eventData || {});
        } else if (op === 7) { // RequestResponse
          const p = this.pending.get(d.requestId);
          if (!p) return;
          this.pending.delete(d.requestId);
          if (d.requestStatus.result) p.resolve(d.responseData || {});
          else p.reject(Object.assign(new Error(d.requestStatus.comment || `OBS refused ${d.requestType}`), { code: d.requestStatus.code }));
        }
      };

      ws.onclose = (e) => {
        const err = Object.assign(new Error(e.code === 4009 ? 'Authentication failed' : e.reason || 'connection closed'), { code: e.code });
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
        if (this.ws === ws) this.ws = null;
        const wasIn = this.identified;
        this.identified = false;
        if (!settled) {
          fail(e.code === 4009 || e.code === 1006 || !e.reason
            ? Object.assign(new Error(e.code === 4009 ? 'Authentication failed' : `Can't connect to OBS at ${url}`), { code: e.code })
            : err);
        } else if (wasIn) {
          this.emit('ConnectionClosed', err);
        }
      };
    });
  }

  call(requestType, requestData) {
    if (!this.ws || !this.identified) return Promise.reject(new Error('Not connected to OBS'));
    const requestId = String(this.nextId++);
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      this.ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
    });
  }

  drop() {
    const ws = this.ws;
    this.ws = null;
    this.identified = false;
    if (ws) { ws.onclose = null; ws.onmessage = null; ws.close(); }
    for (const p of this.pending.values()) p.reject(new Error('disconnected'));
    this.pending.clear();
  }

  async disconnect() { this.drop(); }
}

// Timers that keep running when the tab is in the background (browsers slow
// timers in hidden tabs to once a second or less, which would stall the preview).
export function workerTimers() {
  const src = `const t=new Map();onmessage=({data:[op,id,ms]})=>{if(op==='set')t.set(id,setTimeout(()=>{t.delete(id);postMessage(id)},ms));else if(op==='clear'){clearTimeout(t.get(id));t.delete(id)}}`;
  let worker;
  try { worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' }))); } catch { return globalThis; }
  const fns = new Map();
  let next = 1;
  worker.onmessage = ({ data: id }) => {
    const fn = fns.get(id);
    fns.delete(id);
    if (fn) fn();
  };
  const timers = {
    setTimeout(fn, ms) { const id = next++; fns.set(id, fn); worker.postMessage(['set', id, Math.max(0, ms || 0)]); return id; },
    clearTimeout(id) { if (id == null) return; fns.delete(id); worker.postMessage(['clear', id]); },
    setInterval(fn, ms) {
      const handle = { id: null };
      const loop = () => { handle.id = timers.setTimeout(loop, ms); fn(); };
      handle.id = timers.setTimeout(loop, ms);
      return handle;
    },
  };
  return timers;
}
