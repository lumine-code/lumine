"use strict";

const { EventEmitter } = require("node:events");
const { Readable } = require("node:stream");
const { clearTimeout, setTimeout } = require("node:timers");

const STARTUP_MS = 10000;
const IDLE_MS = 5000;
const FIRST_PROCESS_GAP_MS = 240;

function startWorker() {
  const entry = require.resolve("./directory-process-worker");
  const script = `require(${JSON.stringify(entry)}).connect(self);`;
  const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }));
  try {
    const worker = new globalThis.window.Worker(url);
    return { worker, release: () => URL.revokeObjectURL(url) };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

// A large Windows project starts many small processes. Even an asynchronous
// spawn can block the caller for several frames. Keep parsing, result ordering
// and cancellation on the existing queues. A worker handles process I/O
// and can walk symlinks directly without starting an Electron per root.
class DirectoryWorker {
  constructor({ create = startWorker, startup = STARTUP_MS, idle = IDLE_MS } = {}) {
    this.create = create;
    this.startup = startup;
    this.idle = idle;
    this.current = null;
  }

  #start() {
    const owner = this.create();
    const { worker } = owner;
    owner.jobs = new Map();
    owner.nextId = 0;
    this.current = owner;
    const failure = (message) => this.#stop(owner, new Error(message));
    owner.timer = setTimeout(() => failure("Directory worker failed to start"), this.startup);
    worker.onerror = (event) => {
      event.preventDefault();
      failure(event.message || "Directory worker failed");
    };
    worker.addEventListener("messageerror", () => failure("Invalid directory worker response"));
    worker.onmessage = ({ data }) => {
      if (this.current !== owner) return;
      if (data.type === "ready") {
        if (owner.ready) return;
        owner.ready = true;
        clearTimeout(owner.timer);
        for (const job of owner.jobs.values()) job.start();
        return;
      }
      const job = owner.jobs.get(data.id);
      if (!job) return;
      if (data.type === "exit") {
        const error = data.error && Object.assign(new Error(data.error.message), data.error);
        job.finish(data.code, error);
      } else if (data.type !== "stdout" && data.type !== "stderr") {
        failure("Unexpected directory worker message");
      } else if (!job.killed) {
        const stream = job[data.type];
        if (stream.destroyed) job.kill();
        else if (stream.push(data.text, "utf8")) job.resume(data.type);
        else job.blocked.add(data.type);
      }
    };
    return owner;
  }

  #stop(owner, failure) {
    if (owner !== this.current) return;
    this.current = null;
    clearTimeout(owner.timer);
    owner.worker.terminate();
    owner.release();
    for (const job of owner.jobs.values()) job.finish(null, failure);
  }

  run(request) {
    const owner = this.current ?? this.#start();
    if (owner.ready) clearTimeout(owner.timer);
    const id = ++owner.nextId;
    const job = new EventEmitter();
    owner.jobs.set(id, job);
    job.blocked = new Set();
    job.resume = (stream) => {
      if (!job.killed && owner.jobs.has(id))
        owner.worker.postMessage({ type: "resume", id, stream });
    };
    for (const stream of ["stdout", "stderr"]) {
      // The remote reader waits after every chunk. A paused consumer thus
      // bounds the pipe even while another root continues to deliver results.
      job[stream] = new Readable({
        read() {
          if (job.blocked.delete(stream)) job.resume(stream);
        },
      });
    }
    job.finish = (code, error) => {
      if (!owner.jobs.delete(id)) return;
      if (owner === this.current && !owner.jobs.size) {
        clearTimeout(owner.timer);
        if (!owner.ready) this.#stop(owner);
        else owner.timer = setTimeout(() => this.#stop(owner), this.idle);
      }
      if (error) job.emit("error", error);
      job.stdout.push(null);
      job.stderr.push(null);
      job.emit("close", code);
    };
    job.kill = () => {
      if (!owner.jobs.has(id) || job.killed) return;
      job.killed = true;
      if (owner.ready) owner.worker.postMessage({ type: "cancel", id });
      else job.finish(null);
    };
    job.start = () => {
      try {
        owner.worker.postMessage({ type: "start", id, request });
      } catch (error) {
        // A warm launch can fail before the caller attaches the error listener.
        queueMicrotask(() => job.finish(null, error));
      }
      request = null;
    };
    if (owner.ready) job.start();
    return job;
  }
}

const workers = new Map();

function launch(kind, request) {
  if (
    process.type !== "renderer" ||
    process.platform !== "win32" ||
    typeof globalThis.window?.Worker !== "function"
  )
    return require("./directory-process-worker").start(request);

  // Keep file discovery independent of an interactive text query. A single
  // ripgrep search need not wait for a cold worker. Route the rest of the
  // burst, consecutive searches and every link-aware walk off the UI thread.
  let client = workers.get(kind);
  if (!client) {
    client = new DirectoryWorker();
    workers.set(kind, client);
  }
  if (!request.index && !client.current) {
    const time = performance.now();
    if (client.lastDirect == null || time - client.lastDirect > FIRST_PROCESS_GAP_MS) {
      client.lastDirect = time;
      return require("./directory-process-worker").start(request);
    }
  }
  // Each request sees the caller's current environment, even on a reused worker.
  return client.run(
    request.index
      ? { ...request, home: require("node:os").homedir(), xdg: process.env.XDG_CONFIG_HOME ?? "" }
      : { ...request, env: { ...process.env } },
  );
}

module.exports = { DirectoryWorker, launch };
