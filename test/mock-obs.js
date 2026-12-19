// A pretend OBS that speaks the obs-websocket v5 protocol, for trying
// OBS Remote without a real OBS. Run: npm run mock-obs
//   MOCK_OBS_PORT      (default 4455)
//   MOCK_OBS_PASSWORD  (default: no password)
//
// Its "screenshots" draw every visible source as a labelled box where its
// transform puts it, so moving and resizing things can be seen working.

import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';

const CANVAS = { w: 1920, h: 1080 };
const KIND_SIZE = {
  browser_source: [800, 600], image_source: [500, 500], color_source_v3: [1920, 1080], text_gdiplus_v3: [420, 90],
  ffmpeg_source: [1280, 720], dshow_input: [1280, 720], game_capture: [1920, 1080], window_capture: [1600, 900],
  monitor_capture: [1920, 1080], wasapi_input_capture: [0, 0], wasapi_output_capture: [0, 0], scene: [1920, 1080],
};
const KIND_DEFAULTS = {
  browser_source: { url: 'https://obsproject.com/browser-source', width: 800, height: 600, css: 'body { background-color: rgba(0, 0, 0, 0); margin: 0px auto; overflow: hidden; }', reroute_audio: false, shutdown: false, restart_when_active: false },
  image_source: { file: '', unload: false },
  color_source_v3: { color: 0xffd1d1d1, width: 1920, height: 1080 },
  text_gdiplus_v3: { text: '', font: { face: 'Arial', size: 256, style: 'Regular', flags: 0 }, color: 0xffffff, opacity: 100 },
  ffmpeg_source: { is_local_file: true, local_file: '', input: '', looping: false, restart_on_activate: true, close_when_inactive: false },
  dshow_input: { video_device_id: '', active: true, res_type: 0, flip_vertically: false },
  slideshow_v2: { files: [], slide_time: 8000, transition_speed: 700, transition: 'fade', loop: true, hide: false },
  mystery_plugin_source: { mystery_mode: 1, mystery_text: 'hello', mystery_on: true },
  wasapi_input_capture: { device_id: 'default' },
  wasapi_output_capture: { device_id: 'default' },
  game_capture: { capture_mode: 'any_fullscreen', window: '' },
  window_capture: { window: '' },
  monitor_capture: { monitor_id: '' },
};
const FILTER_DEFAULTS = {
  color_filter: { gamma: 0 }, color_filter_v2: { gamma: 0, contrast: 0, brightness: 0, saturation: 0, hue_shift: 0, opacity: 1, color_multiply: 0xffffff, color_add: 0 },
  chroma_key_filter_v2: { key_color_type: 'green', key_color: 0x00ff00, similarity: 400, smoothness: 80, spill: 100, opacity: 1, contrast: 0, brightness: 0, gamma: 0 },
  crop_filter: { relative: true }, mask_filter_v2: { type: 'mask_color_filter.effect', color: 0xffffff, opacity: 1 },
  noise_suppress_filter_v2: { method: 'rnnoise', suppress_level: -30 }, gain_filter: { db: 0 },
  plugin_blur_filter: { blur_radius: 5 },
};
const LIST_ITEMS = {
  res_type: [['Device Default', 0], ['Custom', 1]],
  mystery_mode: [['Mode one', 1], ['Mode two', 2]],
  video_device_id: [['USB Camera', 'USB Camera:\\\\?\\usb#vid_046d'], ['OBS Virtual Camera', 'OBS Virtual Camera:']],
  device_id: [['Default', 'default'], ['Microphone (USB Audio)', '{0.0.1.00000000}.{usb-mic}']],
  window: [['[game.exe]: My Game', 'My Game:UnityWndClass:game.exe'], ['[chrome.exe]: Chat', 'Chat:Chrome_WidgetWin_1:chrome.exe']],
  monitor_id: [['Display 1: 1920x1080 @ 0,0 (Primary)', '\\\\?\\DISPLAY#1'], ['Display 2: 2560x1440 @ 1920,0', '\\\\?\\DISPLAY#2']],
  capture_mode: [['Capture any fullscreen application', 'any_fullscreen'], ['Capture specific window', 'window'], ['Capture foreground window with hotkey', 'hotkey']],
};

export function startMockObs({ port = 4455, password = '', recordDirectory = 'C:/Users/friend/Videos', onSaveScreenshot = null, frameKB = 0 } = {}) {
  // ---------- pretend OBS state ----------
  const inputs = new Map(); // name -> { kind, settings, filters, audio }
  const groups = new Set(); // names of the scenes that are really groups
  const scenes = new Map(); // name -> { items: [] (index 0 = bottom), nextId }
  let program = 'Main';
  let preview = 'Main';
  let studio = false;
  let streamStart = 0, recordStart = 0, recordPaused = false, vcam = false;
  const transitions = [
    { transitionName: 'Cut', transitionKind: 'cut_transition', transitionFixed: true, transitionConfigurable: false },
    { transitionName: 'Fade', transitionKind: 'fade_transition', transitionFixed: false, transitionConfigurable: false },
    { transitionName: 'Stinger', transitionKind: 'obs_stinger_transition', transitionFixed: false, transitionConfigurable: true },
  ];
  let transition = 'Fade';
  let transitionDuration = 300;
  const log = [];
  const sceneFilters = new Map(), overrides = new Map();
  let replay = false, tbar = 0, recordDir = recordDirectory;
  let video = { baseWidth: CANVAS.w, baseHeight: CANVAS.h, outputWidth: CANVAS.w, outputHeight: CANVAS.h, fpsNumerator: 60, fpsDenominator: 1 };
  let profile = 'Untitled', collection = 'Untitled';
  const profiles = ['Untitled', 'IRL'], collections = ['Untitled', 'Podcast'];
  const params = { Output: { Mode: 'Simple' }, SimpleOutput: { VBitrate: '6000', ABitrate: '160', RecQuality: 'Stream', RecFormat2: 'mkv' } };
  let transitionSettings = { path: 'C:/stinger.webm', transition_point: 500, tp_type: 0 };

  function addInput(name, kind, settings = {}, audioOpts = null) {
    inputs.set(name, {
      kind, settings: { ...settings }, filters: [], audio: audioOpts && { balance: 0.5, sync: 0, monitor: 'OBS_MONITORING_TYPE_NONE', tracks: { 1: true, 2: true, 3: true, 4: true, 5: true, 6: true }, ...audioOpts },
      media: /ffmpeg|slideshow/.test(kind) ? { state: 'OBS_MEDIA_STATE_PLAYING', duration: 90000, cursor: 12000 } : null,
    });
  }
  function addItem(sceneName, sourceName, t = {}) {
    const scene = scenes.get(sceneName);
    const id = scene.nextId++;
    const kind = inputs.get(sourceName)?.kind || 'scene';
    const [sw, sh] = KIND_SIZE[kind] || [640, 360];
    scene.items.push({
      sceneItemId: id, sourceName, sceneItemEnabled: true, sceneItemLocked: false,
      sceneItemTransform: {
        positionX: 0, positionY: 0, rotation: 0, scaleX: 1, scaleY: 1, alignment: 5,
        boundsType: 'OBS_BOUNDS_NONE', boundsAlignment: 0, boundsWidth: 0, boundsHeight: 0,
        cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, sourceWidth: sw, sourceHeight: sh, ...t,
      },
    });
    return id;
  }
  function addScene(name) { scenes.set(name, { items: [], nextId: 1 }); }

  addInput('Countdown', 'browser_source', { url: 'https://example.com/countdown' });
  addInput('Gameplay', 'game_capture', { capture_mode: 'any_fullscreen' }, { muted: false, db: -6 });
  addInput('Webcam', 'dshow_input', { video_device_id: LIST_ITEMS.video_device_id[0][1] });
  addInput('Alerts', 'browser_source', { url: 'https://example.com/alerts' });
  addInput('Chat', 'browser_source', { url: 'https://example.com/chat' });
  addInput('BRB Text', 'text_gdiplus_v3', { text: 'Be right back!' });
  addInput('Credits', 'browser_source', { url: 'https://example.com/credits' });
  addInput('Music', 'ffmpeg_source', { local_file: 'C:/music/lofi.mp3', looping: true }, { muted: true, db: -18 });
  addInput('Mic/Aux', 'wasapi_input_capture', {}, { muted: false, db: -3 });
  addInput('Desktop Audio', 'wasapi_output_capture', {}, { muted: false, db: -8 });
  inputs.get('Webcam').filters.push({ filterName: 'Color Correction', filterKind: 'color_filter_v2', filterEnabled: true, filterIndex: 0, filterSettings: {} });
  inputs.get('Mic/Aux').filters.push({ filterName: 'Noise Suppression', filterKind: 'noise_suppress_filter_v2', filterEnabled: true, filterIndex: 0, filterSettings: {} });

  addScene('Starting Soon'); addItem('Starting Soon', 'Countdown', { positionX: 560, positionY: 240 }); addItem('Starting Soon', 'Music');
  addScene('Main');
  addItem('Main', 'Gameplay');
  addItem('Main', 'Webcam', { positionX: 1440, positionY: 760, scaleX: 0.35, scaleY: 0.35 });
  addItem('Main', 'Alerts', { positionX: 560, positionY: 0 });
  addItem('Main', 'Chat', { positionX: 1500, positionY: 100, scaleX: 0.5, scaleY: 1 });
  addScene('Just Chatting'); addItem('Just Chatting', 'Webcam', { scaleX: 1.5, scaleY: 1.5 }); addItem('Just Chatting', 'Chat', { positionX: 1500, positionY: 0 });
  addScene('BRB'); addItem('BRB', 'BRB Text', { positionX: 960, positionY: 540, alignment: 0 }); addItem('BRB', 'Music');
  // a group: its sources are addressed through the group's name
  addScene('Overlay'); addItem('Overlay', 'Alerts'); addItem('Overlay', 'Chat');
  groups.add('Overlay');
  addItem('BRB', 'Overlay');
  addScene('Ending'); addItem('Ending', 'Credits', { positionX: 560, positionY: 240 });

  // ---------- helpers ----------

  const fail = (code, comment) => { throw Object.assign(new Error(comment), { code }); };
  const needScene = (n) => scenes.get(n) || fail(600, `No scene was found by the name of \`${n}\`.`);
  const needInput = (n) => inputs.get(n) || fail(600, `No source was found by the name of \`${n}\`.`);
  const needAudio = (n) => needInput(n).audio || fail(604, 'The specified input does not support audio.');
  const needItem = (sceneName, id) => needScene(sceneName).items.find((i) => i.sceneItemId === id) || fail(600, 'No scene item was found by that ID.');
  const timecode = (start) => {
    if (!start) return '00:00:00.000';
    const ms = Date.now() - start;
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)}.${p(ms % 1000, 3)}`;
  };
  const withSize = (t) => ({
    ...t,
    width: (t.sourceWidth - t.cropLeft - t.cropRight) * t.scaleX,
    height: (t.sourceHeight - t.cropTop - t.cropBottom) * t.scaleY,
  });
  const itemOut = (it, i, arr) => ({
    sceneItemId: it.sceneItemId, sceneItemIndex: i, sourceName: it.sourceName,
    sourceType: scenes.has(it.sourceName) ? 'OBS_SOURCE_TYPE_SCENE' : 'OBS_SOURCE_TYPE_INPUT',
    inputKind: inputs.get(it.sourceName)?.kind ?? null, isGroup: groups.has(it.sourceName),
    sceneItemEnabled: it.sceneItemEnabled, sceneItemLocked: it.sceneItemLocked,
    sceneItemBlendMode: it.blend || 'OBS_BLEND_NORMAL', sceneItemTransform: withSize(it.sceneItemTransform),
  });
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function boxOf(t) {
    const hasBounds = t.boundsType && t.boundsType !== 'OBS_BOUNDS_NONE';
    const w = hasBounds ? t.boundsWidth : Math.abs((t.sourceWidth - t.cropLeft - t.cropRight) * t.scaleX);
    const h = hasBounds ? t.boundsHeight : Math.abs((t.sourceHeight - t.cropTop - t.cropBottom) * t.scaleY);
    const a = t.alignment;
    const ax = a & 1 ? 0 : a & 2 ? w : w / 2, ay = a & 4 ? 0 : a & 8 ? h : h / 2;
    const x = t.positionX - (!hasBounds && t.scaleX < 0 ? w - ax : ax);
    const y = t.positionY - (!hasBounds && t.scaleY < 0 ? h - ay : ay);
    return { x, y, w, h };
  }

  const COLORS = ['#3b82f6', '#22c55e', '#f59e0b', '#ef4444', '#a855f7', '#14b8a6', '#ec4899'];
  function screenshot(sceneName, width) {
    const scene = needScene(sceneName);
    const W = width || 640;
    const H = Math.round(W * CANVAS.h / CANVAS.w);
    const k = W / CANVAS.w;
    const t = new Date().toLocaleTimeString();
    const boxes = scene.items.filter((i) => i.sceneItemEnabled && (KIND_SIZE[inputs.get(i.sourceName)?.kind]?.[0] ?? 1) > 0).map((it, n) => {
      const b = boxOf(it.sceneItemTransform); // (the pretend OBS draws mirrored sources unmirrored)
      const c = COLORS[it.sceneItemId % COLORS.length];
      return `<g transform="rotate(${it.sceneItemTransform.rotation} ${it.sceneItemTransform.positionX * k} ${it.sceneItemTransform.positionY * k})">
        <rect x="${b.x * k}" y="${b.y * k}" width="${b.w * k}" height="${b.h * k}" fill="${c}" fill-opacity="0.35" stroke="${c}" stroke-width="2"/>
        <text x="${b.x * k + 8}" y="${b.y * k + 20}" font-family="Segoe UI, sans-serif" font-size="15" font-weight="600" fill="#fff">${esc(it.sourceName)}</text></g>`;
    }).join('');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
      <rect width="${W}" height="${H}" fill="#14161c"/>${boxes}
      <text x="${W - 10}" y="${H - 10}" text-anchor="end" font-family="Segoe UI, sans-serif" font-size="13" fill="#8a919c">${esc(sceneName)} · pretend OBS · ${esc(t)}</text>
    </svg>`;
    return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
  }

  // ---------- requests ----------

  const sceneNames = () => [...scenes.keys()].filter((n) => !groups.has(n));
  const filtersOf = (n) => inputs.get(n)?.filters || (scenes.has(n) ? sceneFilters.get(n) || sceneFilters.set(n, []).get(n) : fail(600, 'No source was found.'));
  const needFilter = (src, n) => filtersOf(src).find((x) => x.filterName === n) || fail(600, 'No filter was found by that name.');
  const needMedia = (n) => needInput(n).media || fail(604, 'Not a media source.');
  const handlers = {
    GetVersion: () => ({ obsVersion: '31.0.0', obsWebSocketVersion: '5.5.0', rpcVersion: 1, availableRequests: Object.keys(handlers) }),
    GetVideoSettings: () => video,
    SetVideoSettings: (v) => { if (streamStart || recordStart) fail(500, 'Video settings cannot be changed while an output is active.'); video = { ...video, ...v }; },
    GetGroupSceneItemList: ({ sceneName }) => (groups.has(sceneName) ? { sceneItems: needScene(sceneName).items.map(itemOut) } : fail(602, 'Not a group.')),
    GetStats: () => ({ cpuUsage: 4.2, memoryUsage: 512, availableDiskSpace: 250000, activeFps: 60, averageFrameRenderTime: 1, renderSkippedFrames: 3, renderTotalFrames: 10000, outputSkippedFrames: 0, outputTotalFrames: 0 }),
    GetProfileList: () => ({ currentProfileName: profile, profiles }),
    SetCurrentProfile: ({ profileName }) => { if (!profiles.includes(profileName)) fail(600, 'No such profile.'); profile = profileName; emit('CurrentProfileChanged', { profileName }); },
    CreateProfile: ({ profileName }) => { profiles.push(profileName); profile = profileName; },
    GetSceneCollectionList: () => ({ currentSceneCollectionName: collection, sceneCollections: collections }),
    SetCurrentSceneCollection: ({ sceneCollectionName }) => { if (!collections.includes(sceneCollectionName)) fail(600, 'No such collection.'); collection = sceneCollectionName; emit('CurrentSceneCollectionChanged', { sceneCollectionName }); },
    CreateSceneCollection: ({ sceneCollectionName }) => { collections.push(sceneCollectionName); collection = sceneCollectionName; },
    GetRecordDirectory: () => ({ recordDirectory: recordDir }),
    SetRecordDirectory: ({ recordDirectory: d }) => { recordDir = d; },
    GetSpecialInputs: () => ({ desktop1: 'Desktop Audio', desktop2: null, mic1: 'Mic/Aux', mic2: null, mic3: null, mic4: null }),
    GetProfileParameter: ({ parameterCategory: c, parameterName: n }) => ({ parameterValue: params[c]?.[n] ?? null, defaultParameterValue: null }),
    SetProfileParameter: ({ parameterCategory: c, parameterName: n, parameterValue }) => { (params[c] ||= {})[n] = parameterValue; },
    GetHotkeyList: () => ({ hotkeys: ['OBSBasic.StartStreaming', 'OBSBasic.Screenshot', 'OBSBasic.Screenshot', 'libobs.mute'] }),
    TriggerHotkeyByName: () => {},
    GetMonitorList: () => ({ monitors: [{ monitorName: 'Main(0)', monitorIndex: 0, monitorWidth: 1920, monitorHeight: 1080 }] }),
    OpenSourceProjector: ({ sourceName }) => { if (!inputs.has(sourceName) && !scenes.has(sourceName)) fail(600, 'No source'); },
    OpenVideoMixProjector: () => {},
    SaveSourceScreenshot: ({ imageFilePath }) => { onSaveScreenshot?.(imageFilePath); },
    GetReplayBufferStatus: () => ({ outputActive: replay }),
    StartReplayBuffer: () => { replay = true; emit('ReplayBufferStateChanged', { outputActive: true }); },
    StopReplayBuffer: () => { replay = false; emit('ReplayBufferStateChanged', { outputActive: false }); },
    SaveReplayBuffer: () => { if (!replay) fail(501, 'Not active'); },
    SplitRecordFile: () => { if (!recordStart) fail(501, 'Not active'); },
    CreateRecordChapter: () => { if (!recordStart) fail(501, 'Not active'); },
    GetMediaInputStatus: ({ inputName }) => { const m = needMedia(inputName); return { mediaState: m.state, mediaDuration: m.duration, mediaCursor: m.cursor }; },
    TriggerMediaInputAction: ({ inputName, mediaAction }) => {
      const m = needMedia(inputName);
      m.state = { PAUSE: 'OBS_MEDIA_STATE_PAUSED', STOP: 'OBS_MEDIA_STATE_STOPPED' }[mediaAction.split('_').pop()] || 'OBS_MEDIA_STATE_PLAYING';
      if (/RESTART|STOP/.test(mediaAction)) m.cursor = 0;
    },
    SetMediaInputCursor: ({ inputName, mediaCursor }) => { needMedia(inputName).cursor = mediaCursor; },
    GetInputAudioBalance: ({ inputName }) => ({ inputAudioBalance: needAudio(inputName).balance }),
    SetInputAudioBalance: ({ inputName, inputAudioBalance }) => { needAudio(inputName).balance = inputAudioBalance; },
    GetInputAudioSyncOffset: ({ inputName }) => ({ inputAudioSyncOffset: needAudio(inputName).sync }),
    SetInputAudioSyncOffset: ({ inputName, inputAudioSyncOffset }) => { needAudio(inputName).sync = inputAudioSyncOffset; },
    GetInputAudioMonitorType: ({ inputName }) => ({ monitorType: needAudio(inputName).monitor }),
    SetInputAudioMonitorType: ({ inputName, monitorType }) => { needAudio(inputName).monitor = monitorType; },
    GetInputAudioTracks: ({ inputName }) => ({ inputAudioTracks: needAudio(inputName).tracks }),
    SetInputAudioTracks: ({ inputName, inputAudioTracks }) => { Object.assign(needAudio(inputName).tracks, inputAudioTracks); },
    SetSceneItemBlendMode: ({ sceneName, sceneItemId, sceneItemBlendMode }) => { needItem(sceneName, sceneItemId).blend = sceneItemBlendMode; },
    DuplicateSceneItem: ({ sceneName, sceneItemId, destinationSceneName }) => {
      const it = needItem(sceneName, sceneItemId);
      if (groups.has(it.sourceName)) fail(606, 'Groups cannot be duplicated.');
      const id = addItem(destinationSceneName || sceneName, it.sourceName, { ...it.sceneItemTransform });
      emit('SceneItemCreated', { sceneName: destinationSceneName, sourceName: it.sourceName, sceneItemId: id });
      return { sceneItemId: id };
    },
    GetSceneSceneTransitionOverride: ({ sceneName }) => { needScene(sceneName); return overrides.get(sceneName) || { transitionName: null, transitionDuration: null }; },
    SetSceneSceneTransitionOverride: ({ sceneName, transitionName, transitionDuration: d }) => { needScene(sceneName); overrides.set(sceneName, { transitionName, transitionDuration: d }); },
    SetCurrentSceneTransitionSettings: ({ transitionSettings: t }) => { transitionSettings = { ...transitionSettings, ...t }; },
    SetTBarPosition: ({ position, release }) => {
      if (!studio) fail(506, 'Studio mode is not active.');
      tbar = release ? 0 : position;
      if (position === 1 && release) handlers.TriggerStudioModeTransition();
    },
    GetSourceFilterKindList: () => ({ sourceFilterKinds: Object.keys(FILTER_DEFAULTS) }),
    GetSourceFilterDefaultSettings: ({ filterKind }) => ({ defaultFilterSettings: FILTER_DEFAULTS[filterKind] || {} }),
    CreateSourceFilter: ({ sourceName, filterName, filterKind, filterSettings = {} }) => {
      if (!FILTER_DEFAULTS[filterKind]) fail(605, 'Unknown filter kind.');
      const list = filtersOf(sourceName);
      if (list.some((f) => f.filterName === filterName)) fail(601, 'A filter already exists by that name.');
      list.push({ filterName, filterKind, filterEnabled: true, filterIndex: list.length, filterSettings });
    },
    RemoveSourceFilter: ({ sourceName, filterName }) => { const l = filtersOf(sourceName); l.splice(l.indexOf(needFilter(sourceName, filterName)), 1); },
    SetSourceFilterName: ({ sourceName, filterName, newFilterName }) => { needFilter(sourceName, filterName).filterName = newFilterName; },
    SetSourceFilterIndex: ({ sourceName, filterName, filterIndex }) => {
      const l = filtersOf(sourceName), f = needFilter(sourceName, filterName);
      l.splice(l.indexOf(f), 1); l.splice(filterIndex, 0, f);
    },
    SetSourceFilterSettings: ({ sourceName, filterName, filterSettings }) => { const f = needFilter(sourceName, filterName); f.filterSettings = { ...f.filterSettings, ...filterSettings }; },
    GetSceneList: () => ({
      currentProgramSceneName: program, currentPreviewSceneName: studio ? preview : null,
      scenes: sceneNames().map((n, i, all) => ({ sceneName: n, sceneIndex: all.length - 1 - i })),
    }),
    GetSceneItemList: ({ sceneName }) => ({ sceneItems: needScene(sceneName).items.map(itemOut) }),
    GetInputList: () => ({ inputs: [...inputs].map(([inputName, v]) => ({ inputName, inputKind: v.kind, unversionedInputKind: v.kind })) }),
    // like real OBS: "unversioned" strips the _v2/_v3 endings, which CreateInput then rejects
    GetInputKindList: ({ unversioned = false } = {}) => ({
      inputKinds: Object.keys(KIND_DEFAULTS).map((k) => (unversioned ? k.replace(/_v\d+$/, '') : k)),
    }),
    GetInputMute: ({ inputName }) => ({ inputMuted: needAudio(inputName).muted }),
    GetInputVolume: ({ inputName }) => { const a = needAudio(inputName); return { inputVolumeDb: a.db, inputVolumeMul: Math.pow(10, a.db / 20) }; },
    GetInputSettings: ({ inputName }) => { const i = needInput(inputName); return { inputSettings: structuredClone(i.settings), inputKind: i.kind }; },
    GetInputDefaultSettings: ({ inputKind }) => ({ defaultInputSettings: structuredClone(KIND_DEFAULTS[inputKind] || fail(605, 'Unknown kind')) }),
    SetInputSettings: ({ inputName, inputSettings, overlay = true }) => {
      const i = needInput(inputName);
      i.settings = overlay ? { ...i.settings, ...inputSettings } : { ...inputSettings };
      emit('InputSettingsChanged', { inputName, inputSettings: i.settings });
    },
    GetInputPropertiesListPropertyItems: ({ inputName, propertyName }) => {
      needInput(inputName);
      const list = LIST_ITEMS[propertyName] || fail(605, 'Property is not a list.');
      return { propertyItems: list.map(([itemName, itemValue]) => ({ itemName, itemValue, itemEnabled: true })) };
    },
    SetInputName: ({ inputName, newInputName }) => {
      const i = needInput(inputName);
      if (inputs.has(newInputName) || scenes.has(newInputName)) fail(601, 'A source already exists by that name.');
      inputs.delete(inputName); inputs.set(newInputName, i);
      for (const s of scenes.values()) for (const it of s.items) if (it.sourceName === inputName) it.sourceName = newInputName;
      emit('InputNameChanged', { oldInputName: inputName, inputName: newInputName });
    },
    CreateInput: ({ sceneName, inputName, inputKind, inputSettings = {}, sceneItemEnabled = true }) => {
      needScene(sceneName);
      if (inputs.has(inputName) || scenes.has(inputName)) fail(601, 'A source already exists by that input name.');
      if (!KIND_DEFAULTS[inputKind]) fail(605, 'Your specified input kind is not supported by OBS.');
      const isAudio = /wasapi|ffmpeg/.test(inputKind);
      addInput(inputName, inputKind, inputSettings, isAudio ? { muted: false, db: 0 } : null);
      const id = addItem(sceneName, inputName);
      needItem(sceneName, id).sceneItemEnabled = sceneItemEnabled;
      emit('InputCreated', { inputName, inputKind });
      emit('SceneItemCreated', { sceneName, sourceName: inputName, sceneItemId: id });
      return { inputUuid: crypto.randomUUID(), sceneItemId: id };
    },
    RemoveInput: ({ inputName }) => {
      needInput(inputName);
      inputs.delete(inputName);
      for (const s of scenes.values()) s.items = s.items.filter((it) => it.sourceName !== inputName);
      emit('InputRemoved', { inputName });
    },
    CreateSceneItem: ({ sceneName, sourceName, sceneItemEnabled = true }) => {
      needScene(sceneName);
      if (!inputs.has(sourceName) && !scenes.has(sourceName)) fail(600, 'No source was found by that name.');
      if (sourceName === sceneName) fail(602, 'You cannot add a scene to itself.');
      const id = addItem(sceneName, sourceName);
      needItem(sceneName, id).sceneItemEnabled = sceneItemEnabled;
      emit('SceneItemCreated', { sceneName, sourceName, sceneItemId: id });
      return { sceneItemId: id };
    },
    RemoveSceneItem: ({ sceneName, sceneItemId }) => {
      needItem(sceneName, sceneItemId);
      const s = needScene(sceneName);
      s.items = s.items.filter((i) => i.sceneItemId !== sceneItemId);
      emit('SceneItemRemoved', { sceneName, sceneItemId });
    },
    SetSceneItemEnabled: ({ sceneName, sceneItemId, sceneItemEnabled }) => {
      needItem(sceneName, sceneItemId).sceneItemEnabled = sceneItemEnabled;
      emit('SceneItemEnableStateChanged', { sceneName, sceneItemId, sceneItemEnabled });
    },
    SetSceneItemLocked: ({ sceneName, sceneItemId, sceneItemLocked }) => {
      needItem(sceneName, sceneItemId).sceneItemLocked = sceneItemLocked;
      emit('SceneItemLockStateChanged', { sceneName, sceneItemId, sceneItemLocked });
    },
    SetSceneItemTransform: ({ sceneName, sceneItemId, sceneItemTransform }) => {
      const it = needItem(sceneName, sceneItemId);
      for (const k of ['width', 'height', 'sourceWidth', 'sourceHeight']) if (k in sceneItemTransform) fail(400, `${k} cannot be set.`);
      if ('boundsWidth' in sceneItemTransform && sceneItemTransform.boundsWidth < 1) fail(402, 'boundsWidth must be at least 1.');
      Object.assign(it.sceneItemTransform, sceneItemTransform);
      emit('SceneItemTransformChanged', { sceneName, sceneItemId, sceneItemTransform: withSize(it.sceneItemTransform) });
    },
    SetSceneItemIndex: ({ sceneName, sceneItemId, sceneItemIndex }) => {
      const s = needScene(sceneName);
      const it = needItem(sceneName, sceneItemId);
      s.items = s.items.filter((i) => i !== it);
      s.items.splice(Math.min(sceneItemIndex, s.items.length), 0, it);
      emit('SceneItemListReindexed', { sceneName, sceneItems: s.items.map((i, n) => ({ sceneItemId: i.sceneItemId, sceneItemIndex: n })) });
    },
    CreateScene: ({ sceneName }) => {
      if (scenes.has(sceneName) || inputs.has(sceneName)) fail(601, 'A source already exists by that scene name.');
      addScene(sceneName);
      emit('SceneCreated', { sceneName, isGroup: false });
    },
    RemoveScene: ({ sceneName }) => {
      needScene(sceneName);
      if (scenes.size === 1) fail(500, 'You cannot remove the last scene.');
      scenes.delete(sceneName);
      if (program === sceneName) program = sceneNames()[0];
      if (preview === sceneName) preview = sceneNames()[0];
      emit('SceneRemoved', { sceneName, isGroup: false });
    },
    SetSceneName: ({ sceneName, newSceneName }) => {
      const s = needScene(sceneName);
      if (scenes.has(newSceneName) || inputs.has(newSceneName)) fail(601, 'A source already exists by that name.');
      scenes.delete(sceneName); scenes.set(newSceneName, s);
      if (program === sceneName) program = newSceneName;
      if (preview === sceneName) preview = newSceneName;
      emit('SceneNameChanged', { oldSceneName: sceneName, sceneName: newSceneName });
    },
    GetStreamStatus: () => ({ outputActive: !!streamStart, outputTimecode: timecode(streamStart), outputBytes: 0 }),
    GetRecordStatus: () => ({ outputActive: !!recordStart, outputPaused: recordPaused, outputTimecode: timecode(recordStart) }),
    GetVirtualCamStatus: () => ({ outputActive: vcam }),
    GetStudioModeEnabled: () => ({ studioModeEnabled: studio }),
    SetStudioModeEnabled: ({ studioModeEnabled }) => {
      studio = !!studioModeEnabled;
      if (studio) preview = program;
      emit('StudioModeStateChanged', { studioModeEnabled: studio });
    },
    SetCurrentPreviewScene: ({ sceneName }) => {
      if (!studio) fail(506, 'Studio mode is not active.');
      needScene(sceneName);
      preview = sceneName;
      emit('CurrentPreviewSceneChanged', { sceneName });
    },
    TriggerStudioModeTransition: () => {
      if (!studio) fail(506, 'Studio mode is not active.');
      const old = program;
      program = preview;
      preview = old;
      emit('CurrentProgramSceneChanged', { sceneName: program });
      emit('CurrentPreviewSceneChanged', { sceneName: preview });
    },
    GetSceneTransitionList: () => ({ currentSceneTransitionName: transition, currentSceneTransitionKind: 'fade_transition', transitions }),
    GetCurrentSceneTransition: () => {
      const t = transitions.find((x) => x.transitionName === transition);
      return { ...t, transitionDuration: t.transitionFixed ? null : transitionDuration, transitionSettings: transition === 'Stinger' ? transitionSettings : {} };
    },
    SetCurrentSceneTransition: ({ transitionName }) => {
      if (!transitions.some((t) => t.transitionName === transitionName)) fail(600, 'No transition was found by that name.');
      transition = transitionName;
      emit('CurrentSceneTransitionChanged', { transitionName });
    },
    SetCurrentSceneTransitionDuration: ({ transitionDuration: d }) => {
      transitionDuration = d;
      emit('CurrentSceneTransitionDurationChanged', { transitionDuration: d });
    },
    GetSourceFilterList: ({ sourceName }) => ({ filters: structuredClone(filtersOf(sourceName)) }),
    SetSourceFilterEnabled: ({ sourceName, filterName, filterEnabled }) => {
      const f = needFilter(sourceName, filterName);
      f.filterEnabled = filterEnabled;
      emit('SourceFilterEnableStateChanged', { sourceName, filterName, filterEnabled });
    },
    GetSourceScreenshot: ({ sourceName, imageWidth, imageCompressionQuality: q = 60 }) => ({ imageData: screenshot(sourceName, imageWidth).padEnd(Math.round(frameKB * 1000 * (imageWidth / 640) ** 2 * (q / 60)), ' ') }), // padded to the size of a real picture
    SetCurrentProgramScene: ({ sceneName }) => {
      needScene(sceneName);
      program = sceneName;
      emit('CurrentProgramSceneChanged', { sceneName });
    },
    SetInputMute: ({ inputName, inputMuted }) => { needAudio(inputName).muted = inputMuted; emit('InputMuteStateChanged', { inputName, inputMuted }); },
    SetInputVolume: ({ inputName, inputVolumeDb }) => { needAudio(inputName).db = inputVolumeDb; emit('InputVolumeChanged', { inputName, inputVolumeDb }); },
    PressInputPropertiesButton: ({ inputName, propertyName }) => {
      const i = needInput(inputName);
      if (i.kind === 'browser_source' && propertyName === 'refreshnocache') return;
      if (i.kind !== 'dshow_input' || propertyName !== 'activate') fail(600, 'Unable to find a property by that name.');
      i.settings.active = i.settings.active === false; // like OBS: flips, and sends no event
    },
    StartStream: () => { if (streamStart) fail(500, 'Already active'); streamStart = Date.now(); emit('StreamStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED' }); },
    StopStream: () => { if (!streamStart) fail(501, 'Not active'); streamStart = 0; emit('StreamStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED' }); },
    StartRecord: () => { if (recordStart) fail(500, 'Already active'); recordStart = Date.now(); emit('RecordStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED' }); },
    StopRecord: () => { if (!recordStart) fail(501, 'Not active'); recordStart = 0; recordPaused = false; emit('RecordStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED' }); },
    PauseRecord: () => { if (!recordStart || recordPaused) fail(501, 'Not recording'); recordPaused = true; emit('RecordStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_PAUSED' }); },
    ResumeRecord: () => { if (!recordPaused) fail(501, 'Not paused'); recordPaused = false; emit('RecordStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_RESUMED' }); },
    StartVirtualCam: () => { vcam = true; emit('VirtualcamStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED' }); },
    StopVirtualCam: () => { vcam = false; emit('VirtualcamStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED' }); },
  };

  // ---------- protocol ----------

  const HIGH_VOLUME = { InputVolumeMeters: 1 << 16, SceneItemTransformChanged: 1 << 19 };
  const clients = new Set();
  function emit(eventType, eventData) {
    const bit = HIGH_VOLUME[eventType];
    for (const c of clients) {
      if (!c.identified) continue;
      if (bit && !(c.subs & bit)) continue;
      c.send(JSON.stringify({ op: 5, d: { eventType, eventIntent: bit || 1, eventData } }));
    }
  }

  const wss = new WebSocketServer({ port, handleProtocols: (protocols) => (protocols.has('obswebsocket.json') ? 'obswebsocket.json' : false) });

  wss.on('connection', (ws) => {
    clients.add(ws);
    const salt = crypto.randomBytes(16).toString('base64');
    const challenge = crypto.randomBytes(16).toString('base64');
    const hello = { obsWebSocketVersion: '5.5.0', rpcVersion: 1 };
    if (password) hello.authentication = { salt, challenge };
    ws.send(JSON.stringify({ op: 0, d: hello }));

    ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (m.op === 1) {
        if (password) {
          const secret = crypto.createHash('sha256').update(password + salt).digest('base64');
          const expected = crypto.createHash('sha256').update(secret + challenge).digest('base64');
          if (m.d.authentication !== expected) return ws.close(4009, 'Authentication failed.');
        }
        ws.identified = true;
        ws.subs = m.d.eventSubscriptions ?? 1023;
        ws.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
        return;
      }
      if (m.op === 6 && ws.identified) {
        const { requestType, requestId, requestData = {} } = m.d;
        log.push({ requestType, requestData });
        let d;
        try {
          if (!handlers[requestType]) fail(204, 'Your request type is not valid.');
          const responseData = handlers[requestType](requestData);
          d = { requestType, requestId, requestStatus: { result: true, code: 100 }, responseData };
        } catch (err) {
          d = { requestType, requestId, requestStatus: { result: false, code: err.code || 600, comment: err.message } };
        }
        ws.send(JSON.stringify({ op: 7, d }));
      }
    });
    ws.on('close', () => clients.delete(ws));
  });

  // audio meters, like OBS sends ~every 50ms to clients that ask for them
  const meterTimer = setInterval(() => {
    const t = Date.now() / 1000;
    const list = [...inputs].filter(([, v]) => v.audio).map(([inputName, v], i) => {
      const a = v.audio;
      const base = a.muted ? 0 : Math.pow(10, a.db / 20) * (0.25 + 0.2 * Math.abs(Math.sin(t * (1.3 + i) + i)) + 0.1 * Math.random());
      return { inputName, inputLevelsMul: [[base, base * 1.1, base * 1.1], [base * 0.9, base, base]] };
    });
    emit('InputVolumeMeters', { inputs: list });
  }, 50);

  return {
    log,
    get current() { return program; },
    get preview() { return preview; },
    get studio() { return studio; },
    get streaming() { return !!streamStart; },
    get transition() { return { name: transition, duration: transitionDuration }; },
    get vcam() { return vcam; },
    get replay() { return replay; },
    get video() { return video; },
    get profile() { return profile; },
    get collection() { return collection; },
    get transitionSettings() { return transitionSettings; },
    get tbar() { return tbar; },
    params,
    filters: (n) => filtersOf(n),
    override: (n) => overrides.get(n),
    get recordPaused() { return recordPaused; },
    audio: new Proxy({}, { get: (_t, name) => inputs.get(name)?.audio }),
    inputs,
    scenes: new Proxy({}, {
      get: (_t, name) => scenes.get(name)?.items,
      has: (_t, name) => scenes.has(name),
    }),
    item: (sceneName, sourceName) => scenes.get(sceneName)?.items.find((i) => i.sourceName === sourceName),
    close: () => new Promise((res) => {
      clearInterval(meterTimer);
      for (const c of clients) c.terminate();
      wss.close(() => res());
    }),
  };
}

// run directly
if (process.argv[1]?.endsWith('mock-obs.js')) {
  const port = Number(process.env.MOCK_OBS_PORT) || 4455;
  startMockObs({ port, password: process.env.MOCK_OBS_PASSWORD || '' });
  console.log(`Pretend OBS listening on ws://127.0.0.1:${port}${process.env.MOCK_OBS_PASSWORD ? ' (password set)' : ''}`);
}
