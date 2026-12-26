const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { Item, usePanes } = require("../../../helpers/pane-fixture");
const Pane = require("../../../../src/workspace/panes/pane");

let confirm, showSaveDialog;
beforeEach((t) => {
  confirm = t.mock.method(lumine.applicationDelegate, "confirm", () => {});
  showSaveDialog = t.mock.method(lumine.applicationDelegate, "showSaveDialog", () => {});
});
const { createPane, createContainer } = usePanes();
describe("::close()", () => {
  it("cancels the whole close when an earlier discard is superseded by an edit", async () => {
    const first = new Item("A");
    const second = new Item("B");
    const pane = createPane({ items: [first, second] });
    let revision = 1;
    first.getPaneItemRevision = () => revision;
    first.shouldPromptToSave = second.shouldPromptToSave = () => true;
    confirm.mock.mockImplementationOnce(async () => 2);
    confirm.mock.mockImplementationOnce(async () => {
      revision++;
      return 2;
    }, 1);
    await pane.close();
    assert.equal(confirm.mock.callCount(), 2);
    assert.deepEqual(pane.getItems(), [first, second]);
    assert.equal(pane.isAlive(), true);
  });

  it("asks once per shared document in the last pane and runs its vetoes once", async (t) => {
    const container = createContainer();
    const pane = container.getRoot();
    const shared = {};
    const first = new Item("A");
    const second = new Item("B");
    first.getPaneItemDocument = second.getPaneItemDocument = () => shared;
    first.shouldPromptToSave = second.shouldPromptToSave = () => true;
    const willClose = t.mock.fn();
    const sub = pane.onWillDestroyItem(willClose);
    pane.addItems([first, second]);
    confirm.mock.mockImplementation(async () => 2);
    try {
      await pane.close();
      assert.equal(willClose.mock.callCount(), 2);
      assert.equal(confirm.mock.callCount(), 1);
      assert.equal(pane.isAlive(), true);
      assert.deepEqual(pane.getItems(), []);
    } finally {
      sub.dispose();
      container.destroy();
    }
  });

  it("preserves tabs on a dismissed prompt or a save without a destination method", async () => {
    const item = new Item("A");
    const pane = createPane({ items: [item] });
    item.shouldPromptToSave = () => true;
    confirm.mock.mockImplementationOnce(async () => undefined);
    confirm.mock.mockImplementationOnce(async () => 0, 1);
    assert.equal(await pane.destroyItem(item), false);
    assert.equal(await pane.destroyItem(item), false);
    assert.equal(pane.hasItem(item), true);
  });

  it("prevents a reentrant close from destroying the same tab twice", async (t) => {
    const item = new Item("A");
    const pane = createPane({ items: [item] });
    const destroy = t.mock.method(item, "destroy");
    const listener = pane.onWillDestroyItem(async () => {
      assert.equal(await pane.destroyItem(item, true), false);
    });
    const removing = pane.onWillRemoveItem(() => pane.destroyItem(item, true));
    try {
      assert.equal(await pane.destroyItem(item), true);
      assert.equal(destroy.mock.callCount(), 1);
    } finally {
      listener.dispose();
      removing.dispose();
    }
  });

  it("does not save from the previous pane after a tab moves during confirmation", async (t) => {
    const item = new Item("A", "test://moved");
    item.shouldPromptToSave = () => true;
    item.save = t.mock.fn();
    const pane = createPane({ items: [item] });
    const other = createPane();
    const dialog = Promise.withResolvers();
    confirm.mock.mockImplementation(() => dialog.promise);
    const closing = pane.destroyItem(item);
    pane.moveItemToPane(item, other, 0);
    dialog.resolve(0);
    assert.equal(await closing, false);
    assert.equal(item.save.mock.callCount(), 0);
    assert.equal(other.hasItem(item), true);
    other.destroy();
  });

  it("rechecks ownership after a final save predicate moves the item", async () => {
    const item = new Item("A");
    const pane = createPane({ items: [item] });
    const other = createPane();
    const listener = pane.onWillDestroyItem(async () => {});
    const prepared = await pane.prepareToDestroyItem(item);
    item.shouldPromptToSave = () => {
      pane.moveItemToPane(item, other, 0);
      return false;
    };
    assert.equal(prepared.destroy(), false);
    assert.equal(item.isDestroyed(), false);
    assert.equal(other.hasItem(item), true);
    listener.dispose();
    other.destroy();
  });

  it("treats a declined overwrite as cancellation without asking for a different file", async (t) => {
    const item = new Item("A", "test://conflict");
    const pane = createPane({ items: [item] });
    item.shouldPromptToSave = () => true;
    item.getFileState = () => "conflicted";
    item.save = t.mock.fn();
    lumine.config.set("core.promptOnSaveConflictedFile", true);
    confirm.mock.mockImplementationOnce(async () => 0);
    confirm.mock.mockImplementationOnce(async () => 1, 1);
    assert.equal(await pane.destroyItem(item), false);
    assert.equal(confirm.mock.callCount(), 2);
    assert.equal(showSaveDialog.mock.callCount(), 0);
    assert.equal(item.save.mock.callCount(), 0);
    assert.equal(pane.hasItem(item), true);
  });

  it("prompts to save unsaved items before destroying the pane", async (t) => {
    const pane = createPane({ items: [new Item("A"), new Item("B")] });
    const [item1] = pane.getItems();

    item1.shouldPromptToSave = () => true;
    item1.getURI = () => "/test/path";
    item1.save = t.mock.fn();

    confirm.mock.mockImplementation(async () => 0);
    await pane.close();
    assert.notEqual(confirm.mock.callCount(), 0);
    assert.notEqual(item1.save.mock.callCount(), 0);
    assert.equal(pane.isDestroyed(), true);
  });

  it("does not destroy the pane if the user clicks cancel", async (t) => {
    const pane = createPane({ items: [new Item("A"), new Item("B")] });
    const [item1] = pane.getItems();

    item1.shouldPromptToSave = () => true;
    item1.getURI = () => "/test/path";
    item1.save = t.mock.fn();

    confirm.mock.mockImplementation(async () => 1);

    await pane.close();
    assert.notEqual(confirm.mock.callCount(), 0);
    assert.equal(item1.save.mock.callCount(), 0);
    assert.equal(pane.isDestroyed(), false);
  });

  it("does not destroy the pane if the user starts to save but then does not choose a path", async (t) => {
    const pane = createPane({ items: [new Item("A"), new Item("B")] });
    const [item1] = pane.getItems();

    item1.shouldPromptToSave = () => true;
    item1.saveAs = t.mock.fn();

    confirm.mock.mockImplementation(async () => 0);
    showSaveDialog.mock.mockImplementation(async () => ({ canceled: true }));

    await pane.close();
    assert.notEqual(lumine.applicationDelegate.confirm.mock.callCount(), 0);
    assert.equal(confirm.mock.callCount(), 1);
    assert.equal(item1.saveAs.mock.callCount(), 0);
    assert.equal(pane.isDestroyed(), false);
  });

  describe("when item fails to save", () => {
    let pane, item1;

    beforeEach((t) => {
      pane = new Pane({
        items: [new Item("A"), new Item("B")],
        applicationDelegate: lumine.applicationDelegate,
        config: lumine.config,
      });
      [item1] = pane.getItems();

      item1.shouldPromptToSave = () => true;
      item1.getURI = () => "/test/path";

      item1.save = t.mock.fn(() => {
        const error = new Error("EACCES, permission denied '/test/path'");
        error.path = "/test/path";
        error.code = "EACCES";
        throw error;
      });
    });

    it("does not destroy the pane if save fails and user clicks cancel", async () => {
      confirm.mock.mockImplementationOnce(async () => 0); // Save
      confirm.mock.mockImplementationOnce(async () => 1, 1); // Cancel

      await pane.close();
      assert.equal(confirm.mock.callCount(), 2);
      assert.notEqual(item1.save.mock.callCount(), 0);
      assert.equal(pane.isDestroyed(), false);
    });

    it("does destroy the pane if the user saves the file under a new name", async (t) => {
      item1.saveAs = t.mock.fn(() => true);

      confirm.mock.mockImplementation(async () => 0); // Save, then Save As

      showSaveDialog.mock.mockImplementation(async () => ({
        canceled: false,
        filePath: "new/path",
      }));

      await pane.close();
      assert.equal(confirm.mock.callCount(), 2);
      assert.deepEqual(showSaveDialog.mock.calls.at(-1).arguments[0], {});
      assert.notEqual(item1.save.mock.callCount(), 0);
      assert.notEqual(item1.saveAs.mock.callCount(), 0);
      assert.equal(pane.isDestroyed(), true);
    });

    it("asks again if the saveAs also fails", async (t) => {
      item1.saveAs = t.mock.fn(() => {
        const error = new Error("EACCES, permission denied '/test/path'");
        error.path = "/test/path";
        error.code = "EACCES";
        throw error;
      });

      confirm.mock.mockImplementation(async () => 0);
      confirm.mock.mockImplementationOnce(async () => 2, 2); // Discard after Save As fails

      showSaveDialog.mock.mockImplementation(async () => ({
        canceled: false,
        filePath: "new/path",
      }));

      await pane.close();
      assert.equal(confirm.mock.callCount(), 3);
      assert.deepEqual(showSaveDialog.mock.calls.at(-1).arguments[0], {});
      assert.notEqual(item1.save.mock.callCount(), 0);
      assert.notEqual(item1.saveAs.mock.callCount(), 0);
      assert.equal(pane.isDestroyed(), true);
    });
  });
});
