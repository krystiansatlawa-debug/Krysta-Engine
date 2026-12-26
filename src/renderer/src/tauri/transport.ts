import { createIpc } from "./ipc.mjs";
const api = (window as unknown as { __TAURI__: Parameters<typeof createIpc>[0] }).__TAURI__;
if (!api?.core || !api?.event) throw new Error("Krysta requires the Tauri runtime");
export const ipcRenderer = createIpc(api);
export const contextBridge = {
  exposeInMainWorld(name: string, value: unknown) {
    if (name !== "electron") throw new Error("Unexpected bridge namespace");
    Object.defineProperty(globalThis, name, { value, writable: false, configurable: false });
  },
};
// Only the historic preload reads these values; this is not a Node process shim.
const ua = navigator.userAgent;
export const process = {
  platform: /Windows/i.test(ua) ? "win32" : /Macintosh/i.test(ua) ? "darwin" : "linux",
  env: { PORTABLE_EXECUTABLE_FILE: undefined, XDG_SESSION_TYPE: undefined, WAYLAND_DISPLAY: undefined } as Record<string, string | undefined>,
  argv: [] as string[],
};
