import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  globalShortcut,
  session,
  shell,
} from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Game, ScreenshotGamepadButton } from "@types";
import {
  isSameScreenshotGamepadCombo,
  normalizeRecordingControllerCombo,
  recordingControllerLabel,
} from "@shared";
import { levelKeys } from "@main/level";
import {
  hasTrackedGamesRunning,
  onTrackedGamesRunningChange,
} from "./game-running-state";
import {
  resolveForegroundGame,
  resolveForegroundWindow,
} from "./screenshots/foreground-game";
import { NativeAddon } from "./native-addon";
import { isGameBoostBackgroundSyncPaused, onGameBoostBackgroundSyncChange } from "./game-boost-background-sync";
import { isWindowsWindowSource } from "./windows-game-window-match";
import capturePage from "@resources/krysta-recording.html?asset";
import captureMuxer from "../../../node_modules/mediabunny/dist/bundles/mediabunny.min.cjs?asset";
import { showRecordingNotice } from "./recording-notice";
import { logger } from "./logger";
import {
  dispatchControllerShortcut,
  setControllerShortcutBinding,
} from "./controller-shortcut-actions";

type RecordingFormat = "webm" | "mp4";
type Settings = {
  enabled: boolean;
  seconds: number;
  audio: boolean;
  microphone: boolean;
  preSeconds: number;
  quality: number;
  fps: number;
  codec: "auto" | "avc" | "hevc" | "av1";
  hardwareOnly: boolean;
  limitGb?: number; // legacy setting, ignored
  hotkey: string;
  hotkeyVersion: 1;
  encoderPreferenceVersion?: 1;
  controllerCombo: ScreenshotGamepadButton[];
  folder?: string;
};
type Clip = {
  id: string;
  game: string;
  gameKey?: string;
  achievement: string;
  createdAt: string;
  duration: number;
  audio: boolean;
  size: number;
  format: RecordingFormat;
  thumbnail?: string;
  before?: number;
};
type Result = {
  data?: string;
  exportSize?: number;
  duration: number;
  audio: boolean;
  thumbnail?: string;
  before: number;
  format?: RecordingFormat;
};
type Active = {
  win: BrowserWindow;
  session: Electron.Session;
  game: Game;
  key: string;
  handle: string;
  pid: number;
  prefs: Settings;
  saving: boolean;
  manual: "recording" | "finishing" | null;
  stopped: boolean;
};
const defaults: Settings = {
  enabled: false,
  seconds: 15,
  audio: false,
  microphone: false,
  preSeconds: 0,
  quality: 1080,
  fps: 60,
  codec: "auto",
  hardwareOnly: false,
  hotkey: "F9",
  hotkeyVersion: 1,
  encoderPreferenceVersion: 1,
  controllerCombo: [],
};
const durations = [5, 10, 15, 30, 45, 60],
  preDurations = [0, 5, 10, 15, 30, 60, 120, 300],
  qualities = [720, 1080, 1440, 2160],
  frameRates = [30, 60, 120],
  hotkeys = ["", "Control+Shift+F9", "Control+Shift+F8", "Alt+F9", "F9"];
const root = () => path.join(app.getPath("userData"), "recordings");
const settingsPath = () => path.join(root(), "settings.json");
const folder = (s: Settings) => s.folder || root();
const validId = (id: unknown): id is string =>
  typeof id === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id);
const thumbnail = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 24000 &&
  /^data:image\/jpeg;base64,[a-zA-Z0-9+/=]+$/.test(value);
const isRecordingFormat = (value: unknown): value is RecordingFormat =>
  value === "webm" || value === "mp4";

let muxerScript: Promise<string> | undefined;

async function prepareHardwareEncoder(win: BrowserWindow): Promise<boolean> {
  try {
    // Let Chromium probe actual hardware H.264 support, including hybrid GPUs.
    // The worker requires hardware acceleration and falls back if unavailable.
    muxerScript ??= fs.readFile(captureMuxer, "utf8").catch((error) => {
      muxerScript = undefined;
      throw error;
    });
    await win.webContents.executeJavaScript(
      `(() => { const module = { exports: {} }; const exports = module.exports;\n${await muxerScript}\n; const api = typeof Mediabunny !== "undefined" ? Mediabunny : (typeof module.exports.canEncodeVideo === "function" ? module.exports : globalThis.Mediabunny); if (!api || typeof api.canEncodeVideo !== "function") throw Error("Recording muxer unavailable"); globalThis.krystaRecordingMuxer = api; })()`
    );
    return true;
  } catch (error) {
    logger.warn("[Krysta recording] Muxer initialization failed", error);
    return false;
  }
}

function normalize(value: unknown, migrateLegacy = false): Settings | null {
  if (!value || typeof value !== "object") return null;
  const { controllerButton, ...raw } = value as Partial<Settings> & {
    controllerButton?: unknown;
  };
  const controllerCombo = normalizeRecordingControllerCombo(
    raw.controllerCombo,
    controllerButton
  );
  if (!controllerCombo) return null;
  const hotkey =
    migrateLegacy &&
    raw.hotkeyVersion === undefined &&
    raw.hotkey === "Control+Shift+F9"
      ? defaults.hotkey
      : (raw.hotkey ?? defaults.hotkey);
  const s = {
    ...defaults,
    ...raw,
    hotkey,
    hotkeyVersion: defaults.hotkeyVersion,
    // Existing automatic-mode installations inherited hardwareOnly=true.
    // Migrate once to prefer hardware with a usable fallback; explicit codecs
    // and future deliberate hardware-only choices retain their settings.
    hardwareOnly: migrateLegacy && raw.encoderPreferenceVersion === undefined && (raw.codec ?? "auto") === "auto" ? false : (raw.hardwareOnly ?? defaults.hardwareOnly),
    encoderPreferenceVersion: defaults.encoderPreferenceVersion,
    controllerCombo,
  };
  if (
    typeof s.enabled !== "boolean" ||
    typeof s.audio !== "boolean" ||
    typeof s.microphone !== "boolean" ||
    !durations.includes(s.seconds) ||
    !preDurations.includes(s.preSeconds) ||
    !qualities.includes(s.quality) ||
    !frameRates.includes(s.fps) ||
    !["auto","avc","hevc","av1"].includes(s.codec) ||
    typeof s.hardwareOnly !== "boolean" ||
    !hotkeys.includes(s.hotkey)
  )
    return null;
  return {
    ...s,
    folder:
      typeof s.folder === "string" && path.isAbsolute(s.folder)
        ? s.folder
        : undefined,
  };
}
let preferences: Settings | null = null,
  loading: Promise<Settings> | null = null;
async function settings(): Promise<Settings> {
  if (preferences) return preferences;
  if (!loading)
    loading = fs
      .readFile(settingsPath(), "utf8")
      .then((s) => normalize(JSON.parse(s), true) ?? { ...defaults })
      .catch(() => ({ ...defaults }))
      .then((s) => (preferences = s))
      .finally(() => {
        loading = null;
      });
  return loading;
}
let settingsQueue: Promise<unknown> = Promise.resolve();
let current: Active | null = null,
  opening: Promise<Active | null> | null = null,
  epoch = 0,
  quitting = false,
  checking = false,
  lastError = "",
  registered = "",
  replayRegistered = false,
  replayShortcutError = false,
  shortcutError = false,
  pausedWindow = "",
  retryAt = 0;
let timer: ReturnType<typeof setInterval> | undefined;
let controllerTimer: ReturnType<typeof setInterval> | undefined;
let controllerCombo: Settings["controllerCombo"] = [];
let storageQueue: Promise<unknown> = Promise.resolve();
let spaceCache: {
  dir: string;
  checked: number;
  ok: boolean;
} | null = null;
function serializeStorage<T>(operation: () => Promise<T>): Promise<T> {
  const task = storageQueue.then(operation, operation);
  storageQueue = task.catch(() => {});
  return task;
}
async function enoughSpace(s: Settings, bytes: number, cache = false) {
  const dir = folder(s);
  if (
    cache &&
    spaceCache?.dir === dir &&
    Date.now() - spaceCache.checked < 10000
  )
    return spaceCache.ok;
  await fs.mkdir(dir, { recursive: true });
  const disk = await fs.statfs(dir);
  const ok =
    disk.bavail * disk.bsize >= bytes + 32 * 1024 ** 2;
  if (cache) spaceCache = { dir, checked: Date.now(), ok };
  return ok;
}

const signature = (handle: string, pid: number) => handle + ":" + pid;
function dispose(a: Active) {
  if (current === a) current = null;
  a.stopped = true;
  if (!a.win.isDestroyed()) a.win.destroy();
  a.session.setDisplayMediaRequestHandler(null);
  a.session.setPermissionCheckHandler(null);
  a.session.setPermissionRequestHandler(null);
}
function end(a: Active) {
  if (a.stopped) return;
  if (a.manual) {
    if (a.manual === "recording") void finishManualRecording(a);
    return;
  }
  a.stopped = true;
  if (a.saving && !a.win.isDestroyed())
    void a.win.webContents
      .executeJavaScript("globalThis.krystaStop?.()")
      .catch(() => dispose(a));
  else dispose(a);
}
function cancel(pause = false) {
  epoch++;
  if (current) {
    if (pause) pausedWindow = signature(current.handle, current.pid);
    end(current);
  }
}
async function stopRecording() {
  if (current?.manual) {
    if (current.manual === "recording") await finishManualRecording(current);
    return;
  }
  cancel(true);
}
async function saveSettings(next: Settings) {
  const job = settingsQueue.then(async () => {
    await fs.mkdir(root(), { recursive: true });
    const tmp = settingsPath() + "." + randomUUID() + ".tmp";
    try {
      await fs.writeFile(tmp, JSON.stringify(next), {
        flag: "wx",
        mode: 0o600,
      });
      await fs.rename(tmp, settingsPath());
    } finally {
      await fs.rm(tmp, { force: true });
    }
    preferences = next;
    pausedWindow = "";
    retryAt = 0;
    spaceCache = null;
    cancel();
    applyHotkey(next);
    syncRecordingMonitor();
  });
  settingsQueue = job.catch(() => {});
  await job;
}
function applyHotkey(s: Settings) {
  if (process.platform !== "win32" || !app.isReady()) return;
  const desired = s.enabled ? s.hotkey : "";
  const wantsReplay=s.enabled&&s.preSeconds>0;
  if(replayRegistered&&!wantsReplay){globalShortcut.unregister("Alt+F10");replayRegistered=false;}
  if(wantsReplay&&!replayRegistered){try{replayRegistered=globalShortcut.register("Alt+F10",()=>{void saveInstantReplay();});}catch{replayRegistered=false;}}
  replayShortcutError=wantsReplay&&!replayRegistered;
  if (registered === desired && !shortcutError) return;
  if (registered) globalShortcut.unregister(registered);
  registered = "";
  shortcutError = false;
  if (desired) {
    try {
      if (
        globalShortcut.register(desired, () => {
          void toggleManualRecording();
        })
      )
        registered = desired;
      else shortcutError = true;
    } catch {
      shortcutError = true;
    }
  }
}
export async function setRecordingSettings(value: unknown) {
  const s = normalize(value);
  if (!s) throw Error("Invalid recording settings");
  if (s.enabled && process.platform !== "win32") throw Error("Windows only");
  const old = await settings();
  await saveSettings({ ...s, folder: old.folder });
}
export async function chooseRecordingFolder(reset = false) {
  const old = await settings();
  if (reset) {
    await saveSettings({ ...old, folder: undefined });
    return;
  }
  const result = await dialog.showOpenDialog({
    title: "Krysta recordings",
    defaultPath: folder(old),
    properties: ["openDirectory", "createDirectory"],
  });
  if (result.canceled || !result.filePaths[0]) return;
  const chosen = path.resolve(result.filePaths[0]);
  await saveSettings({ ...old, folder: chosen });
}
async function safeClip(id: unknown, dir: string, format?: RecordingFormat) {
  if (!validId(id)) throw Error("Invalid recording id");
  let file = path.join(dir, `${id}.${format ?? "webm"}`);
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (format || error.code !== "ENOENT") throw error;
    file = path.join(dir, `${id}.mp4`);
    return fs.lstat(file);
  });
  if (!stat.isFile() || stat.isSymbolicLink())
    throw Error("Invalid recording");
  return { file, stat };
}
let clipCache: { dir: string; expires: number; clips: Clip[] } | null = null;
async function list(dir: string): Promise<Clip[]> {
  if (clipCache?.dir === dir && Date.now() < clipCache.expires) return clipCache.clips;
  const entries = await fs
      .readdir(dir)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [] as string[];
        throw error;
      }),
    clips: Clip[] = [];
  for (const name of entries.filter(
    (n) => n.endsWith(".json") && validId(n.slice(0, -5))
  )) {
    try {
      const id = name.slice(0, -5),
        info = path.join(dir, name),
        st = await fs.lstat(info);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 65536) continue;
      const c = JSON.parse(await fs.readFile(info, "utf8")) as Clip;
      const format = c.format ?? "webm";
      if (
        c.id !== id ||
        !isRecordingFormat(format) ||
        typeof c.game !== "string" ||
        typeof c.achievement !== "string" ||
        !Number.isFinite(Date.parse(c.createdAt)) ||
        !Number.isFinite(c.duration) ||
        c.duration <= 0 ||
        typeof c.audio !== "boolean"
      )
        continue;
      const { stat } = await safeClip(id, dir, format);
      clips.push({
        id,
        game: c.game,
        gameKey: typeof c.gameKey==="string"?c.gameKey:undefined,
        achievement: c.achievement,
        createdAt: c.createdAt,
        duration: c.duration,
        audio: c.audio,
        size: stat.size,
        format,
        before:
          typeof c.before === "number" && Number.isFinite(c.before)
            ? c.before
            : undefined,
        thumbnail: thumbnail(c.thumbnail) ? c.thumbnail : undefined,
      });
    } catch {
      /* incomplete recording */
    }
  }
  clips.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  clipCache = { dir, expires: Date.now() + 1500, clips };
  return clips;
}
async function persist(
  a: Active,
  result: Result,
  names: string[],
  manual = false
) {
  if (!result || !Number.isFinite(result.duration) || result.duration<1 || (!manual && result.duration>a.prefs.seconds+a.prefs.preSeconds+4)) throw Error("Recording incomplete or too short");
  const legacy=typeof result.data==="string"?Buffer.from(result.data,"base64"):null;
  const size=legacy?.length ?? result.exportSize;
  const format=result.format??"webm";
  if(typeof size!=="number" || !Number.isSafeInteger(size) || size<4 || !isRecordingFormat(format)) throw Error("Invalid recording file");
  const readChunk=async(offset:number,length:number):Promise<Buffer>=>{
    if(legacy)return legacy.subarray(offset,offset+length);
    const bytes=await a.win.webContents.executeJavaScript("globalThis.krystaReadExport("+offset+","+length+")",true);
    if(typeof bytes!=="string"||bytes.length>Math.ceil(length/3)*4)throw Error("Invalid recording export");
    const chunk=Buffer.from(bytes,"base64");
    if(chunk.length!==length)throw Error("Incomplete recording export");
    return chunk;
  };
  const prefix=await readChunk(0,Math.min(size,16));
  if(format==="webm"?prefix.subarray(0,4).toString("hex")!=="1a45dfa3":prefix.length<16||prefix.subarray(4,8).toString("ascii")!=="ftyp"||prefix.readUInt32BE(0)<16||prefix.readUInt32BE(0)>size)throw Error("Invalid recording file");
  const dir = folder(a.prefs);
  const id = randomUUID();
  const clip: Clip = {
    id,
    game: a.game.title.slice(0, 300),
    gameKey: a.key,
    achievement: names.join(" · ").slice(0, 500),
    createdAt: new Date(Date.now() - result.duration * 1000).toISOString(),
    duration: Math.round(result.duration * 10) / 10,
    before:
      Math.round(
        Math.max(0, Math.min(result.before, a.prefs.preSeconds)) * 10
      ) / 10,
    audio: result.audio === true,
    size,
    format,
    thumbnail: thumbnail(result.thumbnail) ? result.thumbnail : undefined,
  };
  try {
    await serializeStorage(async()=>{
      if(!await enoughSpace(a.prefs,size))throw Error("Brak miejsca na dysku / Insufficient disk space");
      const file=path.join(dir,id+"."+format),info=path.join(dir,id+".json");
      const handle=await fs.open(file,"wx");
      let infoCreated=false;
      try {
        for(let offset=0;offset<size;offset+=1024*1024){
          const chunk=await readChunk(offset,Math.min(1024*1024,size-offset));
          await handle.writeFile(chunk);
        }
        await handle.close();
        const meta=await fs.open(info,"wx",0o600);
        infoCreated=true;
        try{await meta.writeFile(JSON.stringify(clip));}finally{await meta.close();}
      }catch(error){
        await handle.close().catch(()=>{});
        await fs.rm(file,{force:true}).catch(()=>{});
        if(infoCreated)await fs.rm(info,{force:true}).catch(()=>{});
        throw error;
      }finally{spaceCache=null;clipCache=null;}
    });
  }finally{
    if(!legacy&&!a.win.isDestroyed())await a.win.webContents.executeJavaScript("globalThis.krystaReleaseExport()",true).catch(()=>{});
  }
}
async function writeClip(dir: string, clip: Clip, bytes: Uint8Array) {
  const file = path.join(dir, `${clip.id}.${clip.format}`),
    info = path.join(dir, clip.id + ".json");
  let wroteVideo = false,
    wroteInfo = false;
  try {
    const video = await fs.open(file, "wx");
    wroteVideo = true;
    try {
      await video.writeFile(bytes);
    } finally {
      await video.close();
    }
    const metadata = await fs.open(info, "wx", 0o600);
    wroteInfo = true;
    try {
      await metadata.writeFile(JSON.stringify(clip));
    } finally {
      await metadata.close();
    }
  } catch (e) {
    if (wroteVideo) await fs.rm(file, { force: true }).catch(() => {});
    if (wroteInfo) await fs.rm(info, { force: true }).catch(() => {});
    throw e;
  } finally {
    spaceCache = null;
    clipCache = null;
  }
}
export async function saveTrimmedRecording(
  id: unknown,
  start: unknown,
  end: unknown,
  data: unknown,
  duration: unknown,
  audio: unknown
) {
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    typeof duration !== "number" ||
    ![start, end, duration].every(Number.isFinite) ||
    start < 0 ||
    end - start < 1 ||
    duration < 1 ||
    Math.abs(duration - (end - start)) > 1.5 ||
    typeof audio !== "boolean"
  )
    throw Error("Invalid trim range");
  if (
    !(data instanceof Uint8Array) ||
    data.byteLength < 4 ||
    Buffer.from(data.subarray(0, 4)).toString("hex") !== "1a45dfa3"
  )
    throw Error("Invalid video data");
  const prefs = await settings(),
    dir = folder(prefs);
  await serializeStorage(async () => {
    await safeClip(id, dir);
    const original = (await list(dir)).find((c) => c.id === id);
    if (!original || end > original.duration + 0.1 || original.audio !== audio)
      throw Error("Original clip or audio unavailable");
    if (!(await enoughSpace(prefs, data.byteLength)))
      throw Error(
        "Brak miejsca na dysku / Insufficient disk space"
      );
    const clip: Clip = {
      id: randomUUID(),
      game: original.game,
      gameKey: original.gameKey,
      achievement: original.achievement + " · Trim",
      createdAt: new Date(
        Date.parse(original.createdAt) + start * 1000
      ).toISOString(),
      duration: Math.round(duration * 10) / 10,
      audio,
      size: data.byteLength,
      format: "webm",
      before:
        original.before === undefined
          ? undefined
          : Math.max(0, Math.min(duration, original.before - start)),
    };
    await writeClip(dir, clip, data);
  });
}

async function sameForeground(a: Active) {
  const f = await resolveForegroundWindow();
  return !!f && f.processId === a.pid && f.windowHandle === a.handle;
}
async function openCapture(
  prefs: Settings,
  expected: string | null,
  generation: number
): Promise<Active | null> {
  const match = await resolveForegroundGame("deeplink");
  if (
    match.status !== "resolved" ||
    !match.game ||
    !match.foreground?.windowHandle ||
    match.foreground.processId == null ||
    (expected && match.target.gameKey !== expected)
  )
    return null;
  const handle = match.foreground.windowHandle,
    pid = match.foreground.processId;
  if (
    pausedWindow === signature(handle, pid) ||
    generation !== epoch ||
    quitting
  )
    return null;
  if (!(await enoughSpace(prefs, 8 * 1024 ** 2, true))) {
    lastError =
      "Brak miejsca na dysku / Insufficient disk space";
    return null;
  }
  const sources = await desktopCapturer.getSources({
    types: ["window"],
    thumbnailSize: { width: 0, height: 0 },
    fetchWindowIcons: false,
  });
  const source = sources.find((s) => isWindowsWindowSource(s.id, handle));
  const foreground = await resolveForegroundWindow();
  if (
    !foreground ||
    foreground.processId !== pid ||
    foreground.windowHandle !== handle ||
    generation !== epoch ||
    quitting
  )
    return null;
  if (!source)
    throw Error(
      "Okno gry jest niedostępne dla nagrywania. Spróbuj trybu bez ramek. / The game window is unavailable for capture. Try borderless mode."
    );
  const captureSession = session.fromPartition("persist:krysta-recordings-worker");
  const win = new BrowserWindow({
    show: false,
    frame: false,
    hasShadow: false,
    thickFrame: false,
    focusable: false,
    skipTaskbar: true,
    webPreferences: {
      session: captureSession,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      autoplayPolicy: "no-user-gesture-required",
    },
  });
  const a: Active = {
    win,
    session: captureSession,
    game: match.game,
    key: match.target.gameKey,
    handle,
    pid,
    prefs,
    saving: false,
    manual: null,
    stopped: false,
  };
  current = a;
  const allowed = () =>
    current === a && !a.stopped && !win.isDestroyed() && generation === epoch;
  captureSession.setPermissionRequestHandler(
    (contents, permission, callback, details) => {
      // Electron 41 reports display capture as "media" with no camera/mic types.
      const legacyDisplayCapture =
        permission === "media" &&
        "mediaTypes" in details &&
        Array.isArray(details.mediaTypes) &&
        details.mediaTypes.length === 0;
      callback(
        allowed() &&
          contents === win.webContents &&
          details.isMainFrame &&
          (permission === "display-capture" || legacyDisplayCapture || (prefs.microphone && permission==="media" && "mediaTypes" in details && Array.isArray(details.mediaTypes) && details.mediaTypes.length===1 && details.mediaTypes[0]==="audio"))
      );
    }
  );
  captureSession.setPermissionCheckHandler(
    (contents, permission, _origin, details) =>
      allowed() &&
      contents === win.webContents &&
      (String(permission) === "display-capture" || (String(permission) === "media" && (details?.mediaType === undefined || String(details?.mediaType) === "unknown" || (prefs.microphone && details?.mediaType === "audio"))))
  );
  captureSession.setDisplayMediaRequestHandler((request, callback) => {
    if (
      !allowed() ||
      request.frame !== win.webContents.mainFrame ||
      !request.videoRequested
    ) {
      callback({});
      return;
    }
    void sameForeground(a)
      .then((ok) => {
        if (!ok || !allowed()) callback({});
        else
          callback(
            prefs.audio && request.audioRequested
              ? { video: source, audio: "loopback" }
              : { video: source }
          );
      })
      .catch(() => callback({}));
  });
  win.webContents.on("console-message", (_event, _level, message) => {
    if (typeof message === "string" && message.startsWith("[Krysta recording]")) logger.info(message);
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.once("render-process-gone", () => {
    if (current === a) {
      lastError = "Recording worker exited";
      dispose(a);
    }
  });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await win.loadFile(capturePage);
    if (!allowed() || !(await sameForeground(a))) {
      dispose(a);
      return null;
    }
    await Promise.race([
      prepareHardwareEncoder(win).then((preferNvidia) =>
        win.webContents.executeJavaScript(
          "globalThis.krystaStart(" +
            JSON.stringify({ ...prefs, chunkedExport:true, preferNvidia }) +
            ")",
          true
        )
      ),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(
          () => reject(Error("Capture startup timed out")),
          30000
        );
      }),
    ]);
    if (!allowed() || !(await sameForeground(a))) {
      dispose(a);
      return null;
    }
    lastError = "";
    return a;
  } catch (e) {
    if (current === a) dispose(a);
    throw e;
  } finally {
    if (deadline) clearTimeout(deadline);
  }
}
async function ensure(expected: string | null = null): Promise<Active | null> {
  if (
    current &&
    !current.stopped &&
    !opening &&
    (!expected || current.key === expected)
  )
    return current;
  if (opening) return opening;
  if (current) return null;
  const s = await settings();
  if (!s.enabled || quitting || process.platform !== "win32") return null;
  if (opening) return opening;
  if (current) return null;
  const generation = epoch;
  // Maximum Game Boost never starts continuous pre-roll. Explicit recording
  // and achievement clips still work, from the moment capture is requested.
  const capturePrefs = isGameBoostBackgroundSyncPaused() ? { ...s, preSeconds: 0 } : s;
  opening = openCapture(capturePrefs, expected, generation)
    .catch((error) => {
      if (generation === epoch) {
        lastError = String(error).slice(0, 500);
        retryAt = Date.now() + 5000;
      }
      return null;
    })
    .finally(() => {
      opening = null;
    });
  return opening;
}
// A manual session uses the same recorder as achievement clips but has no
// preset duration. The second hotkey ends and persists the active session.
let manualTransition: Promise<void> | null = null;
async function startManualRecording(source: "keyboard" | "controller") {
  lastError = "";
  let a: Active | null = null;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const prefs = await settings();
    if (!prefs.enabled)
      throw Error(
        "Włącz nagrywanie w ustawieniach / Enable recording in settings"
      );
    if (triggering || current?.saving)
      throw Error(
        "Zaczekaj na zapis bieżącego klipu / Wait for the current clip"
      );

    // An explicit hotkey press can restart capture after stopping the replay buffer.
    pausedWindow = "";
    a = await ensure();
    if (!a || a.stopped || !(await sameForeground(a))) {
      if (source === "controller" && !lastError) return;
      throw Error(
        lastError ||
          "Nie rozpoznano aktywnego okna gry / Active game window not found"
      );
    }
    if (!(await enoughSpace(a.prefs, 8 * 1024 ** 2, true)))
      throw Error("Brak miejsca na dysku / Insufficient disk space");

    if (a.prefs.hardwareOnly) void showRecordingNotice("starting", "Enkoder sprzętowy", "", a.handle);
    await Promise.race([
      a.win.webContents.executeJavaScript("globalThis.krystaManualStart()", true),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(Error("Przekroczono czas uruchamiania nagrywania / Recording startup timed out")), 20000);
      }),
    ]);
    if (a.stopped || current !== a)
      throw Error(
        "Aktywne okno gry zmieniło się / The active game window changed"
      );
    a.manual = "recording";
    a.saving = true;
    const keyboardHint = a.prefs.hotkey.replace("Control", "Ctrl");
    void showRecordingNotice(
      "started",
      source === "controller"
        ? recordingControllerLabel(a.prefs.controllerCombo)
        : keyboardHint,
      "",
      a.handle
    );
  } catch (error) {
    lastError = (error instanceof Error ? error.message : String(error)).slice(
      0,
      500
    );
    if (a && current === a) end(a);
    logger.warn("[Krysta recording] Manual start failed", lastError);
    void showRecordingNotice("failed", lastError, "", a?.handle);
  } finally {
    if (deadline) clearTimeout(deadline);
  }
}
async function finishManualRecording(a: Active) {
  if (a.manual !== "recording" || a.stopped) return;
  a.manual = "finishing";
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      a.win.webContents.executeJavaScript(
        "globalThis.krystaManualFinish()",
        true
      ) as Promise<Result>,
      new Promise<never>((_, reject) => {
        deadline = setTimeout(
          () => reject(Error("Manual recording finalization timed out")),
          20000
        );
      }),
    ]);
    await persist(a, result, ["Manual recording"], true);
    lastError = "";
    void showRecordingNotice("saved", "", "", a.handle);
  } catch (e) {
    lastError = String(e).slice(0, 500);
    void showRecordingNotice("failed", lastError);
  } finally {
    if (deadline) clearTimeout(deadline);
    a.saving = false;
    if (current === a) dispose(a);
  }
}
function toggleManualRecording(source: "keyboard" | "controller" = "keyboard") {
  // Serialize rapid double-presses so they cannot start two parallel captures.
  if (manualTransition) return manualTransition;
  manualTransition = (async () => {
    if (current?.manual === "recording") await finishManualRecording(current);
    else if (!current?.manual) await startManualRecording(source);
  })().finally(() => {
    manualTransition = null;
  });
  return manualTransition;
}
async function saveInstantReplay(){
  const a=current;
  if(!a||a.stopped||a.saving||a.manual||!a.prefs.preSeconds||!await sameForeground(a))return;
  if(a!==current||a.saving||a.stopped)return;
  a.saving=true;
  try{
    const result=await a.win.webContents.executeJavaScript("globalThis.krystaReplay()",true) as Result;
    await persist(a,result,["Instant replay"],true);
    lastError="";void showRecordingNotice("saved");
  }catch(error){lastError=String(error).slice(0,500);void showRecordingNotice("failed", lastError);}
  finally{a.saving=false;if(a.stopped&&current===a)dispose(a);}
}
let triggering = false;
let pendingNames: string[] | null = null;
let pendingKey: string | null = null;
async function trigger(expected: string | null, names: string[]) {
  if (quitting || process.platform !== "win32" || !app.isReady()) return;
  if (triggering) {
    if (expected && expected === pendingKey && pendingNames)
      for (const name of names)
        if (!pendingNames.includes(name) && pendingNames.length < 20)
          pendingNames.push(name);
    return;
  }
  triggering = true;
  pendingNames = [...names];
  pendingKey = expected;
  let a: Active | null = null,
    deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const s = await settings();
    if (!s.enabled) return;
    a = await ensure(expected);
    if (
      !a ||
      a.stopped ||
      a.saving ||
      (expected && a.key !== expected) ||
      !(await sameForeground(a))
    )
      return;
    if (!(await enoughSpace(a.prefs, 8 * 1024 ** 2, true)))
      throw Error("Insufficient disk space");
    if (a.stopped || a.manual || !(await sameForeground(a))) return;
    a.saving = true;
    pendingKey = a.key;
    const result = await Promise.race([
      a.win.webContents.executeJavaScript(
        "globalThis.krystaSave()",
        true
      ) as Promise<Result>,
      new Promise<never>((_, reject) => {
        deadline = setTimeout(
          () => reject(Error("Recording timed out")),
          (a!.prefs.seconds + 20) * 1000
        );
      }),
    ]);
    await persist(a, result, pendingNames ?? names);
    lastError = "";
  } catch (e) {
    lastError = String(e).slice(0, 500);
    void showRecordingNotice("failed", lastError);
    if (a && current === a) end(a);
  } finally {
    if (deadline) clearTimeout(deadline);
    if (a) {
      a.saving = false;
      if (a.stopped || a.prefs.preSeconds === 0) {
        if (current === a) dispose(a);
      }
    }
    triggering = false;
    pendingNames = null;
    pendingKey = null;
  }
}
export async function isAchievementRecordingEnabled() {
  return process.platform === "win32" && (await settings()).enabled;
}
export async function recordAchievementClip(
  game: Game,
  achievementNames: string[]
) {
  if (achievementNames.length)
    await trigger(levelKeys.game(game.shop, game.objectId), achievementNames);
}
async function reconcile() {
  if (checking || quitting || process.platform !== "win32") return;
  checking = true;
  try {
    const s = await settings();
    if (!s.enabled || !hasTrackedGamesRunning()) {
      if (current) end(current);
      if (!hasTrackedGamesRunning()) pausedWindow = "";
      return;
    }
    const boosted = isGameBoostBackgroundSyncPaused();
    if (boosted && current && !current.saving && !current.manual && !triggering && !manualTransition) {
      cancel();
      return;
    }
    if ((boosted || s.preSeconds === 0) && !current && !opening && !pausedWindow) return;

    const f = await resolveForegroundWindow(),
      sig =
        f?.windowHandle && f.processId != null
          ? signature(f.windowHandle, f.processId)
          : "";
    if (pausedWindow && sig !== pausedWindow) pausedWindow = "";
    if (current && (!sig || signature(current.handle, current.pid) !== sig)) {
      end(current);
      return;
    }
    if (
      !current &&
      !opening &&
      sig &&
      sig !== pausedWindow &&
      !boosted && s.preSeconds > 0 &&
      Date.now() >= retryAt
    ) {
      const a = await ensure();
      if (!a) retryAt = Math.max(retryAt, Date.now() + 2000);
    }
  } catch (e) {
    if (current) end(current);
    lastError = String(e).slice(0, 500);
  } finally {
    checking = false;
  }
}
export async function recordingState() {
  const s = await settings(),
    dir = folder(s),
    clips = await list(dir);
  return {
    supported: process.platform === "win32",
    settings: s,
    folder: dir,
    recording: !!current?.saving,
    manualRecording: !!current?.manual,
    buffering:
      !!current && !current.stopped && !current.saving && current.prefs.preSeconds > 0 && !isGameBoostBackgroundSyncPaused(),
    shortcutError,
    replayShortcutError,
    lastError,
    usedBytes: clips.reduce((n, c) => n + c.size, 0),
    clips,
  };
}
export async function openRecording(id: unknown) {
  const { file } = await safeClip(id, folder(await settings()));
  const error = await shell.openPath(file);
  if (error) throw Error(error);
}
export async function recordingFilePath(id:unknown) { return (await safeClip(id,folder(await settings()))).file; }
export async function readRecording(id: unknown) {
  const { file } = await safeClip(id, folder(await settings()));
  return new Uint8Array(await fs.readFile(file));
}
export async function deleteRecording(id: unknown) {
  const dir = folder(await settings()),
    { file } = await safeClip(id, dir);
  await serializeStorage(async () => {
    await fs.unlink(file);
    await fs.rm(path.join(dir, String(id) + ".json"), { force: true });
    spaceCache = null;
    clipCache = null;
  });
}
export async function openRecordingsFolder() {
  const dir = folder(await settings());
  await fs.mkdir(dir, { recursive: true });
  const error = await shell.openPath(dir);
  if (error) throw Error(error);
}
export { stopRecording, toggleManualRecording };

function syncRecordingController(combo: Settings["controllerCombo"]) {
  if (isSameScreenshotGamepadCombo(combo, controllerCombo)) return;
  if (controllerTimer) clearInterval(controllerTimer);
  controllerTimer = undefined;
  controllerCombo = combo;
  setControllerShortcutBinding("recording", combo);
  if (!combo.length) return;

  let wasPressed: boolean | null = null;
  controllerTimer = setInterval(() => {
    const pressed = NativeAddon.getWindowsGamepadComboPressed(combo);
    const justPressed = wasPressed === false && pressed === true;
    wasPressed = pressed;
    if (justPressed) {
      dispatchControllerShortcut("recording", () => {
        void toggleManualRecording("controller");
        return true;
      });
    }
  }, 24);
  controllerTimer.unref();
}

function syncRecordingMonitor() {
  if (process.platform !== "win32" || !app.isReady() || quitting) return;
  const running = hasTrackedGamesRunning();
  const active = preferences?.enabled && running ? preferences : null;
  syncRecordingController(active?.controllerCombo ?? []);
  if (active) {
    if (!timer) {
      timer = setInterval(() => void reconcile(), 500);
      timer.unref?.();
    }
    void reconcile();
    return;
  }

  if (timer) clearInterval(timer);
  timer = undefined;
  if (!running) {
    pausedWindow = "";
    if (current || opening) cancel();
  }
}

const unsubscribeBoost = onGameBoostBackgroundSyncChange(syncRecordingMonitor);
const unsubscribe =
  process.platform === "win32"
    ? onTrackedGamesRunningChange(syncRecordingMonitor)
    : undefined;
void app
  .whenReady()
  .then(async () => {
    if (process.platform !== "win32" || quitting) return;
    applyHotkey(await settings());
    syncRecordingMonitor();
  })
  .catch(() => {});
app.on("before-quit", () => {
  quitting = true;
  unsubscribe?.();
  unsubscribeBoost();
  syncRecordingController([]);
  epoch++;
  if (timer) clearInterval(timer);
  if (registered) globalShortcut.unregister(registered);
  if (replayRegistered) globalShortcut.unregister("Alt+F10");
  if (current) dispose(current);
});
