import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";
import { app, dialog, ipcMain, safeStorage, shell } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import {
  googleOAuthCallbackError,
  googleOAuthTokenError,
  validateGoogleDesktopClient,
} from "@main/services/krysta-google-oauth";
type Credentials = {
  google?: { clientId: string; clientSecret: string; refreshToken: string };
  googleClient?: { clientId: string; clientSecret: string };
  synology?: { url: string; username: string; password: string };
};
const file = () =>
  path.join(app.getPath("userData"), "krysta-cloud-accounts.bin");
async function read(): Promise<Credentials> {
  try {
    return JSON.parse(safeStorage.decryptString(await fs.readFile(file())));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw Error("Cannot decrypt cloud credentials");
  }
}
async function write(c: Credentials) {
  if (
    !safeStorage.isEncryptionAvailable() ||
    safeStorage.getSelectedStorageBackend?.() === "basic_text"
  )
    throw Error("Secure storage unavailable");
  await fs.writeFile(
    file() + ".tmp",
    safeStorage.encryptString(JSON.stringify(c)),
    { mode: 0o600 }
  );
  await fs.rename(file() + ".tmp", file());
}
let busy = false;
async function exclusive<T>(fn: () => Promise<T>) {
  if (busy) throw Error("Account operation already running");
  busy = true;
  try {
    return await fn();
  } finally {
    busy = false;
  }
}
type DesktopClient = { client_id: string; client_secret: string };
const desktopClient = validateGoogleDesktopClient;
function builtInClient() {
  return desktopClient(
    import.meta.env.MAIN_VITE_KRYSTA_GOOGLE_CLIENT_ID,
    import.meta.env.MAIN_VITE_KRYSTA_GOOGLE_CLIENT_SECRET
  );
}
function getSavedClient(c: Credentials): DesktopClient | null {
  const client = c.googleClient ?? c.google; // Accounts connected before this update already contain the working Desktop client.
  if (!client) return null;
  try {
    return desktopClient(client.clientId, client.clientSecret);
  } catch {
    return null;
  }
}
async function preferredClient(): Promise<DesktopClient | null> {
  const stored = getSavedClient(await read());
  if (stored) return stored; // Prefer a Desktop configuration that previously authenticated successfully.
  try {
    return builtInClient();
  } catch {
    return null;
  }
}
async function selectDesktopClient(): Promise<DesktopClient | null> {
  const result = await dialog.showOpenDialog({
    title: "Google OAuth Desktop JSON",
    properties: ["openFile"],
    filters: [{ name: "OAuth client JSON", extensions: ["json"] }],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const selected = result.filePaths[0],
    st = await fs.lstat(selected);
  if (!st.isFile() || st.isSymbolicLink() || st.size > 128 * 1024)
    throw Error("Invalid OAuth JSON file");
  let data;
  try {
    data = JSON.parse(await fs.readFile(selected, "utf8"));
  } catch {
    throw Error("Invalid OAuth JSON file");
  }
  if (
    !data?.installed ||
    data.web ||
    data.installed.token_uri !== "https://oauth2.googleapis.com/token"
  )
    throw Error(
      "Wybierz plik JSON klienta Desktop, nie Web / Select a Desktop OAuth client JSON"
    );
  return desktopClient(data.installed.client_id, data.installed.client_secret);
}
async function googleRetryFetch(url: string, init: RequestInit, timeout = 30000, refresh?: () => Promise<string>): Promise<Response> {
  let refreshed = false;
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) });
    } catch (error) {
      if (attempt >= 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
      continue;
    }
    if (response.status === 401 && refresh && !refreshed) {
      refreshed = true;
      await response.body?.cancel();
      const headers = new Headers(init.headers);
      headers.set("Authorization", "Bearer " + await refresh());
      init = { ...init, headers };
      continue;
    }
    if (attempt >= 2 || ![408, 429, 500, 502, 503, 504].includes(response.status)) return response;
    const retryAfter = response.headers.get("Retry-After");
    const seconds = retryAfter === null ? 0 : Number(retryAfter);
    const delay = Number.isFinite(seconds) ? Math.max(1000 * 2 ** attempt, seconds * 1000) : 1000 * 2 ** attempt;
    if (delay > 30000) return response;
    await response.body?.cancel();
    await new Promise(resolve => setTimeout(resolve, delay));
  }
}
async function tokenRequest(params: Record<string, string>) {
  const request = params.grant_type === "refresh_token" ? googleRetryFetch : fetch;
  const r = await request("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(30000),
    redirect: "error",
  }).catch((error: unknown) => {
    const name = error instanceof Error ? error.name : "";
    throw Error(name === "TimeoutError" || name === "AbortError"
      ? "Google OAuth: przekroczono czas połączenia. Spróbuj ponownie."
      : "Google OAuth: nie można połączyć się z serwerem Google. Sprawdź internet, DNS i zaporę.");
  });
  if (!r.ok) {
    // Only show recognized error codes, never Google response text, authorization codes or secrets.
    const value = await r.json().catch(() => null);
    const code = typeof value?.error === "string" ? value.error : "";
    throw Error(googleOAuthTokenError(code, r.status));
  }
  return (await r.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
}
type GoogleCredentials = NonNullable<Credentials["google"]>;
type CachedGoogleToken = { access_token: string; expiresAt: number };
const googleTokens = new Map<string, CachedGoogleToken>();
const googleRefreshes = new Map<string, Promise<CachedGoogleToken>>();
let googleTokenGeneration = 0;
function clearGoogleTokens() {
  googleTokenGeneration++;
  googleTokens.clear();
  googleRefreshes.clear();
}
async function getGoogleAccessToken(g: GoogleCredentials, force = false): Promise<CachedGoogleToken> {
  const key = createHash("sha256").update(JSON.stringify(g)).digest("hex");
  const cached = googleTokens.get(key);
  if (!force && cached && cached.expiresAt > Date.now() + 60_000) return cached;
  const pending = googleRefreshes.get(key);
  if (pending) return pending;
  const generation = googleTokenGeneration;
  const request = (async () => {
    const t = await tokenRequest({ client_id: g.clientId, client_secret: g.clientSecret, refresh_token: g.refreshToken, grant_type: "refresh_token" });
    if (!t.access_token) throw Error("Google nie zwrócił tokenu dostępu.");
    if (generation !== googleTokenGeneration) throw Error("Konto Google zostało zmienione.");
    const seconds = typeof t.expires_in === "number" && Number.isFinite(t.expires_in) ? Math.max(0, Math.min(t.expires_in, 3600)) : 0;
    const result = { access_token: t.access_token, expiresAt: Date.now() + seconds * 1000 };
    googleTokens.set(key, result);
    return result;
  })();
  googleRefreshes.set(key, request);
  try { return await request; } finally { if (googleRefreshes.get(key) === request) googleRefreshes.delete(key); }
}
ipcMain.handle("krysta:cloud-account-status", async () => {
  const c = await read().catch(() => null);
  if (!c) return { google: false, synology: false, googleConfigured: false, credentialError: "Nie można odczytać zaszyfrowanych danych konta. Sprawdź profil Windows i zabezpieczenia systemu." };
  let configured = !!getSavedClient(c);
  if (!configured) {
    try {
      builtInClient();
      configured = true;
    } catch {
      // No OAuth client is configured for this installation.
    }
  }
  return {
    google: !!c.google,
    synology: !!c.synology,
    googleConfigured: configured,
  };
});
async function probeGoogleDrive(accessToken: string) {
  const probe = await fetch(
    "https://www.googleapis.com/drive/v3/files?pageSize=1&fields=files(id)",
    {
      headers: { Authorization: "Bearer " + accessToken },
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    }
  );
  await probe.body?.cancel();
  if (!probe.ok)
    throw Error(
      (probe.status === 401 ? "Google Drive: sesja wygasła. Połącz konto ponownie. " : probe.status === 429 ? "Google Drive: limit zapytań. Spróbuj później. " : probe.status >= 500 ? "Google Drive: chwilowa awaria serwera. " : "") +
      "Google Drive: dostęp do plików niedostępny (HTTP " +
        probe.status +
        "). Sprawdź Drive API i uprawnienia aplikacji. / Drive access unavailable."
    );
}
async function verifyGoogleWriteAccess(accessToken: string) {
  const auth = { Authorization: "Bearer " + accessToken };
  const name = ".krysta-connection-test-" + randomBytes(12).toString("hex");
  const response = await fetch("https://www.googleapis.com/drive/v3/files?fields=id", {
    method: "POST", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType: "application/octet-stream" }),
    redirect: "error", signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Error("Google Drive: brak możliwości utworzenia pliku testowego (HTTP " + response.status + "). Sprawdź uprawnienia i wolne miejsce.");
  }
  const data = await response.json() as { id?: string };
  if (!data.id || !/^[\w-]+$/.test(data.id)) throw Error("Google Drive: nieprawidłowy identyfikator pliku testowego.");
  const url = "https://www.googleapis.com/drive/v3/files/" + data.id;
  try {
    const check = await googleRetryFetch(url + "?fields=id,name,capabilities(canEdit)", { headers: auth, redirect: "error" }, 15000);
    if (!check.ok) { await check.body?.cancel(); throw Error("Google Drive: nie można odczytać pliku testowego (HTTP " + check.status + ")."); }
    const info = await check.json() as { id?: string; name?: string; capabilities?: { canEdit?: boolean } };
    if (info.id !== data.id || info.name !== name || info.capabilities?.canEdit !== true)
      throw Error("Google Drive: nie potwierdzono uprawnień do edycji pliku testowego.");
  } finally {
    const cleanup = await fetch(url, { method: "DELETE", headers: auth, redirect: "error", signal: AbortSignal.timeout(15000) });
    await cleanup.body?.cancel();
    if (!cleanup.ok && cleanup.status !== 404) throw Error("Google Drive: nie udało się usunąć pliku testowego " + name + ".");
  }
}
async function connectGoogle(installed: DesktopClient) {
  if (
    !safeStorage.isEncryptionAvailable() ||
    safeStorage.getSelectedStorageBackend?.() === "basic_text"
  )
    throw Error("Secure storage unavailable");
  const verifier = randomBytes(48).toString("base64url"),
    state = randomBytes(32).toString("base64url");
  let callback: (code: string) => void = () => {},
    rejectCallback: (e: Error) => void = () => {};
  const codePromise = new Promise<string>((resolve, reject) => {
    callback = resolve;
    rejectCallback = reject;
  });
  void codePromise.catch(() => {});
  let callbackAccepted = false;
  const server = createServer((req, res) => {
    let u: URL;
    try { u = new URL(req.url ?? "/", "http://127.0.0.1"); }
    catch { res.writeHead(400); res.end("Invalid request"); return; }
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    if (
      callbackAccepted ||
      req.method !== "GET" ||
      u.pathname !== "/callback" ||
      u.searchParams.get("state") !== state
    ) {
      res.writeHead(400);
      res.end("Invalid request");
      return;
    }
    callbackAccepted = true;
    const error = u.searchParams.get("error");
    if (error) {
      res.end("Google sign-in was not completed. Return to Krysta Launcher.");
      rejectCallback(Error(googleOAuthCallbackError(error)));
      return;
    }
    const code = u.searchParams.get("code");
    if (!code) {
      res.writeHead(400);
      res.end("Authorization code missing.");
      rejectCallback(Error("Google authorization code missing"));
      return;
    }
    res.end("Authorization received. Return to Krysta Launcher.");
    callback(code);
  });
  const timer = setTimeout(
    () => rejectCallback(Error("Logowanie Google: upłynął czas oczekiwania. Zamknij kartę logowania i spróbuj ponownie.")),
    180000
  );
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", () => reject(Error("Nie można uruchomić lokalnego połączenia OAuth. Sprawdź zaporę systemową.")));
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("Callback unavailable");
    const redirect = "http://127.0.0.1:" + addr.port + "/callback";
    const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    u.search = new URLSearchParams({
      client_id: installed.client_id,
      redirect_uri: redirect,
      response_type: "code",
      scope: "https://www.googleapis.com/auth/drive.file",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state,
      access_type: "offline",
      prompt: "consent",
    }).toString();
    await shell.openExternal(u.toString()).catch(() => {
      throw Error("Nie można otworzyć przeglądarki. Sprawdź domyślną przeglądarkę systemową.");
    });
    const code = await codePromise;
    const t = await tokenRequest({
      client_id: installed.client_id,
      client_secret: installed.client_secret,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: redirect,
    });
    if (!t.refresh_token || !t.access_token)
      throw Error("Google nie udzielił dostępu offline. Ponownie połącz konto i zaakceptuj wymagane uprawnienia.");
    await probeGoogleDrive(t.access_token);
    clearGoogleTokens();
    await write({
      ...(await read()),
      googleClient: {
        clientId: installed.client_id,
        clientSecret: installed.client_secret,
      },
      google: {
        clientId: installed.client_id,
        clientSecret: installed.client_secret,
        refreshToken: t.refresh_token,
      },
    });
    return true;
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    server.close();
  }
}
// One entry point: use a previously working client, built-in credentials, or
// ask for Desktop JSON only when no configured client is available.
ipcMain.handle("krysta:cloud-google-connect", () =>
  exclusive(async () => {
    const client = (await preferredClient()) ?? (await selectDesktopClient());
    return client ? connectGoogle(client) : false;
  })
);
ipcMain.handle("krysta:cloud-google-connect-json", () =>
  exclusive(async () => {
    const client = await selectDesktopClient();
    return client ? connectGoogle(client) : false;
  })
);
ipcMain.handle("krysta:cloud-google-test", () =>
  exclusive(async () => {
    const c = await read(),
      g = c.google;
    if (!g)
      throw Error(
        "Google Drive nie jest połączony / Google Drive is not connected"
      );
    const t = await getGoogleAccessToken(g, true);
    if (!t.access_token)
      throw Error(
        "Google nie zwrócił tokenu dostępu. Połącz konto ponownie. / Google access token missing"
      );
    await probeGoogleDrive(t.access_token);
    await verifyGoogleWriteAccess(t.access_token);
    return true;
  })
);
ipcMain.handle(
  "krysta:cloud-synology-connect",
  (_e, url: unknown, username: unknown, password: unknown) =>
    exclusive(async () => {
      if (
        typeof url !== "string" ||
        typeof username !== "string" ||
        typeof password !== "string" ||
        !username ||
        !password ||
        url.length > 2048
      )
        throw Error("Invalid NAS credentials");
      const u = new URL(url);
      if (
        u.protocol !== "https:" ||
        u.username ||
        u.password ||
        u.search ||
        u.hash
      )
        throw Error("Use HTTPS WebDAV folder URL");
      const authorization =
        "Basic " + Buffer.from(username + ":" + password).toString("base64");
      const r = await fetch(u, {
        method: "PROPFIND",
        headers: { Authorization: authorization, Depth: "0" },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      await r.body?.cancel();
      if (r.status !== 207)
        throw Error("WebDAV connection failed (" + r.status + ")");
      await write({
        ...(await read()),
        synology: { url: u.toString(), username, password },
      });
      return true;
    })
);
ipcMain.handle("krysta:cloud-account-disconnect", (_e, provider: unknown) =>
  exclusive(async () => {
    const c = await read();
    if (provider === "google") {
      clearGoogleTokens();
      if (c.google && !c.googleClient)
        c.googleClient = {
          clientId: c.google.clientId,
          clientSecret: c.google.clientSecret,
        };
      delete c.google;
    } else if (provider === "synology") delete c.synology;
    else throw Error("Invalid provider");
    await write(c);
    return true;
  })
);

type DirectProvider = "google" | "synology";
export async function directCloudIdentity(provider: DirectProvider) {
  const c = await read();
  const account = c[provider];
  if (!account) throw Error("Connect the selected cloud account first");
  return createHash("sha256").update(JSON.stringify(account)).digest("hex");
}
type GoogleGameFolder = { key: string; title: string };
type GoogleCategory = "Zapisy gry" | "Nagrania" | "Zrzuty ekranu" | "Osiągnięcia" | "Grafiki i miniatury";
const googleCategories: GoogleCategory[] = ["Zapisy gry", "Nagrania", "Zrzuty ekranu", "Osiągnięcia", "Grafiki i miniatury"];
const driveFolderType = "application/vnd.google-apps.folder";
const driveEscape = (value: string) => value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
const folderOperations = new Map<string, Promise<string>>();
async function ensureDriveFolder(auth: { Authorization: string }, name: string, parent = "root", gameKey?: string): Promise<string> {
  const query = "trashed = false and mimeType = '" + driveFolderType + "' and '" + driveEscape(parent) + "' in parents and " +
    (gameKey ? "appProperties has { key='krystaGameKey' and value='" + gameKey + "' }" : "name = '" + driveEscape(name) + "'");
  const lock = auth.Authorization + ":" + query;
  const pending = folderOperations.get(lock);
  if (pending) return pending;
  const op = (async () => {
    const res = await fetch("https://www.googleapis.com/drive/v3/files?" + new URLSearchParams({q: query, fields: "files(id),nextPageToken", pageSize:"100"}), {headers:auth, redirect:"error", signal:AbortSignal.timeout(30000)});
    if (!res.ok) throw Error("Google Drive folder lookup failed (" + res.status + ")");
    const found = await res.json() as {files?: {id:string}[]; nextPageToken?:string};
    if (!Array.isArray(found.files) || found.nextPageToken || found.files.length > 1) throw Error("Google Drive folder is ambiguous: " + name);
    if (found.files[0]?.id) return found.files[0].id;
    const created = await fetch("https://www.googleapis.com/drive/v3/files?fields=id", {method:"POST", headers:{...auth,"Content-Type":"application/json"}, body:JSON.stringify({name,mimeType:driveFolderType,parents:[parent], ...(gameKey ? {appProperties:{krystaGameKey:gameKey}} : {})}), redirect:"error", signal:AbortSignal.timeout(30000)});
    if (!created.ok) throw Error("Google Drive folder creation failed (" + created.status + ")");
    const data = await created.json() as {id?:string};
    if (!data.id) throw Error("Missing Google folder ID");
    return data.id;
  })();
  folderOperations.set(lock,op);
  try { return await op; } finally { if (folderOperations.get(lock) === op) folderOperations.delete(lock); }
}
async function googleGameCategory(auth: {Authorization:string}, game: GoogleGameFolder, category: GoogleCategory): Promise<string> {
  if (!/^[a-f0-9]{64}$/.test(game.key)) throw Error("Invalid game identity");
  const root = await ensureDriveFolder(auth,"Zapisy Krysta");
  const title = game.title.replace(/[\u0000-\u001f\u007f]/g," ").trim().slice(0,300) || "Nieznana gra";
  const folder = await ensureDriveFolder(auth,title,root,game.key);
  const categories = await Promise.all(googleCategories.map(name => ensureDriveFolder(auth,name,folder)));
  return categories[googleCategories.indexOf(category)];
}

export async function uploadCloudSnapshot(
  provider: DirectProvider,
  identity: string,
  gameKey: string,
  snapshotId: string,
  dir: string,
  names: string[],
  shouldPause: () => boolean = () => false,
  gameTitle?: string
) {
  const checkPause = () => { if (shouldPause()) throw Error("KRYSTA_CLOUD_PAUSED: Synchronizacja wstrzymana podczas gry"); };
  checkPause();
  const c = await read(),
    account = c[provider];
  if (
    !account ||
    createHash("sha256").update(JSON.stringify(account)).digest("hex") !==
      identity
  )
    throw Error("Cloud account changed");
  if (
    !/^[a-f0-9]{64}$/.test(gameKey) ||
    !/^[a-f0-9-]{36}$/.test(snapshotId) ||
    names.some((n) => !/^\d+$/.test(n))
  )
    throw Error("Invalid snapshot identity");
  const files = [...names, "manifest.json"];
  const manifest = validateRemoteManifest(JSON.parse(await fs.readFile(path.join(dir,"manifest.json"),"utf8")),snapshotId);
  const encoded = new Map<string,{encoding:"gzip";storedSize:number}>();
  const compress = promisify(gzip);
  async function encodedPayload(name:string):Promise<Buffer> {
    const raw = await payload(name);
    if (name !== "manifest.json") {
      const entry = manifest.files.find(f => f.name === name);
      if (!entry || entry.size !== raw.length || (entry.sha256 && createHash("sha256").update(raw).digest("hex") !== entry.sha256))
        throw Error("KRYSTA_INTEGRITY: Staged save changed before upload");
    }
    if (name === "manifest.json") {
      return Buffer.from(JSON.stringify({...manifest,files:manifest.files.map(f=>({...f,...encoded.get(f.name)}))}));
    }
    if (raw.length < 4096) return raw;
    const zipped = await compress(raw,{level:3});
    if (zipped.length < raw.length * 0.95) {
      encoded.set(name,{encoding:"gzip",storedSize:zipped.length});
      return zipped;
    }
    return raw;
  }

  // Commit and verify a new snapshot before retiring older Google Drive folders.
  async function payload(name: string) {
    checkPause();
    const p = path.join(dir, name),
      st = await fs.lstat(p);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 64 * 1024 ** 2)
      throw Error("Individual cloud save file exceeds 64 MB or is unsafe");
    return fs.readFile(p);
  }
  if (provider === "google" && c.google) {
    const g = c.google,
      t = await getGoogleAccessToken(g);
    if (!t.access_token) throw Error("Google access token unavailable");
    const auth = { Authorization: "Bearer " + t.access_token };
    const root = await googleGameCategory(auth,{key:gameKey,title:gameTitle ?? gameKey},"Zapisy gry");
    checkPause();
    const previous = await listRemoteCloudSnapshots(provider,identity,gameKey);
    const folder = await ensureDriveFolder(auth,gameKey + "-" + snapshotId,root);
    const expected = new Map<string,{hash:string;size:number}>();
    for (const name of files) {
      const bytes = await encodedPayload(name),
        boundary = "krysta_" + randomBytes(18).toString("hex");
      // Reuse identical bytes through Drive's server-side copy. Each snapshot
      // still owns independent files, so older versions can be restored alone.
      const hash = createHash("sha256").update(bytes).digest("hex");
      expected.set(name,{hash,size:bytes.length});
      const existingQuery = "trashed = false and '" + folder + "' in parents and name = '" + driveEscape(name) + "'";
      const existingResponse = await fetch("https://www.googleapis.com/drive/v3/files?" + new URLSearchParams({q:existingQuery,fields:"files(id,size,sha256Checksum),nextPageToken",pageSize:"100"}),{headers:auth,redirect:"error",signal:AbortSignal.timeout(30000)});
      if (!existingResponse.ok) throw Error("Google Drive snapshot lookup failed (" + existingResponse.status + ")");
      const existing = await existingResponse.json() as {files?: {id:string;size?:string;sha256Checksum?:string}[];nextPageToken?:string};
      if (!Array.isArray(existing.files) || existing.nextPageToken || existing.files.length > 1) throw Error("Ambiguous snapshot file");
      if (existing.files.length) {
        if (existing.files[0].sha256Checksum !== hash || Number(existing.files[0].size) !== bytes.length) throw Error("Existing snapshot file differs");
        continue;
      }
      if (name !== "manifest.json") {
        checkPause();
        const query = "trashed = false and appProperties has { key='krystaSaveHash' and value='" + hash + "' }";
        const lookup = await fetch("https://www.googleapis.com/drive/v3/files?" + new URLSearchParams({q:query,fields:"files(id,size,sha256Checksum)",pageSize:"100"}),{headers:auth,redirect:"error",signal:AbortSignal.timeout(30000)});
        if (lookup.ok) {
          const matches = await lookup.json() as {files?: {id:string;size?:string;sha256Checksum?:string}[]};
          const source = matches.files?.find(f=>f.sha256Checksum===hash && Number(f.size)===bytes.length && /^[a-zA-Z0-9_-]+$/.test(f.id));
          if (source) {
            checkPause();
            const copied = await fetch("https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(source.id)+"/copy?fields=id",{
              method:"POST",headers:{...auth,"Content-Type":"application/json"},body:JSON.stringify({name,parents:[folder],appProperties:{krystaSaveHash:hash}}),redirect:"error",signal:AbortSignal.timeout(120000)
            });
            if (!copied.ok) throw Error("Google Drive copy failed ("+copied.status+")");
            await copied.body?.cancel();
            continue;
          }
        } else await lookup.body?.cancel();
      }
      const body = Buffer.concat([
        Buffer.from(
          "--" +
            boundary +
            "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" +
            JSON.stringify({ name, parents: [folder], ...(name !== "manifest.json" ? {appProperties:{krystaSaveHash:hash}} : {}) }) +
            "\r\n--" +
            boundary +
            "\r\nContent-Type: application/octet-stream\r\n\r\n"
        ),
        bytes,
        Buffer.from("\r\n--" + boundary + "--\r\n"),
      ]);
      checkPause();
      const response = await fetch(
        "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id",
        {
          method: "POST",
          headers: {
            ...auth,
            "Content-Type": "multipart/related; boundary=" + boundary,
          },
          body: new Uint8Array(body),
          redirect: "error",
          signal: AbortSignal.timeout(120000),
        }
      );
      await response.body?.cancel();
      if (!response.ok)
        throw Error("Google Drive upload failed (" + response.status + ")");
    }
    // Check Drive's own checksums for every new blob before retiring anything.
    const committedQuery = "trashed = false and '" + folder + "' in parents";
    const verified = new Set<string>();
    let token = "";
    do {
      checkPause();
      const params = new URLSearchParams({q:committedQuery,fields:"nextPageToken,files(name,size,sha256Checksum)",pageSize:"100"});
      if(token)params.set("pageToken",token);
      const response=await fetch("https://www.googleapis.com/drive/v3/files?"+params,{headers:auth,redirect:"error",signal:AbortSignal.timeout(30000)});
      if(!response.ok)throw Error("Google Drive verification failed ("+response.status+")");
      const data=await response.json() as {files?:{name:string;size?:string;sha256Checksum?:string}[];nextPageToken?:string};
      if(!Array.isArray(data.files))throw Error("Invalid Drive verification");
      for(const file of data.files){
        const entry=expected.get(file.name);
        if(!entry||verified.has(file.name)||entry.hash!==file.sha256Checksum||entry.size!==Number(file.size))throw Error("KRYSTA_INTEGRITY: Drive snapshot checksum mismatch");
        verified.add(file.name);
      }
      token=data.nextPageToken??"";
    }while(token);
    if(verified.size!==expected.size)throw Error("KRYSTA_INTEGRITY: Incomplete Drive snapshot");
    // Only retire previously committed snapshots for this exact game. Never
    // touch unrelated folders, staging folders or another device's new upload.
    // Trash is recoverable; local backup files remain untouched.
    try{
      const latest=await listRemoteCloudSnapshots(provider,identity,gameKey);
      if(latest[0]?.id===snapshotId){
        for(const old of previous){
          if(old.id===snapshotId||!uuidPattern.test(old.id)||Date.parse(old.createdAt)>Date.parse(manifest.createdAt)||shouldPause())continue;
          if(await directCloudIdentity(provider)!==identity)break;
          const q="trashed = false and '"+root+"' in parents and mimeType = '"+driveFolderType+"' and name = '"+gameKey+"-"+old.id+"'";
          const response=await fetch("https://www.googleapis.com/drive/v3/files?"+new URLSearchParams({q,fields:"files(id),nextPageToken",pageSize:"100"}),{headers:auth,redirect:"error",signal:AbortSignal.timeout(30000)});
          if(!response.ok){await response.body?.cancel();continue;}
          const result=await response.json() as {files?:{id:string}[];nextPageToken?:string};
          const id=result.files?.length===1&&!result.nextPageToken?result.files[0].id:undefined;
          if(!id||!/^[-\w]+$/.test(id)||id===folder)continue;
          const retired=await fetch("https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(id),{method:"PATCH",headers:{...auth,"Content-Type":"application/json"},body:JSON.stringify({trashed:true}),redirect:"error",signal:AbortSignal.timeout(30000)});
          await retired.body?.cancel();
          if(!retired.ok)console.warn("[Krysta Cloud] Cannot retire old snapshot",retired.status);
        }
      }
    }catch(error){console.warn("[Krysta Cloud] Snapshot verified; cleanup deferred",error);}
  } else if (provider === "synology" && c.synology) {
    const nas = c.synology,
      root = new URL(nas.url);
    if (
      root.protocol !== "https:" ||
      root.username ||
      root.password ||
      root.search ||
      root.hash
    )
      throw Error("Unsafe NAS URL");
    if (!root.pathname.endsWith("/")) root.pathname += "/";
    const auth = {
      Authorization:
        "Basic " +
        Buffer.from(nas.username + ":" + nas.password).toString("base64"),
    };
    const cloud = new URL("Krysta%20Cloud/", root),
      snapshot = new URL(gameKey + "-" + snapshotId + "/", cloud);
    for (const u of [cloud, snapshot]) {
      checkPause();
      const response = await fetch(u, {
        method: "MKCOL",
        headers: auth,
        redirect: "error",
        signal: AbortSignal.timeout(30000),
      });
      await response.body?.cancel();
      if (response.status !== 201 && response.status !== 405)
        throw Error("WebDAV folder creation failed (" + response.status + ")");
    }
    for (const name of files) {
      const bytes = await encodedPayload(name);
      checkPause();
      const response = await fetch(new URL(name, snapshot), {
        method: "PUT",
        headers: {
          ...auth,
          "Content-Type": "application/octet-stream",
          "If-None-Match": "*",
        },
        body: new Uint8Array(bytes),
        redirect: "error",
        signal: AbortSignal.timeout(120000),
      });
      await response.body?.cancel();
      if (!response.ok)
        throw Error("WebDAV upload failed (" + response.status + ")");
    }
    // WebDAV PUT alone does not authorize discarding the local staging copy.
    const expected = manifest.files.map(f => {
      if (!f.sha256) throw Error("Missing snapshot checksum");
      return {name:f.name, original:f.original, size:f.size, sha256:f.sha256};
    });
    if (!await verifyRemoteCloudSnapshot(provider, identity, gameKey, snapshotId, expected, shouldPause))
      throw Error("KRYSTA_INTEGRITY: WebDAV snapshot verification failed");
  } else throw Error("Cloud account unavailable");
}

type RemoteManifest = {
  id: string;
  createdAt: string;
  native?: unknown;
  files: { name: string; original: string; size: number; sha256?: string; encoding?: "gzip"; storedSize?: number }[];
};
const uuidPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
async function boundedBody(response: Response, limit: number) {
  if (!response.ok)
    throw Error("Cloud download failed (" + response.status + ")");
  const reader = response.body?.getReader();
  if (!reader) throw Error("Missing cloud response");
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (
      let chunk = await reader.read();
      !chunk.done;
      chunk = await reader.read()
    ) {
      const { value } = chunk;
      total += value.byteLength;
      if (total > limit) throw Error("Cloud response exceeds size limit");
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}
function validateRemoteManifest(value: unknown, id: string): RemoteManifest {
  const m = value as RemoteManifest;
  if (
    !m ||
    m.id !== id ||
    typeof m.createdAt !== "string" ||
    !Number.isFinite(Date.parse(m.createdAt)) ||
    !Array.isArray(m.files) ||
    !m.files.length ||
    m.files.length > 5000
  )
    throw Error("Invalid cloud manifest");
  const names = new Set<string>();
  let total = 0;
  for (const f of m.files) {
    if (
      !f ||
      typeof f.name !== "string" ||
      !/^\d+$/.test(f.name) ||
      names.has(f.name) ||
      typeof f.original !== "string" ||
      !Number.isSafeInteger(f.size) ||
      f.size < 0 ||
      f.size > 64 * 1024 ** 2 ||
      (f.encoding !== undefined && (f.encoding !== "gzip" || typeof f.storedSize !== "number" || !Number.isSafeInteger(f.storedSize) || f.storedSize <= 0 || f.storedSize >= f.size)) ||
      (f.sha256 !== undefined && (typeof f.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(f.sha256)))
    )
      throw Error("Invalid cloud save entry");
    names.add(f.name);
    total += f.size;
    if (total > 5 * 1024 ** 3) throw Error("Cloud snapshot too large");
  }
  return m;
}
async function remoteCloud(
  provider: DirectProvider,
  identity: string,
  gameKey: string
) {
  if (
    !/^[a-f0-9]{64}$/.test(gameKey) ||
    (await directCloudIdentity(provider)) !== identity
  )
    throw Error("Cloud account changed");
  const c = await read(),
    account = c[provider];
  if (
    !account ||
    createHash("sha256").update(JSON.stringify(account)).digest("hex") !==
      identity
  )
    throw Error("Cloud account changed");
  if (provider === "google" && c.google) {
    const g = c.google,
      t = await getGoogleAccessToken(g);
    if (!t.access_token) throw Error("Google access token unavailable");
    const auth = { Authorization: "Bearer " + t.access_token };
    const list = async (q: string) => {
      const result: { id: string; name: string }[] = [];
      let page = "";
      do {
        const params = new URLSearchParams({
          q,
          fields: "nextPageToken,files(id,name)",
          pageSize: "100",
        });
        if (page) params.set("pageToken", page);
        const res = await googleRetryFetch(
          "https://www.googleapis.com/drive/v3/files?" + params,
          {
            headers: auth,
            redirect: "error",
            signal: AbortSignal.timeout(30000),
          }, 30000, async () => (await getGoogleAccessToken(g, true)).access_token
        );
        const data = JSON.parse(
          (await boundedBody(res, 2 * 1024 ** 2)).toString("utf8")
        );
        if (!Array.isArray(data.files)) throw Error("Invalid Drive list");
        for (const f of data.files)
          if (
            typeof f.id === "string" &&
            /^[\w-]+$/.test(f.id) &&
            typeof f.name === "string"
          )
            result.push(f);
        page = data.nextPageToken ?? "";
        if (result.length > 10000) throw Error("Cloud history too large");
      } while (page);
      return result;
    };
    const roots = await list(
      "trashed = false and mimeType = 'application/vnd.google-apps.folder' and name = 'Krysta Cloud'"
    );
    if (roots.length > 1) throw Error("Multiple Krysta Cloud folders");
    const folders = roots.length
      ? await list(
          "trashed = false and '" +
            roots[0].id +
            "' in parents and mimeType = 'application/vnd.google-apps.folder' and name contains '" +
            gameKey +
            "-'"
        )
      : [];
    const newRoots = await list("trashed = false and mimeType = '" + driveFolderType + "' and 'root' in parents and name = 'Zapisy Krysta'");
    if (newRoots.length > 1) throw Error("Multiple Zapisy Krysta folders");
    const newFolders: {id:string;name:string}[] = [];
    if (newRoots.length) {
      const gameFolders = await list("trashed = false and mimeType = '" + driveFolderType + "' and '" + newRoots[0].id + "' in parents and appProperties has { key='krystaGameKey' and value='" + gameKey + "' }");
      if (gameFolders.length > 1) throw Error("Multiple game folders");
      if (gameFolders.length) {
        const saveFolders = await list("trashed = false and mimeType = '" + driveFolderType + "' and '" + gameFolders[0].id + "' in parents and name = 'Zapisy gry'");
        if (saveFolders.length > 1) throw Error("Multiple save folders");
        if (saveFolders.length) newFolders.push(...await list("trashed = false and mimeType = '" + driveFolderType + "' and '" + saveFolders[0].id + "' in parents"));
      }
    }
    const snapshots = [...folders,...newFolders].filter(
      (f) => f.name.startsWith(gameKey + "-") && uuidPattern.test(f.name.slice(65))
    );
    return {
      ids: snapshots.map((f) => f.name.slice(65)),
      get: async (id: string, name: string, limit: number) => {
        const matches = snapshots.filter((f) => f.name === gameKey + "-" + id);
        if (matches.length !== 1)
          throw Error("Cloud snapshot missing or ambiguous");
        const children = await list(
          "trashed = false and '" +
            matches[0].id +
            "' in parents and name = '" +
            name +
            "'"
        );
        if (!children.length) return null;
        if (children.length !== 1) throw Error("Duplicate cloud file");
        return boundedBody(
          await googleRetryFetch(
            "https://www.googleapis.com/drive/v3/files/" +
              children[0].id +
              "?alt=media",
            {
              headers: auth,
              redirect: "error",
              signal: AbortSignal.timeout(120000),
            }, 120000, async () => (await getGoogleAccessToken(g, true)).access_token
          ),
          limit
        );
      },
    };
  }
  if (provider === "synology" && c.synology) {
    const nas = c.synology,
      root = new URL(nas.url);
    if (
      root.protocol !== "https:" ||
      root.username ||
      root.password ||
      root.search ||
      root.hash
    )
      throw Error("Unsafe NAS URL");
    if (!root.pathname.endsWith("/")) root.pathname += "/";
    const cloud = new URL("Krysta%20Cloud/", root),
      auth = {
        Authorization:
          "Basic " +
          Buffer.from(nas.username + ":" + nas.password).toString("base64"),
      };
    const res = await fetch(cloud, {
      method: "PROPFIND",
      headers: { ...auth, Depth: "1" },
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    const xml =
      res.status === 404
        ? ""
        : (await boundedBody(res, 8 * 1024 ** 2)).toString("utf8");
    if (res.status === 404) await res.body?.cancel();
    const ids = new Set<string>();
    for (const match of xml.matchAll(
      /<(?:[\w.-]+:)?href\b[^>]*>([^<]+)<\/(?:[\w.-]+:)?href>/gi
    )) {
      try {
        const u = new URL(match[1].replace(/&amp;/g, "&"), cloud),
          name = decodeURIComponent(
            u.pathname.replace(/\/$/, "").split("/").pop() ?? ""
          );
        if (
          u.origin === cloud.origin &&
          u.pathname.startsWith(cloud.pathname) &&
          name.startsWith(gameKey + "-") &&
          uuidPattern.test(name.slice(65))
        )
          ids.add(name.slice(65));
      } catch {
        /* invalid href */
      }
    }
    return {
      ids: [...ids],
      get: async (id: string, name: string, limit: number) => {
        const response = await fetch(
          new URL(gameKey + "-" + id + "/" + name, cloud),
          {
            headers: auth,
            redirect: "error",
            signal: AbortSignal.timeout(120000),
          }
        );
        if (response.status === 404) {
          await response.body?.cancel();
          return null;
        }
        return boundedBody(response, limit);
      },
    };
  }
  throw Error("Cloud account unavailable");
}
export async function listRemoteCloudSnapshots(
  provider: DirectProvider,
  identity: string,
  gameKey: string
) {
  const remote = await remoteCloud(provider, identity, gameKey),
    results: RemoteManifest[] = [];
  for (const id of [...new Set(remote.ids)]) {
    const bytes = await remote.get(id, "manifest.json", 8 * 1024 ** 2);
    if (!bytes) continue;
    results.push(
      validateRemoteManifest(JSON.parse(bytes.toString("utf8")), id)
    );
  }
  return results.sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
  );
}
export type VerifiedCacheEntry = { name: string; original: string; size: number; sha256: string };
export async function verifyRemoteCloudSnapshot(
  provider: DirectProvider,
  identity: string,
  gameKey: string,
  id: string,
  expected: readonly VerifiedCacheEntry[],
  shouldPause: () => boolean = () => false
): Promise<boolean> {
  if (!uuidPattern.test(id) || shouldPause() || !expected.length) return false;
  const remote = await remoteCloud(provider, identity, gameKey);
  if (!remote.ids.includes(id)) return false;
  const bytes = await remote.get(id, "manifest.json", 8 * 1024 ** 2);
  if (!bytes) return false;
  const m = validateRemoteManifest(JSON.parse(bytes.toString("utf8")), id);
  const local = new Map(expected.map(f => [f.name, f]));
  if (local.size !== expected.length || m.files.length !== expected.length) return false;
  for (const f of m.files) {
    if (shouldPause()) return false;
    const entry = local.get(f.name);
    if (!entry || entry.original !== f.original || entry.size !== f.size ||
        entry.sha256 !== f.sha256) return false;
    const storedSize = f.encoding === "gzip" ? f.storedSize! : f.size;
    const stored = await remote.get(id, f.name, storedSize);
    if (!stored || stored.length !== storedSize) return false;
    const content = f.encoding === "gzip"
      ? await promisify(gunzip)(stored, {maxOutputLength: f.size})
      : stored;
    if (content.length !== f.size || createHash("sha256").update(content).digest("hex") !== entry.sha256)
      return false;
  }
  return !shouldPause() && await directCloudIdentity(provider) === identity;
}

export async function downloadCloudSnapshot(
  provider: DirectProvider,
  identity: string,
  gameKey: string,
  id: string,
  dir: string
) {
  if (!uuidPattern.test(id)) throw Error("Invalid snapshot ID");
  const remote = await remoteCloud(provider, identity, gameKey);
  if (!remote.ids.includes(id)) throw Error("Cloud snapshot not found");
  const bytes = await remote.get(id, "manifest.json", 8 * 1024 ** 2);
  if (!bytes) throw Error("Incomplete cloud snapshot");
  const m = validateRemoteManifest(JSON.parse(bytes.toString("utf8")), id);
  for (const f of m.files) {
    const storedSize = f.encoding === "gzip" ? f.storedSize! : f.size;
    const stored = await remote.get(id,f.name,storedSize);
    if (!stored || stored.length !== storedSize) throw Error("Incomplete cloud save");
    const content = f.encoding === "gzip" ? await promisify(gunzip)(stored,{maxOutputLength:f.size}) : stored;
    if (content.length !== f.size)
      throw Error("Incomplete cloud save");
    if (f.sha256 && createHash("sha256").update(content).digest("hex") !== f.sha256)
      throw Error("KRYSTA_INTEGRITY: Uszkodzona kopia zapisu (SHA-256)");
    await fs.writeFile(path.join(dir, f.name), content, {
      flag: "wx",
      mode: 0o600,
    });
  }
  await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify({...m,files:m.files.map(({encoding: _encoding,storedSize: _storedSize,...f})=>f)}), {
    flag: "wx",
    mode: 0o600,
  });
}

// Dedicated metadata snapshot; never includes credentials or raw save paths.
export async function uploadAchievementBackup(identity: string, payload: string, kind: "achievement" | "story" | "library" | "settings" = "achievement", game?: GoogleGameFolder, signal?: AbortSignal, contentHash?: string) {
  const c = await read();
  const g = c.google;
  if (!g || await directCloudIdentity("google") !== identity) throw Error("Cloud account changed");
  if (Buffer.byteLength(payload) > 16 * 1024 ** 2) throw Error("Achievement backup exceeds 16 MB");
  const token = await getGoogleAccessToken(g);
  const boundary = "krysta_" + randomBytes(18).toString("hex");
  const auth = {Authorization:"Bearer " + token.access_token};
  const parent = game ? await googleGameCategory(auth,game,"Osiągnięcia") : await ensureDriveFolder(auth,"Zapisy Krysta");
  signal?.throwIfAborted();
  if (await directCloudIdentity("google") !== identity) throw Error("Cloud account changed");
  const requestSignal = signal ? AbortSignal.any([signal,AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000);
  if (contentHash && /^[a-f0-9]{64}$/.test(contentHash)) {
    const q = "trashed = false and '" + parent + "' in parents and appProperties has { key='krystaMetadataHash' and value='" + contentHash + "' } and appProperties has { key='krystaKind' and value='" + kind + "-backup-v1' }";
    const lookup = await fetch("https://www.googleapis.com/drive/v3/files?" + new URLSearchParams({q,fields:"files(id)",pageSize:"1"}),{headers:auth,signal:requestSignal,redirect:"error"});
    if (!lookup.ok) throw Error("Google metadata lookup failed ("+lookup.status+")");
    if (((await lookup.json()) as {files?:{id:string}[]}).files?.length) return;
  }
  const metadata = { parents:[parent], name: "Krysta-" + (kind === "achievement" ? "achievements" : kind) + "-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json", mimeType: "application/json", appProperties: { krystaKind: kind + "-backup-v1", ...(contentHash ? {krystaMetadataHash:contentHash} : {}) } };
  const body = "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + JSON.stringify(metadata) + "\r\n--" + boundary + "\r\nContent-Type: application/json\r\n\r\n" + payload + "\r\n--" + boundary + "--\r\n";
  const response = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", { method: "POST", headers: { Authorization: "Bearer " + token.access_token, "Content-Type": "multipart/related; boundary=" + boundary }, body, redirect: "error", signal: requestSignal });
  if (!response.ok) { await response.body?.cancel(); throw Error("Google Drive achievement backup failed (" + response.status + ")"); }
  const result = await response.json() as { id?: string };
  if (!result.id) throw Error("Google Drive backup ID missing");
}

export async function uploadGoogleMedia(identity: string, name: string, file: string, hash: string, signal: AbortSignal, game: GoogleGameFolder, category: "Nagrania" | "Zrzuty ekranu" | "Osiągnięcia" | "Grafiki i miniatury", artworkFolder?: ArtworkFolder) {
  const g=(await read()).google;
  if(!g || await directCloudIdentity("google")!==identity || signal.aborted)throw Error("Cloud account changed or cancelled");
  if(!/^[a-f0-9]{64}$/.test(hash))throw Error("Invalid media hash");
  const before=await fs.lstat(file);
  if(!before.isFile()||before.isSymbolicLink()||!before.size||!Number.isSafeInteger(before.size))throw Error("Invalid media file");
  const handle=await fs.open(file,"r");
  try{
    const st=await handle.stat();
    if(st.size!==before.size||st.mtimeMs!==before.mtimeMs||st.ino!==before.ino)throw Error("Media changed");
    const token=await getGoogleAccessToken(g);
    const auth={Authorization:"Bearer "+token.access_token};
    const parent=await googleMediaParent(auth,game,category,artworkFolder);
    const q="trashed = false and '"+parent+"' in parents and appProperties has { key='krystaMediaHash' and value='"+hash+"' }";
    const requestSignal=()=>AbortSignal.any([signal,AbortSignal.timeout(120000)]);
    const lookup=await fetch("https://www.googleapis.com/drive/v3/files?"+new URLSearchParams({q,fields:"files(id,size,sha256Checksum)",pageSize:"100"}),{headers:auth,signal:requestSignal(),redirect:"error"});
    if(!lookup.ok)throw Error("Google media lookup failed ("+lookup.status+")");
    const matches=(await lookup.json()) as {files?:{id:string;size?:string;sha256Checksum?:string}[]};
    if(matches.files?.some(f=>Number(f.size)===st.size&&f.sha256Checksum===hash))return;
    const start=await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,size,sha256Checksum",{method:"POST",headers:{...auth,"Content-Type":"application/json; charset=UTF-8","X-Upload-Content-Type":"application/octet-stream","X-Upload-Content-Length":String(st.size)},body:JSON.stringify({name,parents:[parent],appProperties:{krystaMediaHash:hash,krystaKind:"media-v1"}}),signal:requestSignal(),redirect:"error"});
    if(!start.ok)throw Error("Google media session failed ("+start.status+")");
    const location=start.headers.get("location");
    if(!location)throw Error("Missing Google upload session");
    const url=new URL(location);
    if(url.protocol!=="https:"||!["www.googleapis.com","googleapis.com"].includes(url.hostname)||url.username||url.password)throw Error("Invalid upload session host");
    const chunkSize=8*1024*1024;
    let offset=0;
    let completed=false;
    while(offset<st.size){
      signal.throwIfAborted();
      if(await directCloudIdentity("google")!==identity)throw Error("Cloud account changed");
      const length=Math.min(chunkSize,st.size-offset);
      const buffer=Buffer.allocUnsafe(length);
      let read=0;
      while(read<length){const part=await handle.read(buffer,read,length-read,offset+read);if(!part.bytesRead)throw Error("Media changed during upload");read+=part.bytesRead;}
      const response=await fetch(url,{method:"PUT",headers:{...auth,"Content-Type":"application/octet-stream","Content-Length":String(length),"Content-Range":"bytes "+offset+"-"+(offset+length-1)+"/"+st.size},body:new Uint8Array(buffer),signal:requestSignal(),redirect:"manual"});
      if(response.status===308){
        const range=/^bytes=0-(\d+)$/.exec(response.headers.get("range")??"");
        await response.body?.cancel();
        const next=range?Number(range[1])+1:0;
        if(next<=offset||next>offset+length||next>=st.size)throw Error("Invalid resumable upload acknowledgement");
        offset=next;continue;
      }
      if(!response.ok)throw Error("Google media upload failed ("+response.status+")");
      const result=await response.json() as {id?:string;size?:string;sha256Checksum?:string};
      if(!result.id||Number(result.size)!==st.size||result.sha256Checksum!==hash)throw Error("KRYSTA_INTEGRITY: Google media checksum mismatch");
      completed=true;offset=st.size;
    }
    const after=await handle.stat();
    if(!completed||after.size!==st.size||after.mtimeMs!==st.mtimeMs)throw Error("Media changed during upload");
  }finally{await handle.close();}
}

export type ArtworkFolder="Okładki"|"Banery"|"Ikony"|"Logotypy";
async function googleMediaParent(auth:{Authorization:string},game:GoogleGameFolder,category:GoogleCategory,folder?:ArtworkFolder){
  const parent=await googleGameCategory(auth,game,category);
  return folder?ensureDriveFolder(auth,folder,parent):parent;
}
async function artworkAuth(identity:string,signal:AbortSignal){
  signal.throwIfAborted();
  const g=(await read()).google;
  if(!g||await directCloudIdentity("google")!==identity)throw Error("Cloud account changed");
  return {Authorization:"Bearer "+(await getGoogleAccessToken(g)).access_token};
}
async function findArtworkFolder(auth:{Authorization:string},parent:string,name:string,signal:AbortSignal,gameKey?:string){
  const q="trashed = false and mimeType = '"+driveFolderType+"' and '"+driveEscape(parent)+"' in parents and "+(gameKey?"appProperties has { key='krystaGameKey' and value='"+gameKey+"' }":"name = '"+driveEscape(name)+"'");
  const r=await fetch("https://www.googleapis.com/drive/v3/files?"+new URLSearchParams({q,fields:"files(id),nextPageToken",pageSize:"2"}),{headers:auth,signal:AbortSignal.any([signal,AbortSignal.timeout(30000)]),redirect:"error"});
  if(!r.ok)throw Error("Google artwork folder lookup failed ("+r.status+")");
  const data=await r.json() as {files?:{id:string}[];nextPageToken?:string};
  if(!Array.isArray(data.files)||data.files.length>1||data.nextPageToken)throw Error("Ambiguous Google artwork folder");
  return data.files[0]?.id??null;
}
export async function latestGoogleArtworkManifest(identity:string,game:GoogleGameFolder,signal:AbortSignal){
  const auth=await artworkAuth(identity,signal);
  const root=await findArtworkFolder(auth,"root","Zapisy Krysta",signal);
  if(!root)return null;
  const gameFolder=await findArtworkFolder(auth,root,game.title,signal,game.key);
  if(!gameFolder)return null;
  const parent=await findArtworkFolder(auth,gameFolder,"Grafiki i miniatury",signal);
  if(!parent)return null;
  const q="trashed = false and '"+driveEscape(parent)+"' in parents and name contains 'Krysta-artwork-manifest-'";
  const response=await fetch("https://www.googleapis.com/drive/v3/files?"+new URLSearchParams({q,fields:"files(id,name,size,sha256Checksum)",orderBy:"createdTime desc",pageSize:"1"}),{headers:auth,signal:AbortSignal.any([signal,AbortSignal.timeout(30000)]),redirect:"error"});
  if(!response.ok)throw Error("Google artwork lookup failed ("+response.status+")");
  const file=((await response.json()) as {files?:{id:string;name:string;size:string;sha256Checksum:string}[]}).files?.[0];
  if(!file)return null;
  if(!/^Krysta-artwork-manifest-[a-f0-9-]+\.json$/.test(file.name)||Number(file.size)>256*1024||!file.sha256Checksum)throw Error("KRYSTA_INTEGRITY: Invalid artwork manifest");
  const content=await fetch("https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(file.id)+"?alt=media",{headers:auth,signal:AbortSignal.any([signal,AbortSignal.timeout(30000)]),redirect:"error"});
  if(!content.ok||!content.body)throw Error("Artwork manifest unavailable");
  const reader=content.body.getReader();const chunks:Uint8Array[]=[];let bytes=0;
  try{for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;if(bytes>256*1024)throw Error("Invalid artwork manifest");chunks.push(part.value);}}finally{await reader.cancel().catch(()=>{});}
  const body=Buffer.concat(chunks);
  if(body.length!==Number(file.size)||createHash("sha256").update(body).digest("hex")!==file.sha256Checksum)throw Error("KRYSTA_INTEGRITY: Artwork manifest checksum mismatch");
  return {hash:file.sha256Checksum,data:JSON.parse(body.toString("utf8")) as unknown};
}
export async function downloadGoogleArtworkFile(identity:string,game:GoogleGameFolder,folder:ArtworkFolder,hash:string,destination:string,signal:AbortSignal){
  if(!/^[a-f0-9]{64}$/.test(hash))throw Error("Invalid artwork hash");
  const auth=await artworkAuth(identity,signal);
  const parent=await googleMediaParent(auth,game,"Grafiki i miniatury",folder);
  const q="trashed = false and '"+driveEscape(parent)+"' in parents and appProperties has { key='krystaMediaHash' and value='"+hash+"' }";
  const lookup=await fetch("https://www.googleapis.com/drive/v3/files?"+new URLSearchParams({q,fields:"files(id,size,sha256Checksum)",pageSize:"100"}),{headers:auth,signal:AbortSignal.any([signal,AbortSignal.timeout(30000)]),redirect:"error"});
  if(!lookup.ok)throw Error("Google artwork lookup failed ("+lookup.status+")");
  const item=((await lookup.json()) as {files?:{id:string;size:string;sha256Checksum:string}[]}).files?.find(f=>f.sha256Checksum===hash);
  if(!item)throw Error("KRYSTA_INTEGRITY: Artwork file missing");
  const response=await fetch("https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(item.id)+"?alt=media",{headers:auth,signal,redirect:"error"});
  if(!response.ok||!response.body)throw Error("Artwork download failed");
  const out=await fs.open(destination,"wx");const reader=response.body.getReader();const sha=createHash("sha256");let size=0;
  try{for(;;){signal.throwIfAborted();const part=await reader.read();if(part.done)break;size+=part.value.length;if(size>Number(item.size))throw Error("Invalid artwork size");sha.update(part.value);await out.writeFile(part.value);}
    if(size!==Number(item.size)||sha.digest("hex")!==hash)throw Error("KRYSTA_INTEGRITY: Artwork checksum mismatch");
  }finally{await reader.cancel().catch(()=>{});await out.close();}
}

/** Read existing achievement backup objects only. Never creates folders or changes Drive files. */
export async function readGoogleAchievementBackups(identity: string, gameKey: string, signal: AbortSignal) {
  const g = (await read()).google;
  if (!g || await directCloudIdentity("google") !== identity || !/^steam:\d+$/.test(gameKey))
    throw Error("Cloud account or game changed");
  const remoteKey = createHash("sha256").update(gameKey).digest("hex");
  const token = await getGoogleAccessToken(g);
  const headers = {Authorization: "Bearer " + token.access_token};
  const guard = async () => {
    signal.throwIfAborted();
    if (await directCloudIdentity("google") !== identity) throw Error("Cloud account changed");
  };
  const maxBytes = 2 * 1024 * 1024;
  const readJson = async (url: string): Promise<unknown> => {
    await guard();
    const response = await fetch(url, {headers, redirect:"error", signal:AbortSignal.any([signal, AbortSignal.timeout(10000)])});
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(()=>{});
      throw Error("Google achievement restore failed (HTTP " + response.status + ")");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const {done,value} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) throw Error("Achievement backup exceeds restore limit");
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(()=>{}); }
    await guard();
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  };
  type DriveFile = {id:string; appProperties?:{krystaMetadataHash?:string}};
  const list = async (q:string, limit=100): Promise<DriveFile[]> => {
    const result = await readJson("https://www.googleapis.com/drive/v3/files?" + new URLSearchParams({
      q, fields:"files(id,appProperties),nextPageToken", pageSize:String(limit), orderBy:"modifiedTime desc",
    })) as {files?:DriveFile[];nextPageToken?:string};
    if (!Array.isArray(result.files) || result.files.some(f=>!f || !/^[a-zA-Z0-9_-]{1,200}$/.test(f.id)))
      throw Error("Invalid Google Drive file list");
    return result.files;
  };
  const folder = "trashed = false and mimeType = '" + driveFolderType + "' and ";
  const roots = await list(folder + "'root' in parents and name = 'Zapisy Krysta'");
  if (!roots.length) return [];
  if (roots.length !== 1) throw Error("Ambiguous Google backup folder");
  const games = await list(folder + "'" + roots[0].id + "' in parents and appProperties has { key='krystaGameKey' and value='" + remoteKey + "' }");
  if (!games.length) return [];
  if (games.length !== 1) throw Error("Ambiguous Google game folder");
  const categories = await list(folder + "'" + games[0].id + "' in parents and name = 'Osiągnięcia'");
  if (!categories.length) return [];
  if (categories.length !== 1) throw Error("Ambiguous achievement folder");
  const objects = await list("trashed = false and '" + categories[0].id + "' in parents and appProperties has { key='krystaKind' and value='achievement-backup-v1' }", 20);
  const {parseCloudAchievementBackup,mergeRestoredUnlocks} = await import("@main/services/achievements/cloud-achievement-restore-data");
  let unlocked: ReturnType<typeof parseCloudAchievementBackup> = [];
  for (const object of objects) {
    const data = await readJson("https://www.googleapis.com/drive/v3/files/" + object.id + "?alt=media");
    const hash = object.appProperties?.krystaMetadataHash;
    if (hash) {
      const raw = (data as {games?:{unlocked?:unknown}[]})?.games?.[0]?.unlocked;
      if (!/^[a-f0-9]{64}$/.test(hash) || !Array.isArray(raw) || createHash("sha256").update(JSON.stringify(raw)).digest("hex") !== hash)
        throw Error("Achievement backup checksum mismatch");
    }
    unlocked = mergeRestoredUnlocks(unlocked, parseCloudAchievementBackup(data, gameKey));
  }
  await guard();
  return unlocked;
}
