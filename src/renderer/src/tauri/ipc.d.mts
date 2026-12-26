export type Listener = (...args: any[]) => void;
export type TauriBridge = {
  core: { invoke(command: string, args: Record<string, unknown>): Promise<any> };
  event: { listen(channel: string, callback: (event: {payload: any[]}) => void): Promise<() => void> };
};
export function createIpc(api: TauriBridge, reportError?: (error: unknown) => void): {
  invoke(channel: string, ...args: unknown[]): Promise<any>;
  on(channel: string, listener: Listener): void;
  off(channel: string, listener: Listener): void;
  removeListener(channel: string, listener: Listener): void;
};
