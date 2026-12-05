import { SteamSessionRequiredError } from "./steam-store-session-config.js";

// Compatibility for the legacy recovery helper only. Keep the upstream Hydra
// session parser and active Steam integration unchanged.
export class SteamSessionUnavailableError extends Error {
  constructor() {
    super("steam-session-unavailable");
    this.name = "SteamSessionUnavailableError";
  }
}

// Require two explicit logout observations before asking for credentials.
// A missing token, transport failure, or redirect in progress is not proof of logout.
export async function recoverSteamSession<T>(
  read: () => Promise<T>,
  wait: () => Promise<unknown>,
  signal?: AbortSignal
): Promise<T> {
  let confirmed = 0;
  let last: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && (error.name === "AbortError" || error.name === "SteamSyncAbortedError")) throw error;
      if (error instanceof SteamSessionRequiredError) confirmed++;
      last = error;
      if (attempt === 0) await wait();
    }
  }
  if (confirmed === 2) throw new SteamSessionRequiredError();
  if (last instanceof SteamSessionRequiredError) throw new SteamSessionUnavailableError();
  throw last;
}
