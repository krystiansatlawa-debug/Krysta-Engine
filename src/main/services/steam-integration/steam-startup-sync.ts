import type { SteamIntegrationStatus } from "@types";

import { HydraApi } from "../hydra-api";
import { enqueueStartupIntegration } from "../startup-integration-queue";
let startupSignal: AbortSignal | undefined;
import { steamSyncLogger } from "../logger";
import { createSteamStartupSync } from "./steam-startup-sync-core";
import { steamSyncOrchestrator } from "./steam-sync-orchestrator";

const INTEGRATION_ENDPOINT = "/profile/integrations/steam";

const startupSync = createSteamStartupSync({
  isLoggedIn: () => HydraApi.isLoggedIn(),
  getStatus: () => HydraApi.get<SteamIntegrationStatus>(INTEGRATION_ENDPOINT),
  startSync: async (origin) => {
    const signal = startupSignal;
    signal?.throwIfAborted();
    if (steamSyncOrchestrator.getState().status !== "idle") {
      await steamSyncOrchestrator.waitForCurrentRun();
      return;
    }
    const cancel = () => { void steamSyncOrchestrator.cancel().catch(() => {}); };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      await steamSyncOrchestrator.start(origin);
      if (signal?.aborted) await steamSyncOrchestrator.cancel();
      await steamSyncOrchestrator.waitForCurrentRun();
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  },
  logError: (message, error) => steamSyncLogger.error(message, error),
});

export const startSteamSyncOnStartup = async () => {
  enqueueStartupIntegration("steam", async signal => {
    startupSignal = signal;
    try {
      await startupSync.run();
    } finally {
      startupSignal = undefined;
      if (signal.aborted) startupSync.reset();
    }
  });
};
export const resetSteamStartupSync = () => {
  startupSync.reset();
  steamSyncOrchestrator.clearReconnectRequired();
};
