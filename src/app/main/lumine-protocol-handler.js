const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const application = require("./application-protocol");
const { mediaPath } = require("../media-url");

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative !== "" &&
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative)
  );
}

function resourcePathname(url) {
  const pathname = decodeURIComponent(url.pathname);
  if (pathname.includes("\\") || pathname.includes("\0")) return null;
  const segments = pathname.slice(1).split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  return segments.join(path.sep);
}

// Chromium's file: loader slices the body but returns 200 even for a range.
// Audio and video seek using a single byte range. Only these requests need
// the total file size. Ordinary images keep Electron's native body relay.
function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || !size) return null;
  const [, from, to] = match;
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
  return start <= end ? { start, end, size } : null;
}

// Use one canonicalization API for both paths. Windows' synchronous realpath
// can preserve 8.3 names while the asynchronous API expands them.
function directory(root) {
  return { root, realRoot: fs.promises.realpath(root).catch(() => null) };
}

// For thumbnails a second trip through Chromium costs more than the read.
// Limit direct reads across all windows, including while a file is growing.
const imageTypes = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".svg", "image/svg+xml"],
  [".avif", "image/avif"],
]);
const imageByteLimit = 128 * 1024;
const imageReadLimit = 32;
let imageReads = 0;

async function smallImage(file, type, current) {
  const stat = await fs.promises.stat(file);
  if (
    !current() ||
    !stat.isFile() ||
    !stat.size ||
    stat.size > imageByteLimit ||
    imageReads >= imageReadLimit
  )
    return;

  imageReads++;
  try {
    await using handle = await fs.promises.open(file, "r");
    // One extra byte detects growth. Let the native loader retry a short or
    // changed file instead of publishing a prefix as a complete image.
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead !== stat.size) return;
    return new Response(bytes.subarray(0, bytesRead), {
      headers: { "Content-Type": type, "Content-Length": String(bytesRead) },
    });
  } finally {
    imageReads--;
  }
}

// Keep large files, media ranges and other types on Electron's native relay.
async function serveFile(session, file, request, current) {
  const requested = request.method === "GET" && request.headers.get("Range");
  let range, response;
  if (requested) {
    const { size } = await fs.promises.stat(file);
    if (!current()) return Response.error();
    range = byteRange(requested, size);
    if (!range)
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${size}` },
      });
  } else if (request.method === "GET") {
    const type = imageTypes.get(path.extname(file).toLowerCase());
    if (type) {
      response = await smallImage(file, type, current);
      if (!current()) return Response.error();
    }
  }
  response ??= await session.fetch(pathToFileURL(file).href, {
    method: request.method,
    headers: range ? { Range: `bytes=${range.start}-${range.end}` } : {},
  });
  if (!current()) {
    await response.body?.cancel();
    return Response.error();
  }
  const { headers } = response;
  headers.set("Access-Control-Allow-Origin", application.origin);
  headers.set("Cache-Control", "no-store");
  headers.set("Accept-Ranges", "bytes");
  if (range && response.status === 200) {
    const { start, end, size } = range;
    headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    headers.set("Content-Length", String(end - start + 1));
    return new Response(response.body, { status: 206, headers });
  }
  return response;
}

// Only the public application files can use an unrestricted native directory
// source. All private roots require the browser's real request initiator.
module.exports = class LumineProtocolHandler {
  constructor({ session, assetsPath, resourcePath, safeMode = false }) {
    this.session = session;
    this.packages = new Map();
    this.packageHosts = new Map();
    this.beginGeneration({ resourcePath, safeMode });
    const root = path.resolve(assetsPath);
    fs.mkdirSync(root, { recursive: true });
    this.assets = directory(root);
    for (const scheme of ["lumine", "lumine-assets", "lumine-media"])
      session.protocol.handle(scheme, (request) => this.handleRequest(request));
  }

  // A development restart can select another checkout in the same window.
  // Replace the source before navigation takes its immutable route snapshot.
  setApplicationRoot(resourcePath) {
    const root = path.resolve(resourcePath);
    if (this.resourcePath === root) return;
    const { protocol } = this.session;
    if (this.resourcePath) protocol.unhandle(application.scheme);
    this.resourcePath = null;
    protocol.registerSource(application.scheme, application.applicationSource(root));
    this.resourcePath = root;
  }

  beginGeneration({ resourcePath = this.resourcePath, safeMode = this.safeMode } = {}) {
    this.setApplicationRoot(resourcePath);
    this.safeMode = safeMode;
    this.packages.clear();
    this.packageHosts.clear();
    this.mediaKey = crypto.randomBytes(32).toString("base64url");
    this.generation = crypto.randomUUID();
    return this.generation;
  }

  updatePackage({ generation, action, name, root, owner, entries }) {
    if (generation !== this.generation) return false;
    if (action === "add-batch") {
      if (!Array.isArray(entries)) throw new TypeError("Expected package resource entries");
      // Validate the entire publication before starting any I/O or replacing
      // a live route. Entries cannot override the enclosing generation.
      const prepared = Array.from(entries, (entry) => this.#prepareRegistration(entry));
      for (const entry of prepared) this.#publish(entry);
      return true;
    }
    if (action === "remove") {
      const host = this.#packageHost(name);
      // An old asynchronous unload must not erase a replacement generation.
      const pack = this.packages.get(name);
      if (pack?.owner === owner) {
        this.packages.delete(name);
        if (host && this.packageHosts.get(host) === pack) this.packageHosts.delete(host);
      }
      return true;
    }
    if (action !== "add") throw new TypeError("Unknown package resource action");
    this.#publish(this.#prepareRegistration({ name, root, owner }));
    return true;
  }

  #packageHost(name) {
    if (typeof name !== "string" || !name)
      throw new TypeError("A package resource needs a package name");
    // Scoped package names are valid identities but cannot be URL hostnames.
    return /^[a-z0-9][a-z0-9._-]*$/i.test(name) ? name.toLowerCase() : null;
  }

  #prepareRegistration({ name, root, owner }) {
    const host = this.#packageHost(name);
    if (typeof root !== "string" || !path.isAbsolute(root) || typeof owner !== "string" || !owner) {
      throw new TypeError("A package resource needs an absolute root");
    }
    root = path.resolve(root);
    if (this.safeMode && !isInside(path.join(this.resourcePath, "node_modules"), root)) {
      throw new Error("Safe mode only serves bundled package resources");
    }
    return { name, root, owner, host };
  }

  #publish({ name, root, owner, host }) {
    const pack = { name, ...directory(root), owner };
    this.packages.set(name, pack);
    if (host) this.packageHosts.set(host, pack);
  }

  #directory(url) {
    if (url.protocol === "lumine-assets:" && url.hostname === "local") return this.assets;
    if (url.protocol === "lumine:") return this.packageHosts.get(url.hostname.toLowerCase());
  }

  async handleRequest(request) {
    try {
      if (request.method !== "GET" && request.method !== "HEAD") return Response.error();
      // Origin and Referer headers cannot identify an opaque preview. Use
      // Electron's native initiatorOrigin, absent on browser-initiated work.
      const { initiatorOrigin } = request;
      if (initiatorOrigin !== undefined && initiatorOrigin !== application.origin)
        return Response.error();
      const url = new URL(request.url);
      if (url.username || url.password || url.port || !this.generation) return Response.error();
      const generation = this.generation;
      if (url.protocol === "lumine-media:") {
        if (initiatorOrigin !== application.origin) return Response.error();
        const file = mediaPath(url, this.mediaKey);
        if (!file) return Response.error();
        const response = await serveFile(
          this.session,
          file,
          request,
          () => this.generation === generation,
        );
        if (response.ok)
          response.headers.set(
            "Content-Security-Policy",
            "default-src 'none'; frame-ancestors 'none'; sandbox",
          );
        return response;
      }

      const source = this.#directory(url);
      const relativePath = resourcePathname(url);
      if (!source || !relativePath) return Response.error();
      const candidate = path.resolve(source.root, relativePath);
      if (!isInside(source.root, candidate)) return Response.error();
      const [realRoot, realPath] = await Promise.all([
        source.realRoot,
        fs.promises.realpath(candidate),
      ]);
      // A replacement or navigation can race either I/O operation.
      const current = () => this.generation === generation && this.#directory(url) === source;
      if (!realRoot || !isInside(realRoot, realPath) || !current()) return Response.error();
      return await serveFile(this.session, realPath, request, current);
    } catch {
      return Response.error();
    }
  }

  dispose() {
    this.packages.clear();
    this.packageHosts.clear();
    this.generation = null;
    this.mediaKey = null;
    for (const { scheme } of application.schemes) this.session.protocol.unhandle(scheme);
  }
};
