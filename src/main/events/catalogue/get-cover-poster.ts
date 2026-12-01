import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import axios from "axios";
import sharp from "sharp";

import { registerEvent } from "../register-event";
import { ASSETS_PATH } from "@main/constants";
import { logger } from "@main/services";
import { parseCoverPosterRemoteUrl } from "./cover-poster-url";
import { isGameBoostBackgroundSyncPaused } from "@main/services/game-boost-background-sync";

const POSTER_DIR = path.join(ASSETS_PATH, "cover-posters");
const POSTER_VERSION = "v3";
const POSTER_MAX_SIZE = 600;
const MAX_SOURCE_BYTES = 1024 * 1024 * 64;
const MAX_REDIRECTS = 3;
const TRUSTED_REMOTE_URL_PATTERN =
  /^https:\/\/(?:[a-z0-9-]+\.)*(?:steamgriddb\.com|losbroxas\.org|steamstatic\.com|akamaihd\.net|launchbox-app\.com)(?::443)?\/[^\s]*$/i;

const inflightPosters = new Map<string, Promise<string | null>>();
const MAX_ACTIVE_POSTERS = 2;
const MAX_PENDING_POSTERS = 32;
let activePosters = 0;
const waitingPosters: (() => void)[] = [];
const negativePosters = new Map<string, number>();
const NEGATIVE_TTL_MS = 60_000;
const MAX_NEGATIVE_POSTERS = 256;

function rememberNegativePoster(key: string) {
  negativePosters.delete(key);
  negativePosters.set(key, Date.now() + NEGATIVE_TTL_MS);
  while (negativePosters.size > MAX_NEGATIVE_POSTERS) {
    const oldest = negativePosters.keys().next().value;
    if (oldest === undefined) break;
    negativePosters.delete(oldest);
  }
}

async function withPosterSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activePosters < MAX_ACTIVE_POSTERS) activePosters++;
  else await new Promise<void>(resolve => waitingPosters.push(resolve));
  try {
    return await task();
  } finally {
    const next = waitingPosters.shift();
    if (next) next();
    else activePosters--;
  }
}

const hashUrl = (url: string) =>
  crypto.createHash("sha256").update(url).digest("hex").slice(0, 32);

const detectAnimatedFromHeader = (head: Buffer): boolean | null => {
  if (head.length < 16) return null;

  if (
    head.toString("ascii", 0, 4) === "RIFF" &&
    head.toString("ascii", 8, 12) === "WEBP"
  ) {
    if (head.toString("ascii", 12, 16) !== "VP8X" || head.length < 21) {
      return false;
    }
    return (head[20] & 0x02) !== 0;
  }

  if (
    head[0] === 0x89 &&
    head.toString("ascii", 1, 4) === "PNG" &&
    head.length >= 8
  ) {
    return head.includes(Buffer.from("acTL", "ascii"));
  }

  return null;
};

interface RemoteDownload {
  buffer: Buffer;
  status: number;
}

const downloadRemote = async (
  url: URL,
  endByte?: number,
  redirectCount = 0
): Promise<RemoteDownload> => {
  const requestUrl = url.toString();
  if (!TRUSTED_REMOTE_URL_PATTERN.test(requestUrl)) {
    throw new Error("Untrusted cover poster URL");
  }

  const validatedUrl = parseCoverPosterRemoteUrl(requestUrl);
  if (!validatedUrl) throw new Error("Untrusted cover poster URL");

  const response = await axios.get<ArrayBuffer>(requestUrl, {
    responseType: "arraybuffer",
    headers:
      endByte === undefined ? undefined : { Range: `bytes=0-${endByte}` },
    timeout: 15_000,
    maxContentLength: MAX_SOURCE_BYTES,
    maxBodyLength: MAX_SOURCE_BYTES,
    maxRedirects: 0,
    validateStatus: (status) =>
      (status >= 200 && status < 300) || (status >= 300 && status < 400),
  });

  if (response.status >= 300) {
    if (redirectCount >= MAX_REDIRECTS || !response.headers.location) {
      throw new Error("Invalid cover poster redirect");
    }

    const redirectUrl = parseCoverPosterRemoteUrl(
      response.headers.location,
      validatedUrl
    );
    if (!redirectUrl) throw new Error("Untrusted cover poster redirect");

    return downloadRemote(redirectUrl, endByte, redirectCount + 1);
  }

  return {
    buffer: Buffer.from(response.data),
    status: response.status,
  };
};

const downloadRange = async (url: URL, endByte: number) => {
  const result = await downloadRemote(url, endByte);
  return { buffer: result.buffer, isPartial: result.status === 206 };
};

const downloadFull = async (url: URL) => (await downloadRemote(url)).buffer;

interface AnimatedSource {
  buffer: Buffer;
  headerAnimated: boolean | null;
}

const loadAnimatedSource = async (
  url: string
): Promise<AnimatedSource | null> => {
  if (url.startsWith("local:")) {
    const localPath = path.resolve(url.slice("local:".length));
    if (!localPath.startsWith(ASSETS_PATH + path.sep)) return null;
    const stats = await fs.promises.stat(localPath).catch(() => null);
    if (!stats?.isFile() || stats.size <= 0 || stats.size > MAX_SOURCE_BYTES) {
      return null;
    }
    const buffer = await fs.promises.readFile(localPath);
    return { buffer, headerAnimated: detectAnimatedFromHeader(buffer) };
  }

  const remoteUrl = parseCoverPosterRemoteUrl(url);
  if (!remoteUrl) {
    return null;
  }

  const { buffer: head, isPartial } = await downloadRange(remoteUrl, 4095);
  const headerAnimated = detectAnimatedFromHeader(head);

  if (headerAnimated === false) {
    return null;
  }

  const buffer = isPartial ? await downloadFull(remoteUrl) : head;
  return { buffer, headerAnimated };
};

const isAnimatedSource = async (source: AnimatedSource): Promise<boolean> => {
  if (source.headerAnimated !== null) {
    return source.headerAnimated;
  }

  const metadata = await sharp(source.buffer).metadata();
  return Boolean(metadata.pages && metadata.pages > 1);
};

const buildCoverPoster = async (url: string, posterPath: string): Promise<string | null> => {
  if (isGameBoostBackgroundSyncPaused()) return null;
  if ((await fs.promises.stat(posterPath).catch(() => null))?.isFile()) return `local:${posterPath}`;

  const source = await loadAnimatedSource(url).catch(() => null);
  if (!source) return null;

  if (!(await isAnimatedSource(source))) {
    return null;
  }
  if (isGameBoostBackgroundSyncPaused()) return null;

  await fs.promises.mkdir(POSTER_DIR, { recursive: true });

  const poster = await sharp(source.buffer, { pages: 1, limitInputPixels: 32_000_000 })
    .resize({
      width: POSTER_MAX_SIZE,
      height: POSTER_MAX_SIZE,
      fit: "inside",
      withoutEnlargement: true,
    })
    .webp({ quality: 82 })
    .toBuffer();

  const temp = `${posterPath}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temp, poster, { flag: "wx" });
    await fs.promises.rename(temp, posterPath);
  } finally {
    await fs.promises.unlink(temp).catch(() => {});
  }

  return `local:${posterPath}`;
};

export const getCoverPoster = async (url: string): Promise<string | null> => {
  if (typeof url !== "string" || !url || url.length > 8192) return null;

  // A changed local source must not reuse an old generated poster.
  let key = url;
  if (url.startsWith("local:")) {
    const localPath = path.resolve(url.slice("local:".length));
    if (!localPath.startsWith(ASSETS_PATH + path.sep)) return null;
    const stat = await fs.promises.stat(localPath).catch(() => null);
    if (!stat?.isFile()) return null;
    key = JSON.stringify([url, stat.size, stat.mtimeMs]);
  }
  const posterPath = path.join(POSTER_DIR, `${hashUrl(key)}-${POSTER_VERSION}.webp`);
  // Existing on-disk posters bypass the conversion queue entirely.
  if ((await fs.promises.stat(posterPath).catch(() => null))?.isFile()) return `local:${posterPath}`;
  if (isGameBoostBackgroundSyncPaused()) return null;
  if ((negativePosters.get(key) ?? 0) > Date.now()) return null;
  negativePosters.delete(key);
  const existing = inflightPosters.get(key);
  if (existing !== undefined) return existing;
  if (inflightPosters.size >= MAX_PENDING_POSTERS) return null;

  const request = withPosterSlot(() => buildCoverPoster(url, posterPath))
    .then(result => {
      if (!result && !isGameBoostBackgroundSyncPaused()) rememberNegativePoster(key);
      return result;
    })
    .catch((error) => {
      logger.warn("Failed to build cover poster", error);
      return null;
    })
    .finally(() => {
      inflightPosters.delete(key);
    });

  inflightPosters.set(key, request);
  return request;
};

const getCoverPosterEvent = async (
  _event: Electron.IpcMainInvokeEvent,
  url: string
) => getCoverPoster(url);

registerEvent("getCoverPoster", getCoverPosterEvent);
