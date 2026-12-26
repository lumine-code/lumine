const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const temp = require("@lumine-code/fs-temp").track();
const fs = require("@lumine-code/fs-plus");
const path = require("path");
const KeymapManager = require("../../src/keymap-extensions");

describe("keymap-extensions", function () {
  let userKeymapLoaded;
  beforeEach(function (t) {
    lumine.keymaps.configDirPath = temp.path("lumine-spec-keymap-ext");
    fs.writeFileSync(lumine.keymaps.getUserKeymapPath(), "// User keymap\n{}");
    userKeymapLoaded = t.mock.fn();
    lumine.keymaps.onDidLoadUserKeymap(() => userKeymapLoaded());
  });

  afterEach(function () {
    fs.removeSync(lumine.keymaps.configDirPath);
    lumine.keymaps.destroy();
  });

  describe("did-load-user-keymap", () =>
    it("fires when user keymap is loaded", function () {
      lumine.keymaps.loadUserKeymap();
      assert.notEqual(userKeymapLoaded.mock.callCount(), 0);
    }));

  it("uses keymap.json as the default path", () => {
    assert.equal(
      lumine.keymaps.getUserKeymapPath(),
      path.join(lumine.keymaps.configDirPath, "keymap.json"),
    );
  });

  it("keeps fatal keymap diagnostics and reporting identity below the summary", (t) => {
    const userKeymapPath = lumine.keymaps.getUserKeymapPath();
    const error = new Error("Invalid [keymap] entry with `backticks`");
    error.path = userKeymapPath;
    const notificationManager = { addFatalError: t.mock.fn() };
    const keymaps = new KeymapManager({
      configDirPath: lumine.keymaps.configDirPath,
      notificationManager,
    });
    t.mock.method(keymaps, "loadKeymap", () => {
      throw error;
    });

    keymaps.loadUserKeymap();

    assert.deepEqual(
      notificationManager.addFatalError.mock.calls.map((call) => call.arguments),
      [
        [
          "Failed to load the user keymap",
          {
            detail: `Path: ${userKeymapPath}\n${error.message}`,
            stack: error.stack,
            reportTitle: error.message,
            sourcePath: userKeymapPath,
            dismissable: true,
          },
        ],
      ],
    );
    keymaps.destroy();
  });

  it("preserves wrapped watcher errors as literal details", (t) => {
    const filePath = "C:\\Projects\\[settings]\\keymap.json";
    const error = new Error("Unable to read _cache with `backticks`");
    t.mock.method(lumine.keymaps.notificationManager, "addError", () => {});
    const subscription = lumine.keymaps.subscribeToFileReadFailure();

    try {
      lumine.keymaps.emitter.emit("did-fail-to-read-file", { path: filePath, error });

      assert.deepEqual(
        lumine.keymaps.notificationManager.addError.mock.calls.map((call) => call.arguments),
        [
          [
            "Failed to load the user keymap",
            { detail: `Path: ${filePath}\n${error.message}`, dismissable: true },
          ],
        ],
      );
    } finally {
      subscription.dispose();
    }
  });
});
