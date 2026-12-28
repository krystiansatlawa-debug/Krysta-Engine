// Tauri listeners resolve asynchronously; preserve the synchronous unsubscribe
// contract of the original Electron preload, including unsubscribe-before-ready.
export function createIpc(api, reportError = console.error.bind(console)) {
  const registrations = new Map();
  function on(channel, listener) {
    const entry = { channel, listener, cancelled: false, stop: null };
    if (!registrations.has(channel)) registrations.set(channel, []);
    registrations.get(channel).push(entry);
    Promise.resolve(api.event.listen(channel, event => {
      if (!entry.cancelled) listener(null, ...event.payload);
    })).then(stop => {
      if (entry.cancelled) stop();
      else entry.stop = stop;
    }).catch(error => {
      removeEntry(entry);
      reportError(error);
    });
  }
  function removeEntry(entry) {
    if (entry.cancelled) return;
    entry.cancelled = true;
    const entries = registrations.get(entry.channel);
    const index = entries?.indexOf(entry) ?? -1;
    if (index >= 0) entries.splice(index, 1);
    if (!entries?.length) registrations.delete(entry.channel);
    entry.stop?.();
  }
  function removeListener(channel, listener) {
    const entries = registrations.get(channel) ?? [];
    const entry = [...entries].reverse().find(item => item.listener === listener);
    if (entry) removeEntry(entry);
  }
  return {
    invoke(channel, ...args) {
      // Undefined positional arguments must remain positional after JSON transport.
      return api.core.invoke("legacy_invoke", { channel, args: args.map(value => value === undefined ? null : value) }).catch(error => { throw error instanceof Error ? error : new Error(String(error)); });
    },
    on, removeListener, off: removeListener,
  };
}
