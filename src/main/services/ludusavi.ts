import type { GameShop, LudusaviBackup, LudusaviConfig } from "@types";

import { app } from "electron";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import cp from "node:child_process";
import { SystemPath } from "./system-path";

export class Ludusavi {
  private static ludusaviResourcesPath = app.isPackaged
    ? path.join(process.resourcesPath, "ludusavi")
    : path.join(__dirname, "..", "..", "ludusavi");

  private static configPath = path.join(
    SystemPath.getPath("userData"),
    "ludusavi"
  );
  private static binaryName =
    process.platform === "win32" ? "ludusavi.exe" : "ludusavi";

  private static binaryPath = path.join(this.configPath, this.binaryName);
  private static lastManifestAttempt = 0;
  private static manifestUpdateArgs(): string[] {
    const now=Date.now();
    if(now-this.lastManifestAttempt<30*60_000)return [];
    this.lastManifestAttempt=now;
    return ["--try-manifest-update"];
  }

  public static async getConfig() {
    await this.copyConfigFileToUserData();
    const file = path.join(this.configPath, "config.yaml");
    const config = (YAML.parse(fs.readFileSync(file, "utf-8")) ?? {}) as LudusaviConfig;
    config.customGames ??= [];
    config.manifest ??= { enable: true, secondary: [] };
    config.manifest.secondary ??= [];
    const alternateUrl = "https://raw.githubusercontent.com/DogancanYr/ludusavi-piracy-manifest/main/Piracy-manifest.yaml";
    let changed = !config.manifest.enable;
    config.manifest.enable = true;
    if (process.platform === "win32" && !config.manifest.secondary.some(entry => entry.url === alternateUrl)) {
      config.manifest.secondary.push({ url: alternateUrl, enable: true });
      changed = true;
    }
    // Explicit current upstream manifest URL, including existing installations.
    const officialUrl = "https://raw.githubusercontent.com/mtkennerly/ludusavi-manifest/refs/heads/data/data/manifest.yaml";
    const official = config.manifest.secondary.find(entry => entry.url === officialUrl);
    if (!official) {
      config.manifest.secondary.push({ url: officialUrl, enable: true });
      changed = true;
    } else if (!official.enable) {
      official.enable = true;
      changed = true;
    }
    if (changed) fs.writeFileSync(file, YAML.stringify(config));
    return config;
  }

  public static async copyConfigFileToUserData() {
    if (!fs.existsSync(path.join(this.configPath, "config.yaml"))) {
      fs.mkdirSync(this.configPath, { recursive: true });

      fs.cpSync(
        path.join(this.ludusaviResourcesPath, "config.yaml"),
        path.join(this.configPath, "config.yaml")
      );
    }
  }

  public static async copyBinaryToUserData() {
    if (!fs.existsSync(this.binaryPath)) {
      fs.cpSync(
        path.join(this.ludusaviResourcesPath, this.binaryName),
        this.binaryPath
      );
    }
  }

  public static async backupGame(
    _shop: GameShop,
    objectId: string | string[],
    backupPath?: string | null,
    winePrefix?: string | null,
    preview?: boolean,
    signal?: AbortSignal
  ): Promise<LudusaviBackup> {
    return new Promise((resolve, reject) => {
      const args = [
        "--config",
        this.configPath,
        ...this.manifestUpdateArgs(),
        "backup",
        ...(Array.isArray(objectId) ? objectId : [objectId]),
        "--api",
        "--force",
        "--no-cloud-sync",
      ];

      if (preview) args.push("--preview");
      if (backupPath) args.push("--path", backupPath);
      if (winePrefix) args.push("--wine-prefix", winePrefix);

      cp.execFile(
        this.binaryPath,
        args,
        { signal, ...(preview ? {timeout:30000} : {}), windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
        (err: cp.ExecFileException | null, stdout: string) => {
          if (err) {
            return reject(err);
          }

          try {
            resolve(JSON.parse(stdout) as LudusaviBackup);
          } catch (error) {
            reject(error);
          }
        }
      );
    });
  }

  public static async getAlternateSavePreview(shop: GameShop, titles: string[], signal?: AbortSignal) {
    await this.getConfig();
    await this.copyBinaryToUserData();
    return this.backupGame(shop, titles, null, null, true, signal);
  }

  public static async findTitle(shop: GameShop, title: string, id: string, signal?: AbortSignal): Promise<string | null> {
    await this.getConfig();
    await this.copyBinaryToUserData();
    const args = ["--config", this.configPath, ...this.manifestUpdateArgs(), "find", "--backup", "--multiple"];
    if (shop === "steam" && /^\d+$/.test(id)) args.push("--steam-id", id);
    else if (String(shop) === "gog" && /^\d+$/.test(id)) args.push("--gog-id", id);
    if (title.trim()) args.push("--normalized", "--", title);
    else if (args.length === 6) return null;
    return new Promise((resolve, reject) => {
      cp.execFile(this.binaryPath, args, { signal, timeout: 15000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
        if (error) return reject(error);
        const titles = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        resolve(titles.length === 1 ? titles[0] : null);
      });
    });
  }

  public static async getBackupPreview(
    _shop: GameShop,
    objectId: string,
    winePrefix?: string | null,
    signal?: AbortSignal
  ): Promise<LudusaviBackup | null> {
    const config = await this.getConfig();

    await this.copyBinaryToUserData();
    // Older bundled binaries may reject newer CLI flags. A preview is read-only.
    const backupData = await this.backupGame(
      _shop, objectId, null, winePrefix, true, signal
    ).catch(async (error) => {
      signal?.throwIfAborted();
      console.warn("[Krysta Cloud] Modern Ludusavi preview failed; trying legacy preview", error instanceof Error ? error.message : String(error));
      const args = ["--config", this.configPath, "backup", objectId, "--api", "--force", "--preview"];
      if (winePrefix) args.push("--wine-prefix", winePrefix);
      return new Promise<LudusaviBackup>((resolve, reject) => {
        cp.execFile(this.binaryPath, args, { signal, timeout: 30000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
          if (err) {
            console.warn("[Krysta Cloud] Legacy Ludusavi preview failed", stderr || err.message);
            return reject(err);
          }
          try { resolve(JSON.parse(stdout) as LudusaviBackup); }
          catch (parseError) { reject(parseError); }
        });
      });
    });

    const customGame = config.customGames.find(
      (game) => game.name === objectId
    );

    return {
      ...backupData,
      customBackupPath: customGame?.files[0] || null,
    };
  }

  static async addCustomGame(title: string, savePath: string | null) {
    const config = await this.getConfig();
    const filteredGames = config.customGames.filter(
      (game) => game.name !== title
    );

    if (savePath) {
      filteredGames.push({
        name: title,
        files: [savePath],
        registry: [],
      });
    }

    config.customGames = filteredGames;

    fs.writeFileSync(
      path.join(this.configPath, "config.yaml"),
      YAML.stringify(config)
    );
  }
}
