import { app, BrowserWindow, Notification, screen } from "electron";
import { NativeAddon } from "./native-addon";
import { logger } from "./logger";
import toastHtml from "@resources/krysta-recording-toast.html?asset";

export type RecordingNotice = "starting" | "started" | "saved" | "failed" | "screenshot-saved" | "screenshot-failed";
let overlay: BrowserWindow | null = null;
let dismiss: ReturnType<typeof setTimeout> | null = null;

function gameDisplay(windowHandle?: string) {
  const handle = windowHandle ?? NativeAddon.getWindowsForegroundWindow()?.windowHandle;
  const frame = handle ? NativeAddon.getWindowsWindowBounds(handle)?.frame : null;
  if (frame && frame.right > frame.left && frame.bottom > frame.top) {
    return screen.getDisplayMatching(screen.screenToDipRect(null, {
      x: frame.left, y: frame.top,
      width: frame.right - frame.left, height: frame.bottom - frame.top,
    }));
  }
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
}

const noticeTitles: Record<RecordingNotice, string> = {
  starting: "Uruchamianie nagrywania",
  started: "Nagrywanie rozpoczęte",
  saved: "Nagranie zapisane",
  failed: "Nie udało się nagrać",
  "screenshot-saved": "Zrzut ekranu zapisany",
  "screenshot-failed": "Nie udało się zrobić zrzutu",
};

/** Temporary, click-through Windows toast. It never activates or focuses. */
export async function showRecordingNotice(
  state: RecordingNotice,
  shortcut = "",
  title = "",
  windowHandle?: string
) {
  if (process.platform !== "win32" || !app.isReady()) return false;
  if (dismiss) clearTimeout(dismiss);
  dismiss = null;
  if (overlay && !overlay.isDestroyed()) overlay.destroy();
  overlay = null;
  let win: BrowserWindow | null = null;
  try {
    const display = gameDisplay(windowHandle);
    const width = 354;
    const height = 92;
    win = new BrowserWindow({
      x: display.workArea.x + display.workArea.width - width - 18,
      y: display.workArea.y + 18,
      width, height,
      useContentSize: true,
      autoHideMenuBar: true,
      frame: false,
      show: false,
      transparent: true,
      focusable: false,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      alwaysOnTop: true,
      hasShadow: false,
      thickFrame: false,
      backgroundColor: "#00000000",
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    overlay = win;
    const noticeWindow = win;
    win.removeMenu();
    win.setMenuBarVisibility(false);
    win.setIgnoreMouseEvents(true);
    win.setAlwaysOnTop(true, "screen-saver", 1);
    await win.loadFile(toastHtml, { query: { state, shortcut, title } });
    if (win.isDestroyed() || overlay !== win) return false;
    win.showInactive();
    // Reassert the z-order after showing; never call focus().
    win.setAlwaysOnTop(true, "screen-saver", 1);
    win.moveTop();
    if (!win.isVisible()) throw Error("Recording overlay did not become visible");
    dismiss = setTimeout(() => {
      if (!noticeWindow.isDestroyed()) noticeWindow.destroy();
      if (overlay === noticeWindow) overlay = null;
      dismiss = null;
    }, state === "starting" ? 6000 : state === "failed" ? 6000 : 3000);
    dismiss.unref?.();
    return true;
  } catch (error) {
    if (win && !win.isDestroyed()) win.destroy();
    if (overlay === win) overlay = null;
    logger.warn("Recording notification overlay failed", error);
    // ScreenshotFeedback already supplies the system-notification fallback.
    if (state.startsWith("screenshot-")) return false;
    try {
      if (!Notification.isSupported()) return false;
      new Notification({ title: title || noticeTitles[state], body: shortcut || "Krysta Engine" }).show();
      return true;
    } catch (fallbackError) {
      logger.warn("Recording notification fallback failed", fallbackError);
      return false;
    }
  }
}

app.on("before-quit", () => {
  if (dismiss) clearTimeout(dismiss);
  if (overlay && !overlay.isDestroyed()) overlay.destroy();
  overlay = null;
});
