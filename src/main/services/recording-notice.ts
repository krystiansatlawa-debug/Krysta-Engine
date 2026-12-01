import { app, BrowserWindow, screen } from "electron";
import toastHtml from "@resources/krysta-recording-toast.html?asset";

export type RecordingNotice = "started" | "saved" | "failed" | "screenshot-saved" | "screenshot-failed";
let overlay: BrowserWindow | null = null;
let dismiss: ReturnType<typeof setTimeout> | null = null;

/** Temporary, click-through Windows toast. It never activates or focuses. */
export async function showRecordingNotice(
  state: RecordingNotice,
  shortcut = "",
  title = ""
) {
  if (process.platform !== "win32" || !app.isReady()) return false;
  if (dismiss) clearTimeout(dismiss);
  dismiss = null;
  if (overlay && !overlay.isDestroyed()) overlay.destroy();
  overlay = null;
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const width = 354;
  const height = 92;
  const win = new BrowserWindow({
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
    },
  });
  overlay = win;
  try {
    win.removeMenu();
    win.setMenuBarVisibility(false);
    win.setIgnoreMouseEvents(true);
    win.setAlwaysOnTop(true, "screen-saver", 1);
    await win.loadFile(toastHtml, { query: { state, shortcut, title } });
    if (win.isDestroyed() || overlay !== win) return false;
    win.showInactive();
    dismiss = setTimeout(() => {
      if (!win.isDestroyed()) win.destroy();
      if (overlay === win) overlay = null;
      dismiss = null;
    }, 3000);
    dismiss.unref?.();
    return true;
  } catch {
    if (!win.isDestroyed()) win.destroy();
    if (overlay === win) overlay = null;
    return false;
  }
}

app.on("before-quit", () => {
  if (dismiss) clearTimeout(dismiss);
  if (overlay && !overlay.isDestroyed()) overlay.destroy();
  overlay = null;
});
