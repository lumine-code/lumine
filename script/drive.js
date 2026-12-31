// Drives a Lumine window from the terminal over the Chrome DevTools Protocol —
// the same protocol DevTools speaks, which Electron exposes with
// `--remote-debugging-port`. It exists for the work specs cannot do: watching a
// real window behave over time. The spec runner freezes `setTimeout`, so a
// timing race (a viewport reported before a scroll lands, a panel that scrolls
// to the wrong row) is invisible there but reproducible here.
//
//   node script/drive.js launch ~/some-project
//   node script/drive.js benchmark --runs 5
//   node script/drive.js eval "lumine.workspace.getActivePaneItem().getTitle()"
//   node script/drive.js console --ms 3000
//   node script/drive.js eval -f repro.js   # a whole scripted repro, instrumented
//   node script/drive.js lsp -f ../ide-yaml/spec/drive.json
//   node script/drive.js reload             # after editing package source
//   node script/drive.js quit
//
// `--throttle <n>` slows the renderer's CPU for the life of one connection. It
// shifts the ratio between CPU work and anything of fixed duration — a timer, a
// cross-frame message hop — so it exposes some races, but NOT the ones where
// both sides scale with it. Measured against a known one (pdf-view reporting a
// viewport before its scroll had landed): still hidden at 8x and at 20x, because
// the host's rAF-driven repaint slows in step with the iframe's messages. For
// that class, instrument instead — `eval -f` a script that wraps the functions
// involved and returns a log of what ran in which order.
//
// `launch` runs an ISOLATED instance: it points `LUMINE_HOME` at a scratch
// directory, and since the single-instance socket secret lives under
// `$LUMINE_HOME/storage` (see src/app/main/lumine-application.js), a scratch home can
// never hand its paths to the editor you are working in. `--link` symlinks a
// package checkout into that home so the instance loads the code you are
// editing.
//
// Everything here talks JSON-RPC over one WebSocket. Node's global `WebSocket`
// and `fetch` are used deliberately: this must stay dependency-free so it works
// in a checkout whose `node_modules` is mid-rebuild.

require("../src/platform/electron-rm-sync-compatibility");
const { spawn } = require("child_process");
const fs = require("fs");
const net = require("net");
const os = require("node:os");
const path = require("path");
const { addAbortListener } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");

const ROOT = path.join(__dirname, "..");
const SCRATCH = path.join(os.tmpdir(), "lumine-drive");
const DEFAULT_PORT = Number(process.env.LUMINE_DRIVE_PORT || 9223);

// The window is usable once its packages have activated; `lumine-workspace` alone
// is in the DOM well before that.
const READY =
  "Boolean(window.lumine && lumine.packages && lumine.packages.getActivePackages().length > 0)";

const USAGE = `Usage: node script/drive.js <command> [options]

Commands:
  launch [paths...]      Start an isolated instance with CDP enabled, wait until ready
  benchmark [paths...]   Measure window show and editor readiness
  eval <expression>      Evaluate in the renderer, print the result as JSON
  eval -f <file>         Evaluate a file's contents instead
  lsp -f <manifest>      Run a real-window language-server conformance matrix
  dispatch <command>     Dispatch a Lumine command (--target <selector>)
  reload                 Reload the window, wait until its packages are back
  console                Stream console output, uncaught errors and rejections
  issues                 Stream DevTools issues — deprecations never reach the console
  shot <selector>        Screenshot one element, clipped to its rect
  drag <selector>        Drag the mouse across an element (or "drag x1 y1 x2 y2")
  move <x> <y>           Move the pointer there and leave it, no buttons held
  throttle <rate>        Hold renderer CPU throttling (--ms, default 30000)
  targets                List the debuggable windows
  quit                   Close the driven window

Options:
  --port <n>             CDP port (default ${DEFAULT_PORT}, or $LUMINE_DRIVE_PORT)
  --window <n>           Which window to drive when several are open (default 0)
  --home <dir>           launch: scratch LUMINE_HOME (default: launch-<port> under OS temp/lumine-drive)
                         benchmark: new or empty profile (default: fresh under OS temp/lumine-drive)
  --link <dir>           launch/benchmark: symlink a package checkout into <home>/packages, repeatable
  --fresh                launch/benchmark: also pass --clear-window-state
  --no-dev               launch: omit --dev
  --dev                  benchmark: run the source checkout in dev mode (default: normal mode)
  --packages-dev <dir>   benchmark: mirror this directory's package links in the isolated dev profile
  --scenario <name>      benchmark: empty, file or project (restore four tabs after seeding)
  --disable-package <id> benchmark: disable a package in a generated scenario, repeatable
  --record <file>        benchmark: write a new JSON reference (at least four runs)
  --baseline <file>      benchmark: compare warm medians and fail on regressions
  --regression-percent <n>  relative allowance for each median (default 10)
  --regression-ms <n>       absolute floor for that allowance (default 20)
  --runs <n>             benchmark: number of launches on one profile (default 5, first is cold)
  --executable <file>    benchmark: launch a packaged Lumine executable
  --json                 benchmark: emit the full samples as JSON
  --package-threshold <n> benchmark: report every package above this duration (default 5 ms)
  --ms <n>               console/issues: how long to stream, 0 to stream until killed (default 5000)
  --out <file>           shot: output path (default: drive-shot.png under OS temp/lumine-drive)
  --scale <n>            shot: capture scale (default 1)
  --index <n>            shot/drag: which match to use when the selector hits several
  --steps <n>            drag: how many moves between press and release (default 8)
  --raw                  eval: print strings unquoted
  --throttle <n>         any command: throttle the renderer while it runs (8 = eight times slower)

Show and editor readiness use the main-process startup marker as the origin.
Window show is the display request. Wall time includes waiting for the initial
activation batch and the CDP snapshot. Activation overlaps workspace restoration.
`;

const BOOLEAN = new Set(["--fresh", "--dev", "--no-dev", "--raw", "--json", "--help", "-h"]);

function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    if (!arg.startsWith("-")) {
      positional.push(arg);
      continue;
    }
    let value = true;
    const equals = arg.indexOf("=");
    if (equals !== -1) {
      value = arg.slice(equals + 1);
      arg = arg.slice(0, equals);
    } else if (!BOOLEAN.has(arg) && argv[i + 1] !== undefined && !argv[i + 1].startsWith("-")) {
      value = argv[++i];
    }
    const name = arg.replace(/^-+/, "");
    // Repeated options (`--link a --link b`) collect instead of overwriting.
    options[name] = options[name] === undefined ? value : [].concat(options[name], value);
  }
  return { positional, options };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fail(message) {
  console.error(`drive: ${message}`);
  process.exit(1);
}

function homeForPort(port) {
  return path.join(SCRATCH, `launch-${port}`);
}

function prepareIsolatedHome(home) {
  fs.mkdirSync(path.join(home, "packages"), { recursive: true });
  // lumine-paths only redirects Electron's userData when this directory already
  // exists. Without it, a driven instance falls back to Electron's default
  // profile and can contend with the editor being used to run the benchmark.
  fs.mkdirSync(path.join(home, "electronUserData"), { recursive: true });
}

async function requireAvailablePort(port) {
  try {
    await new Promise((resolve, reject) => {
      const server = net.createServer();
      server.unref();
      server.once("error", reject);
      server.listen({ host: "127.0.0.1", port, exclusive: true }, () => server.close(resolve));
    });
  } catch (error) {
    if (error.code === "EADDRINUSE") {
      fail(`debugging port ${port} is already in use`);
    }
    throw error;
  }
}

// A page target per window — plus one for DevTools itself when it is open, which
// is why the URL is matched rather than the title.
async function listWindows(port, signal) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal });
  const targets = await response.json();
  return targets
    .filter(
      (target) =>
        target.type === "page" &&
        (target.url.includes("index.html") || target.url === "about:blank") &&
        !target.url.startsWith("devtools://"),
    )
    .sort(
      (left, right) => Number(left.url === "about:blank") - Number(right.url === "about:blank"),
    );
}

async function connect({ port, window = 0, timeout = 20000, signal, requireLoadedPage = false }) {
  const deadline = AbortSignal.timeout(timeout);
  const discovery = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let windows = [];
  while (!discovery.aborted) {
    windows = await listWindows(port, discovery).catch(() => []);
    if (requireLoadedPage) windows = windows.filter(({ url }) => url !== "about:blank");
    if (windows.length > window) break;
    await delay(400, undefined, { signal: discovery }).catch(() => {});
  }
  signal?.throwIfAborted();
  if (windows.length <= window) {
    throw new Error(
      `no debuggable Lumine window ${window} on port ${port} — ` +
        `start one with: node script/drive.js launch`,
    );
  }
  if (windows.length > 1) {
    console.error(`drive: ${windows.length} windows open, driving window ${window}`);
  }

  const socket = new WebSocket(windows[window].webSocketDebuggerUrl);
  try {
    await new Promise((resolve, reject) => {
      const listeners = new AbortController();
      const finish = (error) => {
        listeners.abort();
        if (error) reject(error);
        else resolve();
      };
      const abort = addAbortListener(discovery, () => finish(discovery.reason));
      listeners.signal.addEventListener("abort", () => abort[Symbol.dispose](), { once: true });
      const options = { once: true, signal: listeners.signal };
      const failed = () => finish(new Error("could not open the CDP socket"));
      socket.addEventListener("open", () => finish(), options);
      socket.addEventListener("error", failed, options);
      socket.addEventListener("close", failed, options);
    });
  } catch (error) {
    socket.close();
    throw error;
  }

  let lastId = 0;
  const pending = new Map();
  const listeners = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined) {
      const promise = pending.get(message.id);
      if (!promise) return;
      pending.delete(message.id);
      if (message.error)
        promise.reject(new Error(JSON.stringify(message.error), { cause: message.error }));
      else promise.resolve(message.result);
    } else if (listeners.has(message.method)) {
      listeners.get(message.method)(message.params);
    }
  });

  socket.addEventListener("close", () => {
    for (const request of pending.values()) request.reject(new Error("The CDP connection closed."));
    pending.clear();
  });

  const send = (method, params) =>
    new Promise((resolve, reject) => {
      if (socket.readyState !== WebSocket.OPEN) {
        reject(new Error("The CDP connection is closed."));
        return;
      }
      const id = ++lastId;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });

  return {
    send,
    on: (method, handler) => listeners.set(method, handler),
    close: () => socket.close(),
    // `awaitPromise` so an async expression resolves before returning, and
    // `returnByValue` so the result crosses the socket as JSON instead of a
    // remote-object handle.
    async evaluate(expression) {
      const result = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      if (result.exceptionDetails) {
        const { exception, text } = result.exceptionDetails;
        throw new Error(exception?.description || exception?.value || text);
      }
      return result.result.value;
    },
  };
}

// CPU throttling lasts only as long as the session that asked for it: Chromium
// restores emulation state when the client detaches, so setting a rate and
// disconnecting measurably does nothing. Every command therefore applies
// `--throttle` on its OWN connection, which is what makes
// `eval --throttle 8 '<repro>'` the useful form — the whole expression runs slow.
async function clientFor(options, extra = {}) {
  const client = await connect({
    port: Number(options.port || DEFAULT_PORT),
    window: Number(options.window || 0),
    ...extra,
  });
  const rate = Number(options.throttle || 0);
  if (rate >= 1) await client.send("Emulation.setCPUThrottlingRate", { rate });
  return client;
}

async function waitForReady(client, timeout = 60000, ready = READY, signal, interval = 400) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await client.evaluate(ready).catch(() => false)) return;
    await delay(interval, undefined, { signal });
  }
  throw new Error("the window came up but its packages never activated");
}

// `fs.symlinkSync` needs the "junction" type for directories on Windows —
// a plain "dir" link there requires elevation, a junction does not.
function linkPackage(home, source) {
  const from = path.resolve(source);
  if (!fs.existsSync(path.join(from, "package.json"))) {
    fail(`--link ${source} is not a package directory`);
  }
  const to = path.join(home, "packages", path.basename(from));
  if (fs.existsSync(to)) fs.rmSync(to, { recursive: true, force: true });
  fs.symlinkSync(from, to, process.platform === "win32" ? "junction" : "dir");
  return to;
}

async function launch({ positional, options }) {
  const port = Number(options.port || DEFAULT_PORT);
  const home = path.resolve(options.home || homeForPort(port));
  await requireAvailablePort(port);
  prepareIsolatedHome(home);
  const linked = [].concat(options.link || []).map((source) => linkPackage(home, source));

  const argv = [
    "--no-sandbox",
    "--enable-logging",
    // A driven window spends its life occluded behind terminals, and Chromium
    // suspends an occluded window's rAF queue and clamps its timers to 1 Hz —
    // which stalls evals mid-await and invalidates any timing they measure.
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    `--remote-debugging-port=${port}`,
    ROOT,
  ];
  if (!options["no-dev"]) argv.push("--dev");
  if (options.fresh) argv.push("--clear-window-state");
  argv.push(...positional.map((item) => path.resolve(item)));

  const logPath = path.join(home, "drive.log");
  const log = fs.openSync(logPath, "a");
  const child = spawn(require("electron"), argv, {
    detached: true,
    stdio: ["ignore", log, log],
    env: {
      ...process.env,
      LUMINE_HOME: home,
      LUMINE_DISABLE_WINDOW_STATE_PERSISTENCE: "1",
    },
  });
  child.unref();
  fs.writeFileSync(path.join(home, "drive.pid"), String(child.pid));

  const client = await connect({ port, timeout: 90000 });
  await waitForReady(client);
  client.close();

  console.log(`port  ${port}`);
  console.log(`home  ${home}`);
  console.log(`log   ${logPath}`);
  console.log(`pid   ${child.pid}`);
  for (const link of linked) console.log(`link  ${link}`);
}

const STARTUP_STAGES = [
  {
    name: "mainRequire",
    start: "main-process:lumine-application:require:start",
    end: "main-process:lumine-application:require:end",
  },
  {
    name: "coreLoad",
    start: "window:setup-window:start",
    end: "window:initialize:start",
  },
  {
    name: "packageLoad",
    start: "window:environment:start-editor-window:load-packages",
    end: "window:environment:start-editor-window:load-packages:end",
  },
  {
    name: "deserialize",
    start: "window:environment:start-editor-window:deserialize-state",
    end: "window:environment:start-editor-window:open-editor",
  },
  {
    name: "packageActivationSync",
    start: "window:environment:start-editor-window:activate-packages",
    end: "window:environment:start-editor-window:activate-packages:end",
  },
  {
    name: "editorStartup",
    start: "window:environment:start-editor-window:start",
    end: "window:environment:start-editor-window:end",
  },
  {
    name: "totalToWindowShow",
    start: "main-process:start",
    end: "window:environment:start-editor-window:display-window",
  },
  {
    name: "totalToEditorReady",
    start: "main-process:start",
    end: "window:environment:start-editor-window:end",
  },
];

const STARTUP_METRICS = [
  "wall",
  "firstEditWall",
  "firstEditLatency",
  "firstEditBuffer",
  "windowLoadTime",
  "shellLoadTime",
  ...STARTUP_STAGES.map(({ name }) => name),
  "packageDiscovery",
  "packageBootstrap",
  "packageActivation",
  "restore",
];

function startupDurations(markers) {
  const times = new Map(markers.map(({ label, time }) => [label, time]));
  return Object.fromEntries(
    STARTUP_STAGES.map(({ name, start, end }) => {
      const startTime = times.get(start);
      const endTime = times.get(end);
      return [name, startTime == null || endTime == null ? null : endTime - startTime];
    }),
  );
}

function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    min: sorted[0],
    median: sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted.at(-1),
  };
}

function summarizeStartup(samples) {
  return Object.fromEntries(
    STARTUP_METRICS.map((name) => {
      const values = samples.map((sample) => sample[name]).filter(Number.isFinite);
      return [name, values.length ? distribution(values) : null];
    }),
  );
}

function summarizePackages(samples, timeKey, threshold) {
  const timesByPackage = new Map();
  for (const [index, sample] of samples.entries()) {
    for (const pack of sample.packages) {
      const time = pack[timeKey];
      if (!Number.isFinite(time)) continue;
      if (!timesByPackage.has(pack.name))
        timesByPackage.set(pack.name, { values: [], breaches: [] });
      const { values, breaches } = timesByPackage.get(pack.name);
      values.push(time);
      if (time > threshold) breaches.push({ run: sample.run ?? index + 1, time });
    }
  }
  return [...timesByPackage]
    .map(([name, { values, breaches }]) => ({
      name,
      ...distribution(values),
      measured: values.length,
      overThreshold: breaches.length,
      overThresholdPercent: (100 * breaches.length) / values.length,
      breaches,
    }))
    .sort((a, b) => b.median - a.median || b.max - a.max || a.name.localeCompare(b.name));
}

// Timecop shows two lists. A package can appear on both in the same launch.
function summarizePackageLimit(samples, threshold) {
  let loading = 0;
  let activation = 0;
  let packageRuns = 0;
  let cleanRuns = 0;
  for (const sample of samples) {
    const before = packageRuns;
    for (const pack of sample.packages) {
      const slowLoad = Number.isFinite(pack.bootstrapTime) && pack.bootstrapTime > threshold;
      const slowActivation = Number.isFinite(pack.activateTime) && pack.activateTime > threshold;
      if (slowLoad) loading++;
      if (slowActivation) activation++;
      if (slowLoad || slowActivation) packageRuns++;
    }
    if (packageRuns === before) cleanRuns++;
  }
  return { runs: samples.length, cleanRuns, loading, activation, packageRuns };
}

// Sent to the renderer over CDP. The window can be ready before package
// resources settle, so take both the totals and individual timings afterwards.
async function rendererStartupSnapshot() {
  await lumine.window.whenLoaded();
  await lumine.packages.getPendingInitialActivation?.();
  const duration = (value) => (Number.isFinite(value) ? value : 0);
  const active = new Set(lumine.packages.getActivePackages());
  return {
    timings: lumine.window.getStartupTimings?.() ?? {
      windowLoadTime: lumine.window.getLoadTime(),
      shellLoadTime: lumine.runtime?.getShellLoadTime?.() ?? null,
      packageActivation: lumine.packages.initialPackagesActivationTime ?? null,
      packageDiscovery: null,
      restore: null,
    },
    markers: lumine.window.getStartupMarkers(),
    moduleCache: lumine.runtime?.getModuleCacheStats?.() ?? null,
    packages: lumine.packages.getLoadedPackages().map((pack) => ({
      name: pack.name,
      bootstrapTime:
        pack.getType() === "theme"
          ? null
          : duration(pack.loadTime) +
            duration(pack.mainModuleLoadTime) +
            duration(pack.initializeTime),
      loadTime: pack.loadTime,
      mainModuleLoadTime: pack.mainModuleLoadTime,
      initializeTime: pack.initializeTime,
      activateTime: active.has(pack) && pack.getType() !== "theme" ? pack.activateTime : null,
      settingsLoadTime: pack.settingsLoadTime,
      grammarLoadTime: pack.grammarLoadTime,
    })),
  };
}

async function readStartupSnapshot(client, signal, probe) {
  await waitForReady(client, 60000, READY, signal, probe ? 25 : 400);
  const edit = probe ? await probe() : null;
  const { markers, timings, moduleCache, packages } = await client.evaluate(
    `(${rendererStartupSnapshot})()`,
  );
  // Keep the legacy milestones for older executables. Where they overlap,
  // use the same public measurements as Timecop.
  const packageBootstrap = packages.reduce((sum, pack) => sum + (pack.bootstrapTime ?? 0), 0);
  return {
    ...startupDurations(markers),
    ...timings,
    ...edit,
    packageBootstrap,
    moduleCache,
    packages,
  };
}

// Host load includes Electron and concurrent work. Keep it outside the timing
// metrics so a busy launch is still reported and checked against the baseline.
function hostCpuTimes() {
  try {
    return os.cpus().map((cpu) => cpu.times);
  } catch {
    return null;
  }
}

function hostCpuPercent(before, after) {
  if (!before?.length || before.length !== after?.length) return null;
  let busy = 0;
  let total = 0;
  for (const [index, times] of before.entries()) {
    if (!Number.isFinite(times?.idle) || !after[index]) return null;
    for (const [key, start] of Object.entries(times)) {
      const elapsed = after[index][key] - start;
      if (!Number.isFinite(elapsed) || elapsed < 0) return null;
      if (key !== "idle") busy += elapsed;
      total += elapsed;
    }
  }
  return total > 0 ? (100 * busy) / total : null;
}

async function sampleStartup(executable, argv, env, logPath, port, fixture, run) {
  const log = fs.openSync(logPath, "a");
  const cpuBefore = hostCpuTimes();
  const started = performance.now();
  let child;
  try {
    child = spawn(executable, argv, { cwd: ROOT, stdio: ["ignore", log, log], env });
  } finally {
    fs.closeSync(log);
  }

  const lifetime = new AbortController();
  const { signal } = lifetime;
  const exited = new Promise((resolve) => {
    child.once("error", (error) => {
      lifetime.abort(error);
      resolve({ error });
    });
    child.once("exit", (code, exitSignal) => {
      const error = code === 0 ? null : new Error(`Lumine exited with ${exitSignal ?? code}`);
      lifetime.abort(error ?? new Error("Lumine exited before reporting startup"));
      resolve({ error });
    });
  });

  let client;
  let cancelWait;
  let timeout = setTimeout(() => lifetime.abort(new Error("Lumine startup timed out")), 90000);
  try {
    client = await connect({ port, timeout: 90000, signal, requireLoadedPage: true });
    // A renderer stuck in CDP evaluation may also leave a socket close pending.
    const aborted = new Promise((_, reject) => {
      cancelWait = addAbortListener(signal, () => reject(signal.reason));
    });
    const probe = fixture
      ? () =>
          require("./startup-scenarios").probeFirstEdit(
            client,
            fixture,
            fixture.name === "project" && run === 1,
            started,
          )
      : null;
    const snapshot = await Promise.race([readStartupSnapshot(client, signal, probe), aborted]);
    signal.throwIfAborted();
    const sample = {
      wall: performance.now() - started,
      hostCpuPercent: hostCpuPercent(cpuBefore, hostCpuTimes()),
      ...snapshot,
    };

    clearTimeout(timeout);
    void client
      .evaluate(
        "setTimeout(() => lumine.commands.dispatch(lumine.views.getView(lumine.workspace), 'application:quit'), 50), 'quitting'",
      )
      .catch(() => {});
    const shutdown = new Promise((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error(`Lumine process ${child.pid} did not exit`)),
        20000,
      );
    });
    const { error } = await Promise.race([exited, shutdown]);
    if (error) throw error;
    return sample;
  } catch (error) {
    throw signal.reason ?? error;
  } finally {
    clearTimeout(timeout);
    cancelWait?.[Symbol.dispose]();
    client?.close();
    if (child.pid && child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
    await exited;
  }
}

// Mirror the links individually. Linking the parent directory adds an extra
// junction walk to every package access and distorts Windows measurements.
function linkDevelopmentPackages(home, directory) {
  const destination = path.join(home, "packages-dev");
  fs.mkdirSync(destination);
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const source = path.join(directory, entry.name);
    if (
      !entry.isDirectory() &&
      !(entry.isSymbolicLink() && fs.statSync(source, { throwIfNoEntry: false })?.isDirectory())
    )
      continue;
    fs.symlinkSync(
      fs.realpathSync.native(source),
      path.join(destination, entry.name),
      process.platform === "win32" ? "junction" : "dir",
    );
  }
}

async function benchmark({ positional, options }) {
  const runs = Number(options.runs || 5);
  if (typeof options.runs === "boolean" || !Number.isInteger(runs) || runs < 1 || runs > 50) {
    fail("--runs must be an integer from 1 through 50");
  }
  const packageThreshold = Number(options["package-threshold"] ?? 5);
  if (
    typeof options["package-threshold"] === "boolean" ||
    !Number.isFinite(packageThreshold) ||
    packageThreshold < 0
  ) {
    fail("--package-threshold must be a non-negative duration in milliseconds");
  }

  const port = Number(options.port || DEFAULT_PORT);
  if (typeof options.port === "boolean" || !Number.isInteger(port) || port < 1 || port > 65535) {
    fail("--port must be a valid TCP port");
  }
  const devMode = Boolean(options.dev);
  if (devMode && (options.executable || options["no-dev"])) {
    fail("--dev requires a source benchmark without --no-dev");
  }
  for (const key of ["packages-dev", "record", "baseline"]) {
    if (options[key] !== undefined && (typeof options[key] !== "string" || !options[key]))
      fail(`--${key} requires a path`);
  }
  if (options["packages-dev"] && !devMode) fail("--packages-dev requires --dev");
  if (options.scenario !== undefined)
    require("./startup-scenarios").validateFixture(
      options.scenario,
      positional,
      options.fresh,
      runs,
    );
  const disabledPackages = [...new Set([].concat(options["disable-package"] ?? []))].sort();
  if (
    disabledPackages.length &&
    (!options.scenario || disabledPackages.some((name) => typeof name !== "string" || !name.trim()))
  )
    fail("--disable-package requires --scenario and a package name");
  if (options.record && options.baseline) fail("use --record or --baseline separately");
  if ((options.record || options.baseline) && runs < 4)
    fail("startup comparison requires at least four runs");
  const thresholds = {};
  for (const [option, key] of [
    ["regression-percent", "percent"],
    ["regression-ms", "milliseconds"],
  ]) {
    const value = options[option];
    if (value === undefined) continue;
    if (
      !options.baseline ||
      typeof value !== "string" ||
      !value.trim() ||
      !Number.isFinite(Number(value)) ||
      Number(value) < 0
    ) {
      fail(`--${option} requires --baseline and a non-negative number`);
    }
    thresholds[key] = Number(value);
  }
  const baseline = options.baseline ? JSON.parse(fs.readFileSync(options.baseline, "utf8")) : null;
  if (options.record && fs.existsSync(options.record))
    fail(`reference already exists: ${options.record}`);
  const scenario = {
    platform: process.platform,
    arch: process.arch,
    devMode,
    packaged: Boolean(options.executable),
    fresh: Boolean(options.fresh),
    paths: positional.map((item) => path.resolve(item)),
    packagesDev: options["packages-dev"] ? path.resolve(options["packages-dev"]) : null,
    linked: [].concat(options.link || []).map((item) => path.resolve(item)),
    ...(options.scenario && { fixture: options.scenario, disabledPackages }),
  };
  const executable = options.executable ? path.resolve(options.executable) : require("electron");
  if (!fs.existsSync(executable)) fail(`executable does not exist: ${executable}`);

  await requireAvailablePort(port);
  let home;
  if (options.home) {
    home = path.resolve(options.home);
    if (fs.existsSync(home) && fs.readdirSync(home).length > 0) {
      fail(`benchmark --home must be empty (${home})`);
    }
  } else {
    fs.mkdirSync(SCRATCH, { recursive: true });
    home = fs.mkdtempSync(path.join(SCRATCH, `benchmark-${port}-`));
  }
  prepareIsolatedHome(home);
  const fixture = options.scenario
    ? require("./startup-scenarios").prepareFixture(home, options.scenario, disabledPackages)
    : null;
  if (scenario.packagesDev) linkDevelopmentPackages(home, scenario.packagesDev);
  const linked = scenario.linked.map((source) => linkPackage(home, source));
  const logPath = path.join(home, "benchmark.log");
  const samples = [];
  const argv = ["--no-sandbox", "--enable-logging", `--remote-debugging-port=${port}`];
  if (!options.executable) argv.push(ROOT);
  if (devMode) argv.push("--dev");
  if (options.fresh) argv.push("--clear-window-state");
  argv.push(...(fixture?.paths ?? scenario.paths));
  const env = {
    ...process.env,
    LUMINE_HOME: home,
    LUMINE_DISABLE_WINDOW_STATE_PERSISTENCE: "1",
    LUMINE_DISABLE_URI_HANDLER_REGISTRATION: "1",
  };
  delete env.CI;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.LUMINE_DEV_MODE;
  delete env.LUMINE_RESOURCE_PATH;

  for (let run = 1; run <= runs; run++) {
    if (run > 1) await requireAvailablePort(port);
    try {
      samples.push({
        run,
        kind: run === 1 ? "cold" : "warm",
        ...(await sampleStartup(executable, argv, env, logPath, port, fixture, run)),
      });
    } catch (error) {
      throw new Error(`Lumine benchmark run ${run} failed. ${error.message}\nLog: ${logPath}`, {
        cause: error,
      });
    }
  }

  const summarySamples = samples.length > 1 ? samples.slice(1) : samples;
  const summarize = (key) => summarizePackages(summarySamples, key, packageThreshold);
  const result = {
    scenario,
    home,
    log: logPath,
    executable,
    devMode,
    linked,
    samples,
    summary: summarizeStartup(summarySamples),
    packageBootstrap: summarize("bootstrapTime"),
    packageLoad: summarize("loadTime"),
    packageMainModuleLoad: summarize("mainModuleLoadTime"),
    packageInitialization: summarize("initializeTime"),
    packageActivation: summarize("activateTime"),
    packageSettings: summarize("settingsLoadTime"),
    packageGrammars: summarize("grammarLoadTime"),
  };
  result.slowPackages = Object.fromEntries(
    [
      "packageBootstrap",
      "packageLoad",
      "packageMainModuleLoad",
      "packageInitialization",
      "packageActivation",
    ].map((stage) => [
      stage,
      result[stage]
        .filter((pack) => pack.overThreshold > 0)
        .sort((a, b) => b.overThreshold - a.overThreshold || b.p95 - a.p95 || b.max - a.max),
    ]),
  );
  result.packageThreshold = packageThreshold;
  result.packageLimit = summarizePackageLimit(summarySamples, packageThreshold);
  if (options.record || options.baseline) {
    const { compareStartup } = require("./startup-regression");
    if (options.record) {
      // Validate the reference with the same completeness and fleet checks.
      compareStartup(result, result);
      fs.writeFileSync(options.record, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
    } else {
      result.comparison = compareStartup(baseline, result, thresholds);
      if (result.comparison.some((row) => row.regressed)) process.exitCode = 1;
    }
  }
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`home  ${home}`);
  console.log(`log   ${logPath}`);
  console.log(`mode  ${devMode ? "dev" : "normal"}`);
  if (fixture) console.log(`scenario  ${fixture.name}`);
  if (options.record) console.log(`reference  ${path.resolve(options.record)}`);
  if (result.comparison) {
    console.log("warm median comparison (ms)");
    for (const { metric, baseline, current, limit, regressed } of result.comparison) {
      console.log(
        `  ${regressed ? "FAIL" : "PASS"} ${metric}  ${baseline} -> ${current}  limit ${limit.toFixed(1)}`,
      );
    }
  }
  console.log("show request and editor readiness measured from main-process:start");
  console.log("activation includes synchronous work and overlaps restore");
  console.log("packageBootstrap sums individual package timings, excluding themes and discovery");
  const formatTime = (value) => value?.toFixed(1) ?? "n/a";
  for (const sample of samples) {
    console.log(
      `${String(sample.run).padStart(2)} ${sample.kind.padEnd(4)}  ` +
        `wall ${formatTime(sample.wall)}  window ${formatTime(sample.windowLoadTime)}  ` +
        `show ${formatTime(sample.totalToWindowShow)}  ` +
        `ready ${formatTime(sample.totalToEditorReady)}  ` +
        `require ${formatTime(sample.mainRequire)}  core ${formatTime(sample.coreLoad)}  ` +
        `load ${formatTime(sample.packageLoad)}  sync ${formatTime(sample.packageActivationSync)}  ` +
        `activate ${formatTime(sample.packageActivation)}  restore ${formatTime(sample.restore)} ms` +
        (sample.firstEditWall == null
          ? ""
          : `  first edit ${formatTime(sample.firstEditWall)} ms  input ${formatTime(sample.firstEditLatency)} ms  buffer ${formatTime(sample.firstEditBuffer)} ms`) +
        `  host CPU ${sample.hostCpuPercent == null ? "n/a" : sample.hostCpuPercent.toFixed(1) + "%"}`,
    );
    if (sample.moduleCache) {
      const { analysisHits, analysisMisses, v8Enabled } = sample.moduleCache;
      console.log(
        `         module analysis: ${analysisHits} hits, ${analysisMisses} misses  ` +
          `V8 cache ${v8Enabled ? "enabled" : "disabled"}`,
      );
    }
  }
  const summaryKind = summarySamples[0].kind;
  console.log(`${summaryKind} median/p95/min/max (ms)`);
  for (const [name, values] of Object.entries(result.summary)) {
    const stats = values
      ? `${formatTime(values.median)} / ${formatTime(values.p95)} / ${formatTime(values.min)} / ${formatTime(values.max)}`
      : "n/a";
    console.log(`  ${name.padEnd(31)} ${stats}`);
  }
  const { runs: measuredRuns, cleanRuns, loading, activation, packageRuns } = result.packageLimit;
  console.log(
    `Timecop ${summaryKind} limit ${packageThreshold} ms  ${cleanRuns}/${measuredRuns} runs within limit  ` +
      `${loading} loading and ${activation} activation overruns across ${packageRuns} package runs`,
  );
  for (const [stage, packages] of Object.entries(result.slowPackages)) {
    console.log(
      `${stage} ${summaryKind} samples above ${packageThreshold} ms (${packages.length} packages)`,
    );
    for (const pack of packages) {
      console.log(
        `  ${pack.name.padEnd(28)} ${pack.overThreshold}/${pack.measured} (${pack.overThresholdPercent.toFixed(1)}%)  ` +
          `median ${pack.median.toFixed(1)} p95 ${pack.p95.toFixed(1)} max ${pack.max.toFixed(1)}  ` +
          pack.breaches.map(({ run, time }) => `#${run}=${time}ms`).join(" "),
      );
    }
  }
  console.log(`${summaryKind} package settings readiness, including concurrent work (ms)`);
  for (const pack of result.packageSettings.slice(0, 10)) {
    console.log(`  ${pack.name.padEnd(28)} ${pack.median.toFixed(1)} (max ${pack.max.toFixed(1)})`);
  }
  console.log(`${summaryKind} package grammar readiness, including concurrent work (ms)`);
  for (const pack of result.packageGrammars.slice(0, 10)) {
    console.log(`  ${pack.name.padEnd(28)} ${pack.median.toFixed(1)} (max ${pack.max.toFixed(1)})`);
  }
}

async function evaluate({ positional, options }) {
  const expression = options.f ? fs.readFileSync(options.f, "utf8") : positional.join(" ");
  if (!expression.trim()) fail("nothing to evaluate");
  const client = await clientFor(options);
  const value = await client.evaluate(expression).catch((error) => fail(error.message));
  client.close();
  if (value === undefined) return;
  console.log(options.raw && typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

async function lsp({ positional, options }) {
  const manifestPath = options.f || positional[0];
  if (!manifestPath) fail("which LSP conformance manifest?");
  const { assertResult, loadManifest, rendererExpression } = require("./drive-lsp");
  const manifest = loadManifest(manifestPath);
  const client = await clientFor(options);
  const result = await client
    .evaluate(rendererExpression(manifest))
    .catch((error) => fail(error.message));
  client.close();
  const passed = assertResult(manifest, result);
  console.log(`${result.displayName} (${result.grammarScope})`);
  for (const name of passed) console.log(`  pass  ${name}`);
  console.log(`${passed.length} LSP conformance checks passed`);
}

async function dispatch({ positional, options }) {
  const command = positional[0];
  if (!command) fail("which command?");
  const target = options.target
    ? `document.querySelector(${JSON.stringify(options.target)})`
    : "lumine.views.getView(lumine.workspace)";
  const client = await clientFor(options);
  const dispatched = await client
    .evaluate(
      `(() => {
        const target = ${target};
        if (!target) return null;
        return lumine.commands.dispatch(target, ${JSON.stringify(command)});
      })()`,
    )
    .catch((error) => fail(error.message));
  client.close();
  if (dispatched === null) fail(`no element matched ${options.target}`);
  // `dispatch` returns false when nothing was listening — a silent no-op is the
  // most common reason a driven command "does nothing".
  console.log(dispatched ? `dispatched ${command}` : `${command} had no handler on the target`);
}

async function reload({ options }) {
  const client = await clientFor(options);
  const marker = JSON.stringify(`driveReload-${require("node:crypto").randomUUID()}`);
  // Reloading tears the socket down, so the call cannot be awaited — fire it
  // from a timer and reconnect to the new target.
  await client
    .evaluate(
      `window[${marker}] = true; setTimeout(() => lumine.commands.dispatch(window, "window:reload"), 50); "reloading"`,
    )
    .catch(() => {});
  client.close();
  await sleep(2000);
  const next = await clientFor(options, { timeout: 60000 });
  await waitForReady(
    next,
    60000,
    `${READY} && !Object.hasOwn(window, ${marker}) && lumine.window.getLoadTime() != null`,
  );
  next.close();
  console.log("reloaded");
}

function describeArg(argument) {
  if (argument.value !== undefined) {
    return typeof argument.value === "string" ? argument.value : JSON.stringify(argument.value);
  }
  return argument.description || argument.preview?.description || argument.type;
}

async function tailConsole({ options }) {
  const client = await clientFor(options);
  const started = Date.now();
  const stamp = () => String(Date.now() - started).padStart(6, " ");
  await client.send("Runtime.enable");
  await client.send("Log.enable");
  client.on("Runtime.consoleAPICalled", ({ type, args }) => {
    console.log(`${stamp()}ms [${type}] ${args.map(describeArg).join(" ")}`);
  });
  client.on("Runtime.exceptionThrown", ({ exceptionDetails }) => {
    const detail = exceptionDetails.exception?.description || exceptionDetails.text;
    console.log(`${stamp()}ms [uncaught] ${detail}`);
  });
  client.on("Log.entryAdded", ({ entry }) => {
    console.log(`${stamp()}ms [${entry.level}] ${entry.text}`);
  });

  const ms = options.ms === undefined ? 5000 : Number(options.ms);
  if (ms > 0) {
    await sleep(ms);
    client.close();
  }
}

// Deprecations (and the rest of the DevTools "Issues" panel) never reach the
// console — Chromium files them on the Audits domain, so `console` is blind to
// them. Subscribing before `Audits.enable` matters: enabling replays the
// issues the page has already collected, so this also shows issues filed
// before the connection existed.
async function tailIssues({ options }) {
  const client = await clientFor(options);
  const started = Date.now();
  const stamp = () => String(Date.now() - started).padStart(6, " ");
  client.on("Audits.issueAdded", ({ issue }) => {
    console.log(`${stamp()}ms [${issue.code}] ${JSON.stringify(issue.details)}`);
  });
  await client.send("Audits.enable");

  const ms = options.ms === undefined ? 5000 : Number(options.ms);
  if (ms > 0) {
    await sleep(ms);
    client.close();
  }
}

async function shot({ positional, options }) {
  const selector = positional[0];
  if (!selector) fail("which selector?");
  const client = await clientFor(options);
  const rect = await client
    .evaluate(
      `(() => {
        const all = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
        const shown = all.filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const el = shown[${Number(options.index || 0)}];
        if (!el) return { matched: all.length, shown: shown.length };
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height, matched: all.length, shown: shown.length };
      })()`,
    )
    .catch((error) => fail(error.message));

  if (rect.width === undefined) {
    fail(`selector matched ${rect.matched} element(s), ${rect.shown} of them rendered`);
  }
  // A hidden duplicate reports a zero rect and a closed dock keeps its rows at
  // NEGATIVE x. A clip with a negative origin does not error — it silently
  // captures somewhere else, which looks like a real screenshot and is not.
  if (rect.x < 0 || rect.y < 0) {
    fail(
      `element is off-screen at (${Math.round(rect.x)}, ${Math.round(rect.y)}) — ` +
        `open the dock or pane that holds it first`,
    );
  }

  // DOM rectangles use CSS pixels; screenshot clips use device-independent
  // pixels. Page zoom changes their ratio independently of display scaling.
  const { visualViewport } = await client.send("Page.getLayoutMetrics");
  const zoom = visualViewport.zoom ?? 1;
  const { data } = await client.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
    clip: {
      x: rect.x * zoom,
      y: rect.y * zoom,
      width: rect.width * zoom,
      height: rect.height * zoom,
      scale: Number(options.scale || 1),
    },
  });
  client.close();
  if (!options.out) fs.mkdirSync(SCRATCH, { recursive: true });
  const out = path.resolve(options.out || path.join(SCRATCH, "drive-shot.png"));
  fs.writeFileSync(out, Buffer.from(data, "base64"));
  console.log(`${out} (${Math.round(rect.width)}x${Math.round(rect.height)})`);
}

// Holding a rate for a while, for a repro driven by hand or by another command.
// It has to block: the rate dies with this connection (see clientFor).
async function throttle({ positional, options }) {
  const rate = Number(positional[0]);
  if (!Number.isFinite(rate) || rate < 1) fail("rate must be 1 or more (1 = no throttling)");
  const ms = options.ms === undefined ? 30000 : Number(options.ms);
  const client = await clientFor({ ...options, throttle: rate });
  console.log(
    `renderer throttled ${rate}x — ${ms > 0 ? `holding ${ms}ms` : "holding until killed"}`,
  );
  if (ms > 0) {
    await sleep(ms);
    client.close();
    console.log("throttling released");
  }
}

async function targets({ options }) {
  const port = Number(options.port || DEFAULT_PORT);
  const windows = await listWindows(port).catch(() => []);
  if (!windows.length) fail(`nothing debuggable on port ${port}`);
  windows.forEach((target, index) => console.log(`${index}  ${target.title}`));
}

async function quit({ options }) {
  const port = Number(options.port || DEFAULT_PORT);
  const windows = await listWindows(port).catch(() => []);
  if (windows.length) {
    const client = await clientFor(options);
    await client.evaluate("setTimeout(() => lumine.window.close(), 50), 'closing'").catch(() => {});
    client.close();
    console.log("closing");
    return;
  }
  // No window answering — fall back to the pid `launch` recorded, so a hung
  // instance can still be cleared without hunting for it in a task manager.
  const pidPath = path.join(path.resolve(options.home || homeForPort(port)), "drive.pid");
  if (!fs.existsSync(pidPath)) fail(`nothing to quit on port ${port}`);
  const pid = Number(fs.readFileSync(pidPath, "utf8"));
  try {
    process.kill(pid);
    console.log(`killed ${pid}`);
  } catch {
    fail(`no window on port ${port} and pid ${pid} is gone`);
  }
}

// Drags the mouse with TRUSTED events, which is the whole point: a MouseEvent
// dispatched from `eval` starts no native selection, opens no context menu and
// carries `isTrusted: false` wherever a listener checks. Anything that asks
// what the mouse actually does needs this rather than a synthetic dispatch.
// Takes either four numbers (client coordinates) or a selector, in which case
// it drags across the element's box from just inside one edge to the other.
async function drag({ positional, options }) {
  const client = await clientFor(options);
  let from;
  let to;

  if (positional.length >= 4 && positional.every((value) => !Number.isNaN(Number(value)))) {
    const [x1, y1, x2, y2] = positional.map(Number);
    from = { x: x1, y: y1 };
    to = { x: x2, y: y2 };
  } else {
    const selector = positional[0];
    if (!selector) fail("which selector, or which four coordinates?");
    const rect = await client
      .evaluate(
        // Same filter as `shot`, for the same reason: an editor keeps
        // off-screen measurement copies of its lines, and dragging across one
        // of those lands on whatever is at those coordinates instead.
        `(() => {
          const all = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
          const shown = all.filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.x >= 0 && r.y >= 0 &&
              r.right <= window.innerWidth && r.bottom <= window.innerHeight;
          });
          const el = shown[${Number(options.index || 0)}];
          if (!el) return { matched: all.length, shown: shown.length };
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height, matched: all.length, shown: shown.length };
        })()`,
      )
      .catch((error) => fail(error.message));
    if (rect.width === undefined) {
      fail(`selector matched ${rect.matched} element(s), ${rect.shown} of them on screen`);
    }
    if (rect.width < 4 || rect.height < 4) fail("that element is too small to drag across");
    const y = rect.y + rect.height / 2;
    from = { x: rect.x + 2, y };
    to = { x: rect.x + rect.width - 2, y };
  }

  const steps = Math.max(1, Number(options.steps || 8));
  const move = (x, y, buttons) =>
    client.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      button: buttons ? "left" : "none",
      buttons,
    });

  await move(from.x, from.y, 0);
  await client.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: from.x,
    y: from.y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await move(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t, 1);
    await sleep(16);
  }
  await client.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: to.x,
    y: to.y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
  console.log(
    `dragged (${Math.round(from.x)}, ${Math.round(from.y)}) → (${Math.round(to.x)}, ${Math.round(to.y)})`,
  );
  client.close();
}

// Moves the pointer and leaves it there, holding nothing. What a hover is:
// `drag` presses the button, and a press is its own event — it dismisses
// tooltips, moves carets and takes focus, none of which a hover does.
async function move({ positional, options }) {
  const [x, y] = positional.map(Number);
  if (!Number.isFinite(x) || !Number.isFinite(y)) fail("which two coordinates?");
  const client = await clientFor(options);
  // Two steps: something that only reacts to movement needs to see movement,
  // and one event at the destination is a teleport.
  await client.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: x - 8,
    y,
    button: "none",
    buttons: 0,
  });
  await sleep(16);
  await client.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    button: "none",
    buttons: 0,
  });
  console.log(`moved to (${x}, ${y})`);
  client.close();
}

const COMMANDS = {
  launch,
  benchmark,
  eval: evaluate,
  lsp,
  dispatch,
  reload,
  console: tailConsole,
  issues: tailIssues,
  shot,
  drag,
  move,
  throttle,
  targets,
  quit,
};

if (require.main === module) {
  const [name, ...rest] = process.argv.slice(2);
  const parsed = parseArgs(rest);
  const askedForHelp = !name || name.startsWith("-") || parsed.options.help || parsed.options.h;
  if (askedForHelp) {
    console.log(USAGE);
    process.exit(name ? 0 : 1);
  }
  if (!COMMANDS[name]) fail(`unknown command "${name}"\n\n${USAGE}`);

  COMMANDS[name](parsed).catch((error) => fail(error.message));
}

module.exports = {
  connect,
  hostCpuPercent,
  prepareIsolatedHome,
  readStartupSnapshot,
  summarizeStartup,
  summarizePackages,
  summarizePackageLimit,
  linkDevelopmentPackages,
};
