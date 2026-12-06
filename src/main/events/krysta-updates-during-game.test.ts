import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import ts from "typescript";

const tag = "v1.0.3";
const name = "krysta-launcher-1.0.3-setup.exe";
const url =
  "https://github.com/krystiansatlawa-debug/Krysta-Engine/releases/download/" +
  tag +
  "/" +
  name;
const bytes = "sample installer bytes";
const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");

async function fixture(t: TestContext, blockFirstDownload = false, blockCleanup = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "krysta-update-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let running = false;
  const listeners = new Set<() => void>();
  const requests: AbortSignal[] = [];
  const installs: string[] = [];
  let quitRequested = false;
  let cleanupStarted = false;
  let releaseCleanup: () => void = () => {};
  const cleanupGate = new Promise<void>(resolve => { releaseCleanup = resolve; });
  t.after(() => releaseCleanup());
  const exports: { installKrystaUpdateOnQuit?: () => Promise<void> } = {};
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const dependencies: Record<string, unknown> = {
    "node:fs/promises": {
      ...fs,
      rm: async (...args: Parameters<typeof fs.rm>) => {
        if (blockCleanup && String(args[0]).endsWith(".part")) {
          cleanupStarted = true;
          await cleanupGate;
        }
        return fs.rm(...args);
      },
    },
    "@main/services/logger": { logger: { info: () => {} } },
    "node:child_process": { spawn: (file: string) => {
      installs.push(file);
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() => child.emit("spawn"));
      return child;
    } },
    "@main/services/krysta-settings-recovery": {
      readKrystaSettings: async () => ({
        automatic: true,
        notifications: false,
      }),
    },
    "@main/services/game-running-state": {
      hasTrackedGamesRunning: () => running,
      onTrackedGamesRunningChange: (fn: () => void) => listeners.add(fn),
    },
    electron: {
      app: {
        isPackaged: true,
        getPath: () => root,
        getVersion: () => "1.0.2",
        whenReady: async () => {},
        once: () => {},
        quit: () => { quitRequested = true; },
      },
      ipcMain: {
        handle: (event: string, fn: (...args: unknown[]) => unknown) =>
          handlers.set(event, fn),
      },
    },
  };
  const fetchMock = async (input: string | URL, options: RequestInit) => {
    const address = String(input);
    if (address.startsWith("https://api.github.com/"))
      return Response.json([
        {
          name: "Krysta Engine 1.0.3 - Release",
          tag_name: tag,
          assets: [
            { name, digest, size: bytes.length, browser_download_url: url },
          ],
        },
      ]);
    assert.equal(address, url);
    const signal = options.signal!;
    requests.push(signal);
    if (blockFirstDownload && requests.length === 1) {
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    }
    return new Response(bytes);
  };
  const source = await fs.readFile(
    new URL("./krysta-updates.ts", import.meta.url),
    "utf8"
  );
  const { outputText } = ts.transpileModule(
    source.replaceAll("import.meta.env", "({})"),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }
  );
  const requireModule = createRequire(import.meta.url);
  new Function(
    "exports",
    "require",
    "fetch",
    "process",
    "setTimeout",
    "setInterval",
    outputText
  )(
    exports,
    (key: string) => dependencies[key] ?? requireModule(key),
    fetchMock,
    { platform: "win32", arch: "x64", env: {} },
    () => {},
    () => {}
  );
  await Promise.resolve();
  const call = (key: string) => handlers.get("krysta:updates-" + key)!();
  return {
    requests,
    installs,
    cleanupStarted: () => cleanupStarted,
    releaseCleanup,
    quitRequested: () => quitRequested,
    installOnQuit: () => exports.installKrystaUpdateOnQuit!(),
    install: () => call("install"),
    cache: path.join(root, "krysta-update-cache"),
    check: () => call("check"),
    status: () => (call("status") as { phase: string }).phase,
    gameRunning(value: boolean) {
      running = value;
      for (const fn of listeners) fn();
    },
  };
}

async function until(condition: () => boolean) {
  for (let i = 0; i < 150; i++) {
    if (condition()) return;
    await sleep(10);
  }
  assert.ok(condition(), "Update did not reach the expected state");
}

test("defers a Krysta installer download until the running game closes", async (t) => {
  const f = await fixture(t);
  f.gameRunning(true);
  await f.check();
  assert.equal(f.status(), "paused");
  assert.equal(f.requests.length, 0);

  f.gameRunning(false);
  await until(() => f.status() === "ready");
  assert.equal(f.requests.length, 1);
  assert.equal(await fs.readFile(path.join(f.cache, name), "utf8"), bytes);
});

test("aborts the pending installer on game start and retries after exit", async (t) => {
  const f = await fixture(t, true);
  await f.check();
  await until(() => f.requests.length === 1);
  f.gameRunning(true);
  await until(() => f.status() === "paused");
  assert.equal(f.requests[0].aborted, true);
  assert.deepEqual(await fs.readdir(f.cache), []);

  f.gameRunning(false);
  await until(() => f.status() === "ready");
  assert.equal(f.requests.length, 2);
  assert.deepEqual(await fs.readdir(f.cache), [name]);
});

test("installs a verified update only once on normal quit and never while a game runs", async (t) => {
  const f = await fixture(t);
  await f.check();
  await until(() => f.status() === "ready");
  f.gameRunning(true);
  await f.installOnQuit();
  assert.equal(f.installs.length, 0);
  f.gameRunning(false);
  await f.install();
  assert.equal(f.quitRequested(), true);
  assert.equal(f.installs.length, 0);
  await f.installOnQuit();
  await f.installOnQuit();
  assert.deepEqual(f.installs, [path.join(f.cache, name)]);
});

test("ready state is published only after installer cleanup has completed", async (t) => {
  const f = await fixture(t, false, true);
  await f.check();
  await until(f.cleanupStarted);
  assert.equal(f.status(), "downloading");
  await assert.rejects(async () => f.install(), /No verified update ready/);
  f.releaseCleanup();
  await until(() => f.status() === "ready");
  await f.install();
  assert.equal(f.quitRequested(), true);
  await Promise.all([f.installOnQuit(), f.installOnQuit()]);
  assert.deepEqual(f.installs, [path.join(f.cache, name)]);
});


test("removes installed and older installers, never newer files or unrelated data", async (t) => {
  const f = await fixture(t);
  await fs.mkdir(f.cache, {recursive:true});
  const installed = "krysta-launcher-1.0.2-setup.exe";
  const older = "krysta-launcher-1.0.1-setup.exe";
  const future = "krysta-launcher-1.0.4-setup.exe";
  const unrelated = "other.exe";
  for (const file of [installed, older, future, unrelated]) await fs.writeFile(path.join(f.cache,file), "test");
  f.gameRunning(true);
  await f.check();
  assert.deepEqual((await fs.readdir(f.cache)).sort(), [installed,older,future,unrelated].sort());
  f.gameRunning(false);
  await until(() => f.status() === "ready");
  await f.check();
  assert.deepEqual((await fs.readdir(f.cache)).sort(), [name,future,unrelated].sort());
});
