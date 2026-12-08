// Runs the benchmark in a fresh normal Lumine window, never the spec renderer.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const crypto = require("node:crypto");
const { spawn, execFileSync } = require("node:child_process");
const iconv = require("iconv-lite");

const ROOT = path.resolve(__dirname, "..");
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const HELP = `Usage: node script/run-large-document-benchmark.js [options]
  --input PATH          Optional external file; read only, never saved
  --output DIRECTORY    Fresh result directory (default: a new system temporary directory)
  --link DIRECTORY      Link a package checkout into the isolated profile; repeatable
  --packages NAMES      Comma-separated additional package names to activate
  --samples NUMBER      Edits at each of start/middle/end (default: 30, or 3 for --syntax)
  --interval-ms NUMBER  Absolute input spacing (default: 33.333)
  --rows NUMBER         Generated rows without --input (default: 300100, or 88000 for --syntax)
  --sparse PATTERN      Sparse regex (default: generated fixture sentinel)
  --sparse-flags FLAGS  Sparse regex flags (default: g)
  --dense PATTERN       Dense regex (default: .)
  --dense-flags FLAGS   Dense regex flags (default: gu)
  --timeout-ms NUMBER   Overall renderer deadline (default: 600000)
  --syntax MODE         JavaScript syntax comparison: auto or enabled
  --workflows           Run editing/selection/clipboard/search correctness sequences
  --plan                Validate arguments and report the sanitized plan without launching
  --help                Show this help

Only results.json is intended for sharing. The isolated profile is local runtime state.
See benchmark/large-document-benchmark.md and docs/large-document-editing.md.
`;

function parse(argv) {
  const options = { link: [] };
  const known = new Set([
    "input",
    "output",
    "link",
    "packages",
    "samples",
    "interval-ms",
    "rows",
    "sparse",
    "sparse-flags",
    "dense",
    "dense-flags",
    "timeout-ms",
    "syntax",
  ]);
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index].replace(/^--/, "");
    if (["help", "plan", "workflows"].includes(key)) {
      options[key] = true;
      continue;
    }
    if (!known.has(key) || !argv[index + 1] || argv[index + 1].startsWith("--"))
      throw new Error("Invalid or incomplete benchmark option");
    const value = argv[++index];
    if (key === "link") options.link.push(path.resolve(value));
    else options[key] = value;
  }
  return options;
}

async function digestFile(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function digestInput(file, encoding) {
  const bytes = crypto.createHash("sha256"),
    text = crypto.createHash("sha256");
  const decoder = iconv.getDecoder(encoding, { stripBOM: false });
  for await (const chunk of fs.createReadStream(file)) {
    bytes.update(chunk);
    text.update(Buffer.from(decoder.write(chunk), "utf16le"));
  }
  text.update(Buffer.from(decoder.end() || "", "utf16le"));
  return { bytesSha256: bytes.digest("hex"), decodedUtf16leSha256: text.digest("hex") };
}

function symbolicCode(error, fallback = "BENCHMARK_FAILED") {
  for (const value of [error?.code, error?.message])
    if (typeof value === "string" && /^[A-Z][A-Z0-9_]{1,127}$/.test(value)) return value;
  return fallback;
}

function recoverProgress(report, file) {
  if (!file || report.measurements) return;
  try {
    if (fs.statSync(file).size > 16 * 1024 * 1024) throw new Error("BENCHMARK_PROGRESS_TOO_LARGE");
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || !Array.isArray(value.cases))
      throw new Error("BENCHMARK_PROGRESS_INVALID");
    report.measurements = value;
  } catch (error) {
    report.progressReadFailure = { code: symbolicCode(error, "BENCHMARK_PROGRESS_UNREADABLE") };
  }
}

async function captureInputState(file, hashBefore = false) {
  if (!file) return null;
  const stat = fs.statSync(file);
  // A cold performance run deliberately does not warm the filesystem cache.
  return { stat, sha256: hashBefore ? await digestFile(file) : null };
}

async function finalizeEvidence(
  report,
  { inputFile, inputBefore, sourceLocations },
  sourceFingerprint = fingerprint,
) {
  const fail = (error) => {
    const failure = { code: symbolicCode(error, "BENCHMARK_VERIFICATION_FAILED") };
    report.status = "failed";
    report.failure ??= failure;
    (report.validationFailures ??= []).push(failure);
  };
  if (inputFile && inputBefore) {
    report.input = {
      bytes: inputBefore.stat.size,
      sha256Before: inputBefore.sha256,
      sha256: null,
      statUnchanged: null,
      rawBytesUnchanged: null,
      exactDecodedTextUnchanged: null,
    };
    try {
      const encoding = report.measurements?.settings?.encoding;
      const snapshotDigest = report.measurements?.input?.snapshotUtf16leSha256;
      const digest = encoding && snapshotDigest ? await digestInput(inputFile, encoding) : null;
      const hash = digest?.bytesSha256 ?? (await digestFile(inputFile));
      const after = fs.statSync(inputFile);
      const before = inputBefore.stat;
      Object.assign(report.input, {
        bytesAfter: after.size,
        sha256: hash,
        statUnchanged:
          before.size === after.size &&
          before.mtimeMs === after.mtimeMs &&
          before.ino === after.ino &&
          before.dev === after.dev,
        rawBytesUnchanged: inputBefore.sha256 ? inputBefore.sha256 === hash : null,
        exactDecodedTextUnchanged: digest ? digest.decodedUtf16leSha256 === snapshotDigest : null,
      });
      if (
        !report.input.statUnchanged ||
        report.input.rawBytesUnchanged === false ||
        report.input.exactDecodedTextUnchanged === false
      )
        fail(new Error("BENCHMARK_INPUT_CHANGED"));
    } catch (error) {
      report.input.verificationFailure = {
        code: symbolicCode(error, "BENCHMARK_INPUT_VERIFICATION_FAILED"),
      };
      fail(error);
    }
  }
  report.sourceStable = true;
  report.sourcesAfter = [];
  for (const [index, source] of sourceLocations.entries()) {
    try {
      const after = await sourceFingerprint(source.directory, source.name);
      report.sourcesAfter.push(after);
      const before = report.sources[index];
      if (before.sourceSha256 !== after.sourceSha256 || before.revision !== after.revision)
        report.sourceStable = false;
    } catch (error) {
      report.sourceStable = false;
      report.sourcesAfter.push({
        name: source.name,
        verificationFailure: { code: symbolicCode(error) },
      });
      fail(error);
    }
  }
  if (!report.sourceStable) fail(new Error("BENCHMARK_SOURCES_CHANGED_DURING_RUN"));
}

async function completesWithin(operation, milliseconds) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(operation)
        .then(
          () => true,
          () => false,
        ),
      new Promise((resolve) => (timer = setTimeout(() => resolve(false), milliseconds))),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function stopApplication(
  { client, child, childExit, isExited },
  { requestMs = 3000, exitMs = 5000, killMs = 3000 } = {},
) {
  const result = { closeAcknowledged: false, forced: false, exited: isExited() };
  if (client) {
    client.beginShutdown?.();
    result.closeAcknowledged = await completesWithin(
      () => client.evaluate("setTimeout(() => lumine.window.close(), 0); true"),
      requestMs,
    );
    try {
      client.close();
    } catch (error) {
      result.protocolCloseFailure = { code: symbolicCode(error) };
    }
  }
  if (!isExited()) await completesWithin(() => childExit, exitMs);
  if (!isExited()) {
    result.forced = true;
    try {
      child.kill("SIGKILL");
    } catch (error) {
      result.killFailure = { code: symbolicCode(error) };
    }
    await completesWithin(() => childExit, killMs);
  }
  result.exited = isExited();
  return result;
}

async function fingerprint(directory, name) {
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: directory,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    }).trim();
  const roots = [
    "package.json",
    "package-lock.json",
    "src",
    "lib",
    "static",
    "styles",
    "keymaps",
    "menus",
    "settings",
    "snippets",
    "grammars",
    "queries",
    "api",
  ];
  if (directory === ROOT)
    roots.push(
      "benchmark/large-document-benchmark-spec.js",
      "benchmark/large-document-syntax.js",
      "benchmark/syntax-system-spec.js",
      "benchmark/large-document-workflows.js",
      "script/run-large-document-benchmark.js",
    );
  const files = [
    ...new Set(
      git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...roots)
        .split("\0")
        .filter(Boolean),
    ),
  ].sort();
  const hash = crypto.createHash("sha256");
  let count = 0;
  for (const file of files) {
    const absolute = path.resolve(directory, file);
    if (!absolute.startsWith(path.resolve(directory) + path.sep))
      throw new Error("Invalid source inventory path");
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) continue;
    hash.update(file.replaceAll("\\", "/") + "\0" + (await digestFile(absolute)) + "\n");
    count++;
  }
  return {
    name,
    revision: git("rev-parse", "HEAD"),
    dirty: Boolean(git("status", "--porcelain", "--untracked-files=normal")),
    sourceSha256: hash.digest("hex"),
    fileCount: count,
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function protocolFailure(message, targetId, inspectorEvents = true) {
  const params = message.params || {};
  if (inspectorEvents && message.method === "Inspector.targetCrashed")
    return { code: "BENCHMARK_RENDERER_CRASHED", event: message.method, reason: "CRASHED" };
  if (inspectorEvents && message.method === "Inspector.detached")
    return {
      code: "BENCHMARK_RENDERER_DETACHED",
      event: message.method,
      reason: params.reason === "replaced_with_devtools" ? "REPLACED_WITH_DEVTOOLS" : "DETACHED",
    };
  if (!targetId || params.targetId !== targetId) return null;
  if (message.method === "Target.targetDestroyed")
    return { code: "BENCHMARK_RENDERER_DESTROYED", event: message.method, reason: "DESTROYED" };
  if (message.method !== "Target.targetCrashed") return null;
  const reasons = new Set([
    "crashed",
    "oom",
    "killed",
    "normal",
    "abnormal",
    "launch-failed",
    "integrity-failure",
    "memory-eviction",
  ]);
  return {
    code: "BENCHMARK_RENDERER_CRASHED",
    event: message.method,
    reason: reasons.has(params.status)
      ? params.status.toUpperCase().replaceAll("-", "_")
      : "UNKNOWN",
    ...(Number.isSafeInteger(params.errorCode) ? { exitCode: params.errorCode } : {}),
  };
}

function createProtocolClient(
  socket,
  { timeoutMs, targetId, inspectorEvents = true, onFailure } = {},
) {
  let sequence = 0,
    fatalError,
    failure,
    shuttingDown = false;
  const pending = new Map();
  const rejectPending = (error) => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  };
  const abort = (info) => {
    const error = Object.assign(new Error(info.code), { code: info.code });
    if (shuttingDown) {
      rejectPending(error);
      return;
    }
    if (!failure || info.code === "BENCHMARK_RENDERER_CRASHED") failure = info;
    fatalError ??= error;
    rejectPending(fatalError);
    onFailure?.(info);
  };
  const onMessage = ({ data }) => {
    let message;
    try {
      message = JSON.parse(data);
      if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error();
    } catch {
      abort({ code: "BENCHMARK_PROTOCOL_INVALID_MESSAGE", event: "message" });
      return;
    }
    const info = protocolFailure(message, targetId, inspectorEvents);
    if (info) {
      abort(info);
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error("BENCHMARK_PROTOCOL_REQUEST_FAILED"));
    else request.resolve(message.result);
  };
  const onClose = () => abort({ code: "BENCHMARK_PROTOCOL_CLOSED", event: "close" });
  const onError = () => abort({ code: "BENCHMARK_PROTOCOL_FAILED", event: "error" });
  socket.addEventListener("message", onMessage);
  socket.addEventListener("close", onClose);
  socket.addEventListener("error", onError);
  const send = (method, params = {}, requestTimeout = timeoutMs) => {
    if (fatalError) return Promise.reject(fatalError);
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("BENCHMARK_PROTOCOL_TIMEOUT"));
      }, requestTimeout);
      pending.set(id, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ id, method, params }));
      } catch {
        abort({ code: "BENCHMARK_PROTOCOL_CLOSED", event: "send" });
      }
    });
  };
  return {
    targetId,
    send,
    abort,
    beginShutdown() {
      shuttingDown = true;
    },
    getDiagnostics: () => ({ ...(failure ? { failure: { ...failure } } : {}) }),
    close() {
      shuttingDown = true;
      fatalError ??= new Error("BENCHMARK_PROTOCOL_CLOSED");
      rejectPending(fatalError);
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("close", onClose);
      socket.removeEventListener("error", onError);
      // Consume a late socket error during the asynchronous closing handshake.
      socket.addEventListener("error", () => {}, { once: true });
      socket.close();
    },
    async evaluate(expression) {
      const result = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      if (result.exceptionDetails) {
        const details =
          result.exceptionDetails.exception?.description || result.exceptionDetails.text;
        const code = /\b[A-Z][A-Z_]{5,}\b/.exec(details)?.[0] || "BENCHMARK_RENDERER_FAILED";
        throw Object.assign(new Error(code), { code });
      }
      return result.result.value;
    },
  };
}

async function openProtocolSocket(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    const done = (error) => {
      clearTimeout(timer);
      socket.removeEventListener("open", opened);
      socket.removeEventListener("error", failed);
      socket.removeEventListener("close", failed);
      if (error) {
        socket.addEventListener("error", () => {}, { once: true });
        socket.close();
        reject(error);
      } else resolve();
    };
    const opened = () => done();
    const failed = () => done(new Error("BENCHMARK_PROTOCOL_CONNECTION_FAILED"));
    const timer = setTimeout(failed, 10000);
    socket.addEventListener("open", opened, { once: true });
    socket.addEventListener("error", failed, { once: true });
    socket.addEventListener("close", failed, { once: true });
  });
  return socket;
}

function createStderrHints() {
  let tail = "";
  const hints = new Set();
  return {
    accept(chunk) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (let offset = 0; offset < bytes.length; offset += 4096) {
        const text = tail + bytes.subarray(offset, offset + 4096).toString("utf8");
        if (
          /FATAL ERROR:[^\r\n]{0,256}(?:heap out of memory|Reached heap limit|Ineffective mark-compacts)/i.test(
            text,
          )
        )
          hints.add("V8_HEAP_OUT_OF_MEMORY");
        if (/FATAL[^\r\n]{0,256}(?:OutOfMemory|out.of.memory)/i.test(text))
          hints.add("NATIVE_OUT_OF_MEMORY");
        if (/std::bad_alloc/.test(text)) hints.add("NATIVE_ALLOCATION_FAILURE");
        tail = text.slice(-512);
      }
    },
    snapshot: () => [...hints].sort(),
  };
}

async function connect(
  port,
  timeoutMs,
  { fetchImpl = fetch, openSocket = openProtocolSocket, monitorTimeoutMs = 5000 } = {},
) {
  const deadline = Date.now() + 90000;
  let target;
  while (Date.now() < deadline) {
    const targets = await fetchImpl(`http://127.0.0.1:${port}/json/list`)
      .then((response) => response.json())
      .catch(() => []);
    target = targets.find(
      (item) =>
        item.type === "page" &&
        item.url.includes("index.html") &&
        !item.url.startsWith("devtools://"),
    );
    if (target) break;
    await sleep(100);
  }
  if (!target) throw new Error("BENCHMARK_WINDOW_START_TIMEOUT");
  const client = createProtocolClient(await openSocket(target.webSocketDebuggerUrl), {
    timeoutMs,
    targetId: target.id,
  });
  let browser;
  const monitoring = { inspector: false, browserTargets: false };
  try {
    // The browser survives a renderer OOM and reports the target's exit status.
    // This independently covers a page socket that disappears with its process.
    try {
      const version = await fetchImpl(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(monitorTimeoutMs),
      }).then((response) => response.json());
      browser = createProtocolClient(await openSocket(version.webSocketDebuggerUrl), {
        timeoutMs: monitorTimeoutMs,
        targetId: target.id,
        inspectorEvents: false,
        onFailure: (info) => client.abort(info),
      });
      await browser.send("Target.setDiscoverTargets", { discover: true });
      monitoring.browserTargets = true;
      const { targetInfos } = await browser.send("Target.getTargets");
      if (!targetInfos?.some((info) => info.targetId === target.id))
        client.abort({
          code: "BENCHMARK_RENDERER_DESTROYED",
          event: "Target.getTargets",
          reason: "MISSING_BEFORE_MONITOR_START",
        });
    } catch {
      monitoring.browserTargets = false;
      browser?.close();
      browser = null;
    }
    try {
      await client.send("Inspector.enable", {}, monitorTimeoutMs);
      monitoring.inspector = true;
    } catch {
      // A page already dead before either subscription cannot replay its old
      // crash event. A short owned-page handshake prevents entering a long
      // Runtime.evaluate timeout for that stale target.
      const info = client.getDiagnostics().failure ?? {
        code: "BENCHMARK_RENDERER_UNAVAILABLE_DURING_MONITOR_START",
        event: "Inspector.enable",
        reason: "NO_HANDSHAKE",
      };
      client.abort(info);
      throw Object.assign(new Error(info.code), { code: info.code });
    }
    if (!monitoring.inspector && !monitoring.browserTargets)
      throw new Error("BENCHMARK_CRASH_MONITOR_UNAVAILABLE");
    const close = client.close,
      beginShutdown = client.beginShutdown,
      diagnostics = client.getDiagnostics;
    client.beginShutdown = () => {
      browser?.beginShutdown();
      beginShutdown();
    };
    client.close = () => {
      browser?.close();
      close();
    };
    client.getDiagnostics = () => ({ ...diagnostics(), monitoring });
    return client;
  } catch (error) {
    error.rendererDiagnostics = { ...client.getDiagnostics(), monitoring };
    browser?.close();
    client.close();
    throw error;
  }
}

async function main(argv = process.argv.slice(2)) {
  const options = parse(argv);
  if (options.help) {
    console.log(HELP);
    return;
  }
  const input = options.input
    ? path.resolve(options.input)
    : process.env.LUMINE_LARGE_DOCUMENT_BENCHMARK_FILE;
  const syntax = options.syntax;
  if (syntax && (!["auto", "enabled"].includes(syntax) || options.workflows))
    throw new Error("INVALID_BENCHMARK_SYNTAX_MODE");
  const config = {
    inputFile: input ? path.resolve(input) : undefined,
    inputCount: Number(options.samples ?? (syntax ? 3 : 30)),
    intervalMs: Number(options["interval-ms"] ?? 1000 / 30),
    generatedRows: Number(options.rows ?? (syntax ? 88000 : 300100)),
    packages: (options.packages || "").split(",").filter(Boolean),
    requireProduction: true,
    syntax,
    sparse: {
      name: "sparse",
      source: options.sparse ?? "__LUMINE_LARGE_DOCUMENT_BENCHMARK__",
      flags: options["sparse-flags"] || "g",
    },
    dense: { name: "dense", source: options.dense ?? ".", flags: options["dense-flags"] || "gu" },
  };
  for (const key of ["inputCount", "intervalMs", "generatedRows"])
    if (!Number.isFinite(config[key]) || config[key] < 0)
      throw new Error("INVALID_BENCHMARK_CONFIGURATION");
  if (
    !Number.isInteger(config.inputCount) ||
    config.inputCount < 1 ||
    config.inputCount > 1000 ||
    !Number.isInteger(config.generatedRows) ||
    config.generatedRows < (syntax ? 48 : 1) ||
    config.generatedRows > 1000000
  )
    throw new Error("INVALID_BENCHMARK_CONFIGURATION");
  const timeoutMs = Number(options["timeout-ms"] ?? 600000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000)
    throw new Error("INVALID_BENCHMARK_TIMEOUT");
  for (const descriptor of [config.sparse, config.dense].filter(Boolean))
    new RegExp(descriptor.source, descriptor.flags);
  const links = options.link.map((directory) => ({
    directory,
    name: JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8")).name,
  }));
  if (new Set(links.map((item) => item.name)).size !== links.length)
    throw new Error("DUPLICATE_LINKED_PACKAGE_NAME");
  const plan = {
    scenario: syntax ? "syntax" : options.workflows ? "workflows" : "performance",
    ...(syntax ? { syntax } : {}),
    input: config.inputFile
      ? "external-read-only"
      : syntax
        ? "generated-syntax"
        : "generated-smoke",
    samplesPerLocation: config.inputCount,
    inputIntervalMs: syntax ? null : config.intervalMs,
    generatedRows: config.inputFile ? null : config.generatedRows,
    linkedPackages: links.map((item) => item.name),
    activatedPackages: config.packages,
    rendering: "normal application, real RAF, isolated profile, CI unset",
    inputIsNeverSaved: true,
  };
  if (options.plan) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  const output = path.resolve(
    options.output ?? fs.mkdtempSync(path.join(os.tmpdir(), "lumine-large-document-")),
  );
  fs.mkdirSync(output, { recursive: true });
  const resultFile = path.join(output, "results.json");
  if (options.workflows) {
    config.progressFile = path.join(output, "workflows-progress.json");
    config.scratchDirectory = path.join(output, "scratch");
    if (fs.existsSync(config.progressFile)) throw new Error("BENCHMARK_PROGRESS_MUST_BE_FRESH");
  }
  if (fs.existsSync(resultFile)) throw new Error("BENCHMARK_RESULT_ALREADY_EXISTS");
  const home = path.join(output, "profile");
  if (fs.existsSync(home)) throw new Error("BENCHMARK_PROFILE_MUST_BE_FRESH");
  if (syntax && !config.inputFile) {
    config.inputFile = path.join(output, "fixture.js");
    const { writeSyntaxFixture } = require("../benchmark/large-document-syntax");
    await writeSyntaxFixture(config.inputFile, config.generatedRows);
  }
  fs.mkdirSync(path.join(home, "electronUserData"), { recursive: true });
  fs.mkdirSync(path.join(home, "packages"), { recursive: true });
  for (const link of links) {
    const name = link.name.replace(/^@[^/]+\//, "");
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) throw new Error("INVALID_LINKED_PACKAGE_NAME");
    fs.symlinkSync(
      link.directory,
      path.join(home, "packages", name),
      process.platform === "win32" ? "junction" : "dir",
    );
  }
  fs.writeFileSync(
    path.join(home, "config.json"),
    JSON.stringify(
      {
        "*": {
          core: {
            restorePreviousState: "no",
            openEmptyEditorOnStart: false,
            warnOnLargeFileLimit: 2048,
            ...(syntax === "enabled" ? { grammarLoadLimit: 0 } : {}),
          },
          editor: { softWrap: false, largeFileOptimizations: true },
          about: { showOnStartup: false },
        },
      },
      null,
      2,
    ),
  );
  const sourceLocations = [{ directory: ROOT, name: "lumine" }, ...links];
  const sources = [];
  for (const source of sourceLocations)
    sources.push(await fingerprint(source.directory, source.name));
  const inputBefore = await captureInputState(config.inputFile, Boolean(options.workflows));
  const port = await freePort();
  const env = {
    ...process.env,
    LUMINE_HOME: home,
    LUMINE_RESOURCE_PATH: ROOT,
    LUMINE_DISABLE_WINDOW_STATE_PERSISTENCE: "1",
    LUMINE_DISABLE_URI_HANDLER_REGISTRATION: "1",
    LUMINE_DEV_MODE: "0",
  };
  delete env.CI;
  delete env.ELECTRON_RUN_AS_NODE;
  const launchedAt = performance.now();
  const child = spawn(
    require("electron"),
    [
      "--no-sandbox",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      `--remote-debugging-port=${port}`,
      ROOT,
      "--clear-window-state",
    ],
    { cwd: ROOT, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  // App logs may contain local paths or document text. Do not persist or include
  // them in the shareable report; failures use bounded symbolic error codes.
  const stderrHints = createStderrHints();
  child.stdout.resume();
  child.stderr.on("data", (chunk) => stderrHints.accept(chunk));
  let exited = false,
    client;
  const childExit = new Promise((resolve) => {
    child.once("exit", () => {
      exited = true;
      resolve();
    });
    child.once("error", () => {
      exited = true;
      resolve();
    });
  });
  const report = {
    version: 1,
    status: "running",
    plan,
    sources,
    host: {
      platform: process.platform,
      release: os.release(),
      arch: process.arch,
      cpuModel: os.cpus()[0]?.model,
      cpuCount: os.availableParallelism(),
      totalMemoryBytes: os.totalmem(),
      node: process.versions.node,
    },
  };
  try {
    client = await connect(port, timeoutMs);
    const startupDeadline = Date.now() + 90000;
    while (
      !(await client.evaluate(
        "Boolean(globalThis.lumine?.workspace && lumine.packages.getActivePackages().length > 0)",
      ))
    ) {
      if (Date.now() >= startupDeadline) throw new Error("BENCHMARK_APPLICATION_START_TIMEOUT");
      await sleep(100);
    }
    report.applicationReadyMs = performance.now() - launchedAt;
    try {
      const { windowId } = await client.send("Browser.getWindowForTarget", {
        targetId: client.targetId,
      });
      await client.send("Browser.setWindowBounds", {
        windowId,
        bounds: { width: 1280, height: 900, windowState: "normal" },
      });
      report.nativeWindowSizing = true;
    } catch {
      try {
        await client.evaluate(
          "lumine.window.setBounds({ x: screen.availLeft, y: screen.availTop, width: 1280, height: 900 })",
        );
        report.nativeWindowSizing = true;
      } catch {
        report.nativeWindowSizing = false;
      }
    }
    const scenarioFile = syntax
      ? "large-document-syntax.js"
      : options.workflows
        ? "large-document-workflows.js"
        : "large-document-benchmark-spec.js";
    report.measurements = await client.evaluate(
      `require(${JSON.stringify(path.join(ROOT, "benchmark", scenarioFile))}).runBenchmark(${JSON.stringify(config)})`,
    );
    if (report.measurements.status !== "complete")
      throw Object.assign(new Error("BENCHMARK_RENDERER_VALIDATION_FAILED"), {
        code: report.measurements.failure?.code,
      });
    report.status = "complete";
  } catch (error) {
    report.status = "failed";
    report.failure = { code: symbolicCode(error) };
    if (error.rendererDiagnostics) report.rendererDiagnostics = error.rendererDiagnostics;
    recoverProgress(report, config.progressFile);
  } finally {
    report.cleanup = await stopApplication({ client, child, childExit, isExited: () => exited });
    if (!report.cleanup.exited) {
      report.status = "failed";
      report.failure ??= { code: "BENCHMARK_PROCESS_DID_NOT_EXIT" };
      child.unref();
      child.stdout.destroy();
      child.stderr.destroy();
    }
    // Verification is evidence even when the renderer rejected or crashed.
    // Run it after shutdown so deferred save/teardown work cannot escape it.
    await finalizeEvidence(report, { inputFile: config.inputFile, inputBefore, sourceLocations });
    report.rendererDiagnostics = {
      ...(client?.getDiagnostics() ?? report.rendererDiagnostics),
      stderrHints: stderrHints.snapshot(),
    };
    if (report.status !== "complete") process.exitCode = 1;
    const temporaryResult = resultFile + ".tmp";
    fs.writeFileSync(temporaryResult, JSON.stringify(report, null, 2) + "\n");
    fs.renameSync(temporaryResult, resultFile);
  }
  console.log(`Benchmark ${report.status}; results: ${resultFile}`);
}

if (require.main === module)
  main().catch((error) => {
    console.error(symbolicCode(error, "BENCHMARK_CONFIGURATION_OR_STARTUP_FAILED"));
    process.exitCode = 1;
  });
module.exports = {
  main,
  parse,
  digestInput,
  fingerprint,
  symbolicCode,
  recoverProgress,
  captureInputState,
  finalizeEvidence,
  stopApplication,
  protocolFailure,
  createProtocolClient,
  createStderrHints,
  connect,
};
