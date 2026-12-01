import { useEffect, useState } from "react";

// The gallery owns video decoding, HLS streams and seek-preview workers.
// Unmount them while any tracked game is running or this window is hidden.
// Returning to the launcher must not implicitly start playback.
export function useGalleryPlaybackSuspended() {
  const [hidden, setHidden] = useState(() => document.hidden || !document.hasFocus());
  const [running, setRunning] = useState(true);
  useEffect(() => {
    let active = true;
    let revision = 0;
    const visibility = () => setHidden(document.hidden || !document.hasFocus());
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("blur", visibility);
    window.addEventListener("focus", visibility);
    visibility();
    const update = (games: readonly unknown[]) => {
      revision++;
      if (active) setRunning(games.length > 0);
    };
    const unsubscribe = window.electron.onGamesRunning(update);
    const initialRevision = revision;
    void window.electron.getGamesRunning().then(games => {
      if (active && revision === initialRevision) update(games);
    }).catch(() => { /* Keep suspended until game state is known. */ });
    return () => {
      active = false;
      unsubscribe();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("blur", visibility);
      window.removeEventListener("focus", visibility);
    };
  }, []);
  return hidden || running;
}
