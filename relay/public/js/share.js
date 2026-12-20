// "Share my OBS": the streamer app, running in the streamer's browser instead
// of as a program. It connects to OBS on this computer, gets a code from the
// relay this page came from, and lets the streamer approve moderators. Every
// moderator command is checked against their role here, before it reaches OBS.

import { $, esc, fmtCode, ROLE_LEVEL, ROLE_LABEL, toast } from './util.js';
import { ObsClient, workerTimers } from './obs-ws.js';
import { createObsControl, createOutbox, createWatchdog } from './obs-control.js';
import { FileSaver } from './share-files.js';

const FPS_CHOICES = [2, 5, 10, 15, 20, 30];
const WIDTH_CHOICES = [480, 640, 960, 1280];
const KEY = 'obsremote.share.';
const store = {
  get: (k, d) => { try { const v = localStorage.getItem(KEY + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => localStorage.setItem(KEY + k, JSON.stringify(v)),
  del: (k) => localStorage.removeItem(KEY + k),
};

const config = {
  obsUrl: store.get('obsUrl', 'ws://127.0.0.1:4455'),
  obsPassword: store.get('obsPassword', ''),
  previewFps: store.get('fps', 15),
  previewWidth: store.get('width', 640),
  previewQuality: 60,
};
let saved = store.get('room', {}); // { code, secret } so a reload keeps the same code

const timers = workerTimers();
const mods = new Map();    // modId -> { id, name, token, role, approved, joinedAt }
// token -> { name, role, until }: people (really: their browsers) who get back in without
// asking. Everyone let in gets a day, so they also get back in if this page reloads while
// nobody is here to click; "Trust this PC" makes it a month.
const DAY_MS = 24 * 60 * 60 * 1000;
const TRUST_DAYS = 30;
const trusted = new Map(store.get('trusted', []).filter(([, t]) => Object.hasOwn(ROLE_LEVEL, t.role)));
const saveTrusted = () => store.set('trusted', [...trusted]);
/** How this browser may come back, or null if it has to ask */
function trustOf(token) {
  const t = token && trusted.get(token);
  if (t && t.until > Date.now()) return t;
  if (t) { trusted.delete(token); saveTrusted(); }
  return null;
}
function trust(token, name, role, days = 1) {
  if (!token) return;
  trusted.set(token, { name, role, until: Math.max(trustOf(token)?.until || 0, Date.now() + days * DAY_MS) });
  saveTrusted();
}
function forget(token) { trusted.delete(token); saveTrusted(); }
const status = { obs: { connected: false, error: '' }, relay: { connected: false, error: '' }, code: '' };
const activity = [];
let obsStarted = false;

function log(text) {
  activity.unshift({ at: Date.now(), text });
  activity.length = Math.min(activity.length, 100);
  render();
}

// ---------- OBS ----------

const client = new ObsClient();
const saver = new FileSaver({ client, getScene: () => obs.state?.programScene, onChange: render });
let wantedFolder = ''; // OBS's recordings folder, the one the streamer is asked to pick

const obs = createObsControl({
  getConfig: () => config,
  broadcast,
  audienceSize: approvedCount,
  canSendPicture: () => outbox.canSendPicture,
  client,
  importFile: (file) => saver.importFile(file, (id) => relaySend({ t: 'file-done', id })),
  timers,
  onStatus: (s) => {
    // in a browser, "can't connect" can also mean the browser stopped this site reaching this computer
    if (/not running/.test(s.error)) s = { ...s, error: `${s.error} If OBS is open with that turned on, your browser may be blocking this page from reaching it: look for a prompt by the address bar about local network or localhost access and click Allow.` };
    status.obs = s;
    render();
    if (s.connected) {
      saver.wantedPath().then((p) => { wantedFolder = p; render(); }, () => {});
      broadcast({ t: 'obs', connected: true });
      if (!relay) connectRelay();
    }
  },
  log,
});

async function handleCommand(msg) {
  const mod = mods.get(msg.modId);
  if (!mod || !mod.approved) return;
  const reply = (ok, extra) => relaySend({ t: 'send', modId: msg.modId, msg: { t: 'result', id: msg.id, ok, ...extra } });
  try {
    const { data, label } = await obs.run(msg.action, msg.args, ROLE_LEVEL[mod.role]);
    if (label) log(`${mod.name} ${label}.`);
    reply(true, data === undefined ? {} : { data });
  } catch (err) {
    reply(false, { error: err.notAllowed ? `Your role (${ROLE_LABEL[mod.role]}) can't do that.` : String(err.message || err) });
  }
}

// ---------- relay (the site this page came from) ----------

let relay = null;
let relayRetry = null;
let relayBackoff = 1000;
const relayUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

function relaySend(msg) {
  if (relay && relay.readyState === WebSocket.OPEN) relay.send(JSON.stringify(msg));
}
// what every moderator sees; droppable messages (pictures, meters) are skipped when the connection is busy
const outbox = createOutbox(relaySend, () => relay?.bufferedAmount || 0);
function broadcast(msg, droppable = false) {
  if (approvedCount() > 0) outbox.broadcast(msg, droppable);
}
function approvedCount() { let n = 0; for (const m of mods.values()) if (m.approved) n++; return n; }

const watchdog = createWatchdog();
timers.setInterval(() => {
  if (!relay || !watchdog.check()) return;
  const dead = relay;
  dead.close(); // may take minutes to report back, so don't wait for it
  dead.onclose();
}, 3000);
window.addEventListener('online', () => { if (!relay && status.obs.connected) connectRelay(); });

function connectRelay() {
  timers.clearTimeout(relayRetry);
  const ws = new WebSocket(relayUrl);
  relay = ws;
  watchdog.start();
  ws.onopen = () => {
    relayBackoff = 1000;
    outbox.reset();
    ws.send(JSON.stringify({ t: 'host-hello', resume: saved.code ? { code: saved.code, secret: saved.secret } : undefined }));
  };
  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (relay !== ws) return;
    watchdog.heard(msg);
    switch (msg.t) {
      case 'room':
        status.relay = { connected: true, error: '' };
        if (status.code && status.code !== msg.code) log(`New code: ${msg.code}`);
        else if (!status.code) log(`Online. Code: ${msg.code}`);
        status.code = msg.code;
        saved = { code: msg.code, secret: msg.secret };
        store.set('room', saved);
        render();
        break;
      case 'join-request': {
        const mod = { id: msg.modId, name: msg.name, token: msg.token, role: null, approved: false, joinedAt: Date.now() };
        mods.set(mod.id, mod);
        const known = trustOf(msg.token);
        if (known) approve(mod.id, known.role, true);
        else { log(`${mod.name} is asking to join.`); notify(`${mod.name} wants to control your OBS`); }
        render();
        break;
      }
      case 'mod-left': {
        const mod = mods.get(msg.modId);
        if (mod) {
          mods.delete(msg.modId);
          log(mod.approved ? `${mod.name} disconnected.` : `${mod.name} stopped waiting.`);
        }
        break;
      }
      case 'got': outbox.confirmed(msg.seq); break;
      case 'cmd':
        handleCommand(msg);
        break;
    }
  };
  ws.onclose = () => {
    if (relay !== ws) return;
    relay = null;
    const was = status.relay.connected;
    status.relay = { connected: false, error: was ? 'Lost the connection to the OBS Remote site. Reconnecting…' : "Can't reach the OBS Remote site. Retrying…" };
    mods.clear();
    render();
    relayRetry = timers.setTimeout(connectRelay, relayBackoff);
    relayBackoff = Math.min(relayBackoff * 2, 15000);
  };
}

function approve(modId, role, automatic = false, days = 1) {
  const mod = mods.get(modId);
  if (!mod || !Object.hasOwn(ROLE_LEVEL, role)) return;
  mod.approved = true;
  mod.role = role;
  if (!automatic) trust(mod.token, mod.name, role, days); // coming back doesn't make it last longer
  relaySend({ t: 'approve', modId, role });
  relaySend({ t: 'send', modId, msg: { t: 'obs', connected: obs.connected } });
  if (obs.state) relaySend({ t: 'send', modId, msg: { t: 'state', state: obs.state } });
  log(automatic ? `${mod.name} reconnected (${ROLE_LABEL[role]}).` : `Let ${mod.name} in (${ROLE_LABEL[role]}).`);
}

// a title flash, so the streamer notices a request while they're in OBS
let flashTimer = null;
function notify(text) {
  if (!document.hidden) return;
  const title = document.title;
  let on = false;
  clearInterval(flashTimer);
  flashTimer = setInterval(() => { document.title = (on = !on) ? `🔔 ${text}` : title; }, 1000);
  document.addEventListener('visibilitychange', () => { clearInterval(flashTimer); document.title = title; }, { once: true });
}

// ---------- page ----------

const joinLink = () => `${location.origin}/?code=${status.code}`;

function render() {
  const o = status.obs;
  $('step1').className = 'step' + (o.connected ? ' done' : '');
  $('step1').textContent = o.connected ? '✓' : '1';
  const st = $('obs-state');
  st.className = 'state ' + (o.connected ? 'ok' : o.error ? 'bad' : '');
  st.textContent = o.connected ? 'Connected to OBS.' : o.error ? o.error : obsStarted ? 'Connecting to OBS…' : '';
  $('obs-connect').textContent = o.connected ? 'Reconnect' : 'Connect';

  const online = o.connected && (status.code || status.relay.error);
  $('card-code').classList.toggle('hidden', !online);
  $('card-people').classList.toggle('hidden', !online);
  $('keepopen').classList.toggle('hidden', !online);
  $('code').textContent = status.code ? fmtCode(status.code) : '······';
  const rs = $('relay-state');
  rs.className = 'state ' + (status.relay.error ? 'bad' : '');
  rs.textContent = status.relay.error || '';

  renderFolder(online);

  const list = [...mods.values()].sort((a, b) => Number(a.approved) - Number(b.approved) || a.joinedAt - b.joinedAt);
  const here = new Set(list.map((m) => m.token));
  const away = [...trusted].map(([token, t], i) => ({ ...t, token, i })).filter((t) => !here.has(t.token) && t.until > Date.now());
  $('people-empty').classList.toggle('hidden', list.length + away.length > 0);
  const until = (t) => new Date(t.until).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const isTrusted = (m) => (trustOf(m.token)?.until || 0) > Date.now() + 2 * DAY_MS;
  $('people').innerHTML = list.map((m) => m.approved ? `
    <li class="person">
      <span class="who"><b>${esc(m.name)}</b> <span class="muted small">is connected${trustOf(m.token) ? `. Can come back without asking until ${until(trustOf(m.token))}` : ''}</span></span>
      <select data-role="${esc(m.id)}" aria-label="What ${esc(m.name)} can do">
        ${Object.entries(ROLE_LABEL).map(([r, l]) => `<option value="${r}" ${r === m.role ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
      ${isTrusted(m) ? '' : `<button data-trust="${esc(m.id)}" title="Lets them back in without asking for ${TRUST_DAYS} days">Trust this PC</button>`}
      <button class="danger" data-kick="${esc(m.id)}">Remove</button>
    </li>` : `
    <li class="person asking">
      <span class="who"><b>${esc(m.name)}</b> <span class="muted small">wants to help</span></span>
      <button class="primary" data-approve="${esc(m.id)}" data-as="full" data-days="${TRUST_DAYS}" title="Full control now, and back in without asking for ${TRUST_DAYS} days">Trust this PC</button>
      <button data-approve="${esc(m.id)}" data-as="full" title="Full control, and back in without asking for a day">Full control</button>
      <button data-approve="${esc(m.id)}" data-as="scenes">Scenes only</button>
      <button data-approve="${esc(m.id)}" data-as="view">View only</button>
      <button class="danger" data-deny="${esc(m.id)}">Deny</button>
    </li>`).join('') + away.map((t) => `
    <li class="person">
      <span class="who"><b>${esc(t.name)}</b> <span class="muted small">isn't connected. Can come back without asking until ${until(t)} (${ROLE_LABEL[t.role]})</span></span>
      <button class="danger" data-forget="${t.i}">Forget</button>
    </li>`).join('');

  $('log').innerHTML = activity.slice(0, 50).map((a) =>
    `<li><time>${new Date(a.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>${esc(a.text)}</li>`).join('');
}

function renderFolder(online) {
  $('card-files').classList.toggle('hidden', !online);
  const ready = saver.state === 'ready';
  $('files-text').textContent = {
    ready: `Pictures and videos your friend adds are saved in ${saver.path}/OBS Remote files.`,
    'ask-again': 'Your browser needs your OK again before it can save files from your friend.',
    none: `Optional. Your friend can already add pictures. To let them add videos that keep working after today, pick your recordings folder: ${wantedFolder || '…'}`,
    unsupported: 'Your friend can add pictures, and short videos that work until this site restarts. To let them add videos that keep working, open this page in Chrome or Edge instead.',
  }[saver.state];
  const b = $('files-choose');
  b.classList.toggle('hidden', ready || saver.state === 'unsupported');
  b.textContent = saver.state === 'ask-again' ? 'Allow' : 'Choose folder';
  b.disabled = saver.state === 'none' && !wantedFolder;
  $('files-state').textContent = saver.error;
}
$('files-choose').addEventListener('click', () => (saver.state === 'ask-again' ? saver.allowAgain() : saver.choose(wantedFolder)));

$('people').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.forget) { // someone who isn't connected now
    const [token, t] = [...trusted][Number(b.dataset.forget)] || [];
    if (t) { forget(token); log(`${t.name} has to ask again next time.`); }
    return render();
  }
  const mod = mods.get(b.dataset.approve || b.dataset.deny || b.dataset.kick || b.dataset.trust);
  if (!mod) return;
  if (b.dataset.trust) { trust(mod.token, mod.name, mod.role, TRUST_DAYS); log(`${mod.name}'s PC is trusted for ${TRUST_DAYS} days.`); }
  else if (b.dataset.approve && !mod.approved) approve(mod.id, b.dataset.as, false, Number(b.dataset.days) || 1);
  else if (b.dataset.deny) { relaySend({ t: 'deny', modId: mod.id }); mods.delete(mod.id); log(`Turned away ${mod.name}.`); }
  else if (b.dataset.kick) {
    relaySend({ t: 'kick', modId: mod.id });
    mods.delete(mod.id);
    forget(mod.token);
    log(`Removed ${mod.name}.`);
  }
  render();
});
$('people').addEventListener('change', (e) => {
  const mod = mods.get(e.target.dataset.role);
  const role = e.target.value;
  if (!mod || !mod.approved || !Object.hasOwn(ROLE_LEVEL, role)) return;
  mod.role = role;
  trust(mod.token, mod.name, role);
  relaySend({ t: 'set-role', modId: mod.id, role });
  log(`${mod.name} is now ${ROLE_LABEL[role]}.`);
});

$('obs-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const pw = $('obs-password').value;
  config.obsUrl = $('obs-url').value.trim() || 'ws://127.0.0.1:4455';
  if (pw) config.obsPassword = pw;
  store.set('obsUrl', config.obsUrl);
  if ($('remember').checked && config.obsPassword) store.set('obsPassword', config.obsPassword);
  else store.del('obsPassword');
  startObs(true);
});
$('remember').addEventListener('change', () => {
  if (!$('remember').checked) store.del('obsPassword');
  else if (config.obsPassword) store.set('obsPassword', config.obsPassword);
});

function startObs(again) {
  obsStarted = true;
  render();
  if (again) obs.reconnect();
  else obs.connect();
}

async function copy(text, what) {
  try { await navigator.clipboard.writeText(text); toast(`${what} copied`); }
  catch { prompt(`Copy the ${what.toLowerCase()}:`, text); }
}
$('copy-link').addEventListener('click', () => status.code && copy(joinLink(), 'Join link'));
$('copy-code').addEventListener('click', () => status.code && copy(status.code, 'Code'));
$('new-code').addEventListener('click', () => {
  if (approvedCount() && !confirm('Make a new code? Everyone connected now will be disconnected.')) return;
  mods.clear();
  trusted.clear();
  store.del('trusted');
  relaySend({ t: 'new-code' });
  render();
});

// live view settings
function fillSelect(id, choices, value, label) {
  $(id).innerHTML = choices.map((c) => `<option value="${c}" ${c === Number(value) ? 'selected' : ''}>${label(c)}</option>`).join('');
}
fillSelect('fps', FPS_CHOICES, config.previewFps, (c) => `${c} fps${c === 15 ? ' (default)' : ''}`);
fillSelect('width', WIDTH_CHOICES, config.previewWidth, (c) => `${c} px wide${c === 640 ? ' (default)' : ''}`);
function bandwidthHint() {
  const kb = Math.round(15 * (config.previewWidth / 640) ** 2 * config.previewFps);
  $('bandwidth').textContent = `Uses about ${kb >= 1000 ? (kb / 1000).toFixed(1) + ' MB' : kb + ' KB'}/s of your upload while someone is connected (double in Studio Mode). Lower it if your stream needs the upload.`;
}
bandwidthHint();
$('fps').addEventListener('change', (e) => { config.previewFps = Number(e.target.value); store.set('fps', config.previewFps); bandwidthHint(); });
$('width').addEventListener('change', (e) => { config.previewWidth = Number(e.target.value); store.set('width', config.previewWidth); bandwidthHint(); });

// Free hosting (Render) puts the site to sleep after 15 minutes without web
// requests, which would cut everyone off; a tiny request every 5 minutes prevents it.
timers.setInterval(() => {
  if (status.relay.connected) fetch('/healthz', { cache: 'no-store' }).catch(() => {});
}, 5 * 60 * 1000);

// Keep going while the streamer is away: a held lock stops the browser freezing this tab
// in the background, and a wake lock keeps the computer awake while the tab is in front.
navigator.locks?.request('sharing', () => new Promise(() => {}));
async function stayAwake() {
  if (document.hidden || !status.relay.connected) return;
  await navigator.wakeLock?.request('screen').catch(() => {}); // refused on low battery, for example
}
document.addEventListener('visibilitychange', stayAwake);
timers.setInterval(stayAwake, 60_000);

window.addEventListener('beforeunload', (e) => {
  if (approvedCount()) { e.preventDefault(); e.returnValue = ''; }
});

// start
$('obs-url').value = config.obsUrl;
if (config.obsPassword) $('obs-password').placeholder = 'Saved in this browser';
render();
saver.restore();
startObs(false); // try straight away: works if OBS has no password, or one was remembered
