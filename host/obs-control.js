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
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

/**
 * @param {object} opts
 * @param {() => object} opts.getConfig
 * @param {(msg: object, droppable?: boolean) => void} opts.broadcast  send to all approved moderators
 * @param {() => number} opts.audienceSize  how many moderators are watching
 * @param {(status: {connected: boolean, error: string}) => void} opts.onStatus
 * @param {(text: string) => void} opts.log
 * @param {object} opts.client  an OBS WebSocket client: connect(url, password, {eventSubscriptions}), call, on, disconnect
 * @param {object} [opts.timers]  setTimeout/clearTimeout/setInterval to use (the browser passes ones that keep running in a background tab)
 * @param {boolean} [opts.debug]  print timings
 */
export function createObsControl({ getConfig, broadcast, audienceSize, onStatus, log, client, timers = globalThis, debug = false }) {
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
    inputs = list.map((i) => ({ name: i.inputName, kind: i.inputKind }));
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
    const [sceneList, stream, record, transition, studio, vcam, video] = await Promise.all([
      obs.call('GetSceneList'),
      obs.call('GetStreamStatus'),
      obs.call('GetRecordStatus'),
      obs.call('GetCurrentSceneTransition').catch(() => null),
      obs.call('GetStudioModeEnabled').catch(() => ({ studioModeEnabled: false })),
      obs.call('GetVirtualCamStatus').catch(() => null),
      obs.call('GetVideoSettings').catch(() => null),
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
    if (seq !== refreshSeq) return; // a newer refresh started meanwhile; don't send older data over it

    const kindOf = new Map(inputs.map((i) => [i.name, i.kind]));
    S = {
      canvas,
      scenes: [...sceneList.scenes].sort((a, b) => b.sceneIndex - a.sceneIndex).map((s) => s.sceneName),
      programScene: program,
      currentScene: program, // older dashboards read this name
      studioMode,
      previewScene: preview,
      editScene,
      items: [...items].sort((a, b) => b.sceneItemIndex - a.sceneItemIndex).map(itemView(kindOf)),
      audio,
      inputs,
      streaming: stream.outputActive,
      streamTimecode: stream.outputTimecode,
      recording: record.outputActive,
      recordPaused: !!record.outputPaused,
      recordTimecode: record.outputTimecode,
      virtualCam: vcam ? vcam.outputActive : null,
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
    'StreamStateChanged', 'RecordStateChanged', 'VirtualcamStateChanged',
    'StudioModeStateChanged', 'CurrentPreviewSceneChanged',
    'CurrentSceneTransitionChanged', 'CurrentSceneTransitionDurationChanged',
  ];
  for (const ev of REFRESH_EVENTS) obs.on(ev, () => scheduleRefresh());
  for (const ev of ['InputCreated', 'InputRemoved', 'InputNameChanged']) {
    obs.on(ev, () => { inputsStale = true; scheduleRefresh(); });
  }
  obs.on('SceneTransitionCreated', () => { transitionsStale = true; scheduleRefresh(); });
  obs.on('SceneTransitionRemoved', () => { transitionsStale = true; scheduleRefresh(); });

  obs.on('CurrentProgramSceneChanged', ({ sceneName }) => {
    if (pendingProgram?.name === sceneName) pendingProgram = null;
    if (S && S.programScene !== sceneName) showProgram(sceneName);
    scheduleRefresh();
  });

  // these change often (dragging, sliders), so patch the state instead of re-reading OBS
  function patchItem(sceneName, id, change) {
    if (!S || sceneName !== S.editScene || !S.items) return;
    const item = S.items.find((i) => i.id === id);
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

  // ---------- preview frames ----------
  // JPEG snapshots of the program scene (and of the Studio Mode preview scene),
  // as fast as the configured frame rate allows. Frames are dropped, never
  // queued, when a connection can't keep up.

  function frameLoop(which) {
    const tick = async () => {
      const cfg = getConfig();
      const fps = clamp(Number(cfg.previewFps) || 10, 1, 30);
      const started = Date.now();
      const scene = !S ? null : which === 'program' ? S.programScene : (S.studioMode ? S.previewScene : null);
      if (connected && scene && audienceSize() > 0) {
        try {
          const { imageData } = await obs.call('GetSourceScreenshot', {
            sourceName: scene,
            imageFormat: 'jpg',
            imageWidth: clamp(Number(cfg.previewWidth) || 640, 160, 1920),
            imageCompressionQuality: clamp(Number(cfg.previewQuality) || 60, 10, 100),
          });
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

    // studio mode and transitions
    setStudioMode: { level: 2, label: (a) => `turned Studio Mode ${a.enabled ? 'on' : 'off'}`,
      run: (a) => obs.call('SetStudioModeEnabled', { studioModeEnabled: !!a.enabled }) },
    setTransition: { level: 2, label: (a) => `set the transition to "${a.name}"`,
      run: (a) => obs.call('SetCurrentSceneTransition', { transitionName: str(a.name, 'transition') }) },
    setTransitionDuration: { level: 2, label: null,
      run: (a) => obs.call('SetCurrentSceneTransitionDuration', { transitionDuration: clamp(Math.round(Number(a.ms) || 300), 50, 20000) }) },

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
    addExisting: { level: 2, label: (a) => `added "${a.source}" to "${a.scene}"`,
      run: (a) => obs.call('CreateSceneItem', { sceneName: str(a.scene, 'scene'), sourceName: str(a.source, 'source'), sceneItemEnabled: true }) },
    createInput: { level: 2, label: (a) => `added new source "${a.name}" to "${a.scene}"`,
      run: (a) => obs.call('CreateInput', {
        sceneName: str(a.scene, 'scene'), inputName: str(a.name, 'source name'), inputKind: str(a.kind, 'source type'),
        inputSettings: obj(a.settings), sceneItemEnabled: true,
      }) },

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
    renameInput: { level: 2, label: (a) => `renamed "${a.input}" to "${a.name}"`,
      run: (a) => obs.call('SetInputName', { inputName: str(a.input, 'source'), newInputName: str(a.name, 'new name') }) },
    deleteInput: { level: 2, label: (a) => `deleted source "${a.input}" from every scene`,
      run: (a) => obs.call('RemoveInput', { inputName: str(a.input, 'source') }) },
    refreshBrowser: { level: 2, label: (a) => `refreshed browser source "${a.input}"`,
      run: (a) => obs.call('PressInputPropertiesButton', { inputName: str(a.input, 'source'), propertyName: 'refreshnocache' }) },
    getFilters: { level: 2, label: null, run: async (a) => (await obs.call('GetSourceFilterList', { sourceName: str(a.source, 'source') })).filters
      .map((f) => ({ name: f.filterName, kind: f.filterKind, enabled: f.filterEnabled })) },
    setFilterEnabled: { level: 2, label: (a) => `${a.enabled ? 'turned on' : 'turned off'} filter "${a.filter}" on "${a.source}"`,
      run: (a) => obs.call('SetSourceFilterEnabled', { sourceName: str(a.source, 'source'), filterName: str(a.filter, 'filter'), filterEnabled: !!a.enabled }) },

    // audio
    setMute: { level: 2, label: (a) => `${a.muted ? 'muted' : 'unmuted'} "${a.input}"`,
      run: (a) => obs.call('SetInputMute', { inputName: str(a.input, 'source'), inputMuted: !!a.muted }) },
    setVolume: { level: 2, label: null,
      run: (a) => obs.call('SetInputVolume', { inputName: str(a.input, 'source'), inputVolumeDb: clamp(Number(a.db) || 0, -100, 26) }) },

    // outputs
    startStream: { level: 2, label: () => 'started the stream', run: () => obs.call('StartStream') },
    stopStream: { level: 2, label: () => 'stopped the stream', run: () => obs.call('StopStream') },
    startRecord: { level: 2, label: () => 'started recording', run: () => obs.call('StartRecord') },
    stopRecord: { level: 2, label: () => 'stopped recording', run: () => obs.call('StopRecord') },
    pauseRecord: { level: 2, label: () => 'paused recording', run: () => obs.call('PauseRecord') },
    resumeRecord: { level: 2, label: () => 'resumed recording', run: () => obs.call('ResumeRecord') },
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
