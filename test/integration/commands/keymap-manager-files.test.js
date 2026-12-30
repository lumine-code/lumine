const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const KeymapManager = require("../../../src/commands/keymaps/keymap-manager");
const fs = require("node:fs");
const path = require("node:path");

describe("KeymapManager", () => {
  let keymapManager;
  beforeEach(() => {
    keymapManager = new KeymapManager();
  });
  afterEach(() => keymapManager.destroy());

  it("does not reload a cleared keymap when its readiness callback was already queued", async (t) => {
    const ready = Promise.withResolvers();
    const handle = {
      ready: ready.promise,
      closed: Promise.resolve(),
      dispose: t.mock.fn(),
      onDidChange() {},
      onDidInvalidate() {},
      onDidError() {},
    };
    t.mock.method(lumine.fileWatchClient, "watchFile", () => handle);
    t.mock.method(keymapManager, "reloadKeymap", () => {});
    keymapManager.watchKeymap("cleared-keymap.json");
    ready.resolve();
    keymapManager.clear();
    await Promise.resolve();
    assert.notEqual(handle.dispose.mock.callCount(), 0);
    assert.equal(keymapManager.reloadKeymap.mock.callCount(), 0);
  });
  describe("::loadKeymap(path, options)", () => {
    const fixtures = path.resolve(__dirname, "../../../spec/fixtures");
    function bindingsFor(command) {
      return keymapManager.findKeyBindings({ command }).length;
    }
    describe("if called with a file path", () => {
      it("loads the keybindings from the file at the given path", () => {
        keymapManager.loadKeymap(path.join(fixtures, "a.json"));
        assert.equal(bindingsFor("x"), 1);
      });
      describe("if called with watch: true", () => {
        let keymapFilePath, subscription;
        beforeEach(async () => {
          const directory = fs.mkdtempSync(path.join(lumine.getConfigDirPath(), "keymap-"));
          keymapFilePath = path.join(directory, "keymap.json");
          fs.writeFileSync(keymapFilePath, JSON.stringify({ ".a": { "ctrl-a": "x" } }));
          keymapManager.loadKeymap(keymapFilePath, { watch: true });
          subscription = keymapManager.watchSubscriptions[keymapFilePath];
          assert.equal(bindingsFor("x"), 1);
          await keymapManager.watchStartPromises[keymapFilePath];
        });
        // One write may produce several notifications. Observe the first event
        // whose bindings reflect the requested state, then dispose the listener.
        function nextReload(t, matches) {
          const { promise, resolve } = Promise.withResolvers();
          const listener = keymapManager.onDidReloadKeymap((event) => {
            if (matches()) resolve(event);
          });
          t.after(() => listener.dispose());
          return promise;
        }
        describe("when the file is changed", () => {
          it(
            "reloads the file's key bindings and notifies ::onDidReloadKeymap observers with the keymap path",
            { timeout: 10000 },
            async (t) => {
              const changed = nextReload(t, () => bindingsFor("y") === 1);
              fs.writeFileSync(
                keymapFilePath,
                JSON.stringify({ ".a": { "ctrl-a": "y" }, ".b": { "ctrl-b": "z" } }),
              );
              assert.equal((await changed).path, keymapFilePath);
              assert.equal(bindingsFor("x"), 0);
              assert.equal(bindingsFor("y"), 1);
              assert.equal(bindingsFor("z"), 1);
            },
          );
          for (const [suffix, content] of [
            ["is empty", ""],
            ["has only comments", '// { ".a": { "ctrl-a": "y" } }\n{}'],
          ]) {
            it(
              "reloads the file's key bindings and notifies ::onDidReloadKeymap observers with the keymap path even if the file " +
                suffix,
              { timeout: 10000 },
              async (t) => {
                const changed = nextReload(t, () => keymapManager.getKeyBindings().length === 0);
                fs.writeFileSync(keymapFilePath, content);
                assert.equal((await changed).path, keymapFilePath);
                assert.equal(keymapManager.getKeyBindings().length, 0);
              },
            );
          }
          it(
            "emits an event, logs a warning and does not reload if there is a problem reloading the file",
            { timeout: 10000 },
            async (t) => {
              const warn = t.mock.method(console, "warn", () => {});
              const failed = Promise.withResolvers();
              const listener = keymapManager.onDidFailToReadFile(failed.resolve);
              t.after(() => listener.dispose());
              fs.writeFileSync(keymapFilePath, "junk1.");
              await failed.promise;
              assert.ok(warn.mock.callCount() > 0);
              assert.equal(bindingsFor("x"), 1);
            },
          );
        });
        for (const [action, title] of [
          [
            "removed",
            "removes the bindings and notifies ::onDidUnloadKeymap observers with keymap path",
          ],
          ["moved", "removes the bindings"],
        ]) {
          describe("when the file is " + action, () => {
            it(title, { timeout: 10000 }, async (t) => {
              const unloaded = Promise.withResolvers();
              const listener = keymapManager.onDidUnloadKeymap(unloaded.resolve);
              t.after(() => listener.dispose());
              if (action === "removed") fs.unlinkSync(keymapFilePath);
              else {
                const directory = fs.mkdtempSync(
                  path.join(lumine.getConfigDirPath(), "moved-keymap-"),
                );
                fs.renameSync(keymapFilePath, path.join(directory, "other.json"));
              }
              assert.equal((await unloaded.promise).path, keymapFilePath);
              assert.equal(bindingsFor("x"), 0);
            });
          });
        }
        it(
          "allows the watch to be cancelled via the returned subscription",
          { timeout: 10000 },
          async (t) => {
            // Wait for delivery of a real filesystem change to a second observer.
            const witness = lumine.fileWatchClient.watchFile(keymapFilePath);
            try {
              await witness.ready;
              subscription.dispose();
              const reloaded = t.mock.fn();
              const listener = keymapManager.onDidReloadKeymap(reloaded);
              t.after(() => listener.dispose());
              const delivered = Promise.withResolvers();
              witness.onDidChange(delivered.resolve);
              fs.writeFileSync(
                keymapFilePath,
                JSON.stringify({ ".a": { "ctrl-a": "y" }, ".b": { "ctrl-b": "z" } }),
              );
              await delivered.promise;
              assert.equal(reloaded.mock.callCount(), 0);
              assert.equal(bindingsFor("x"), 1);
            } finally {
              // The renderer checks for open file watches before t.after runs.
              witness.dispose();
            }
          },
        );
      });
    });
    describe("if called with a directory path", () => {
      it("loads all platform compatible keybindings files in the directory", (t) => {
        t.mock.method(keymapManager, "getOtherPlatforms", () => ["os2"]);
        keymapManager.loadKeymap(fixtures);
        for (const [command, count] of [
          ["x", 1],
          ["y", 1],
          ["z", 1],
          ["X", 0],
          ["Y", 0],
        ])
          assert.equal(bindingsFor(command), count, command);
      });
    });
  });
});
