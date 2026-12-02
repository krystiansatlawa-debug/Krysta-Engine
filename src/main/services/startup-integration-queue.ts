import { app } from "electron";
import { hasTrackedGamesRunning, onTrackedGamesRunningChange } from "./game-running-state";
import { logger } from "./logger";

type Platform = "steam" | "epic" | "ubisoft" | "rockstar";
type Job = (signal: AbortSignal) => Promise<void>;
const order: Platform[] = ["steam", "epic", "ubisoft", "rockstar"];
const pending = new Map<Platform, Job>();
let active: { name: Platform; controller: AbortController } | undefined;
let ready = false;
let stopped = false;

// Only startup/account-link requests use this queue. Manual sync, cloud saves,
// and per-game achievement monitoring remain independent.
export function enqueueStartupIntegration(name: Platform, job: Job) {
  if (stopped || active?.name === name || pending.has(name)) return;
  pending.set(name, job);
  kick();
}

function kick() {
  if (!ready || stopped || active || hasTrackedGamesRunning()) return;
  const name = order.find(platform => pending.has(platform));
  if (!name) return;
  const job = pending.get(name)!;
  pending.delete(name);
  const controller = new AbortController();
  const task = { name, controller };
  active = task;
  void (async () => {
    try {
      await job(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted)
        logger.warn("Startup integration sync failed", name, error instanceof Error ? error.message : "unknown");
    } finally {
      if (!stopped && controller.signal.aborted && !pending.has(name))
        pending.set(name, job);
      if (active === task) active = undefined;
      // Yield before starting another platform; never run two startup jobs together.
      setImmediate(kick);
    }
  })();
}

export function enableStartupIntegrationQueue() {
  if (ready || stopped) return;
  ready = true;
  const unsubscribe = onTrackedGamesRunningChange(() => {
    if (hasTrackedGamesRunning()) active?.controller.abort();
    else kick();
  });
  app.once("before-quit", () => {
    stopped = true;
    pending.clear();
    active?.controller.abort();
    unsubscribe();
  });
  kick();
}
