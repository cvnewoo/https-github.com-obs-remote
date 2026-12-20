// Everything that talks to OBS: keeping a picture of OBS's state for the
// moderators, the live preview frames, audio meters, and the commands
// moderators may run (each with the role level it needs).

// This file runs in two places: in the Node streamer app, and in the browser on
// the relay's "Share my OBS" page. So it imports nothing; the caller hands it an
// OBS client (obs-websocket-js in Node, js/obs-ws.js in the browser) and timers.

// OBS event groups: all the normal ones, plus audio meters and source moves
const EVENT_SUBSCRIPTIONS = 2047 | (1 << 16) | (1 << 19);
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

// Fields of a scene item's transform that moderators see and may change.
const TRANSFORM_FIELDS = [
  'positionX', 'positionY', 'rotation', 'scaleX', 'scaleY', 'alignment',
  'boundsType', 'boundsAlignment', 'boundsWidth', 'boundsHeight',
  'cropLeft', 'cropRight', 'cropTop', 'cropBottom', 'sourceWidth', 'sourceHeight',
];
const SETTABLE_TRANSFORM = new Set(TRANSFORM_FIELDS.filter((f) => f !== 'sourceWidth' && f !== 'sourceHeight'));

function pickTransform(t = {}) {
  const out = {};
  for (const f of TRANSFORM_FIELDS) if (t[f] !== undefined) out[f] = t[f];
  return out;
}

function cleanTransform(t) {
  if (!t || typeof t !== 'object') throw new Error('Missing transform');
  const out = {};
  for (const [k, v] of Object.entries(t)) {
    if (!SETTABLE_TRANSFORM.has(k)) continue;
    if (k === 'boundsType') {
      if (typeof v === 'string' && /^OBS_BOUNDS_[A-Z_]+$/.test(v)) out[k] = v;
    } else if (Number.isFinite(Number(v))) {
      out[k] = Number(v);
    }
  }
  if (out.boundsWidth !== undefined) out.boundsWidth = Math.max(1, out.boundsWidth);
  if (out.boundsHeight !== undefined) out.boundsHeight = Math.max(1, out.boundsHeight);
  for (const c of ['cropLeft', 'cropRight', 'cropTop', 'cropBottom']) if (out[c] !== undefined) out[c] = Math.max(0, Math.round(out[c]));
  return out;
}

const str = (v, what = 'name') => {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`Missing ${what}.`);
  return v;
};
const int = (v, what = 'id') => {
  const n = Number(v);
  if (!Number.isInteger(n)) throw new Error(`Bad ${what}.`);
  return n;
};

// Files moderators may send: pictures, video, sound, LUTs and plain text. Nothing that can run.
const FILE_EXTS = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'],
  media: ['mp4', 'mov', 'mkv', 'webm', 'flv', 'avi', 'ts', 'm4v', 'mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'opus'],
  other: ['cube', 'txt'],
};
export const MAX_FILE_BYTES = 200 * 1024 * 1024;
export const fileExt = (name) => /\.([a-z0-9]+)$/i.exec(String(name ?? ''))?.[1].toLowerCase() || '';
/** 'image' | 'media' | 'other', or null if this type of file isn't accepted */
export function fileKind(name) {
  const ext = fileExt(name);
  return Object.keys(FILE_EXTS).find((k) => FILE_EXTS[k].includes(ext)) || null;
}
/** A plain file name with no folders or odd characters; throws if the type isn't accepted. */
export function safeFileName(name) {
  if (!fileKind(name)) throw new Error("That type of file can't be added. Use a picture, video, sound, LUT (.cube) or text file.");
  const base = String(name).replace(/\.[a-z0-9]+$/i, '').normalize('NFKD').replace(/[^A-Za-z0-9_ -]+/g, '').trim().slice(0, 60) || 'file';
  return `${base}.${fileExt(name)}`;
}

// Profile settings moderators may read and change (Settings → Output in OBS's Simple mode).
const OUTPUT_PARAMS = {
  videoBitrate: ['SimpleOutput', 'VBitrate'],
  audioBitrate: ['SimpleOutput', 'ABitrate'],
  recQuality: ['SimpleOutput', 'RecQuality'],
  recFormat: ['SimpleOutput', 'RecFormat2'],
};
const SPECIAL_INPUTS = ['desktop1', 'desktop2', 'mic1', 'mic2', 'mic3', 'mic4'];
const CAMERA_KIND = 'dshow_input'; // the only camera type with OBS's Activate/Deactivate button

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

/**
 * Decides when the next picture may be sent, so pictures never pile up on a slow
 * connection (button presses would have to wait behind them). The other end
 * confirms each one; only a few may be unconfirmed, fewer when confirmations slow down.
 */
export function createGate({ max = 8, now = Date.now } = {}) {
  const GIVE_UP_MS = 5000;
  const unconfirmed = new Map(); // seq -> when it was sent
  let allowed = Math.min(2, max), recent = [], firstSentAt = 0, answers = false;
  return {
    get open() {
      const oldest = unconfirmed.values().next().value;
      if (oldest !== undefined && now() - oldest > GIVE_UP_MS) { unconfirmed.clear(); allowed = 1; }
      if (!answers && firstSentAt && now() - firstSentAt > GIVE_UP_MS) return true; // the other end is an older version that never confirms
      return unconfirmed.size < Math.floor(allowed);
    },
    sent(seq) { firstSentAt ||= now(); unconfirmed.set(seq, now()); },
    confirmed(seq) {
      if (!unconfirmed.has(seq)) return;
      answers = true;
      const took = now() - unconfirmed.get(seq);
      unconfirmed.delete(seq);
      recent = [...recent.slice(-59), took];
      allowed = took > Math.min(...recent) + 100 ? Math.max(1, allowed * 0.7) : Math.min(max, allowed + 1 / allowed);
    },
    reset() { unconfirmed.clear(); allowed = Math.min(2, max); recent = []; firstSentAt = 0; answers = false; },
  };
}

/**
 * Notices a connection that died without closing (wifi dropped, computer slept): the
 * relay sends something at least every 10 seconds, so 25 seconds of silence means it's gone.
 * heard() on every message; check() regularly, true once when the connection is dead.
 */
export function createWatchdog({ silentMs = 25_000, now = Date.now } = {}) {
  let last = 0, watching = false, pings = false; // an older relay answers but never pings, so silence means nothing there
  return {
    start() { last = now(); watching = true; }, // no answer at all is a dead connection too
    heard(msg) { last = now(); pings ||= msg.t === 'ping'; watching = pings; },
    check() {
      if (!watching || now() - last < silentMs) return false;
      watching = false;
      return true;
    },
  };
}

/**
 * Sends what all moderators see through the relay without flooding the connection:
 * pictures are skipped, and only the newest state waits, while it's busy.
 * @param {(msg: object) => void} send  sends a message to the relay
 * @param {() => number} backlog  bytes still waiting to leave this computer
 */
export function createOutbox(send, backlog = () => 0) {
  const pictures = createGate(), states = createGate({ max: 2 });
  let seq = 0, waiting = null;
  const through = (gate, msg, drop) => { gate.sent(++seq); send({ t: 'broadcast', msg: { ...msg, seq }, seq, drop: drop || undefined }); };
  const flush = () => { if (waiting && states.open) { const m = waiting; waiting = null; through(states, m); } };
  return {
    get canSendPicture() { return pictures.open && backlog() < 1_000_000; },
    broadcast(msg, droppable = false) {
      flush();
      if (msg.t === 'state') { waiting = msg; return flush(); }
      if (droppable && backlog() > 1_000_000) return;
      if (msg.t === 'frame') { if (pictures.open) through(pictures, msg, true); return; }
      send({ t: 'broadcast', msg, drop: droppable || undefined });
    },
    confirmed(n) { pictures.confirmed(n); states.confirmed(n); flush(); },
    reset() { pictures.reset(); states.reset(); waiting = null; },
  };
}

/**
 * @param {object} opts
 * @param {() => object} opts.getConfig
 * @param {(msg: object, droppable?: boolean) => void} opts.broadcast  send to all approved moderators
 * @param {() => number} opts.audienceSize  how many moderators are watching
 * @param {() => boolean} [opts.canSendPicture]  false while the connection is still busy with earlier pictures
 * @param {(status: {connected: boolean, error: string}) => void} opts.onStatus
 * @param {(text: string) => void} opts.log
 * @param {object} opts.client  an OBS WebSocket client: connect(url, password, {eventSubscriptions}), call, on, disconnect
 * @param {(file: {id: string, name: string, needPath: boolean}) => Promise<object>} [opts.importFile]
 *   fetches a file a moderator uploaded; gives { path } on this computer, or { url, ... } where that isn't possible
 * @param {object} [opts.timers]  setTimeout/clearTimeout/setInterval to use (the browser passes ones that keep running in a background tab)
 * @param {boolean} [opts.debug]  print timings
 */
export function createObsControl({ getConfig, broadcast, audienceSize, canSendPicture = () => true, onStatus, log, client, importFile, timers = globalThis, debug = false }) {
  const obs = client;
  const DEBUG = debug;
  const setTimeout = (fn, ms) => timers.setTimeout(fn, ms);
  const clearTimeout = (id) => timers.clearTimeout(id);
  const setInterval = (fn, ms) => timers.setInterval(fn, ms);
  let connected = false;
  let retryTimer = null;
  let S = null; // the state moderators see

  // caches that are slow to rebuild, refreshed only when they can have changed
  let inputs = [];        // [{ name, kind }]
  let audio = [];         // [{ name, muted, volumeDb }]
  let transitions = [];   // [{ name, kind, fixed }]
  let canvas = { width: 1920, height: 1080 };
  let inputsStale = true;
  let transitionsStale = true;
  let pendingProgram = null; // { name, until } while a scene we switched to is still transitioning in

  // ---------- connection ----------

  function errorText(err) {
    const msg = String((err && err.message) || err);
    if (/auth/i.test(msg) || err?.code === 4009) {
      return getConfig().obsPassword
        ? 'Wrong OBS WebSocket password. Copy it again from OBS → Tools → WebSocket Server Settings → Show Connect Info, paste it below and save.'
        : 'OBS needs its WebSocket password. Copy it from OBS → Tools → WebSocket Server Settings → Show Connect Info, paste it below and save.';
    }
    if (/ECONNREFUSED|connect|closed/i.test(msg)) return 'OBS is not running, or its WebSocket server is off (OBS → Tools → WebSocket Server Settings).';
    return msg;
  }

  async function connect() {
    clearTimeout(retryTimer);
    const cfg = getConfig();
    try {
      await obs.connect(cfg.obsUrl, cfg.obsPassword || undefined, {
        eventSubscriptions: EVENT_SUBSCRIPTIONS,
      });
      connected = true;
      onStatus({ connected: true, error: '' });
      log('Connected to OBS.');
      inputsStale = true;
      transitionsStale = true;
      await refreshState();
    } catch (err) {
      connected = false;
      onStatus({ connected: false, error: errorText(err) });
      retryTimer = setTimeout(connect, 3000);
    }
  }

  async function reconnect() {
    connected = false;
    onStatus({ connected: false, error: '' });
    try { await obs.disconnect(); } catch {}
    connect();
  }

  obs.on('ConnectionClosed', (err) => {
    if (!connected) return;
    connected = false;
    S = null;
    onStatus({ connected: false, error: errorText(err) });
    log('Lost connection to OBS. Retrying…');
    broadcast({ t: 'obs', connected: false });
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, 3000);
  });

  // ---------- state ----------

  let refreshTimer = null;
  function scheduleRefresh(delay = 60) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => refreshState().catch((e) => console.error('refresh failed:', e.message)), delay);
  }

  // Sends the state to moderators, at most ~15 times a second.
  let pushTimer = null;
  function pushState() {
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      if (S) broadcast({ t: 'state', state: S });
    }, 60);
  }

  async function readInputs() {
    const { inputs: list } = await obs.call('GetInputList');
    inputs = await Promise.all(list.map(async (i) => ({
      name: i.inputName,
      kind: i.inputKind,
      ...(i.inputKind === CAMERA_KIND ? { active: await cameraActive(i.inputName).catch(() => true) } : {}),
    })));
    audio = (await Promise.all(list.map(async (inp) => {
      try {
        const [{ inputMuted }, { inputVolumeDb }] = await Promise.all([
          obs.call('GetInputMute', { inputName: inp.inputName }),
          obs.call('GetInputVolume', { inputName: inp.inputName }),
        ]);
        return { name: inp.inputName, muted: inputMuted, volumeDb: inputVolumeDb };
      } catch {
        return null; // input has no audio
      }
    }))).filter(Boolean);
  }

  async function cameraActive(inputName) {
    const { inputSettings } = await obs.call('GetInputSettings', { inputName });
    return inputSettings.active !== false;
  }

  async function readTransitions() {
    const res = await obs.call('GetSceneTransitionList');
    transitions = res.transitions.map((t) => ({ name: t.transitionName, kind: t.transitionKind, fixed: t.transitionFixed }));
  }

  let refreshSeq = 0;
  let inputsRead = null;
  async function refreshState() {
    if (!connected) return;
    const seq = ++refreshSeq;
    const t0 = Date.now();
    if (inputsStale) {
      inputsStale = false;
      inputsRead = readInputs().finally(() => { inputsRead = null; });
    }
    if (transitionsStale) {
      transitionsStale = false;
      await readTransitions().catch(() => {});
    }
    if (inputsRead) await inputsRead; // a newer refresh waits for a read that's already running
    const [sceneList, stream, record, transition, studio, vcam, video, replay] = await Promise.all([
      obs.call('GetSceneList'),
      obs.call('GetStreamStatus'),
      obs.call('GetRecordStatus'),
      obs.call('GetCurrentSceneTransition').catch(() => null),
      obs.call('GetStudioModeEnabled').catch(() => ({ studioModeEnabled: false })),
      obs.call('GetVirtualCamStatus').catch(() => null),
      obs.call('GetVideoSettings').catch(() => null),
      obs.call('GetReplayBufferStatus').catch(() => null), // refused when the replay buffer isn't set up
    ]);
    if (video) canvas = { width: video.baseWidth, height: video.baseHeight };

    let program = sceneList.currentProgramSceneName;
    // mid-transition OBS still reports the old scene; keep showing the one we switched to
    if (pendingProgram) {
      if (program === pendingProgram.name || Date.now() > pendingProgram.until) pendingProgram = null;
      else program = pendingProgram.name;
    }
    const studioMode = !!studio.studioModeEnabled;
    const preview = studioMode ? sceneList.currentPreviewSceneName : null;
    const editScene = studioMode && preview ? preview : program;
    const items = editScene ? (await obs.call('GetSceneItemList', { sceneName: editScene })).sceneItems : [];
    const groups = new Map(await Promise.all(items.filter((i) => i.isGroup).map(async (g) => [
      g.sourceName,
      await obs.call('GetGroupSceneItemList', { sceneName: g.sourceName }).then((r) => r.sceneItems).catch(() => []),
    ])));
    if (seq !== refreshSeq) return; // a newer refresh started meanwhile; don't send older data over it

    const kindOf = new Map(inputs.map((i) => [i.name, i.kind]));
    const topFirst = (list) => [...list].sort((a, b) => b.sceneItemIndex - a.sceneItemIndex).map(itemView(kindOf));
    S = {
      canvas,
      scenes: [...sceneList.scenes].sort((a, b) => b.sceneIndex - a.sceneIndex).map((s) => s.sceneName),
      programScene: program,
      currentScene: program, // older dashboards read this name
      studioMode,
      previewScene: preview,
      editScene,
      items: topFirst(items).map((it) => (it.isGroup ? { ...it, children: topFirst(groups.get(it.name) || []) } : it)),
      audio,
      inputs,
      streaming: stream.outputActive,
      streamTimecode: stream.outputTimecode,
      recording: record.outputActive,
      recordPaused: !!record.outputPaused,
      recordTimecode: record.outputTimecode,
      virtualCam: vcam ? vcam.outputActive : null,
      replayBuffer: replay ? replay.outputActive : null,
      transition: transition ? { name: transition.transitionName, durationMs: transition.transitionDuration, fixed: transition.transitionFixed } : null,
      transitions,
    };
    pushState();
    const total = Date.now() - t0;
    if (DEBUG || total > 500) console.log(`[timing] state refresh ${total}ms`);
  }

  const itemView = (kindOf) => (it) => ({
    id: it.sceneItemId,
    index: it.sceneItemIndex,
    name: it.sourceName,
    enabled: it.sceneItemEnabled,
    locked: !!it.sceneItemLocked,
    kind: it.inputKind || kindOf.get(it.sourceName) || (it.isGroup ? 'group' : 'scene'),
    isGroup: !!it.isGroup,
    blend: it.sceneItemBlendMode,
    transform: pickTransform(it.sceneItemTransform),
  });

  // keep timers fresh while live or recording
  setInterval(() => {
    if (connected && audienceSize() > 0 && (S?.streaming || S?.recording)) scheduleRefresh(0);
  }, 2000);

  // ---------- events ----------

  const REFRESH_EVENTS = [
    'SceneListChanged', 'SceneCreated', 'SceneRemoved', 'SceneNameChanged',
    'SceneItemCreated', 'SceneItemRemoved', 'SceneItemListReindexed',
    'StreamStateChanged', 'RecordStateChanged', 'VirtualcamStateChanged', 'ReplayBufferStateChanged',
    'StudioModeStateChanged', 'CurrentPreviewSceneChanged',
    'CurrentSceneTransitionChanged', 'CurrentSceneTransitionDurationChanged',
  ];
  for (const ev of REFRESH_EVENTS) obs.on(ev, () => scheduleRefresh());
  for (const ev of ['InputCreated', 'InputRemoved', 'InputNameChanged']) {
    obs.on(ev, () => { inputsStale = true; scheduleRefresh(); });
  }
  obs.on('SceneTransitionCreated', () => { transitionsStale = true; scheduleRefresh(); });
  obs.on('SceneTransitionRemoved', () => { transitionsStale = true; scheduleRefresh(); });
  for (const ev of ['CurrentSceneCollectionChanged', 'CurrentProfileChanged']) {
    obs.on(ev, () => { inputsStale = true; transitionsStale = true; scheduleRefresh(300); });
  }

  obs.on('CurrentProgramSceneChanged', ({ sceneName }) => {
    if (pendingProgram?.name === sceneName) pendingProgram = null;
    if (S && S.programScene !== sceneName) showProgram(sceneName);
    scheduleRefresh();
  });

  // these change often (dragging, sliders), so patch the state instead of re-reading OBS
  function patchItem(sceneName, id, change) {
    if (!S || !S.items) return;
    const list = sceneName === S.editScene ? S.items : S.items.find((i) => i.isGroup && i.name === sceneName)?.children;
    const item = list?.find((i) => i.id === id);
    if (!item) return;
    Object.assign(item, change);
    pushState();
  }
  obs.on('SceneItemEnableStateChanged', ({ sceneName, sceneItemId, sceneItemEnabled }) => patchItem(sceneName, sceneItemId, { enabled: sceneItemEnabled }));
  obs.on('SceneItemLockStateChanged', ({ sceneName, sceneItemId, sceneItemLocked }) => patchItem(sceneName, sceneItemId, { locked: sceneItemLocked }));
  obs.on('SceneItemTransformChanged', ({ sceneName, sceneItemId, sceneItemTransform }) => patchItem(sceneName, sceneItemId, { transform: pickTransform(sceneItemTransform) }));
  function patchAudio(name, change) {
    const entry = audio.find((a) => a.name === name);
    if (!entry) return;
    Object.assign(entry, change);
    pushState();
  }
  obs.on('InputMuteStateChanged', ({ inputName, inputMuted }) => patchAudio(inputName, { muted: inputMuted }));
  obs.on('InputVolumeChanged', ({ inputName, inputVolumeDb }) => patchAudio(inputName, { volumeDb: inputVolumeDb }));

  // The new program scene shows straight away; its sources follow a moment later.
  function showProgram(name) {
    const editChanges = !S.studioMode;
    S = { ...S, programScene: name, currentScene: name, ...(editChanges ? { editScene: name, items: null } : {}) };
    pushState();
  }

  // ---------- audio meters, ~10 a second while anyone watches ----------

  let latestMeters = null;
  const round3 = (n) => Math.round(n * 1000) / 1000;
  obs.on('InputVolumeMeters', ({ inputs: list }) => {
    latestMeters = list.map((i) => {
      let mag = 0, peak = 0;
      for (const ch of i.inputLevelsMul || []) { mag = Math.max(mag, ch[0] || 0); peak = Math.max(peak, ch[1] || 0); }
      return [i.inputName, round3(mag), round3(peak)];
    });
  });
  setInterval(() => {
    if (latestMeters && audienceSize() > 0) broadcast({ t: 'meters', m: latestMeters }, true);
    latestMeters = null;
  }, 100);

  // ---------- performance numbers for the status bar ----------

  let lastBytes = null; // { at, bytes }
  setInterval(async () => {
    if (!connected || audienceSize() === 0) { lastBytes = null; return; }
    try {
      const [s, stream] = await Promise.all([obs.call('GetStats'), obs.call('GetStreamStatus')]);
      const now = Date.now();
      const kbps = stream.outputActive && lastBytes && stream.outputBytes >= lastBytes.bytes
        ? Math.round(((stream.outputBytes - lastBytes.bytes) * 8) / Math.max(1, now - lastBytes.at)) : 0;
      lastBytes = { at: now, bytes: stream.outputBytes };
      broadcast({ t: 'stats', s: {
        cpu: s.cpuUsage, memoryMb: s.memoryUsage, diskMb: s.availableDiskSpace, fps: s.activeFps,
        renderSkipped: s.renderSkippedFrames, renderTotal: s.renderTotalFrames,
        streaming: stream.outputActive, kbps, dropped: stream.outputSkippedFrames, total: stream.outputTotalFrames,
      } }, true);
    } catch { /* OBS busy, e.g. switching scene collection */ }
  }, 2000);

  // ---------- preview frames ----------
  // JPEG snapshots of the program scene (and of the Studio Mode preview scene),
  // as fast as the configured frame rate allows. Frames are dropped, never
  // queued, when a connection can't keep up.

  // one lost answer must not stop the picture for good
  const answerWithin = (ms, promise) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('OBS did not answer')), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });

  function frameLoop(which) {
    let detail = 1;      // goes down to smaller, rougher pictures when they have to wait, so the view stays smooth
    let waitingSince = 0; // when the connection first wasn't ready for the next picture
    const tick = async () => {
      const cfg = getConfig();
      const fps = clamp(Number(cfg.previewFps) || 10, 1, 30);
      const started = Date.now();
      const scene = !S ? null : which === 'program' ? S.programScene : (S.studioMode ? S.previewScene : null);
      const watched = connected && scene && audienceSize() > 0;
      if (watched && !canSendPicture()) {
        waitingSince ||= started;
        return setTimeout(tick, 10); // look again very soon
      }
      if (watched) {
        detail = waitingSince && started - waitingSince > 300 / fps ? Math.max(0.5, detail - 0.04) : Math.min(1, detail + 0.005);
        waitingSince = 0;
        try {
          const { imageData } = await answerWithin(10_000, obs.call('GetSourceScreenshot', {
            sourceName: scene,
            imageFormat: 'jpg',
            imageWidth: Math.round(clamp(Number(cfg.previewWidth) || 640, 160, 1920) * detail),
            imageCompressionQuality: Math.round(clamp(Number(cfg.previewQuality) || 60, 10, 100) * (0.5 + detail / 2)),
          }));
          broadcast({ t: 'frame', which, img: imageData }, true);
          frameCount++;
        } catch { /* scene switched mid-capture etc. */ }
      }
      setTimeout(tick, Math.max(4, 1000 / fps - (Date.now() - started)));
    };
    tick();
  }
  let frameCount = 0;
  if (DEBUG) setInterval(() => { if (frameCount) console.log(`[timing] ${frameCount} frames/s sent`); frameCount = 0; }, 1000);
  frameLoop('program');
  frameLoop('preview');

  // ---------- commands ----------
  // level: 0 view only, 1 scenes only, 2 full control
  // label: what goes in the streamer's activity log (null = don't log)
  // run: does it; may return data for the moderator

  const ACTIONS = {
    // scenes
    setScene: { level: 1, label: (a) => `switched to scene "${a.scene}"`, run: async (a) => {
      await obs.call('SetCurrentProgramScene', { sceneName: str(a.scene, 'scene') });
      // OBS only reports the new scene once its transition finishes (seconds for
      // a long fade or stinger). It has accepted the switch, so show it now.
      if (S && S.programScene !== a.scene) {
        pendingProgram = { name: a.scene, until: Date.now() + (S.transition?.durationMs || 0) + 3000 };
        showProgram(a.scene);
        scheduleRefresh(0);
      }
    } },
    setPreviewScene: { level: 1, label: null, run: (a) => obs.call('SetCurrentPreviewScene', { sceneName: str(a.scene, 'scene') }) },
    transition: { level: 1, label: () => 'ran the transition', run: async () => {
      const target = S?.previewScene;
      await obs.call('TriggerStudioModeTransition');
      if (target && S.programScene !== target) {
        pendingProgram = { name: target, until: Date.now() + (S.transition?.durationMs || 0) + 3000 };
        showProgram(target);
      }
      scheduleRefresh(0);
    } },
    createScene: { level: 2, label: (a) => `added scene "${a.scene}"`, run: (a) => obs.call('CreateScene', { sceneName: str(a.scene, 'scene name') }) },
    removeScene: { level: 2, label: (a) => `deleted scene "${a.scene}"`, run: (a) => obs.call('RemoveScene', { sceneName: str(a.scene, 'scene') }) },
    renameScene: { level: 2, label: (a) => `renamed scene "${a.scene}" to "${a.name}"`,
      run: (a) => obs.call('SetSceneName', { sceneName: str(a.scene, 'scene'), newSceneName: str(a.name, 'new name') }) },
    // OBS's WebSocket has no "duplicate scene", so copy the sources across one by one, bottom first
    duplicateScene: { level: 2, label: (a) => `copied scene "${a.scene}" to "${a.name}"`, run: async (a) => {
      const from = str(a.scene, 'scene'), to = str(a.name, 'scene name');
      const { sceneItems } = await obs.call('GetSceneItemList', { sceneName: from });
      await obs.call('CreateScene', { sceneName: to });
      let skipped = 0;
      for (const it of [...sceneItems].sort((x, y) => x.sceneItemIndex - y.sceneItemIndex)) {
        await obs.call('DuplicateSceneItem', { sceneName: from, sceneItemId: it.sceneItemId, destinationSceneName: to }).catch(() => { skipped++; });
      }
      return { skipped };
    } },
    getSceneTransition: { level: 2, label: null, run: (a) => obs.call('GetSceneSceneTransitionOverride', { sceneName: str(a.scene, 'scene') }) },
    setSceneTransition: { level: 2, label: (a) => `changed the transition for scene "${a.scene}"`,
      run: (a) => obs.call('SetSceneSceneTransitionOverride', {
        sceneName: str(a.scene, 'scene'),
        transitionName: a.name ? str(a.name, 'transition') : null,
        transitionDuration: a.name && Number(a.ms) ? clamp(Math.round(Number(a.ms)), 50, 20000) : null,
      }) },

    // studio mode and transitions
    setStudioMode: { level: 2, label: (a) => `turned Studio Mode ${a.enabled ? 'on' : 'off'}`,
      run: (a) => obs.call('SetStudioModeEnabled', { studioModeEnabled: !!a.enabled }) },
    setTransition: { level: 2, label: (a) => `set the transition to "${a.name}"`,
      run: (a) => obs.call('SetCurrentSceneTransition', { transitionName: str(a.name, 'transition') }) },
    setTransitionDuration: { level: 2, label: null,
      run: (a) => obs.call('SetCurrentSceneTransitionDuration', { transitionDuration: clamp(Math.round(Number(a.ms) || 300), 50, 20000) }) },
    getTransitionSettings: { level: 2, label: null, run: async () => {
      const t = await obs.call('GetCurrentSceneTransition');
      return { name: t.transitionName, kind: t.transitionKind, configurable: t.transitionConfigurable, settings: t.transitionSettings || {} };
    } },
    setTransitionSettings: { level: 2, label: () => 'changed the transition settings',
      run: (a) => obs.call('SetCurrentSceneTransitionSettings', { transitionSettings: obj(a.settings), overlay: true }) },
    setTBar: { level: 1, label: null,
      run: (a) => obs.call('SetTBarPosition', { position: clamp(Number(a.position) || 0, 0, 1), release: !!a.release }) },

    // sources in a scene
    setItemEnabled: { level: 2, label: (a) => `${a.enabled ? 'showed' : 'hid'} "${a.name || a.itemId}"`,
      run: (a) => obs.call('SetSceneItemEnabled', { sceneName: str(a.scene, 'scene'), sceneItemId: int(a.itemId), sceneItemEnabled: !!a.enabled }) },
    setItemLocked: { level: 2, label: null,
      run: (a) => obs.call('SetSceneItemLocked', { sceneName: str(a.scene, 'scene'), sceneItemId: int(a.itemId), sceneItemLocked: !!a.locked }) },
    setItemTransform: { level: 2, label: null, // dragging sends many; too chatty to log
      run: (a) => obs.call('SetSceneItemTransform', { sceneName: str(a.scene, 'scene'), sceneItemId: int(a.itemId), sceneItemTransform: cleanTransform(a.transform) }) },
    setItemIndex: { level: 2, label: null,
      run: (a) => obs.call('SetSceneItemIndex', { sceneName: str(a.scene, 'scene'), sceneItemId: int(a.itemId), sceneItemIndex: Math.max(0, int(a.index, 'position')) }) },
    removeItem: { level: 2, label: (a) => `removed "${a.name || a.itemId}" from "${a.scene}"`,
      run: (a) => obs.call('RemoveSceneItem', { sceneName: str(a.scene, 'scene'), sceneItemId: int(a.itemId) }) },
    duplicateItem: { level: 2, label: (a) => `copied "${a.name || a.itemId}" to "${a.to || a.scene}"`,
      run: (a) => obs.call('DuplicateSceneItem', { sceneName: str(a.scene, 'scene'), sceneItemId: int(a.itemId), destinationSceneName: str(a.to || a.scene, 'scene') }) },
    setItemBlend: { level: 2, label: null, run: async (a) => {
      if (!/^OBS_BLEND_[A-Z]+$/.test(a.mode)) throw new Error('Bad blend mode.');
      await obs.call('SetSceneItemBlendMode', { sceneName: str(a.scene, 'scene'), sceneItemId: int(a.itemId), sceneItemBlendMode: a.mode });
      scheduleRefresh();
    } },
    addExisting: { level: 2, label: (a) => `added "${a.source}" to "${a.scene}"`,
      run: (a) => obs.call('CreateSceneItem', { sceneName: str(a.scene, 'scene'), sourceName: str(a.source, 'source'), sceneItemEnabled: true }) },
    createInput: { level: 2, label: (a) => `added new source "${a.name}" to "${a.scene}"`,
      run: (a) => obs.call('CreateInput', {
        sceneName: str(a.scene, 'scene'), inputName: str(a.name, 'source name'), inputKind: str(a.kind, 'source type'),
        inputSettings: obj(a.settings), sceneItemEnabled: true,
      }) },

    // files from the moderator's own computer
    importFile: { level: 2, label: (a) => `sent the file "${a.name}"`, run: async (a) => {
      if (!importFile) throw new Error("Files can't be added here.");
      if (!/^[a-f0-9]{32}$/.test(a.fileId)) throw new Error('Bad file.');
      return importFile({ id: a.fileId, name: safeFileName(a.name), needPath: !!a.needPath });
    } },

    // source settings
    getInputKinds: { level: 2, label: null, run: async () => (await obs.call('GetInputKindList', { unversioned: false })).inputKinds },
    getInputSettings: { level: 2, label: null, run: async (a) => {
      const { inputSettings, inputKind } = await obs.call('GetInputSettings', { inputName: str(a.input, 'source') });
      const defaults = await obs.call('GetInputDefaultSettings', { inputKind }).then((r) => r.defaultInputSettings).catch(() => ({}));
      return { kind: inputKind, settings: inputSettings, defaults };
    } },
    getKindDefaults: { level: 2, label: null,
      run: async (a) => (await obs.call('GetInputDefaultSettings', { inputKind: str(a.kind, 'source type') })).defaultInputSettings },
    setInputSettings: { level: 2, label: (a) => `changed settings of "${a.input}"`,
      run: (a) => obs.call('SetInputSettings', { inputName: str(a.input, 'source'), inputSettings: obj(a.settings), overlay: !a.replace }) },
    getListItems: { level: 2, label: null,
      run: async (a) => (await obs.call('GetInputPropertiesListPropertyItems', { inputName: str(a.input, 'source'), propertyName: str(a.property, 'property') })).propertyItems },
    // the choices for several drop-downs at once; settings that aren't drop-downs are left out
    getLists: { level: 2, label: null, run: async (a) => {
      const inputName = str(a.input, 'source');
      const names = (Array.isArray(a.properties) ? a.properties : []).filter((p) => typeof p === 'string').slice(0, 80);
      const found = await Promise.all(names.map((propertyName) => obs.call('GetInputPropertiesListPropertyItems', { inputName, propertyName })
        .then((r) => [propertyName, r.propertyItems]).catch(() => null)));
      return Object.fromEntries(found.filter(Boolean));
    } },
    // OBS only offers a button that flips the camera, so look first and press only if it needs to change
    setCameraActive: { level: 2, label: (a) => `turned camera "${a.input}" ${a.active ? 'on' : 'off'}`, run: async (a) => {
      const inputName = str(a.input, 'source');
      if (await cameraActive(inputName) !== !!a.active) await obs.call('PressInputPropertiesButton', { inputName, propertyName: 'activate' });
      inputs = inputs.map((i) => (i.name === inputName ? { ...i, active: !!a.active } : i));
      if (S) { S = { ...S, inputs }; pushState(); }
    } },
    renameInput: { level: 2, label: (a) => `renamed "${a.input}" to "${a.name}"`,
      run: (a) => obs.call('SetInputName', { inputName: str(a.input, 'source'), newInputName: str(a.name, 'new name') }) },
    deleteInput: { level: 2, label: (a) => `deleted source "${a.input}" from every scene`,
      run: (a) => obs.call('RemoveInput', { inputName: str(a.input, 'source') }) },
    refreshBrowser: { level: 2, label: (a) => `refreshed browser source "${a.input}"`,
      run: (a) => obs.call('PressInputPropertiesButton', { inputName: str(a.input, 'source'), propertyName: 'refreshnocache' }) },

    // filters (a source or a scene can have them)
    getFilters: { level: 2, label: null, run: async (a) => {
      const { filters } = await obs.call('GetSourceFilterList', { sourceName: str(a.source, 'source') });
      return Promise.all(filters.map(async (f) => ({
        name: f.filterName, kind: f.filterKind, enabled: f.filterEnabled, settings: f.filterSettings || {},
        defaults: await obs.call('GetSourceFilterDefaultSettings', { filterKind: f.filterKind }).then((r) => r.defaultFilterSettings).catch(() => ({})),
      })));
    } },
    getFilterKinds: { level: 2, label: null, run: async () => (await obs.call('GetSourceFilterKindList')).sourceFilterKinds },
    createFilter: { level: 2, label: (a) => `added filter "${a.filter}" to "${a.source}"`,
      run: (a) => obs.call('CreateSourceFilter', { sourceName: str(a.source, 'source'), filterName: str(a.filter, 'filter name'), filterKind: str(a.kind, 'filter type'), filterSettings: obj(a.settings) }) },
    removeFilter: { level: 2, label: (a) => `removed filter "${a.filter}" from "${a.source}"`,
      run: (a) => obs.call('RemoveSourceFilter', { sourceName: str(a.source, 'source'), filterName: str(a.filter, 'filter') }) },
    renameFilter: { level: 2, label: null,
      run: (a) => obs.call('SetSourceFilterName', { sourceName: str(a.source, 'source'), filterName: str(a.filter, 'filter'), newFilterName: str(a.name, 'new name') }) },
    setFilterIndex: { level: 2, label: null,
      run: (a) => obs.call('SetSourceFilterIndex', { sourceName: str(a.source, 'source'), filterName: str(a.filter, 'filter'), filterIndex: Math.max(0, int(a.index, 'position')) }) },
    setFilterSettings: { level: 2, label: null,
      run: (a) => obs.call('SetSourceFilterSettings', { sourceName: str(a.source, 'source'), filterName: str(a.filter, 'filter'), filterSettings: obj(a.settings), overlay: true }) },
    setFilterEnabled: { level: 2, label: (a) => `${a.enabled ? 'turned on' : 'turned off'} filter "${a.filter}" on "${a.source}"`,
      run: (a) => obs.call('SetSourceFilterEnabled', { sourceName: str(a.source, 'source'), filterName: str(a.filter, 'filter'), filterEnabled: !!a.enabled }) },

    // audio
    setMute: { level: 2, label: (a) => `${a.muted ? 'muted' : 'unmuted'} "${a.input}"`,
      run: (a) => obs.call('SetInputMute', { inputName: str(a.input, 'source'), inputMuted: !!a.muted }) },
    setVolume: { level: 2, label: null,
      run: (a) => obs.call('SetInputVolume', { inputName: str(a.input, 'source'), inputVolumeDb: clamp(Number(a.db) || 0, -100, 26) }) },
    getAudio: { level: 2, label: null, run: async (a) => {
      const inputName = str(a.input, 'source');
      const [b, o, m, t] = await Promise.all(['Balance', 'SyncOffset', 'MonitorType', 'Tracks'].map((p) => obs.call(`GetInputAudio${p}`, { inputName })));
      return { balance: b.inputAudioBalance, syncOffset: o.inputAudioSyncOffset, monitorType: m.monitorType, tracks: t.inputAudioTracks };
    } },
    setAudio: { level: 2, label: (a) => `changed audio settings of "${a.input}"`, run: async (a) => {
      const inputName = str(a.input, 'source');
      if (a.balance !== undefined) await obs.call('SetInputAudioBalance', { inputName, inputAudioBalance: clamp(Number(a.balance) || 0, 0, 1) });
      if (a.syncOffset !== undefined) await obs.call('SetInputAudioSyncOffset', { inputName, inputAudioSyncOffset: clamp(Math.round(Number(a.syncOffset) || 0), -950, 20000) });
      if (a.monitorType !== undefined) {
        if (!/^OBS_MONITORING_TYPE_[A-Z_]+$/.test(a.monitorType)) throw new Error('Bad monitoring type.');
        await obs.call('SetInputAudioMonitorType', { inputName, monitorType: a.monitorType });
      }
      if (a.tracks !== undefined) {
        const inputAudioTracks = {};
        for (const n of ['1', '2', '3', '4', '5', '6']) if (typeof obj(a.tracks)[n] === 'boolean') inputAudioTracks[n] = a.tracks[n];
        await obs.call('SetInputAudioTracks', { inputName, inputAudioTracks });
      }
    } },

    // media playback
    getMedia: { level: 0, label: null, run: async (a) => {
      const m = await obs.call('GetMediaInputStatus', { inputName: str(a.input, 'source') });
      return { state: m.mediaState, duration: m.mediaDuration, cursor: m.mediaCursor };
    } },
    mediaAction: { level: 2, label: (a) => `pressed ${a.do} on "${a.input}"`, run: (a) => {
      if (!['play', 'pause', 'stop', 'restart', 'next', 'previous'].includes(a.do)) throw new Error('Unknown media button.');
      return obs.call('TriggerMediaInputAction', { inputName: str(a.input, 'source'), mediaAction: `OBS_WEBSOCKET_MEDIA_INPUT_ACTION_${a.do.toUpperCase()}` });
    } },
    mediaSeek: { level: 2, label: null,
      run: (a) => obs.call('SetMediaInputCursor', { inputName: str(a.input, 'source'), mediaCursor: Math.max(0, Math.round(Number(a.ms) || 0)) }) },

    // OBS settings. The stream key and service are deliberately not here.
    getObsSettings: { level: 2, label: null, run: async () => {
      const maybe = (type, data) => obs.call(type, data).catch(() => null);
      const param = async ([parameterCategory, parameterName]) => {
        const p = await maybe('GetProfileParameter', { parameterCategory, parameterName });
        return p ? p.parameterValue ?? p.defaultParameterValue : null;
      };
      const [video, profiles, collections, rec, special, mode] = await Promise.all([
        maybe('GetVideoSettings'), maybe('GetProfileList'), maybe('GetSceneCollectionList'), maybe('GetRecordDirectory'),
        maybe('GetSpecialInputs'), param(['Output', 'Mode']),
      ]);
      const output = {};
      for (const [k, p] of Object.entries(OUTPUT_PARAMS)) output[k] = await param(p);
      const audio = await Promise.all(SPECIAL_INPUTS.filter((k) => special?.[k]).map(async (slot) => {
        const inputName = special[slot];
        const [s, l] = await Promise.all([maybe('GetInputSettings', { inputName }), maybe('GetInputPropertiesListPropertyItems', { inputName, propertyName: 'device_id' })]);
        return { slot, name: inputName, device: s?.inputSettings.device_id ?? 'default', devices: l?.propertyItems || [] };
      }));
      return {
        video,
        profiles: profiles && { current: profiles.currentProfileName, all: profiles.profiles },
        collections: collections && { current: collections.currentSceneCollectionName, all: collections.sceneCollections },
        recordDirectory: rec?.recordDirectory ?? null,
        audio, output, outputMode: mode || 'Simple',
      };
    } },
    setVideo: { level: 2, label: (a) => `changed the video settings to ${a.outputWidth}×${a.outputHeight}`, run: async (a) => {
      const size = (v, what) => { const n = int(v, what); if (n < 8 || n > 16384) throw new Error(`Bad ${what}.`); return n; };
      await obs.call('SetVideoSettings', {
        baseWidth: size(a.baseWidth, 'width'), baseHeight: size(a.baseHeight, 'height'),
        outputWidth: size(a.outputWidth, 'width'), outputHeight: size(a.outputHeight, 'height'),
        fpsNumerator: clamp(int(a.fpsNumerator, 'frame rate'), 1, 240000), fpsDenominator: clamp(int(a.fpsDenominator, 'frame rate'), 1, 1001),
      });
      scheduleRefresh(200);
    } },
    setOutputParam: { level: 2, label: (a) => `changed the output setting ${a.key}`, run: (a) => {
      if (!Object.hasOwn(OUTPUT_PARAMS, a.key)) throw new Error('Unknown setting.');
      const [parameterCategory, parameterName] = OUTPUT_PARAMS[a.key];
      return obs.call('SetProfileParameter', { parameterCategory, parameterName, parameterValue: str(String(a.value ?? ''), 'value').slice(0, 60) });
    } },
    setRecordDirectory: { level: 2, label: () => 'changed the recording folder',
      run: (a) => obs.call('SetRecordDirectory', { recordDirectory: str(a.path, 'folder') }) },
    setProfile: { level: 2, label: (a) => `switched to profile "${a.name}"`, run: (a) => obs.call('SetCurrentProfile', { profileName: str(a.name, 'profile') }) },
    createProfile: { level: 2, label: (a) => `created profile "${a.name}"`, run: (a) => obs.call('CreateProfile', { profileName: str(a.name, 'profile name') }) },
    setCollection: { level: 2, label: (a) => `switched to scene collection "${a.name}"`,
      run: (a) => obs.call('SetCurrentSceneCollection', { sceneCollectionName: str(a.name, 'scene collection') }) },
    createCollection: { level: 2, label: (a) => `created scene collection "${a.name}"`,
      run: (a) => obs.call('CreateSceneCollection', { sceneCollectionName: str(a.name, 'name') }) },

    // tools
    getHotkeys: { level: 2, label: null, run: async () => (await obs.call('GetHotkeyList')).hotkeys },
    triggerHotkey: { level: 2, label: (a) => `ran the hotkey action ${a.name}`, run: (a) => obs.call('TriggerHotkeyByName', { hotkeyName: str(a.name, 'hotkey') }) },
    getMonitors: { level: 2, label: null, run: async () => (await obs.call('GetMonitorList')).monitors.map((m) => ({ name: m.monitorName, index: m.monitorIndex })) },
    openProjector: { level: 2, label: (a) => `opened a projector${a.source ? ` for "${a.source}"` : ''}`, run: (a) => {
      const monitorIndex = a.monitor === undefined ? -1 : int(a.monitor, 'monitor');
      return a.source
        ? obs.call('OpenSourceProjector', { sourceName: str(a.source, 'source'), monitorIndex })
        : obs.call('OpenVideoMixProjector', { videoMixType: 'OBS_WEBSOCKET_VIDEO_MIX_TYPE_PROGRAM', monitorIndex });
    } },
    screenshot: { level: 2, label: null, run: async (a) => (await obs.call('GetSourceScreenshot', {
      sourceName: str(a.source, 'source'), imageFormat: 'jpg', imageWidth: clamp(canvas.width, 8, 1920), imageCompressionQuality: 92,
    })).imageData },

    // outputs
    startStream: { level: 2, label: () => 'started the stream', run: () => obs.call('StartStream') },
    stopStream: { level: 2, label: () => 'stopped the stream', run: () => obs.call('StopStream') },
    startRecord: { level: 2, label: () => 'started recording', run: () => obs.call('StartRecord') },
    stopRecord: { level: 2, label: () => 'stopped recording', run: () => obs.call('StopRecord') },
    pauseRecord: { level: 2, label: () => 'paused recording', run: () => obs.call('PauseRecord') },
    resumeRecord: { level: 2, label: () => 'resumed recording', run: () => obs.call('ResumeRecord') },
    splitRecord: { level: 2, label: () => 'split the recording', run: () => obs.call('SplitRecordFile') },
    chapter: { level: 2, label: () => 'added a chapter marker', run: (a) => obs.call('CreateRecordChapter', a.name ? { chapterName: str(a.name) } : {}) },
    startReplay: { level: 2, label: () => 'started the replay buffer', run: () => obs.call('StartReplayBuffer') },
    stopReplay: { level: 2, label: () => 'stopped the replay buffer', run: () => obs.call('StopReplayBuffer') },
    saveReplay: { level: 2, label: () => 'saved a replay', run: () => obs.call('SaveReplayBuffer') },
    startVirtualCam: { level: 2, label: () => 'started the virtual camera', run: () => obs.call('StartVirtualCam') },
    stopVirtualCam: { level: 2, label: () => 'stopped the virtual camera', run: () => obs.call('StopVirtualCam') },
  };

  /** Runs a moderator's command. Throws with a readable message if it fails. */
  async function run(actionName, args, level) {
    const action = Object.hasOwn(ACTIONS, actionName) ? ACTIONS[actionName] : null;
    if (!action) throw new Error('Unknown command.');
    if (level < action.level) throw Object.assign(new Error('not allowed'), { notAllowed: true });
    if (!connected) throw new Error("The streamer's OBS is not connected.");
    const t0 = Date.now();
    const data = await action.run(obj(args));
    if (DEBUG) console.log(`[timing] ${actionName} ${Date.now() - t0}ms`);
    return { data, label: action.label ? action.label(obj(args)) : null };
  }

  return {
    connect,
    reconnect,
    run,
    get connected() { return connected; },
    get state() { return S; },
  };
}
