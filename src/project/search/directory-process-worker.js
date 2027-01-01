"use strict";

const { spawn, fork } = require("node:child_process");

function start({ cwd, path, args, index, env = process.env }) {
  if (!index)
    return spawn(path, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const child = fork(require.resolve("./file-index-worker"), [], {
    cwd,
    env: { ...env, ELECTRON_RUN_AS_NODE: "1", ELECTRON_NO_ATTACH_CONSOLE: "1" },
    execArgv: [],
    silent: true,
    windowsHide: true,
  });
  child.once("spawn", () => {
    if (child.connected && !child.killed) child.send(index);
  });
  return child;
}

async function publish(port, job, stream, text) {
  if (job.killed) return;
  const { promise, resolve } = Promise.withResolvers();
  job[stream] = resolve;
  port.postMessage({ id: job.id, type: stream, text });
  await promise;
  job[stream] = null;
}

async function pipe(port, job, stream) {
  // Decode before posting. A UTF-8 character may straddle two pipe reads.
  const source = job.child[stream].setEncoding("utf8");
  for await (const text of source) {
    if (job.killed) break;
    await publish(port, job, stream, text);
  }
}

function cancel(job) {
  if (job.killed) return;
  job.killed = true;
  job.stdout?.();
  job.stderr?.();
  job.child?.kill();
  job.controller?.abort();
}

async function index(port, job, request) {
  const walk = require("./file-index-worker");
  job.controller = new AbortController();
  // Up to twelve directory readers can emit concurrently. Only one chunk
  // per root crosses the thread boundary until its consumer catches up.
  let tail = Promise.resolve();
  function output(text) {
    tail = tail.then(() => publish(port, job, "stdout", text));
    return tail;
  }
  await walk(request.index, {
    root: request.cwd,
    home: request.home,
    xdg: request.xdg,
    signal: job.controller.signal,
    output,
  });
  return 0;
}

async function scan(port, job, request) {
  const child = start(request);
  job.child = child;
  let failure;
  child.on("error", (e) => (failure ??= e));
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    await Promise.all([pipe(port, job, "stdout"), pipe(port, job, "stderr")]);
  } catch (error) {
    failure ??= error;
    cancel(job);
  }
  const code = await closed;
  if (failure) throw failure;
  return code;
}

function connect(port) {
  const jobs = new Map();
  process.once("exit", () => {
    for (const job of jobs.values()) cancel(job);
  });
  async function run({ id, request }) {
    const job = { id };
    jobs.set(id, job);
    let code = null,
      error;
    try {
      code = await (request.index ? index : scan)(port, job, request);
    } catch (e) {
      if (!job.killed || e.name !== "AbortError") error = e;
    }
    jobs.delete(id);
    port.postMessage({
      id,
      type: "exit",
      code,
      error: error && {
        message: error.message,
        code: error.code,
        errno: error.errno,
        path: error.path,
        syscall: error.syscall,
        spawnargs: error.spawnargs,
      },
    });
  }
  port.onmessage = ({ data }) => {
    if (data.type === "start") return run(data);
    const job = jobs.get(data.id);
    if (!job) return;
    if (data.type === "cancel") cancel(job);
    else if (data.type === "resume") job[data.stream]?.();
  };
  port.postMessage({ type: "ready" });
}

module.exports = { start, connect };
