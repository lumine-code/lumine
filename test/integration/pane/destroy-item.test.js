const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { Item, usePanes } = require("../../helpers/pane-fixture");
const temp = require("@lumine-code/fs-temp").track();
const fs = require("node:fs");
const path = require("node:path");

let confirm, showSaveDialog;
beforeEach((t) => {
  confirm = t.mock.method(lumine.applicationDelegate, "confirm", () => {});
  showSaveDialog = t.mock.method(lumine.applicationDelegate, "showSaveDialog", () => {});
});
const { createPane, createContainer } = usePanes();
describe("::destroyItem(item)", () => {
  let pane, item1, item2, item3;

  beforeEach(() => {
    pane = createPane({ items: [new Item("A"), new Item("B"), new Item("C")] });
    [item1, item2, item3] = pane.getItems();
  });

  it("removes the item from the items list and destroys it", () => {
    assert.equal(pane.getActiveItem(), item1);
    pane.destroyItem(item2);
    assert.equal(pane.getItems().includes(item2), false);
    assert.equal(item2.isDestroyed(), true);
    assert.equal(pane.getActiveItem(), item1);

    pane.destroyItem(item1);
    assert.equal(pane.getItems().includes(item1), false);
    assert.equal(item1.isDestroyed(), true);
  });

  it("removes the item from the itemStack", () => {
    pane.itemStack = [item2, item3, item1];

    pane.activateItem(item1);
    assert.equal(pane.getActiveItem(), item1);
    pane.destroyItem(item3);
    assert.deepEqual(pane.itemStack, [item2, item1]);
    assert.equal(pane.getActiveItem(), item1);

    pane.destroyItem(item1);
    assert.deepEqual(pane.itemStack, [item2]);
    assert.equal(pane.getActiveItem(), item2);

    pane.destroyItem(item2);
    assert.deepEqual(pane.itemStack, []);
    assert.equal(pane.getActiveItem(), undefined);
  });

  it("does nothing if prevented", () => {
    const container = createContainer({
      config: lumine.config,
      deserializerManager: lumine.deserializers,
      applicationDelegate: lumine.applicationDelegate,
    });

    pane.setContainer(container);
    container.onWillDestroyPaneItem((e) => e.prevent());
    pane.itemStack = [item2, item3, item1];

    pane.activateItem(item1);
    assert.equal(pane.getActiveItem(), item1);
    pane.destroyItem(item3);
    assert.deepEqual(pane.itemStack, [item2, item3, item1]);
    assert.equal(pane.getActiveItem(), item1);

    pane.destroyItem(item1);
    assert.deepEqual(pane.itemStack, [item2, item3, item1]);
    assert.equal(pane.getActiveItem(), item1);

    pane.destroyItem(item2);
    assert.deepEqual(pane.itemStack, [item2, item3, item1]);
    assert.equal(pane.getActiveItem(), item1);
  });

  it("invokes ::onWillDestroyItem() and PaneContainer::onWillDestroyPaneItem observers before destroying the item", async () => {
    pane.container = createContainer({ config: lumine.config });
    const events = [];

    pane.onWillDestroyItem(async (event) => {
      assert.equal(item2.isDestroyed(), false);
      await new Promise(setImmediate);
      assert.equal(item2.isDestroyed(), false);
      events.push(["will-destroy-item", event]);
    });

    pane.container.onWillDestroyPaneItem(async (event) => {
      assert.equal(item2.isDestroyed(), false);
      await new Promise(setImmediate);
      assert.equal(item2.isDestroyed(), false);
      events.push(["will-destroy-pane-item", event]);
    });

    await pane.destroyItem(item2);
    assert.equal(item2.isDestroyed(), true);

    assert.deepEqual(events[0][0], "will-destroy-item");
    assert.deepEqual(events[0][1].item, item2);
    assert.deepEqual(events[0][1].index, 1);

    assert.deepEqual(events[1][0], "will-destroy-pane-item");
    assert.deepEqual(events[1][1].item, item2);
    assert.deepEqual(events[1][1].index, 1);
    assert.deepEqual(typeof events[1][1].prevent, "function");
    assert.deepEqual(events[1][1].pane, pane);
  });

  for (const waitFor of ["listener", "save prompt"]) {
    it(`does not destroy an item moved to another pane during an asynchronous ${waitFor}`, async (t) => {
      let resumeDestroy;
      const pending = new Promise((resolve) => {
        resumeDestroy = resolve;
      });
      const subscription = waitFor === "listener" ? pane.onWillDestroyItem(() => pending) : null;
      if (waitFor === "save prompt") {
        t.mock.method(pane, "shouldPromptToSaveItem", () => true);
        t.mock.method(pane, "promptToSaveItem", () => pending);
      }
      const destination = createPane();
      const closing = pane.destroyItem(item2);
      pane.moveItemToPane(item2, destination, 0);
      resumeDestroy(true);

      assert.equal(await closing, false);
      assert.equal(item2.isDestroyed(), false);
      assert.deepEqual(pane.getItems(), [item1, item3]);
      assert.deepEqual(destination.getItems(), [item2]);
      subscription?.dispose();
      destination.destroy();
    });
  }

  it("does not destroy an item again after it was destroyed while a close listener awaited", async (t) => {
    let resumeDestroy;
    const subscription = pane.onWillDestroyItem(
      () =>
        new Promise((resolve) => {
          resumeDestroy = resolve;
        }),
    );
    const destroy = t.mock.method(item2, "destroy");
    const closing = pane.destroyItem(item2);
    item2.destroy();
    resumeDestroy();

    assert.equal(await closing, false);
    assert.equal(destroy.mock.callCount(), 1);
    assert.deepEqual(pane.getItems(), [item1, item3]);
    subscription.dispose();
  });

  it("invokes ::onWillRemoveItem() observers", () => {
    const events = [];
    pane.onWillRemoveItem((event) => events.push(event));
    pane.destroyItem(item2);
    assert.deepEqual(events, [{ item: item2, index: 1, moved: false, destroyed: true }]);
  });

  it("invokes ::onDidRemoveItem() observers", () => {
    const events = [];
    pane.onDidRemoveItem((event) => events.push(event));
    pane.destroyItem(item2);
    assert.deepEqual(events, [{ item: item2, index: 1, moved: false, destroyed: true }]);
  });

  describe("when the destroyed item is the active item and is the first item", () => {
    it("activates the next item", () => {
      assert.equal(pane.getActiveItem(), item1);
      pane.destroyItem(item1);
      assert.equal(pane.getActiveItem(), item2);
    });
  });

  describe("when the destroyed item is the active item and is not the first item", () => {
    beforeEach(() => {
      return pane.activateItem(item2);
    });

    it("activates the previous item", () => {
      assert.equal(pane.getActiveItem(), item2);
      pane.destroyItem(item2);
      assert.equal(pane.getActiveItem(), item1);
    });
  });

  describe("if the item is modified", () => {
    let itemURI;

    beforeEach((t) => {
      itemURI = null;
      item1.shouldPromptToSave = () => true;
      item1.save = t.mock.fn();
      item1.saveAs = t.mock.fn();
      item1.getURI = () => itemURI;
    });

    describe("if the [Save] option is selected", () => {
      describe("when the item has a uri", () => {
        it("saves the item before destroying it", async () => {
          itemURI = "test";
          confirm.mock.mockImplementation(async () => 0);

          const success = await pane.destroyItem(item1);
          assert.notEqual(item1.save.mock.callCount(), 0);
          assert.equal(pane.getItems().includes(item1), false);
          assert.equal(item1.isDestroyed(), true);
          assert.equal(success, true);
        });
      });

      describe("when the item has no uri", () => {
        it("presents a save-as dialog, then saves the item with the given uri before removing and destroying it", async () => {
          itemURI = null;

          showSaveDialog.mock.mockImplementation(async () => ({
            canceled: false,
            filePath: "/selected/path",
          }));
          confirm.mock.mockImplementation(async () => 0);

          const success = await pane.destroyItem(item1);
          assert.deepEqual(showSaveDialog.mock.calls.at(-1).arguments[0], {});

          await conditionPromise(() => item1.saveAs.mock.callCount() === 1);
          globalThis.assertCalledWith(item1.saveAs, "/selected/path");
          assert.equal(pane.getItems().includes(item1), false);
          assert.equal(item1.isDestroyed(), true);
          assert.equal(success, true);
        });
      });
    });

    describe("if the [Don't Save] option is selected", () => {
      it("removes and destroys the item without saving it", async () => {
        confirm.mock.mockImplementation(async () => 2);

        const success = await pane.destroyItem(item1);
        assert.equal(item1.save.mock.callCount(), 0);
        assert.equal(pane.getItems().includes(item1), false);
        assert.equal(item1.isDestroyed(), true);
        assert.equal(success, true);
      });
    });

    describe("if the [Cancel] option is selected", () => {
      it("does not save, remove, or destroy the item", async () => {
        confirm.mock.mockImplementation(async () => 1);

        const success = await pane.destroyItem(item1);
        assert.equal(item1.save.mock.callCount(), 0);
        assert.equal(pane.getItems().includes(item1), true);
        assert.equal(item1.isDestroyed(), false);
        assert.equal(success, false);
      });
    });

    describe("when force=true", () => {
      it("destroys the item immediately", async () => {
        const success = await pane.destroyItem(item1, true);
        assert.equal(item1.save.mock.callCount(), 0);
        assert.equal(pane.getItems().includes(item1), false);
        assert.equal(item1.isDestroyed(), true);
        assert.equal(success, true);
      });
    });
  });

  it("prompts for a generic saveable item with a dirty file state", async (t) => {
    item1.getFileState = () => "modified";
    item1.getURI = () => "test";
    item1.save = t.mock.fn();
    confirm.mock.mockImplementation(async () => 2);

    assert.equal(await pane.destroyItem(item1), true);
    assert.notEqual(confirm.mock.callCount(), 0);
    assert.equal(item1.save.mock.callCount(), 0);
  });

  it("keeps a text editor open if it changes while saving before close", async (t) => {
    const file = path.join(temp.mkdirSync("lumine-close-during-save-"), "file.txt");
    fs.writeFileSync(file, "original");
    const editor = await lumine.workspace.open(file);
    editor.shouldPromptToSave.mock.restore();
    const destination = lumine.workspace.paneForItem(editor);
    t.mock.method(destination.getContainer().getWindow(), "confirm", async () => 0);
    editor.setText("snapshot");

    const store = editor.getBuffer().buffer;
    const save = store.save.bind(store);
    const written = Promise.withResolvers();
    const finish = Promise.withResolvers();
    t.mock.method(store, "save", async (...args) => {
      const result = await save(...args);
      written.resolve();
      await finish.promise;
      return result;
    });

    const closing = destination.destroyItem(editor);
    try {
      await written.promise;
      assert.equal(fs.readFileSync(file, "utf8"), "snapshot");
      editor.setText("newer edit");
    } finally {
      finish.resolve();
    }

    assert.equal(await closing, false);
    assert.ok(destination.getItems().includes(editor));
    if (editor.isDestroyed()) return;
    assert.equal(editor.getFileState(), "modified");
    assert.equal(editor.getText(), "newer edit");

    assert.equal(await destination.destroyItem(editor), true);
    assert.equal(fs.readFileSync(file, "utf8"), "newer edit");
  });

  it("keeps a tab open when its deferred save is cancelled in the conflict dialog", async (t) => {
    lumine.config.set("core.promptOnSaveConflictedFile", true);
    const reportError = t.mock.method(pane, "handleSaveError", () => {});
    const started = Promise.withResolvers();
    const pendingEdit = Promise.withResolvers();
    let fileState = "unmodified";
    const write = t.mock.fn();
    item1.getURI = () => "test";
    item1.shouldPromptToSave = () => true;
    item1.getFileState = () => fileState;
    item1.save = t.mock.fn();
    item1.saveWithPreflight = async (beforeSave) => {
      started.resolve();
      await pendingEdit.promise;
      await beforeSave();
      write();
    };
    confirm.mock.mockImplementationOnce(async () => 0);
    confirm.mock.mockImplementationOnce(async () => 1, 1);

    const closing = pane.destroyItem(item1);
    await started.promise;
    assert.equal(confirm.mock.callCount(), 1);
    fileState = "conflicted";
    pendingEdit.resolve();
    assert.equal(await closing, false);
    assert.equal(confirm.mock.callCount(), 2);
    assert.ok(pane.getItems().includes(item1));
    assert.equal(write.mock.callCount(), 0);
    assert.equal(reportError.mock.callCount(), 0);
  });

  it("reports a deferred save write failure and keeps the tab open", async (t) => {
    const addWarning = t.mock.method(lumine.notifications, "addWarning", () => {});
    const error = new Error("Unable to write the image");
    item1.getURI = () => "test";
    item1.shouldPromptToSave = () => true;
    item1.save = t.mock.fn();
    item1.saveWithPreflight = t.mock.fn(async () => {
      throw error;
    });
    confirm.mock.mockImplementation(async () => 0);

    assert.equal(await pane.destroyItem(item1), false);
    assert.equal(confirm.mock.callCount(), 1);
    assert.equal(showSaveDialog.mock.callCount(), 0);
    assert.deepEqual(globalThis.callArgs(addWarning), [
      [
        "Unable to save file",
        {
          detail: error.message,
        },
      ],
    ]);
    assert.ok(pane.getItems().includes(item1));
  });

  it("keeps an opted-in untitled tab open when Save As returns false", async (t) => {
    item1.getURI = () => null;
    item1.shouldPromptToSave = () => true;
    item1.saveWithPreflight = t.mock.fn();
    item1.saveAs = t.mock.fn(async () => false);
    confirm.mock.mockImplementation(async () => 0);
    showSaveDialog.mock.mockImplementation(async () => ({ filePath: "selected.png" }));

    assert.equal(await pane.destroyItem(item1), false);
    assert.equal(item1.saveWithPreflight.mock.callCount(), 0);
    assert.deepEqual(globalThis.callArgs(item1.saveAs), [["selected.png"]]);
    assert.ok(pane.getItems().includes(item1));
  });

  it("does not prompt for a read-only item in the removed state", async () => {
    item1.getFileState = () => "removed";

    assert.equal(await pane.destroyItem(item1), true);
    assert.equal(confirm.mock.callCount(), 0);
  });

  it("does not prompt for a dirty generic item when prompting is disabled", async (t) => {
    lumine.config.set("core.promptOnCloseDirtyBuffer", false);
    item1.getFileState = () => "conflicted";
    item1.getURI = () => "test";
    item1.save = t.mock.fn();

    assert.equal(await pane.destroyItem(item1), true);
    assert.equal(confirm.mock.callCount(), 0);
    assert.equal(item1.save.mock.callCount(), 0);
  });

  describe("when the last item is destroyed", () => {
    describe("when the 'core.destroyEmptyPanes' config option is false (the default)", () => {
      it("does not destroy the pane, but leaves it in place with empty items", () => {
        assert.equal(lumine.config.get("core.destroyEmptyPanes"), false);
        for (let item of pane.getItems()) {
          pane.destroyItem(item);
        }
        assert.equal(pane.isDestroyed(), false);
        assert.equal(pane.getActiveItem(), undefined);
        assert.doesNotThrow(() => pane.saveActiveItem());
        assert.doesNotThrow(() => pane.saveActiveItemAs());
      });
    });

    describe("when the 'core.destroyEmptyPanes' config option is true", () => {
      it("destroys the pane", () => {
        lumine.config.set("core.destroyEmptyPanes", true);
        for (let item of pane.getItems()) {
          pane.destroyItem(item);
        }
        assert.equal(pane.isDestroyed(), true);
      });
    });
  });

  describe("when passed a permanent dock item", () => {
    it("doesn't destroy the item", async (t) => {
      t.mock.method(item1, "isPermanentDockItem", () => true);
      const success = await pane.destroyItem(item1);
      assert.equal(pane.getItems().includes(item1), true);
      assert.equal(item1.isDestroyed(), false);
      assert.equal(success, false);
    });

    it("destroy the item if force=true", async (t) => {
      t.mock.method(item1, "isPermanentDockItem", () => true);
      const success = await pane.destroyItem(item1, true);
      assert.equal(pane.getItems().includes(item1), false);
      assert.equal(item1.isDestroyed(), true);
      assert.equal(success, true);
    });
  });
});

describe("::destroyActiveItem()", () => {
  it("destroys the active item", () => {
    const pane = createPane({ items: [new Item("A"), new Item("B")] });
    const activeItem = pane.getActiveItem();
    pane.destroyActiveItem();
    assert.equal(activeItem.isDestroyed(), true);
    assert.equal(pane.getItems().includes(activeItem), false);
  });

  it("does not throw an exception if there are no more items", () => {
    const pane = createPane();
    pane.destroyActiveItem();
  });
});

describe("::destroyItems()", () => {
  it("destroys all items", async () => {
    const pane = createPane({ items: [new Item("A"), new Item("B"), new Item("C")] });
    const [item1, item2, item3] = pane.getItems();

    await pane.destroyItems();
    assert.equal(item1.isDestroyed(), true);
    assert.equal(item2.isDestroyed(), true);
    assert.equal(item3.isDestroyed(), true);
    assert.deepEqual(pane.getItems(), []);
  });
});

describe("::observeItems()", () => {
  it("invokes the observer with all current and future items", () => {
    const pane = createPane({ items: [new Item(), new Item()] });
    const [item1, item2] = pane.getItems();

    const observed = [];
    pane.observeItems((item) => observed.push(item));

    const item3 = new Item();
    pane.addItem(item3);

    assert.deepEqual(observed, [item1, item2, item3]);
  });
});

describe("when an item emits a destroyed event", () => {
  it("removes it from the list of items", () => {
    const pane = createPane({ items: [new Item("A"), new Item("B"), new Item("C")] });
    const [item1, , item3] = pane.getItems();
    pane.itemAtIndex(1).destroy();
    assert.deepEqual(pane.getItems(), [item1, item3]);
  });
});

describe("::destroyInactiveItems()", () => {
  it("destroys all items but the active item", () => {
    const pane = createPane({ items: [new Item("A"), new Item("B"), new Item("C")] });
    const [, item2] = pane.getItems();
    pane.activateItem(item2);
    pane.destroyInactiveItems();
    assert.deepEqual(pane.getItems(), [item2]);
  });
});
