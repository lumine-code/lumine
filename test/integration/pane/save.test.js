const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { Item, usePanes } = require("../../helpers/pane-fixture");
const Pane = require("../../../src/pane");
const temp = require("@lumine-code/fs-temp").track();
const fs = require("node:fs");
const path = require("node:path");

let showSaveDialog;
beforeEach((t) => {
  showSaveDialog = t.mock.method(lumine.applicationDelegate, "showSaveDialog", () => {});
});
const { createPane } = usePanes();
describe("::saveActiveItem()", () => {
  let pane;

  beforeEach(() => {
    pane = createPane({ items: [new Item("A")] });
    showSaveDialog.mock.mockImplementation(async () => ({
      canceled: false,
      filePath: "/selected/path",
    }));
  });

  for (const method of ["saveItem", "saveItemAs"]) {
    it(`does not repeat a throwing ${method} continuation as a write failure`, async (t) => {
      const item = pane.getActiveItem();
      item.uri = "test://continuation";
      item.save = item.saveAs = () => true;
      const continuation = t.mock.fn(() => {
        throw new Error("continuation failed");
      });
      await assert.rejects(pane[method](item, continuation), { message: "continuation failed" });
      assert.deepEqual(globalThis.callArgs(continuation), [[]]);
    });
  }

  describe("when the active item has a uri", () => {
    beforeEach(() => {
      pane.getActiveItem().uri = "test";
    });

    describe("when the active item has a save method", () => {
      it("saves the current item", (t) => {
        pane.getActiveItem().save = t.mock.fn();
        pane.saveActiveItem();
        assert.notEqual(pane.getActiveItem().save.mock.callCount(), 0);
      });
    });

    describe("when the current item has no save method", () => {
      it("does nothing", () => {
        assert.equal(pane.getActiveItem().save, undefined);
        pane.saveActiveItem();
      });
    });
  });

  describe("when the current item has no uri", () => {
    describe("when the current item has a saveAs method", () => {
      it("opens a save dialog and saves the current item as the selected path", async (t) => {
        pane.getActiveItem().saveAs = t.mock.fn();
        await pane.saveActiveItem();
        assert.deepEqual(showSaveDialog.mock.calls.at(-1).arguments[0], {});
        globalThis.assertCalledWith(pane.getActiveItem().saveAs, "/selected/path");
      });
    });

    describe("when the current item has no saveAs method", () => {
      it("does nothing", async () => {
        assert.equal(pane.getActiveItem().saveAs, undefined);
        await pane.saveActiveItem();
        assert.equal(showSaveDialog.mock.callCount(), 0);
      });
    });

    it("does nothing if the user cancels choosing a path", async (t) => {
      pane.getActiveItem().saveAs = t.mock.fn();
      showSaveDialog.mock.mockImplementation(async () => ({ canceled: true }));
      await pane.saveActiveItem();
      assert.equal(pane.getActiveItem().saveAs.mock.callCount(), 0);
    });
  });

  describe("when the item's saveAs rejects with a well-known IO error", () => {
    it("creates a notification", async () => {
      pane.getActiveItem().saveAs = () => {
        const error = new Error("EACCES, permission denied '/foo'");
        error.path = "/foo";
        error.code = "EACCES";
        return Promise.reject(error);
      };

      const { promise, resolve } = Promise.withResolvers();
      const subscription = lumine.notifications.onDidAddNotification(resolve);
      try {
        pane.saveActiveItem();
        const notification = await promise;
        assert.equal(notification.getType(), "warning");
        assert.equal(notification.getMessage(), "Unable to save file");
        assert.equal(notification.getDetail(), "Path: /foo\nEACCES, permission denied '/foo'");
      } finally {
        subscription.dispose();
      }
    });
  });

  describe("when the item's saveAs throws a well-known IO error", () => {
    it("creates a notification", async () => {
      pane.getActiveItem().saveAs = () => {
        const error = new Error("EACCES, permission denied '/foo'");
        error.path = "/foo";
        error.code = "EACCES";
        throw error;
      };

      const { promise, resolve } = Promise.withResolvers();
      const subscription = lumine.notifications.onDidAddNotification(resolve);
      try {
        pane.saveActiveItem();
        const notification = await promise;
        assert.equal(notification.getType(), "warning");
        assert.equal(notification.getMessage(), "Unable to save file");
        assert.equal(notification.getDetail(), "Path: /foo\nEACCES, permission denied '/foo'");
      } finally {
        subscription.dispose();
      }
    });
  });
});

describe("::saveActiveItemAs()", () => {
  let pane = null;

  beforeEach(() => {
    pane = createPane({ items: [new Item("A")] });
    showSaveDialog.mock.mockImplementation(async () => ({
      canceled: false,
      filePath: "/selected/path",
    }));
  });

  describe("when the current item has a saveAs method", () => {
    it("opens the save dialog and calls saveAs on the item with the selected path", async (t) => {
      pane.getActiveItem().path = __filename;
      pane.getActiveItem().saveAs = t.mock.fn();
      pane.saveActiveItemAs();
      assert.deepEqual(showSaveDialog.mock.calls.at(-1).arguments[0], {
        defaultPath: __filename,
      });

      await conditionPromise(() => pane.getActiveItem().saveAs.mock.callCount() === 1);
      globalThis.assertCalledWith(pane.getActiveItem().saveAs, "/selected/path");
    });
  });

  for (const changed of ["path", "revision"]) {
    it(`cancels an opted-in Save As if the item ${changed} changes during the dialog`, async (t) => {
      const item = pane.getActiveItem();
      const dialog = Promise.withResolvers();
      const nextAction = t.mock.fn();
      let revision = 0;
      item.path = "original.png";
      item.getPaneItemRevision = () => revision;
      item.saveWithPreflight = t.mock.fn();
      item.saveAs = t.mock.fn();
      showSaveDialog.mock.mockImplementation(() => dialog.promise);

      const saving = pane.saveActiveItemAs(nextAction);
      assert.deepEqual(globalThis.callArgs(showSaveDialog), [[{ defaultPath: "original.png" }]]);
      if (changed === "path") item.path = "other.png";
      else revision++;
      dialog.resolve({ filePath: "chosen.png" });
      await saving;

      assert.equal(item.saveAs.mock.callCount(), 0);
      assert.equal(nextAction.mock.callCount(), 1);
      assert.ok(nextAction.mock.calls.at(-1).arguments[0] instanceof Pane.SaveCancelledError);
    });
  }

  describe("when the current item does not have a saveAs method", () => {
    it("does nothing", () => {
      assert.equal(pane.getActiveItem().saveAs, undefined);
      pane.saveActiveItemAs();
      assert.equal(showSaveDialog.mock.callCount(), 0);
    });
  });

  describe("when the item's saveAs method throws a well-known IO error", () => {
    it("creates a notification", async () => {
      pane.getActiveItem().saveAs = () => {
        const error = new Error("EACCES, permission denied '/foo'");
        error.path = "/foo";
        error.code = "EACCES";
        return Promise.reject(error);
      };

      const { promise, resolve } = Promise.withResolvers();
      const subscription = lumine.notifications.onDidAddNotification(resolve);
      try {
        pane.saveActiveItemAs();
        const notification = await promise;
        assert.equal(notification.getType(), "warning");
        assert.equal(notification.getMessage(), "Unable to save file");
        assert.equal(notification.getDetail(), "Path: /foo\nEACCES, permission denied '/foo'");
      } finally {
        subscription.dispose();
      }
    });
  });
});

describe("::saveItem", () => {
  it("keeps the generic item save arguments when a caller marks the save as automatic", async (t) => {
    const item = new Item("Custom item", "test:custom-item");
    item.save = t.mock.fn();
    const pane = lumine.workspace.getActivePane();
    pane.addItem(item);
    const nextAction = t.mock.fn();

    await pane.saveItem(item, nextAction, { autoSave: true });

    assert.deepEqual(globalThis.callArgs(item.save), [[]]);
    assert.deepEqual(globalThis.callArgs(nextAction), [[]]);
  });
});

it("waits for all items to save before resolving", async () => {
  const directory = temp.mkdirSync({ prefix: "lumine-test-pane-" });
  const fixture = path.resolve(__dirname, "../../../spec/fixtures/sample.js");
  const editors = [];
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let subscription;
  try {
    for (const name of ["sample1.js", "sample2.js"]) {
      const file = path.join(directory, name);
      fs.copyFileSync(fixture, file);
      const editor = await lumine.workspace.open(file);
      editors.push(editor);
      editor.setCursorBufferPosition([Infinity, Infinity]);
      editor.insertText("\n");
    }
    const pane = lumine.workspace.paneForItem(editors[0]);
    assert.equal(lumine.workspace.paneForItem(editors[1]), pane);
    const buffer = editors[1].getBuffer();
    subscription = buffer.onWillSave(() => {
      started.resolve();
      return release.promise;
    });
    const saving = pane.saveItems();
    assert.ok(saving instanceof Promise);
    let completed = false;
    await Promise.race([started.promise, saving.then(() => (completed = true))]);
    assert.equal(completed, false, "saveItems must wait for the pending write");
    assert.equal(buffer.getFileState(), "modified");
    release.resolve();
    await saving;
    assert.equal(buffer.getFileState(), "unmodified");
  } finally {
    release.resolve();
    subscription?.dispose();
    for (const editor of editors) editor.destroy();
  }
});
