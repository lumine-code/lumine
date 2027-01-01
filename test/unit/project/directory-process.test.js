"use strict";

const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { Worker } = require("node:worker_threads");
const temporaryDirectory = require("../../helpers/temp-directory");
const { DirectoryWorker, launch } = require("../../../src/project/search/directory-process");

function fakeWorker() {
  const events = new EventEmitter();
  const released = Promise.withResolvers();
  const worker = {
    addEventListener: events.on.bind(events),
    sent: [],
    stopped: 0,
    postMessage(data) {
      this.sent.push(data);
    },
    terminate() {
      this.stopped++;
    },
    reply(data) {
      this.onmessage({ data });
    },
  };
  return { worker, release: released.resolve, released: released.promise, events };
}

function nodeWorker() {
  const entry = require.resolve("../../../src/project/search/directory-process-worker");
  const source =
    "require(" + JSON.stringify(entry) + ").connect(require('node:worker_threads').parentPort);";
  const thread = new Worker(source, { eval: true });
  const worker = {
    addEventListener: thread.on.bind(thread),
    postMessage: (data) => thread.postMessage(data),
    terminate: () => thread.terminate(),
  };
  thread.on("message", (data) => worker.onmessage({ data }));
  thread.on("error", (e) => worker.onerror({ message: e.message, preventDefault() {} }));
  return { worker, release() {} };
}

async function collect(job) {
  const result = { stdout: "", stderr: "" };
  job.on("error", (error) => {
    result.error = error;
  });
  const closed = new Promise((resolve) => job.once("close", resolve));
  job.stderr.setEncoding("utf8").on("data", (text) => {
    result.stderr += text;
  });
  for await (const text of job.stdout.setEncoding("utf8")) result.stdout += text;
  result.code = await closed;
  return result;
}

test(
  "cancels a cold request, rejects a failed startup and ignores a retired worker",
  { timeout: 5000 },
  async () => {
    const created = [];
    const pool = new DirectoryWorker({
      idle: 20,
      startup: 40,
      create() {
        const owner = fakeWorker();
        created.push(owner);
        return owner;
      },
    });
    const cancelled = pool.run({});
    const result = collect(cancelled);
    cancelled.kill();
    cancelled.kill();
    assert.deepEqual(await result, { stdout: "", stderr: "", code: null });
    const expired = await collect(pool.run({}));
    assert.match(expired.error.message, /start/);
    const old = created[1].worker;
    const first = collect(pool.run({}));
    old.reply({ type: "ready" });
    old.reply({ type: "exit", id: 1, code: 4 });
    old.onerror({ message: "retired", preventDefault() {} });
    const current = created[2].worker;
    assert.equal(current.sent.length, 0);
    current.reply({ type: "ready" });
    current.reply({ type: "ready" });
    assert.equal(current.sent.length, 1);
    current.reply({ type: "stdout", id: 1, text: "ok" });
    current.reply({ type: "exit", id: 1, code: 0 });
    assert.deepEqual(await first, { code: 0, stdout: "ok", stderr: "" });
    const warm = collect(pool.run({}));
    assert.equal(created.length, 3);
    assert.equal(current.sent.at(-1).id, 2);
    current.reply({ type: "exit", id: 2, code: 1 });
    assert.deepEqual(await warm, { code: 1, stdout: "", stderr: "" });
    await Promise.all(created.map((owner) => owner.released));
    assert.ok(created.every(({ worker }) => worker.stopped === 1));
  },
);

test("retires every outstanding reader on a worker transport error", async () => {
  const current = fakeWorker();
  const pool = new DirectoryWorker({ create: () => current });
  const first = collect(pool.run({})),
    second = collect(pool.run({}));
  current.worker.reply({ type: "ready" });
  current.events.emit("messageerror");
  current.worker.reply({ type: "ready" });
  for (const result of await Promise.all([first, second]))
    assert.match(result.error.message, /Invalid/);
  assert.equal(current.worker.stopped, 1);
});

test("keeps a second request through cancellation before readiness", async () => {
  const owner = fakeWorker();
  const pool = new DirectoryWorker({ create: () => owner, idle: 20 });
  const job = pool.run({ root: "first" });
  const cancelled = collect(job);
  const neighbor = collect(pool.run({ root: "second" }));
  job.kill();
  assert.equal(owner.worker.stopped, 0);
  owner.worker.reply({ type: "ready" });
  assert.deepEqual(owner.worker.sent, [{ type: "start", id: 2, request: { root: "second" } }]);
  owner.worker.reply({ type: "stdout", id: 1, text: "late" });
  owner.worker.reply({ type: "stdout", id: 2, text: "second" });
  owner.worker.reply({ type: "exit", id: 2, code: 0 });
  assert.deepEqual(await cancelled, { stdout: "", stderr: "", code: null });
  assert.deepEqual(await neighbor, { stdout: "second", stderr: "", code: 0 });
  await owner.released;
});

function command(script) {
  return { path: process.execPath, cwd: __dirname, args: ["-e", script] };
}

test(
  "the Node transport keeps discovery in its own working directory",
  { timeout: 15000 },
  async (t) => {
    const cwd = temporaryDirectory(t);
    const name = "file-δ.txt";
    fs.writeFileSync(path.join(cwd, name), "hello");
    const result = await collect(
      launch("index", {
        cwd,
        index: { ignoredNames: [], excludeVcsIgnoredPaths: false, scopes: [name] },
      }),
    );
    assert.ifError(result.error);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(
      result.stdout.split("\0").filter((entry) => entry && entry !== "i"),
      ["f" + name],
    );
  },
);

test(
  "keeps split UTF-8 output intact, preserves status and reports missing paths",
  { timeout: 20000 },
  async (t) => {
    const pool = new DirectoryWorker({ idle: 20, create: nodeWorker });
    const text = "😀b△Ł".repeat(90000);
    const script =
      'const b=Buffer.from("😀b△Ł".repeat(90000)); process.stdout.write(b.subarray(0,2)); process.stderr.write("warning"); setImmediate(()=>process.stdout.write(b.subarray(2)));';
    const first = await collect(pool.run(command(script)));
    assert.ifError(first.error);
    assert.ok(first.stdout === text, "multi-chunk output changed");
    assert.equal(first.stderr, "warning");
    assert.equal(first.code, 0);
    const second = await collect(
      pool.run(command("process.exitCode=2;process.stdout.write('second')")),
    );
    assert.deepEqual(second, { code: 2, stdout: "second", stderr: "" });
    const absent = path.join(temporaryDirectory(t), "absent");
    const missing = await collect(pool.run({ path: absent, args: [], cwd: __dirname }));
    assert.equal(missing.error.code, "ENOENT");
    const directory = await collect(pool.run({ ...command(""), cwd: absent }));
    assert.equal(directory.error.code, "ENOENT");
    const malformed = await collect(pool.run({ ...command(""), args: ["x\0y"] }));
    assert.match(malformed.error.message, /null/);
    const invalid = await collect(pool.run({ ...command(""), args: [() => 1] }));
    assert.equal(invalid.error.name, "DataCloneError");
  },
);

test(
  "cancels paused and abandoned pipes without starving another directory",
  { timeout: 20000 },
  async (t) => {
    const pool = new DirectoryWorker({ idle: 20, create: nodeWorker });
    for (const consume of [false, true]) {
      const job = pool.run(command("process.stdout.write(Buffer.alloc(6*1024*1024,97))"));
      t.after(() => job.kill());
      const errors = [];
      job.on("error", (error) => errors.push(error));
      let finished = false;
      const closed = new Promise((resolve) =>
        job.once("close", () => {
          finished = true;
          resolve();
        }),
      );
      await once(job.stdout, "readable");
      if (consume) {
        for await (const data of job.stdout) {
          assert.ok(data.length);
          break;
        }
      } else {
        const other = await collect(pool.run(command("process.stdout.write('other')")));
        assert.equal(other.stdout, "other");
        assert.equal(other.code, 0);
        assert.equal(finished, false);
        assert.ok(job.stdout.readableLength < 1024 * 1024);
      }
      job.kill();
      job.kill();
      await closed;
      assert.deepEqual(errors, []);
    }
  },
);

function listing(cwd, scopes) {
  return {
    cwd,
    index: {
      ignoredNames: [".git", ".gitconfig", ".gitignore", "local-exclude"],
      excludeVcsIgnoredPaths: true,
      scopes,
    },
    home: cwd,
    xdg: "",
  };
}

test(
  "isolates roots, ignore files and literal scopes in one worker",
  { timeout: 15000 },
  async (t) => {
    const pool = new DirectoryWorker({ idle: 20, create: nodeWorker });
    const root = temporaryDirectory(t);
    const folders = ["a", "b"].map((item) => path.join(root, item));
    for (const dir of folders) {
      fs.mkdirSync(dir);
      fs.mkdirSync(path.join(dir, ".git"));
      fs.mkdirSync(path.join(dir, "src"));
      for (const name of ["δ.txt", "δ-2.txt"]) fs.writeFileSync(path.join(dir, "src", name), "");
      fs.writeFileSync(path.join(dir, "index.js"), "");
      fs.writeFileSync(path.join(dir, "drop.md"), "");
      fs.writeFileSync(path.join(dir, ".gitignore"), "drop.md\n");
      fs.writeFileSync(path.join(dir, ".gitconfig"), "[core]\nexcludesFile = local-exclude\n");
      fs.writeFileSync(
        path.join(dir, "local-exclude"),
        dir === folders[0] ? "δ-2.txt\n" : "δ.txt\n",
      );
    }
    const results = await Promise.all(folders.map((dir) => collect(pool.run(listing(dir)))));
    const names = (content) =>
      content
        .split("\0")
        .filter((line) => line && line !== "i")
        .sort();
    for (const [i, result] of results.entries()) {
      assert.ifError(result.error);
      assert.equal(result.code, 0);
      assert.deepEqual(names(result.stdout), [
        "findex.js",
        "f" + path.join("src", i ? "δ-2.txt" : "δ.txt"),
      ]);
    }
    const selected = path.join("src", "δ.txt");
    const scoped = await collect(pool.run(listing(folders[0], [selected])));
    assert.ifError(scoped.error);
    assert.deepEqual(names(scoped.stdout), ["f" + selected]);
    const absent = await collect(pool.run(listing(path.join(root, "missing"))));
    assert.equal(absent.error.code, "ENOENT");
  },
);

test(
  "one paused index can stop while concurrent directory batches drain in full",
  { timeout: 30000 },
  async (t) => {
    const pool = new DirectoryWorker({ idle: 20, create: nodeWorker });
    const root = temporaryDirectory(t);
    const names = [];
    for (let i = 0; i < 8; i++) {
      const rel = "folder" + i;
      const dir = path.join(root, rel);
      fs.mkdirSync(dir);
      for (let j = 0; j < 110; j++) {
        const name = "u" + j + "δ".repeat(102) + ".txt";
        fs.writeFileSync(path.join(dir, name), "");
        names.push("f" + path.join(rel, name));
      }
    }
    const blocked = pool.run(listing(root));
    t.after(() => blocked.kill());
    const closed = once(blocked, "close");
    await once(blocked.stdout, "readable");
    const complete = await collect(pool.run(listing(root)));
    blocked.kill();
    await closed;
    assert.ifError(complete.error);
    assert.equal(complete.code, 0);
    const actual = complete.stdout
      .split("\0")
      .filter((name) => name && name !== "i")
      .sort();
    names.sort();
    assert.equal(actual.length, names.length);
    assert.ok(
      actual.every((name, i) => name === names[i]),
      "lost or duplicated paths",
    );
  },
);
