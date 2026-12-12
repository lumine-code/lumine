const path = require("node:path");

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

  it("shares one pending write per split buffer but not per path or later command", async () => {
    const editor = addEditor();
    const other = addEditor();
    editor.setText("one");
    other.setText("two");
    const split = editor.copy();
    pane.splitRight({ items: [split] });
    const pending = Promise.withResolvers();
    const first = spyOn(editor.getBuffer(), "save").and.returnValue(pending.promise);
    const second = spyOn(other.getBuffer(), "save").and.resolveTo();
    const batch = workspace.saveAll();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    pending.resolve();
    await batch;
    await workspace.getCenter().saveAll();
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(2);
  });

  it("uses the active split's window for a single save dialog", async () => {
    const first = addEditor(null);
    first.setText("pending");
    const split = first.copy();
    const right = pane.splitRight({ items: [split] });
    right.activateItem(split);
    right.activate();
    const leftDialog = spyOn(pane, "saveItemAs").and.resolveTo();
    const rightDialog = spyOn(right, "saveItemAs").and.resolveTo();
    await workspace.saveAll();
    expect(leftDialog).not.toHaveBeenCalled();
    expect(rightDialog).toHaveBeenCalledTimes(1);
    expect(rightDialog.calls.first().args[0]).toBe(split);
  });

  it("cancels a save-as choice if the path changed away and back during the dialog", async () => {
    const editor = addEditor();
    const buffer = editor.getBuffer();
    const dialog = Promise.withResolvers();
    spyOn(pane.getContainer().getWindow(), "showSaveDialog").and.returnValue(dialog.promise);
    const save = spyOn(editor, "saveAs").and.resolveTo();
    const saving = pane.saveItemAs(editor);
    buffer.setPath(filePath + ".moved");
    buffer.setPath(filePath);
    dialog.resolve({ filePath: filePath + ".copy" });
    await saving;
    expect(save).not.toHaveBeenCalled();
  });

  it("does not apply an overwrite or discard decision to a newly named document", async () => {
    const editor = addEditor();
    editor.setText("pending");
    const buffer = editor.getBuffer();
    const dialog = Promise.withResolvers();
    const closing = Promise.withResolvers();
    spyOn(pane.getContainer().getWindow(), "confirm").and.returnValues(
      dialog.promise,
      closing.promise,
    );
    spyOn(editor, "getFileState").and.returnValue("conflicted");
    spyOn(editor, "shouldPromptToSave").and.returnValue(true);
    const save = spyOn(editor, "save").and.resolveTo();
    lumine.config.set("core.promptOnSaveConflictedFile", true);
    const saving = pane.saveItem(editor);
    buffer.setPath(filePath + ".renamed");
    dialog.resolve(0);
    await expectAsync(saving).toBeRejectedWithError("Save target changed");
    expect(save).not.toHaveBeenCalled();
    const decision = pane.promptToSaveItem(editor);
    buffer.setPath(filePath);
    closing.resolve(2);
    expect(await decision).toBe(false);
  });

  it("saves the surviving split when an earlier save closes the original view", async () => {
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
    const leftSave = spyOn(pane, "saveItem").and.callThrough();
    const rightSave = spyOn(right, "saveItem").and.resolveTo();
    await workspace.saveAll();
    expect(first.isDestroyed()).toBe(true);
    expect(leftSave).toHaveBeenCalledTimes(1);
    expect(rightSave).toHaveBeenCalledOnceWith(split);
  });
});
