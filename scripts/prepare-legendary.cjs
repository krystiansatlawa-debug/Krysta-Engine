const { createHash, randomUUID } = require("node:crypto");
const { createReadStream, createWriteStream } = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const manifest = require("../src/shared/legendary-manifest.json");

const DOWNLOAD_TIMEOUT_MS = 60_000;
// Build checks allow cold PyInstaller/macOS library validation to complete.
const VERSION_TIMEOUT_MS = 60_000;
const VERSION_MAX_OUTPUT_BYTES = 64 * 1024;
const execFileAsync = promisify(execFile);

function getLegendaryArtifact(platform, arch) {
  if (!["linux", "win32", "darwin"].includes(platform)) {
    throw new Error(`Unsupported Legendary platform: ${platform}`);
  }

  if (arch !== "x64" && arch !== "arm64") {
    throw new Error(`Unsupported Legendary architecture: ${arch}`);
  }

  const artifact = manifest.artifacts?.[platform]?.[arch];
  if (!artifact || !/^[a-f0-9]{64}$/.test(artifact.sha256)) {
    throw new Error(`Invalid Legendary artifact manifest: ${platform}/${arch}`);
  }

  return artifact;
}

async function sha256File(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

async function hasExpectedChecksum(filePath, expectedChecksum) {
  try {
    return (await sha256File(filePath)) === expectedChecksum;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

// GitHub release redirects can contain expired cached signed asset URLs.
async function fetchArtifactWithRetry(source) {
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const url = new URL(source);
    if (url.hostname === "github.com" && url.pathname.includes("/releases/download/")) {
      url.searchParams.set("krysta_download", randomUUID());
    }
    const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    let response;
    try {
      response = await fetch(url.toString(), {
        signal,
        headers: { "Cache-Control": "no-cache", "User-Agent": "Krysta-Engine" },
      });
    } catch (error) {
      if (attempt === maxAttempts) throw error;
      console.warn(`Legendary download connection failed; retry ${attempt}/${maxAttempts - 1}`);
    }
    if (response) {
      if (response.ok && response.body) return { response, signal };
      const status = response.status;
      if (response.body) await response.body.cancel().catch(() => {});
      const transient = [408, 429, 618].includes(status) || status >= 500;
      if (!transient || attempt === maxAttempts)
        throw new Error(`Legendary download failed: HTTP ${status}`);
      console.warn(`Legendary download HTTP ${status}; retry ${attempt}/${maxAttempts - 1}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
  }
  throw new Error("Legendary download attempts exhausted");
}

async function downloadVerifiedArtifact(
  artifact,
  filePath,
  executable = false
) {
  if (await hasExpectedChecksum(filePath, artifact.sha256)) {
    // Verified public binary: shared installs need read/execute access; only the owner can write.
    if (executable) await fs.chmod(filePath, 0o755); // NOSONAR
    return true;
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.download-${randomUUID()}`;

  try {
    const { response, signal } = await fetchArtifactWithRetry(artifact.url);

    await pipeline(
      Readable.fromWeb(response.body),
      createWriteStream(temporaryPath, { flags: "wx", mode: 0o600 }),
      { signal }
    );

    if (!(await hasExpectedChecksum(temporaryPath, artifact.sha256)))
      throw new Error("Legendary runtime checksum mismatch");

    // Verified public binary: shared installs need read/execute access; only the owner can write.
    if (executable) await fs.chmod(temporaryPath, 0o755); // NOSONAR
    try {
      await fs.rename(temporaryPath, filePath);
    } catch (error) {
      // A concurrent preparation may have installed the same verified artifact.
      if (!(await hasExpectedChecksum(filePath, artifact.sha256))) throw error;
    }
    return false;
  } finally {
    await fs.rm(temporaryPath, { force: true });
  }
}

async function prepareLegendary({
  projectDir = path.resolve(__dirname, ".."),
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const artifact = getLegendaryArtifact(platform, arch);
  if (platform === "linux") {
    const { prepareLinuxLegendary } = require("./legendary-linux-runtime.cjs");
    const result = await prepareLinuxLegendary({
      projectDir,
      arch,
      artifact,
      download: downloadVerifiedArtifact,
      sha256File,
    });
    const {
      prepareManagedLegendary,
    } = require("./legendary-managed-runtime.cjs");
    await prepareManagedLegendary({
      projectDir,
      platform,
      arch,
      download: downloadVerifiedArtifact,
      sha256File,
    });
    return result;
  }

  const binaryPath = path.join(
    projectDir,
    "legendary",
    platform,
    arch,
    artifact.fileName
  );
  const cached = await downloadVerifiedArtifact(
    artifact,
    binaryPath,
    platform === "darwin"
  );
  if (platform === "win32") {
    const {
      prepareManagedLegendary,
    } = require("./legendary-managed-runtime.cjs");
    const {
      prepareEpicProcessSupervisor,
    } = require("./prepare-epic-process-supervisor.cjs");
    await prepareManagedLegendary({
      projectDir,
      platform,
      arch,
      download: downloadVerifiedArtifact,
      sha256File,
    });
    await prepareEpicProcessSupervisor({ projectDir, platform, arch });
  }
  return { binaryPath, cached, platform, arch };
}

async function verifyLegendaryVersion(
  binaryPath,
  expectedVersion = manifest.version
) {
  const { stdout } = await execFileAsync(binaryPath, ["--version"], {
    shell: false,
    windowsHide: true,
    timeout: VERSION_TIMEOUT_MS,
    maxBuffer: VERSION_MAX_OUTPUT_BYTES,
  });
  const version = /legendary version ["']([^"']+)["']/i.exec(stdout)?.[1];
  if (version !== expectedVersion) {
    throw new Error(`Unexpected Legendary version: ${version || "unknown"}`);
  }
  return version;
}

function parseArguments(args) {
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const name = args[index];
    if (name !== "--platform" && name !== "--arch") {
      throw new Error(`Unknown Legendary preparation argument: ${name}`);
    }
    const value = args[++index];
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for ${name}`);
    }
    options[name.slice(2)] = value;
  }
  return options;
}

async function main() {
  const result = await prepareLegendary(parseArguments(process.argv.slice(2)));
  // Never execute a foreign-platform/architecture binary on the build machine.
  if (result.platform === process.platform && result.arch === process.arch) {
    await verifyLegendaryVersion(result.binaryPath);
  }
  console.log(
    `Legendary ${manifest.version} prepared for ${result.platform}/${result.arch}${result.cached ? " (cache verified)" : ""}.`
  );
}

module.exports = {
  getLegendaryArtifact,
  prepareLegendary,
  sha256File,
  verifyLegendaryVersion,
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
