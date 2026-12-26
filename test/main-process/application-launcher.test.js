const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("child_process");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const sinon = require("sinon");
const { openApplication } = require("../../src/application-launcher");

describe("Application launcher", () => {
  let sandbox;
  let child;
  const executablePath = path.resolve("applications", "GUI application.exe");
  const cwd = path.resolve("project with spaces");

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    child = new EventEmitter();
    child.pid = 123;
    child.unref = sandbox.spy();
  });

  afterEach(() => sandbox.restore());

  it("launches literal arguments directly and resolves only after spawn, without waiting for exit", async () => {
    const spawn = sandbox.stub(childProcess, "spawn").returns(child);
    const args = ["a file & more.gra", 'literal "quotes"', "%PATH%", "a|b", ""];
    let settled = false;
    const pending = openApplication(executablePath, args, { cwd }).then((pid) => {
      settled = true;
      return pid;
    });
    await Promise.resolve();

    assert.equal(settled, false);
    assert.equal(child.unref.called, false);
    assert.equal(
      spawn.calledWithExactly(executablePath, args, {
        cwd,
        shell: false,
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      }),
      true,
    );
    child.emit("spawn");

    assert.strictEqual(await pending, 123);
    assert.equal(child.unref.calledOnce, true);
    assert.strictEqual(child.listenerCount("spawn"), 0);
    assert.strictEqual(child.listenerCount("error"), 0);
    assert.strictEqual(child.listenerCount("exit"), 0);
  });

  it("rejects asynchronous startup errors and releases both startup listeners", async () => {
    sandbox.stub(childProcess, "spawn").returns(child);
    const error = Object.assign(new Error("Executable is missing"), { code: "ENOENT" });
    const pending = openApplication(executablePath);
    child.emit("error", error);

    await assert.rejects(pending, error);
    assert.equal(child.unref.called, false);
    assert.strictEqual(child.listenerCount("spawn"), 0);
    assert.strictEqual(child.listenerCount("error"), 0);
  });

  it("turns a synchronous spawn failure into a rejected promise", async () => {
    const error = Object.assign(new Error("Spawn failed"), { code: "EINVAL" });
    sandbox.stub(childProcess, "spawn").throws(error);

    const pending = openApplication(executablePath);

    assert.equal(pending instanceof Promise, true);
    await assert.rejects(pending, error);
    assert.equal(child.unref.called, false);
  });

  it("rejects relative paths, invalid arguments, and unsupported spawn controls before spawning", async () => {
    const spawn = sandbox.stub(childProcess, "spawn").returns(child);
    for (const args of [
      ["application.exe"],
      [""],
      [null],
      [executablePath + "\0"],
      [executablePath, "file.gra"],
      [executablePath, [123]],
      [executablePath, new Array(1)],
      [executablePath, ["file\0.gra"]],
      [executablePath, [], null],
      [executablePath, [], []],
      [executablePath, [], { cwd: "relative" }],
      [executablePath, [], { cwd: null }],
      [executablePath, [], { cwd: cwd + "\0" }],
      [executablePath, [], { shell: true }],
      [executablePath, [], { windowsVerbatimArguments: true }],
      [executablePath, [], { detached: false }],
    ]) {
      await assert.rejects(openApplication(...args), TypeError);
    }
    assert.equal(spawn.called, false);
  });

  it("reports ENOENT for an executable that really does not exist", async () => {
    const missing = path.join(os.tmpdir(), `lumine-missing-application-${process.pid}`, "app");

    await assert.rejects(openApplication(missing), { code: "ENOENT" });
  });

  it("preserves spaces, quotes, shell metacharacters, and cwd in a real child process", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lumine application launch "));
    const script = path.join(directory, "argv probe.js");
    const output = path.join(directory, "result.json");
    const args = ["a file & more.gra", 'literal "quotes"', "%PATH%", "a|b", ""];
    fs.writeFileSync(
      script,
      "require('fs').writeFileSync(process.argv[2], JSON.stringify({argv: process.argv.slice(3), cwd: process.cwd()}));",
    );
    const originalRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
    const spawn = childProcess.spawn.bind(childProcess);
    let launched, closed;
    sandbox.stub(childProcess, "spawn").callsFake((...spawnArgs) => {
      const spawned = spawn(...spawnArgs);
      if (spawnArgs[2]?.cwd === directory) {
        launched = spawned;
        closed = new Promise((resolve) => launched.once("close", resolve));
      }
      return spawned;
    });
    let pid;

    try {
      // The test runner uses Electron; its executable is also a portable Node
      // probe when this environment key is set. The child inherits its snapshot.
      process.env.ELECTRON_RUN_AS_NODE = "1";
      try {
        pid = await openApplication(process.execPath, [script, output, ...args], {
          cwd: directory,
        });
      } finally {
        if (originalRunAsNode === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
        else process.env.ELECTRON_RUN_AS_NODE = originalRunAsNode;
      }
      assert.equal(Number.isInteger(pid) && pid > 0, true);
      // The launcher deliberately unrefs GUI applications. This probe instead
      // owns the child through fixture cleanup and waits for its close event.
      launched.ref();

      const deadline = Date.now() + 5000;
      while (!fs.existsSync(output) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.deepEqual(JSON.parse(fs.readFileSync(output, "utf8")), {
        argv: args,
        cwd: fs.realpathSync(directory),
      });
    } finally {
      if (launched && launched.exitCode === null && launched.signalCode === null) launched.kill();
      // Windows keeps a live process's working directory open. A kill request
      // does not release it until the child has actually closed.
      if (closed) await closed;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
