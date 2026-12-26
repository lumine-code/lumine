const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("@lumine-code/fs-plus");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();
const dedent = require("dedent");
const ConfigFile = require("../../src/config-file");
const CSON = require("@lumine-code/season");

describe("ConfigFile", () => {
  let filePath, configFile, subscription;

  beforeEach(async () => {
    const tempDir = fs.realpathSync(temp.mkdirSync());
    filePath = path.join(tempDir, "the-config.json");
  });

  afterEach(() => {
    subscription?.dispose();
  });

  describe("when the file does not exist", () => {
    it("returns an empty object from .get()", async () => {
      configFile = new ConfigFile(filePath, lumine.fileWatchClient);
      subscription = await configFile.watch();
      assert.deepEqual(configFile.get(), {});
    });
  });

  describe("when the file is empty", () => {
    it("returns an empty object from .get()", async () => {
      writeFileSync(filePath, "");
      configFile = new ConfigFile(filePath, lumine.fileWatchClient);
      subscription = await configFile.watch();
      assert.deepEqual(configFile.get(), {});
    });
  });

  describe("when the file is updated with valid JSONC", () => {
    it("notifies onDidChange observers with the data", async () => {
      configFile = new ConfigFile(filePath, lumine.fileWatchClient);
      subscription = await configFile.watch();

      const event = new Promise((resolve) => configFile.onDidChange(resolve));

      writeFileSync(
        filePath,
        dedent`
        {
          // Comments are supported in the default JSON configuration.
          "*": { "foo": "bar" },
          "javascript": { "foo": "baz" }
        }
      `,
      );

      assert.deepEqual(await event, {
        "*": { foo: "bar" },
        javascript: { foo: "baz" },
      });

      assert.deepEqual(configFile.get(), {
        "*": { foo: "bar" },
        javascript: { foo: "baz" },
      });
    });
  });

  describe("when the file is updated with invalid JSONC", () => {
    it("notifies onDidError observers", async () => {
      configFile = new ConfigFile(filePath, lumine.fileWatchClient);
      subscription = await configFile.watch();

      const message = new Promise((resolve) => configFile.onDidError(resolve));

      writeFileSync(
        filePath,
        dedent`
        { um what? }
      `,
        2,
      );

      const notification = await message;
      assert.equal(notification.message, "Unable to load user settings");
      assert.ok(notification.detail.includes(`Path: ${filePath}\n`));

      const event = new Promise((resolve) => configFile.onDidChange(resolve));

      writeFileSync(
        filePath,
        dedent`
        {
          "*": { "foo": "bar" },
          "javascript": { "foo": "baz" }
        }
      `,
        4,
      );

      assert.deepEqual(await event, {
        "*": { foo: "bar" },
        javascript: { foo: "baz" },
      });
    });
  });

  describe("ConfigFile.at()", () => {
    let path0, path1;

    beforeEach(() => {
      path0 = filePath;
      path1 = path.join(fs.realpathSync(temp.mkdirSync()), "the-config.json");

      configFile = ConfigFile.at(path0, lumine.fileWatchClient);
    });

    it("returns an existing ConfigFile", () => {
      const cf = ConfigFile.at(path0, lumine.fileWatchClient);
      assert.deepEqual(cf, configFile);
    });

    it("creates a new ConfigFile for unrecognized paths", () => {
      const cf = ConfigFile.at(path1, lumine.fileWatchClient);
      assert.notDeepEqual(cf, configFile);
    });
  });

  describe("unchanged reloads", () => {
    let contents, changes;

    beforeEach((t) => {
      configFile = new ConfigFile(filePath, lumine.fileWatchClient);
      contents = {};
      changes = [];
      t.mock.method(CSON, "readFile", (_path, callback) => callback(null, contents));
      configFile.onDidChange((value) => changes.push(value));
    });

    it("publishes an initial empty snapshot only once", async () => {
      await configFile.reload();
      await configFile.reload();

      assert.deepEqual(changes, [{}]);
    });

    it("ignores identical parsed contents regardless of object key order", async () => {
      contents = { "*": { minimap: { disabledLayers: ["navigation"] }, marker: {} } };
      await configFile.reload();
      contents = { "*": { marker: {}, minimap: { disabledLayers: ["navigation"] } } };
      await configFile.reload();

      assert.equal(changes.length, 1);
      assert.deepEqual(configFile.get(), contents);
    });

    it("settles an unchanged write and ignores its delayed watcher echo", async (t) => {
      contents = { "*": { minimap: { disabledLayers: ["navigation"] } } };
      await configFile.reload();
      changes.length = 0;
      t.mock.method(CSON, "writeFile", (_path, _data, callback) => {
        configFile.requestLoad();
        callback();
      });

      await configFile.update(contents);
      await new Promise((resolve) => setTimeout(resolve, 300));

      assert.deepEqual(changes, []);
      assert.deepEqual(configFile.pendingUpdates, []);
      assert.deepEqual(configFile.reloadCallbacks, []);
    });
  });

  describe("overlapping reloads", () => {
    let reads;
    let changes;
    let errors;

    beforeEach((t) => {
      configFile = new ConfigFile(filePath, lumine.fileWatchClient);
      reads = [];
      changes = [];
      errors = [];
      t.mock.method(CSON, "readFile", (_path, callback) => reads.push(callback));
      configFile.onDidChange((value) => changes.push(value));
      configFile.onDidError((message) => errors.push(message));
    });

    for (const newestFirst of [false, true]) {
      it(`retains the newest read when the ${newestFirst ? "newer" : "older"} read finishes first`, async () => {
        const older = configFile.reload();
        const newer = configFile.reload();
        const olderContents = { value: "obsolete" };
        const newerContents = { value: "current" };

        if (newestFirst) {
          reads[1](null, newerContents);
          await newer;
          reads[0](null, olderContents);
          await older;
        } else {
          reads[0](null, olderContents);
          await older;
          assert.deepEqual(changes, []);
          reads[1](null, newerContents);
          await newer;
        }

        assert.deepEqual(configFile.get(), newerContents);
        assert.deepEqual(changes, [newerContents]);
        assert.deepEqual(errors, []);
      });
    }

    it("ignores an obsolete read error after a newer read succeeds", async () => {
      const older = configFile.reload();
      const newer = configFile.reload();
      const current = { value: "current" };
      reads[1](null, current);
      await newer;
      reads[0](new Error("Contents were replaced"));
      await older;

      assert.deepEqual(configFile.get(), current);
      assert.deepEqual(changes, [current]);
      assert.deepEqual(errors, []);
    });

    it("preserves the previous value and reports the newest read error", async () => {
      configFile.value = { value: "previous" };
      const older = configFile.reload();
      const newer = configFile.reload();
      reads[1](new Error("Current contents are invalid"));
      await newer;
      reads[0](null, { value: "obsolete" });
      await older;

      assert.deepEqual(configFile.get(), { value: "previous" });
      assert.deepEqual(changes, []);
      assert.equal(errors.length, 1);
      assert.deepEqual(errors[0], {
        message: "Unable to load user settings",
        detail: `Path: ${filePath}\nCurrent contents are invalid`,
      });
    });

    it("completes update callbacks only after the newest read succeeds", async (t) => {
      const written = new Promise((resolve) => {
        t.mock.method(CSON, "writeFile", (_path, _value, callback) => {
          callback();
          resolve();
        });
      });
      const updated = t.mock.fn();
      const update = configFile.update({ value: "saved" }).then(updated);
      await written;
      const older = configFile.reload();
      const newer = configFile.reload();
      reads[0](null, { value: "obsolete" });
      reads[1](null, { value: "obsolete" });
      await older;
      assert.ok(!(updated.mock.callCount() > 0));
      reads[2](null, { value: "saved" });
      await Promise.all([newer, update]);
      assert.equal(updated.mock.callCount(), 1);
    });
  });
});

function writeFileSync(filePath, content, seconds = 2) {
  const utime = Date.now() / 1000 + seconds;
  fs.writeFileSync(filePath, content);
  fs.utimesSync(filePath, utime, utime);
}
