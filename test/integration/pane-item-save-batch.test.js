const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const PaneItemSaveBatch = require("../../src/pane-item-save-batch");

describe("Saving shared documents", () => {
  let workspace, pane, filePath;

  beforeEach(() => {
    workspace = lumine.workspace;
    pane = workspace.getCenter().getActivePane();
    filePath = path.join(lumine.getConfigDirPath(), "save-batch.txt");
  });

  function addEditor(target = filePath) {
    const editor = workspace.buildTextEditor();
    if (target) editor.getBuffer().setPath(target);
    pane.addItem(editor);
    return editor;
  }

  it("shares one pending write per split buffer but not per path or later command", async (t) => {
    const editor = addEditor();
    const other = addEditor();
    editor.setText("one");
    other.setText("two");
    const split = editor.copy();
    pane.splitRight({ items: [split] });
    const pending = Promise.withResolvers();
    const first = t.mock.method(editor.getBuffer(), "save", () => pending.promise);
    const second = t.mock.method(other.getBuffer(), "save", async () => undefined);
    const batch = workspace.saveAll();
    assert.equal(first.mock.callCount(), 1);
    assert.equal(second.mock.callCount(), 1);
    pending.resolve();
    await batch;
    await workspace.getCenter().saveAll();
    assert.equal(first.mock.callCount(), 2);
    assert.equal(second.mock.callCount(), 2);
  });

  it("uses the active split's window for a single save dialog", async (t) => {
    const first = addEditor(null);
    first.setText("pending");
    const split = first.copy();
    const right = pane.splitRight({ items: [split] });
    right.activateItem(split);
    right.activate();
    const leftDialog = t.mock.method(pane, "saveItemAs", async () => undefined);
    const rightDialog = t.mock.method(right, "saveItemAs", async () => undefined);
    await workspace.saveAll();
    assert.equal(leftDialog.mock.callCount(), 0);
    assert.equal(rightDialog.mock.callCount(), 1);
    assert.equal(rightDialog.mock.calls[0].arguments[0], split);
  });

  it("uses one active package view for a pending save of a shared document", async (t) => {
    const document = {};
    const view = () => ({
      canCopy: () => false,
      getURI: () => "test://document",
      getFileState: () => "unmodified",
      hasPendingChanges: () => true,
      getPaneItemDocument: () => document,
      save: t.mock.fn(),
      savePendingChanges: t.mock.fn(async () => true),
    });
    const first = view();
    const split = view();
    pane.addItem(first);
    const right = pane.splitRight({ items: [split] });
    right.activateItem(split);
    right.activate();
    await workspace.saveAll();
    assert.equal(first.savePendingChanges.mock.callCount(), 0);
    assert.equal(split.savePendingChanges.mock.callCount(), 1);
    assert.equal(first.save.mock.callCount(), 0);
    assert.equal(split.save.mock.callCount(), 0);
  });

  it("shares the in-flight write when a save hook synchronously revisits the batch", async (t) => {
    const editor = addEditor();
    editor.setText("pending");
    const saves = new PaneItemSaveBatch(pane);
    let nested;
    const save = t.mock.method(editor, "save", async () => {});
    save.mock.mockImplementationOnce(() => {
      nested = pane.saveItems(saves);
      return Promise.resolve();
    });
    await pane.saveItems(saves);
    assert.ok(nested instanceof Promise);
    await nested;
    assert.equal(save.mock.callCount(), 1);
  });

  it("leaves edits made while a single-editor discard dialog is open", async (t) => {
    const editor = addEditor();
    editor.setText("before");
    t.mock.method(editor, "shouldPromptToSave", () => true);
    const dialog = Promise.withResolvers();
    t.mock.method(pane.getContainer().getWindow(), "confirm", () => dialog.promise);
    const closing = pane.destroyItem(editor);
    editor.setText("after");
    dialog.resolve(2);
    assert.equal(await closing, false);
    assert.equal(editor.getText(), "after");
    assert.equal(pane.hasItem(editor), true);
  });

  it("cancels a save-as choice if the path changed away and back during the dialog", async (t) => {
    const editor = addEditor();
    const buffer = editor.getBuffer();
    const dialog = Promise.withResolvers();
    t.mock.method(pane.getContainer().getWindow(), "showSaveDialog", () => dialog.promise);
    const save = t.mock.method(editor, "saveAs", async () => undefined);
    const saving = pane.saveItemAs(editor);
    buffer.setPath(filePath + ".moved");
    buffer.setPath(filePath);
    dialog.resolve({ filePath: filePath + ".copy" });
    await saving;
    assert.equal(save.mock.callCount(), 0);
  });

  it("does not apply an overwrite or discard decision to a newly named document", async (t) => {
    const editor = addEditor();
    editor.setText("pending");
    const buffer = editor.getBuffer();
    const dialog = Promise.withResolvers();
    const closing = Promise.withResolvers();
    t.mock.method(
      pane.getContainer().getWindow(),
      "confirm",
      (
        (values) => () =>
          values.shift()
      )([dialog.promise, closing.promise]),
    );
    t.mock.method(editor, "getFileState", () => "conflicted");
    t.mock.method(editor, "shouldPromptToSave", () => true);
    const save = t.mock.method(editor, "save", async () => undefined);
    lumine.config.set("core.promptOnSaveConflictedFile", true);
    const saving = pane.saveItem(editor);
    buffer.setPath(filePath + ".renamed");
    dialog.resolve(0);
    await assert.rejects(saving, { message: "Save target changed" });
    assert.equal(save.mock.callCount(), 0);
    const decision = pane.promptToSaveItem(editor);
    buffer.setPath(filePath);
    closing.resolve(2);
    assert.equal(await decision, false);
  });

  it("saves the surviving split when an earlier save closes the original view", async (t) => {
    const first = addEditor();
    first.setText("pending");
    const split = first.copy();
    const right = pane.splitRight({ items: [split] });
    pane.addItem(
      {
        canCopy: () => false,
        getURI: () => "test://first",
        getFileState: () => "modified",
        save: () => first.destroy(),
      },
      { index: 0 },
    );
    pane.activateItem(first);
    pane.activate();
    const leftSave = t.mock.method(pane, "saveItem");
    const rightSave = t.mock.method(right, "saveItem", async () => undefined);
    await workspace.saveAll();
    assert.equal(first.isDestroyed(), true);
    assert.equal(leftSave.mock.callCount(), 1);
    assert.deepEqual(
      rightSave.mock.calls.map((call) => call.arguments),
      [[split]],
    );
  });
});
