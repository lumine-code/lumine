"use strict";

const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { fileURLToPath, pathToFileURL } = require("node:url");
const { githubReleaseRequest } = require("./github-release-request");

const releases =
  "https://api.github.com/repos/electron-userland/electron-builder-binaries/releases";
const maximumArchiveSize = 256 * 1024 * 1024;
const requestAttempts = 3;
const transientNetworkCodes = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

async function requestNsisRelease(fetch, url, kind, { wait, report, ...options }) {
  const { signal } = options;
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    let response;
    let failure;
    try {
      // Start again at the API on retry so storage gets a fresh signed URL.
      response = await githubReleaseRequest(fetch, url, options);
    } catch (error) {
      signal?.throwIfAborted();
      const code = error?.cause?.code ?? error?.code;
      if (attempt === requestAttempts || !transientNetworkCodes.has(code)) throw error;
      failure = code;
    }

    if (response) {
      if (response.ok && !signal?.aborted) return response;
      // An already failed body can reject cancellation. Preserve the HTTP status.
      await response.body?.cancel().catch(() => {});
      signal?.throwIfAborted();
      const { status } = response;
      failure = `HTTP ${status}`;
      const transient = status === 408 || status === 429 || (status >= 500 && status <= 599);
      if (attempt === requestAttempts || !transient) {
        throw new Error(`Official NSIS release ${kind} ${failure}`);
      }
    }

    const backoff = 2000 * attempt;
    report(
      `Retrying the official NSIS release ${kind} request in ${backoff / 1000}s (${attempt + 1}/${requestAttempts}) after ${failure}.`,
    );
    await wait(backoff, undefined, { signal });
  }
}

// Keep the builder's version, checksum and extraction. An explicit API token
// avoids a slow browser download for its one reviewed default bundle; anonymous
// requests retain the original path and its temporary-error recovery.
async function fixtureNsisCompiler({
  selector,
  resourcesDirectory,
  directory,
  signal,
  getMakeNsisPath,
  nsisChecksums,
  fetch = globalThis.fetch,
  env = process.env,
  report = () => {},
  wait = delay,
}) {
  // The builder may be using an explicitly configured HTTPS proxy. Native
  // fetch does not share that transport, so never bypass it with a direct API.
  const proxyConfigured = Object.entries(env).some(
    ([key, value]) => key.toUpperCase() === "HTTPS_PROXY" && value?.trim(),
  );
  const mirrorConfigured = [
    "NPM_CONFIG_ELECTRON_BUILDER_BINARIES_MIRROR",
    "npm_config_electron_builder_binaries_mirror",
    "npm_package_config_electron_builder_binaries_mirror",
    "ELECTRON_BUILDER_BINARIES_MIRROR",
  ].some((key) => env[key]?.trim());
  const reviewedVersion = "1.2.1";
  const reviewedArchive = "nsis-bundle-3.12.tar.gz";
  const bundledVersions = Object.entries(nsisChecksums)
    .filter(([, files]) => Object.keys(files).some((name) => name.startsWith("nsis-bundle-")))
    .map(([version]) => version);
  const apiFirst =
    env.GITHUB_TOKEN &&
    !proxyConfigured &&
    !mirrorConfigured &&
    (selector == null || selector === "latest" || selector === reviewedVersion) &&
    bundledVersions.length === 1 &&
    bundledVersions[0] === reviewedVersion &&
    /^[a-f0-9]{64}$/.test(nsisChecksums[reviewedVersion]?.[reviewedArchive] || "");
  let originalURL;
  let version;
  let filename;
  let checksum;
  if (apiFirst) {
    version = reviewedVersion;
    filename = reviewedArchive;
    checksum = nsisChecksums[version][filename];
    originalURL = `https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis@${version}/${filename}`;
  } else {
    let originalError;
    try {
      return await getMakeNsisPath(selector, resourcesDirectory);
    } catch (error) {
      originalError = error;
    }
    signal?.throwIfAborted();
    const match =
      /^Response code (408|429|5\d\d) \([^\r\n]*\) for (https:\/\/github\.com\/electron-userland\/electron-builder-binaries\/releases\/download\/nsis@([\d.]+)\/([^/?#\s]+))$/.exec(
        originalError?.message || "",
      );
    if (originalError?.name !== "HTTPError" || !match || proxyConfigured || mirrorConfigured)
      throw originalError;
    [, , originalURL, version, filename] = match;
    checksum = nsisChecksums[version]?.[filename];
    if (
      (selector != null && selector !== "latest" && selector !== version) ||
      !/^[a-f0-9]{64}$/.test(checksum || "") ||
      !/^nsis-bundle-[\d.]+\.tar\.gz$/.test(filename)
    ) {
      throw originalError;
    }
  }
  signal?.throwIfAborted();
  const realDirectory = await fs.realpath(directory);
  if (
    !path.isAbsolute(directory) ||
    realDirectory !== directory ||
    (await fs.lstat(directory)).isSymbolicLink()
  ) {
    throw new Error("NSIS recovery requires the owned fixture's real directory");
  }
  const tag = `nsis@${version}`;
  const requestOptions = { token: env.GITHUB_TOKEN, signal, report, wait };
  const metadata = await requestNsisRelease(
    fetch,
    `${releases}/tags/${encodeURIComponent(tag)}`,
    "metadata",
    {
      ...requestOptions,
      accept: "application/vnd.github+json",
    },
  );
  const release = await metadata.json();
  const assets = release.assets?.filter((asset) => asset.name === filename);
  if (release.tag_name !== tag || assets?.length !== 1) {
    throw new Error("The official NSIS release does not identify the requested archive");
  }
  const asset = assets[0];
  const browserURL = new URL(asset.browser_download_url);
  if (
    !Number.isSafeInteger(asset.id) ||
    asset.id <= 0 ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    asset.size > maximumArchiveSize ||
    browserURL.origin !== "https://github.com" ||
    browserURL.username ||
    browserURL.password ||
    browserURL.search ||
    browserURL.hash ||
    decodeURIComponent(browserURL.pathname) !== new URL(originalURL).pathname
  ) {
    throw new Error("The official NSIS release archive identity or size is invalid");
  }
  signal?.throwIfAborted();
  report(`Downloading ${filename} through the official GitHub release asset API.`);
  const response = await requestNsisRelease(fetch, `${releases}/assets/${asset.id}`, "archive", {
    ...requestOptions,
    accept: "application/octet-stream",
  });
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    signal?.throwIfAborted();
    size += chunk.length;
    if (size > asset.size) throw new Error("Official NSIS archive exceeds its declared size");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (size !== asset.size || createHash("sha256").update(bytes).digest("hex") !== checksum) {
    throw new Error("Official NSIS archive does not match the pinned builder checksum and size");
  }
  signal?.throwIfAborted();
  const archive = path.join(realDirectory, filename);
  await fs.writeFile(archive, bytes, { flag: "wx", signal });
  signal?.throwIfAborted();
  const fileURL = pathToFileURL(archive);
  // Builder 27's ToolsetCustom file path parser strips `file://` without URL
  // decoding. Round-trip a real file URL, then supply its required native path.
  const custom = { url: `file://${fileURLToPath(fileURL)}`, checksum, version };
  // The builder verifies this same archive checksum again before extraction;
  // its supported custom-toolset API still owns cache/extraction/compiler paths.
  return getMakeNsisPath(custom, resourcesDirectory);
}

module.exports = { fixtureNsisCompiler };
