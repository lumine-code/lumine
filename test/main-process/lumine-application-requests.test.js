const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();
const fs = require("@lumine-code/fs-plus");
const electron = require("electron");
const sinon = require("sinon").createSandbox();
const LumineApplication = require("../../src/lumine-application");
const LaunchScenario = require("../helpers/launch-scenario");

describe("LumineApplication", function () {
  let scenario;
  beforeEach(async () => {
    scenario = new LaunchScenario(sinon);
    await scenario.init();
  });
  afterEach(() => scenario.destroy());

  describe("clipboard requests", function () {
    // The renderer half of this lives in `src/clipboard-bridge.js`; Electron
    // deprecated its direct access to the clipboard, so every operation
    // arrives here by name instead.
    const handle = (method, ...args) =>
      LumineApplication.prototype.handleClipboardRequest(method, args);

    it("routes text operations through the Promise-based clipboard", async function () {
      const readText = sinon.stub(electron.clipboard, "readText").resolves("text");
      const writeText = sinon.stub(electron.clipboard, "writeText").resolves();

      assert.equal(await handle("readText"), "text");
      assert.deepEqual(readText.lastCall.args, []);

      await handle("writeText", "selection");
      assert.deepEqual(writeText.lastCall.args, ["selection"]);
    });

    it("carries images across the process boundary as PNG bytes", async function () {
      const png = Buffer.from("png image data");
      const read = sinon.stub(electron.clipboard, "read").resolves([
        {
          types: ["image/png"],
          getType: sinon.stub().resolves(new Blob([png], { type: "image/png" })),
        },
      ]);
      const write = sinon.stub(electron.clipboard, "write").resolves();

      assert.deepEqual(await handle("readImage"), png);
      assert.equal(read.calledOnce, true);

      // The renderer's Buffer arrives as a Uint8Array — structured clone knows
      // nothing of Node's subclass. Electron 44 accepts it as a Blob payload.
      await handle("writeImage", new Uint8Array(png));
      const [items] = write.lastCall.args;
      assert.equal(items.length, 1);
      const blob = await items[0].getType("image/png");
      assert.deepEqual(Buffer.from(await blob.arrayBuffer()), png);
    });

    it("answers an unrecognised request with nothing", async function () {
      assert.equal(await handle("readBookmark"), null);
    });
  });

  describe("starting a test run", function () {
    // `exit()` does not unwind the stack the way `process.exit()` is assumed
    // to, so a rejected test run has to return on its own. Before it did, the
    // messages below were printed and then buried under a type error raised by
    // the null they left behind.
    let app;

    beforeEach(function () {
      // The scenario stubs runner resolution out, since its temp project roots
      // have no package.json above them — that is exactly the case under test.
      app = scenario.addApplication({ devResourcePath: path.resolve(__dirname, "../..") });
      app.resolveTestRunnerPath.restore();
      sinon.stub(app, "exit");
      sinon.stub(process.stderr, "write");
    });

    it("reports a test path with no package.json above it", function () {
      const orphanPath = path.join(temp.mkdirSync("lumine-orphan-specs-"), "spec");

      assert.equal(app.resolveTestRunnerPath(orphanPath), null);
      assert.equal(app.exit.calledWith(1), true);
      assert.match(process.stderr.write.lastCall.args[0], /Could not find a package\.json/);
    });

    it("reports a run with no test paths, and opens no window", function () {
      assert.equal(
        app.runTests({
          headless: true,
          resourcePath: app.resourcePath,
          executedFrom: process.cwd(),
          pathsToOpen: [],
        }),
        null,
      );
      assert.equal(app.exit.calledWith(1), true);
      assert.match(process.stderr.write.lastCall.args[0], /Specify at least one test path/);
      assert.equal(app.createWindow.called, false);
    });

    it("renders only local Windows command-line test windows offscreen", function () {
      const originalCI = process.env.CI;
      const options = {
        headless: true,
        resourcePath: app.resourcePath,
        executedFrom: process.cwd(),
        pathsToOpen: [path.resolve(__dirname, "../../spec")],
      };

      try {
        delete process.env.CI;
        app.runTests(options);
        assert.strictEqual(
          app.createWindow.lastCall.args[0].offscreen,
          process.platform === "win32",
        );

        process.env.CI = "true";
        app.runTests(options);
        assert.equal(app.createWindow.lastCall.args[0].offscreen, false);
      } finally {
        if (originalCI == null) {
          delete process.env.CI;
        } else {
          process.env.CI = originalCI;
        }
      }
    });

    it("uses the Node renderer for integration directories and individual test files", function () {
      const root = path.resolve(__dirname, "../..");
      for (const file of ["test/integration", "test/integration/spec-window-rendering.test.js"]) {
        assert.match(app.resolveTestRunnerPath(path.join(root, file)), /renderer-test-runner/);
      }
    });

    it("resolves the default runner for a package that declares none", function () {
      const root = temp.mkdirSync("lumine-default-runner-");
      const specPath = path.join(root, "spec");
      fs.mkdirSync(specPath);
      fs.writeFileSync(path.join(root, "package.json"), "{}");
      const runnerPath = app.resolveTestRunnerPath(specPath);

      assert.notEqual(runnerPath, null);
      assert.match(runnerPath, /renderer-test-runner/);
      assert.equal(app.exit.called, false);
    });

    it("resolves a declared local runner before looking in the editor", function () {
      const root = temp.mkdirSync("lumine-local-runner-");
      const specPath = path.join(root, "spec");
      fs.mkdirSync(specPath);
      fs.writeFileSync(path.join(root, "package.json"), '{"lumineTestRunner":"./runner"}');
      const runnerPath = path.join(root, "runner.js");
      fs.writeFileSync(runnerPath, "module.exports = () => {};");

      assert.strictEqual(
        fs.realpathSync(app.resolveTestRunnerPath(specPath)),
        fs.realpathSync(runnerPath),
      );
      assert.equal(app.exit.called, false);
    });

    it("resolves legacy entry points and private files in a linked runner", function () {
      const provider = temp.mkdirSync("lumine-linked-runner-provider-");
      fs.writeFileSync(
        path.join(provider, "package.json"),
        '{"main":"legacy.js","exports":{".":"./modern.js"}}',
      );
      for (const file of ["legacy.js", "modern.js", "private.js"]) {
        fs.writeFileSync(path.join(provider, file), "module.exports = () => {};");
      }

      for (const [specifier, expected] of [
        ["linked-runner", "legacy.js"],
        ["linked-runner/private", "private.js"],
      ]) {
        const root = temp.mkdirSync("lumine-linked-runner-consumer-");
        const specPath = path.join(root, "spec");
        const modulesPath = path.join(root, "node_modules");
        fs.mkdirSync(specPath);
        fs.mkdirSync(modulesPath);
        fs.symlinkSync(provider, path.join(modulesPath, "linked-runner"), "junction");
        fs.writeFileSync(
          path.join(root, "package.json"),
          JSON.stringify({ lumineTestRunner: specifier }),
        );

        assert.strictEqual(
          fs.realpathSync(app.resolveTestRunnerPath(specPath)),
          fs.realpathSync(path.join(provider, expected)),
        );
      }
      assert.equal(app.exit.called, false);
    });
  });
});
