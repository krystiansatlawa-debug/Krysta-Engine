"use strict";
// One request per utility process. Native caches and allocator arenas are
// released with the process, rather than retained in the launcher.
const os = require("node:os");
const { parentPort } = process;
// Background discovery should yield CPU to the desktop and games.
try { os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* OS policy may prohibit priority changes. */ }
const addonPath = process.argv[2];
const LIMIT = 5000;
parentPort.once("message", async ({ data }) => {
  const started = Date.now();
  let reply;
  try {
    const addon = require(addonPath);
    if (!addon.getSaveRulesForGame || !addon.resolveSaveRules || !addon.scanResolvedSaveRules)
      throw new Error("Native save scanner unavailable");
    // Cache only small game-specific rules in the main process. Re-resolve
    // and enumerate actual files on every request, including new save slots.
    const rules = data.cachedRules ?? (await addon.getSaveRulesForGame(data.input)).rules.filter(rule => rule.tags.includes("save"));
    const resolved = addon.resolveSaveRules({
      ...data.context,
      rules: rules.filter(rule => rule.tags.includes("save")),
    });
    const files = new Set();
    // Rules are independent in scan_rules; process one at a time so results
    // from a whole manifest never accumulate together in native memory.
    for (const rule of resolved) {
      const scanned = await addon.scanResolvedSaveRules([rule]);
      for (const result of scanned) {
        if (result.coverage.some(item => item.warningCodes.includes("cloud_save_scan_limit_exceeded")))
          throw new Error("cloud_save_scan_limit_exceeded");
        for (const group of result.scannedPaths) {
          for (const file of group.files) {
            files.add(file.absolutePath);
            if (files.size > LIMIT) throw new Error("cloud_save_scan_limit_exceeded");
          }
        }
      }
    }
    reply = { ok: true, files: [...files], rules: data.cachedRules ? undefined : rules };
  } catch (error) {
    reply = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  parentPort.postMessage({
    ...reply,
    elapsedMs: Date.now() - started,
    rssMiB: Math.round(process.memoryUsage.rss() / 1048576),
    peakRssKiB: process.resourceUsage().maxRSS,
  });
});
