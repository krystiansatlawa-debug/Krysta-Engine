// Reuse the original preload's entire API surface, callbacks and argument order.
// Fail the build rather than silently dropping a changed dependency.
export function adaptPreload(code) {
  const replacements = [
    ['import { contextBridge, ipcRenderer } from "electron";', 'import { contextBridge, ipcRenderer, process } from "@renderer/tauri/transport";'],
    ['import { randomUUID } from "node:crypto";', 'const randomUUID = () => globalThis.crypto.randomUUID();'],
  ];
  for (const [from, to] of replacements) {
    if (code.split(from).length !== 2) throw new Error("Unsupported preload change: " + from);
    code = code.replace(from, to);
  }
  return code;
}
