// Capture the original console functions before main.tsx replaces console.log.
const sink = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
  debug: console.debug.bind(console),
  verbose: console.debug.bind(console),
  silly: console.debug.bind(console),
};
export default { ...sink, scope: (_name: string) => sink };
