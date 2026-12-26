const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { constant } = require("@lumine-code/underscore-plus");
const fs = require("fs");
const path = require("path");
const EditorWindow = require("../../src/editor-window");
const TextBuffer = require("../../src/text-buffer");
const TextEditor = require("../../src/text-editor");
const { SaveCancelledError } = require("../../src/pane");

describe("Save confirmation", () => {
  const confirmation = {
    message: "Save changes to this example?",
    detail: "Saving replaces the original example. Use Save As to keep a separate copy.",
  };
  const originalText = "print('original example')\n";
  const changedText = "print('changed example')\n";
  let directory, filePath, editor, buffer;
  let editors, buffers, windows, subscriptions, operations;

  beforeEach(async () => {
    editors = [];
    buffers = [];
    windows = [];
    subscriptions = [];
    operations = [];
    directory = fs.mkdtempSync(
      path.join(
        require("node:path").resolve(__dirname, "../../spec"),
        "fixtures",
        "save-confirmation-",
      ),
    );
    filePath = path.join(directory, "example.py");
    fs.writeFileSync(filePath, originalText);
    editor = await lumine.workspace.open(filePath);
    editors.push(editor);
    buffer = editor.getBuffer();
    await buffer.getFileWatchStartPromise();
    editor.setSaveConfirmation(confirmation);
    editor.setText(changedText);
  });

  afterEach(async () => {
    lumine.notifications.clear();
    for (const window of windows) window.destroy();
    for (const subscription of subscriptions) subscription.dispose();
    for (const ownedEditor of editors) ownedEditor.destroy();
    for (const ownedBuffer of buffers) ownedBuffer.destroy();
    await Promise.allSettled(operations);
    await fs.promises.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  });

  function startSave(action) {
    const notification = new Promise((resolve) => {
      const subscription = lumine.notifications.onDidAddNotification((added) => {
        if (added.getMessage() !== confirmation.message) return;
        subscription.dispose();
        resolve(added);
      });
      subscriptions.push(subscription);
    });
    const operation = Promise.resolve().then(action);
    // Some lifecycle events cancel before the spec gets to its rejection assertion.
    operation.catch(() => {});
    operations.push(operation);
    return { operation, notification };
  }

  function click(notification, text) {
    const button = notification.getOptions().buttons.find((entry) => entry.text === text);
    assert.notEqual(button, undefined);
    button.onDidClick();
  }

  function makeWindow() {
    const presentation = new EditorWindow({
      workspace: lumine.workspace,
      editorContainer: { editorWindow: null },
      windowService: { getId: () => 123 },
    });
    windows.push(presentation);
    return presentation;
  }

  function expectOriginalFile() {
    assert.equal(fs.readFileSync(filePath, "utf8"), originalText);
  }

  it("shares a copied confirmation configuration between the editor and its buffer", () => {
    assert.equal(editor.canSaveAutomatically(), false);
    assert.equal(buffer.canSaveAutomatically(), false);
    const configuration = { ...confirmation };
    editor.setSaveConfirmation(configuration);
    configuration.message = "Changed externally";
    assert.deepEqual(editor.getSaveConfirmation(), confirmation);
    assert.deepEqual(buffer.getSaveConfirmation(), confirmation);

    editor.getSaveConfirmation().detail = "Changed externally";
    buffer.getSaveConfirmation().message = "Changed externally";
    assert.deepEqual(editor.getSaveConfirmation(), confirmation);

    buffer.setSaveConfirmation({ message: "Confirm this save" });
    assert.deepEqual(editor.getSaveConfirmation(), { message: "Confirm this save" });
    editor.setSaveConfirmation(null);
    assert.equal(buffer.getSaveConfirmation(), null);
    assert.equal(editor.canSaveAutomatically(), true);
    assert.equal(buffer.canSaveAutomatically(), true);
  });

  it("waits for Yes before writing and asks again on a later save", async () => {
    const first = startSave(() => editor.save());
    const notification = await first.notification;
    assert.equal(notification.getType(), "warning");
    assert.equal(notification.getDetail(), confirmation.detail);
    assert.equal(notification.isDismissable(), true);
    assert.deepEqual(
      notification.getOptions().buttons.map((button) => button.text),
      ["Yes, remember", "Yes", "No"],
    );
    assert.equal(
      notification.getOptions().buttons[0].title,
      "Allow saving this buffer for this session.",
    );
    expectOriginalFile();

    click(notification, "Yes");
    await first.operation;
    assert.equal(notification.isDismissed(), true);
    assert.equal(fs.readFileSync(filePath, "utf8"), changedText);
    assert.equal(editor.getFileState(), "unmodified");
    assert.deepEqual(editor.getSaveConfirmation(), confirmation);
    assert.equal(editor.canSaveAutomatically(), false);
    assert.equal(buffer.canSaveAutomatically(), false);

    editor.setText("print('another change')\n");
    const second = startSave(() => editor.save());
    const secondNotification = await second.notification;
    assert.notEqual(secondNotification, notification);
    click(secondNotification, "No");
    await assert.rejects(second.operation, SaveCancelledError);
    assert.equal(fs.readFileSync(filePath, "utf8"), changedText);
  });

  it("remembers Yes, remember for this buffer and its copies until the warning changes", async (t) => {
    const copy = editor.copy();
    editors.push(copy);
    const saving = startSave(() => editor.save());
    const notification = await saving.notification;
    click(notification, "Yes, remember");
    await saving.operation;
    assert.equal(fs.readFileSync(filePath, "utf8"), changedText);
    assert.equal(editor.canSaveAutomatically(), true);
    assert.equal(buffer.canSaveAutomatically(), true);
    assert.equal(copy.canSaveAutomatically(), true);

    const independentBuffer = TextBuffer.loadSync(filePath);
    buffers.push(independentBuffer);
    independentBuffer.setSaveConfirmation(confirmation);
    assert.equal(independentBuffer.canSaveAutomatically(), false);

    const added = t.mock.fn();
    const saved = t.mock.fn();
    subscriptions.push(lumine.notifications.onDidAddNotification(added), editor.onDidSave(saved));
    copy.setSaveConfirmation({ ...confirmation });
    assert.equal(editor.canSaveAutomatically(), true);
    copy.setText("print('saved by the shared editor')\n");
    await copy.save({ autoSave: true });
    assert.equal(fs.readFileSync(filePath, "utf8"), "print('saved by the shared editor')\n");
    buffer.setText("print('saved directly by the buffer')\n");
    await buffer.save();
    assert.equal(fs.readFileSync(filePath, "utf8"), "print('saved directly by the buffer')\n");
    assert.deepEqual(
      saved.mock.calls.map((call) => call.arguments),
      [[{ path: filePath, autoSave: true }], [{ path: filePath }]],
    );
    assert.equal(added.mock.callCount(), 0);

    const detail = "The example warning has changed.";
    editor.setSaveConfirmation({ ...confirmation, detail });
    assert.equal(editor.canSaveAutomatically(), false);
    assert.equal(copy.canSaveAutomatically(), false);
    const later = startSave(() => copy.save());
    const laterNotification = await later.notification;
    assert.equal(laterNotification.getDetail(), detail);
    click(laterNotification, "No");
    await assert.rejects(later.operation, SaveCancelledError);
  });

  it("cancels only the current save with No and asks again through the shared buffer", async () => {
    const saving = startSave(() => editor.save());
    const notification = await saving.notification;
    click(notification, "No");
    await assert.rejects(saving.operation, SaveCancelledError);
    expectOriginalFile();
    assert.equal(editor.getText(), changedText);
    assert.equal(editor.getFileState(), "modified");
    assert.equal(notification.isDismissed(), true);
    assert.equal(editor.canSaveAutomatically(), false);
    assert.equal(buffer.canSaveAutomatically(), false);

    const copy = editor.copy();
    editors.push(copy);
    editor.setSaveConfirmation({ ...confirmation });
    for (const action of [() => copy.save(), () => buffer.save()]) {
      const retry = startSave(action);
      const retryNotification = await retry.notification;
      assert.notEqual(retryNotification, notification);
      click(retryNotification, "No");
      await assert.rejects(retry.operation, SaveCancelledError);
    }
    assert.equal(copy.canSaveAutomatically(), false);
    expectOriginalFile();
  });

  for (const dismissal of ["dismiss", "clear"]) {
    it(`cancels a pending save when notifications ${dismissal}`, async () => {
      const saving = startSave(() => editor.save());
      const notification = await saving.notification;
      if (dismissal === "dismiss") notification.dismiss();
      else lumine.notifications.clear();
      await assert.rejects(saving.operation, SaveCancelledError);
      expectOriginalFile();
      assert.equal(editor.getFileState(), "modified");
      assert.equal(editor.canSaveAutomatically(), false);

      const retry = startSave(() => editor.save());
      const retryNotification = await retry.notification;
      retryNotification.dismiss();
      await assert.rejects(retry.operation, SaveCancelledError);
    });
  }

  it("cancels when a notification observer dismisses the warning during registration", async () => {
    subscriptions.push(
      lumine.notifications.onDidAddNotification((notification) => {
        if (notification.getMessage() === confirmation.message) notification.dismiss();
      }),
    );
    const saving = startSave(() => editor.save());
    const notification = await saving.notification;
    await assert.rejects(saving.operation, SaveCancelledError);
    assert.equal(notification.isDismissed(), true);
    expectOriginalFile();
    assert.equal(editor.getFileState(), "modified");
    assert.equal(editor.getText(), changedText);
  });

  it("allows ordinary saving after the confirmation is cleared", async (t) => {
    editor.setSaveConfirmation(null);
    assert.equal(editor.canSaveAutomatically(), true);
    const added = t.mock.fn();
    subscriptions.push(lumine.notifications.onDidAddNotification(added));
    await editor.save();
    assert.equal(fs.readFileSync(filePath, "utf8"), changedText);
    assert.equal(added.mock.callCount(), 0);
  });

  it("protects direct buffer saves and falls back to the main window without focus", async (t) => {
    t.mock.method(lumine.workspace, "getFocusedWindow", () => null);
    const saving = startSave(() => buffer.save());
    const notification = await saving.notification;
    assert.equal(notification.getOptions().window, lumine.workspace.getMainWindow());
    expectOriginalFile();
    click(notification, "No");
    await assert.rejects(saving.operation, SaveCancelledError);
  });

  it("routes direct buffer confirmation to the focused window", async (t) => {
    const focused = makeWindow();
    t.mock.method(lumine.workspace, "getFocusedWindow", () => focused);
    const saving = startSave(() => buffer.save());
    const notification = await saving.notification;
    assert.equal(notification.getOptions().window, focused);
    click(notification, "No");
    await assert.rejects(saving.operation, SaveCancelledError);
    expectOriginalFile();
  });

  it("routes editor confirmation to its owning window even when another is focused", async (t) => {
    const owner = makeWindow();
    t.mock.method(lumine.workspace.paneForItem(editor).getContainer(), "getWindow", () => owner);
    t.mock.method(lumine.workspace, "getFocusedWindow", constant(lumine.workspace.getMainWindow()));
    const saving = startSave(() => editor.save());
    const notification = await saving.notification;
    assert.equal(notification.getOptions().window, owner);
    click(notification, "No");
    await assert.rejects(saving.operation, SaveCancelledError);
    expectOriginalFile();
  });

  it("keeps confirmation when saving through a second editor sharing the buffer", async () => {
    const copy = editor.copy();
    editors.push(copy);
    lumine.workspace.getActivePane().splitRight({ items: [copy] });
    assert.equal(copy.getBuffer(), buffer);
    assert.deepEqual(copy.getSaveConfirmation(), confirmation);
    const saving = startSave(() => copy.save());
    const notification = await saving.notification;
    click(notification, "No");
    await assert.rejects(saving.operation, SaveCancelledError);
    expectOriginalFile();
    assert.equal(editor.getFileState(), "modified");
  });

  it("coalesces concurrent editor and buffer saves into one confirmation and one write", async (t) => {
    const copy = editor.copy();
    editors.push(copy);
    const added = t.mock.fn();
    const saved = t.mock.fn();
    subscriptions.push(lumine.notifications.onDidAddNotification(added), buffer.onDidSave(saved));

    const first = startSave(() => editor.save());
    const notification = await first.notification;
    const second = copy.save({ autoSave: true });
    const third = buffer.save();
    second.catch(() => {});
    third.catch(() => {});
    operations.push(second, third);
    await Promise.resolve();
    assert.equal(added.mock.callCount(), 1);
    expectOriginalFile();
    click(notification, "Yes");
    await Promise.all([first.operation, second, third]);
    assert.deepEqual(
      saved.mock.calls.map((call) => call.arguments),
      [[{ path: filePath }]],
    );
    assert.equal(fs.readFileSync(filePath, "utf8"), changedText);
  });

  it("reports a shared save as manual when it joins an automatic save already writing", async (t) => {
    const saving = startSave(() => editor.save());
    click(await saving.notification, "Yes, remember");
    await saving.operation;
    assert.equal(editor.canSaveAutomatically(), true);
    editor.setText("updated after confirmation");

    const saved = t.mock.fn();
    const manualSaves = [];
    subscriptions.push(
      buffer.onDidSave(saved),
      buffer.onWillSave(() => {
        manualSaves.push(editor.save());
      }),
    );

    await editor.save({ autoSave: true });
    assert.equal(manualSaves.length, 1);
    await Promise.all(manualSaves);
    assert.deepEqual(
      saved.mock.calls.map((call) => call.arguments),
      [[{ path: filePath }]],
    );
    assert.equal(fs.readFileSync(filePath, "utf8"), "updated after confirmation");
  });

  it("preserves protection after serializing and restoring the buffer and editor", async () => {
    const bufferState = buffer.serialize();
    const editorState = JSON.parse(JSON.stringify(editor.serialize()));
    const restoredBuffer = await TextBuffer.deserialize(bufferState);
    buffers.push(restoredBuffer);
    const restoredEditor = TextEditor.deserialize(editorState, {
      assert: lumine.assert,
      project: { bufferForIdSync: () => restoredBuffer },
    });
    editors.push(restoredEditor);
    assert.deepEqual(restoredEditor.getSaveConfirmation(), confirmation);
    assert.equal(restoredEditor.canSaveAutomatically(), false);
    assert.equal(restoredEditor.getText(), changedText);
    const saving = startSave(() => restoredEditor.save());
    const notification = await saving.notification;
    click(notification, "No");
    await assert.rejects(saving.operation, SaveCancelledError);
    expectOriginalFile();
  });

  it("restores the warning without a remembered Yes, remember decision", async () => {
    const saving = startSave(() => editor.save());
    const notification = await saving.notification;
    click(notification, "Yes, remember");
    await saving.operation;
    editor.setText("print('unsaved session changes')\n");
    // TextBuffer's native outstandingChanges payload is a Buffer, not JSON.
    const bufferState = buffer.serialize();
    const restoredBuffer = await TextBuffer.deserialize(bufferState);
    buffers.push(restoredBuffer);
    await restoredBuffer.getFileWatchStartPromise();
    const restoredEditor = TextEditor.deserialize(JSON.parse(JSON.stringify(editor.serialize())), {
      assert: lumine.assert,
      project: { bufferForIdSync: () => restoredBuffer },
    });
    editors.push(restoredEditor);
    assert.equal(editor.canSaveAutomatically(), true);
    assert.equal(restoredBuffer.canSaveAutomatically(), false);
    assert.equal(restoredEditor.canSaveAutomatically(), false);
    assert.deepEqual(restoredEditor.getSaveConfirmation(), confirmation);

    const restoredSave = startSave(() => restoredEditor.save());
    const restoredNotification = await restoredSave.notification;
    click(restoredNotification, "No");
    await assert.rejects(restoredSave.operation, SaveCancelledError);
    assert.equal(fs.readFileSync(filePath, "utf8"), changedText);
    assert.equal(restoredEditor.getText(), "print('unsaved session changes')\n");
  });

  it("also requires confirmation when Save As targets the original path", async () => {
    const saving = startSave(() => editor.saveAs(filePath));
    const notification = await saving.notification;
    expectOriginalFile();
    click(notification, "No");
    await assert.rejects(saving.operation, SaveCancelledError);
    expectOriginalFile();
    assert.equal(editor.getPath(), filePath);
    assert.equal(editor.getFileState(), "modified");
  });

  it("saves a separate copy without confirmation and clears protection after success", async (t) => {
    const copyPath = path.join(directory, "my-example.py");
    const added = t.mock.fn();
    const saved = t.mock.fn();
    subscriptions.push(lumine.notifications.onDidAddNotification(added), buffer.onDidSave(saved));
    await editor.saveAs(copyPath, { autoSave: true });
    expectOriginalFile();
    assert.equal(fs.readFileSync(copyPath, "utf8"), changedText);
    assert.deepEqual(
      saved.mock.calls.map((call) => call.arguments),
      [[{ path: copyPath, autoSave: true }]],
    );
    assert.equal(editor.getPath(), copyPath);
    assert.equal(editor.getSaveConfirmation(), null);
    assert.equal(editor.canSaveAutomatically(), true);
    assert.equal(added.mock.callCount(), 0);

    editor.setText("print('my own changes')\n");
    await editor.save();
    assert.equal(fs.readFileSync(copyPath, "utf8"), "print('my own changes')\n");
    assert.equal(added.mock.callCount(), 0);
  });

  it("retains protection if saving a separate copy fails", async () => {
    const invalidPath = path.join(directory, "a-directory");
    fs.mkdirSync(invalidPath);
    await assert.rejects(editor.saveAs(invalidPath));
    expectOriginalFile();
    assert.equal(editor.getPath(), filePath);
    assert.deepEqual(editor.getSaveConfirmation(), confirmation);
    assert.equal(editor.getFileState(), "modified");
  });

  it("cancels a pending save when the backing path changes", async () => {
    const saving = startSave(() => editor.save());
    const notification = await saving.notification;
    const newPath = path.join(directory, "renamed.py");
    buffer.setPath(newPath);
    await assert.rejects(saving.operation, SaveCancelledError);
    assert.equal(notification.isDismissed(), true);
    click(notification, "Yes");
    expectOriginalFile();
    assert.equal(fs.existsSync(newPath), false);
  });

  it("releases the recovery copy when a confirmed save is cancelled during backup", async (t) => {
    const started = Promise.withResolvers();
    const recovery = Promise.withResolvers();
    t.mock.method(lumine.applicationDelegate, "emitWillSavePath", () => {
      started.resolve();
      return recovery.promise;
    });
    const releaseRecovery = t.mock.method(
      lumine.applicationDelegate,
      "emitDidSavePath",
      async () => undefined,
    );
    const saving = startSave(() => editor.save());
    click(await saving.notification, "Yes");
    await started.promise;

    editor.setSaveConfirmation(null);
    recovery.resolve(1);

    await assert.rejects(saving.operation, SaveCancelledError);
    assert.deepEqual(
      releaseRecovery.mock.calls.map((call) => call.arguments),
      [[filePath, 1]],
    );
    expectOriginalFile();
  });

  it("does not let an earlier confirmation overwrite a newly changed backing file", async () => {
    const saving = startSave(() => editor.save());
    const notification = await saving.notification;
    const whenConflicted = new Promise((resolve) => {
      const subscription = buffer.onDidChangeFileState((state) => {
        if (state !== "conflicted") return;
        subscription.dispose();
        resolve();
      });
      subscriptions.push(subscription);
    });
    const externalText = "print('changed by another process')\n";
    fs.writeFileSync(filePath, externalText);
    await whenConflicted;

    click(notification, "Yes, remember");
    await assert.rejects(saving.operation, SaveCancelledError);
    assert.equal(fs.readFileSync(filePath, "utf8"), externalText);
    assert.equal(editor.getText(), changedText);
    assert.equal(editor.getFileState(), "conflicted");
    assert.deepEqual(editor.getSaveConfirmation(), confirmation);
    assert.equal(editor.canSaveAutomatically(), false);
    const retry = startSave(() => buffer.save());
    const retryNotification = await retry.notification;
    click(retryNotification, "No");
    await assert.rejects(retry.operation, SaveCancelledError);
  });

  it("cancels confirmation opened while an external file reconciliation is reading", async (t) => {
    const externalText = "print('changed while the file read was pending')\n";
    let saving, notification;
    const matchesFile = t.mock.method(buffer.buffer, "baseTextMatchesFile", () => {});
    matchesFile.mock.mockImplementation(async () => {
      matchesFile.mock.restore();
      saving = startSave(() => editor.save());
      notification = await saving.notification;
      fs.writeFileSync(filePath, externalText);
      return false;
    });

    await buffer.reconcileWatchedFile();
    assert.equal(editor.getFileState(), "conflicted");
    assert.equal(notification.isDismissed(), true);
    click(notification, "Yes, remember");

    await assert.rejects(saving.operation, SaveCancelledError);
    assert.equal(fs.readFileSync(filePath, "utf8"), externalText);
    assert.equal(editor.getText(), changedText);
    assert.equal(editor.getFileState(), "conflicted");
    assert.equal(editor.canSaveAutomatically(), false);
  });

  it("cancels confirmation opened while a cancelled load reconciles the backing file", async (t) => {
    const externalText = "print('changed while the cancelled load was reconciling')\n";
    let saving, notification;
    t.mock.method(buffer.buffer, "load", async () => null);
    const matchesFile = t.mock.method(buffer.buffer, "baseTextMatchesFile", () => {});
    matchesFile.mock.mockImplementation(async () => {
      matchesFile.mock.restore();
      saving = startSave(() => editor.save());
      notification = await saving.notification;
      fs.writeFileSync(filePath, externalText);
      return false;
    });

    await buffer.load({ internal: true });
    assert.equal(editor.getFileState(), "conflicted");
    assert.equal(notification.isDismissed(), true);
    click(notification, "Yes, remember");

    await assert.rejects(saving.operation, SaveCancelledError);
    assert.equal(fs.readFileSync(filePath, "utf8"), externalText);
    assert.equal(editor.getText(), changedText);
    assert.equal(editor.getFileState(), "conflicted");
    assert.equal(editor.canSaveAutomatically(), false);
  });

  it("cancels confirmation opened while a cancelled load discovers a deleted backing file", async (t) => {
    let saving, notification;
    t.mock.method(buffer.buffer, "load", async () => null);
    const matchesFile = t.mock.method(buffer.buffer, "baseTextMatchesFile", () => {});
    matchesFile.mock.mockImplementation(async () => {
      matchesFile.mock.restore();
      saving = startSave(() => editor.save());
      notification = await saving.notification;
      fs.unlinkSync(filePath);
      throw Object.assign(new Error("The backing file was deleted"), { code: "ENOENT" });
    });

    await buffer.load({ internal: true });
    assert.equal(editor.getFileState(), "removed");
    assert.equal(notification.isDismissed(), true);
    click(notification, "Yes, remember");

    await assert.rejects(saving.operation, SaveCancelledError);
    assert.equal(fs.existsSync(filePath), false);
    assert.equal(editor.getText(), changedText);
    assert.equal(editor.getFileState(), "removed");
    assert.equal(editor.canSaveAutomatically(), false);
  });

  it("cancels a pending save when its buffer is destroyed", async () => {
    const saving = startSave(() => buffer.save());
    const notification = await saving.notification;
    buffer.destroy();
    await assert.rejects(saving.operation, SaveCancelledError);
    assert.equal(notification.isDismissed(), true);
    click(notification, "Yes");
    expectOriginalFile();
  });

  it("cancels a pending save when the notification's window is destroyed", async (t) => {
    const owner = makeWindow();
    t.mock.method(lumine.workspace.paneForItem(editor).getContainer(), "getWindow", () => owner);
    const saving = startSave(() => editor.save());
    const notification = await saving.notification;
    owner.destroy();
    await assert.rejects(saving.operation, SaveCancelledError);
    assert.equal(notification.isDismissed(), true);
    click(notification, "Yes");
    expectOriginalFile();
    assert.equal(editor.getFileState(), "modified");
  });

  for (const command of ["core:save", "window:save-all"]) {
    it(`quietly cancels ${command} while keeping the dirty item open`, async (t) => {
      const pane = lumine.workspace.paneForItem(editor);
      t.mock.method(pane, "handleSaveError", () => {});
      const saving = startSave(() =>
        lumine.commands.dispatch(lumine.workspace.getElement(), command),
      );
      const notification = await saving.notification;
      click(notification, "No");
      await assert.doesNotReject(saving.operation);
      assert.equal(pane.handleSaveError.mock.callCount(), 0);
      expectOriginalFile();
      assert.ok(pane.getItems().includes(editor));
      assert.equal(editor.getFileState(), "modified");
    });
  }

  it("saves ordinary files through Save All while a protected file is awaiting confirmation", async () => {
    const ordinaryPath = path.join(directory, "ordinary.py");
    fs.writeFileSync(ordinaryPath, "ordinary original\n");
    const ordinary = await lumine.workspace.open(ordinaryPath);
    editors.push(ordinary);
    ordinary.setText("ordinary changed\n");
    const saving = startSave(() => lumine.workspace.saveAll());
    const notification = await saving.notification;
    expectOriginalFile();
    click(notification, "Yes");
    await saving.operation;
    assert.equal(fs.readFileSync(filePath, "utf8"), changedText);
    assert.equal(fs.readFileSync(ordinaryPath, "utf8"), "ordinary changed\n");
    assert.equal(editor.getFileState(), "unmodified");
    assert.equal(ordinary.getFileState(), "unmodified");
  });

  it("cancels Pane Save As without reporting a write error", async (t) => {
    const pane = lumine.workspace.paneForItem(editor);
    const owner = pane.getContainer().getWindow();
    t.mock.method(
      owner,
      "showSaveDialog",
      constant(Promise.resolve({ canceled: false, filePath })),
    );
    t.mock.method(pane, "handleSaveError", () => {});
    const saving = startSave(() => pane.saveItemAs(editor));
    const notification = await saving.notification;
    click(notification, "No");
    await assert.doesNotReject(saving.operation);
    assert.equal(pane.handleSaveError.mock.callCount(), 0);
    expectOriginalFile();
    assert.ok(pane.getItems().includes(editor));
    assert.equal(editor.getFileState(), "modified");
  });

  it("keeps a dirty item open when its save during close is cancelled", async (t) => {
    const pane = lumine.workspace.paneForItem(editor);
    const owner = pane.getContainer().getWindow();
    TextEditor.prototype.shouldPromptToSave.mock.restore();
    t.mock.method(owner, "confirm", constant(Promise.resolve(0)));
    t.mock.method(pane, "handleSaveError", () => {});
    const closing = startSave(() => pane.destroyItem(editor));
    const notification = await closing.notification;
    click(notification, "No");
    assert.equal(await closing.operation, false);
    assert.equal(owner.confirm.mock.callCount(), 1);
    assert.equal(pane.handleSaveError.mock.callCount(), 0);
    assert.ok(pane.getItems().includes(editor));
    assert.equal(editor.isDestroyed(), false);
    assert.equal(editor.getFileState(), "modified");
    expectOriginalFile();
  });

  it("writes confirmed changes before closing a dirty item", async (t) => {
    const pane = lumine.workspace.paneForItem(editor);
    const owner = pane.getContainer().getWindow();
    TextEditor.prototype.shouldPromptToSave.mock.restore();
    t.mock.method(owner, "confirm", constant(Promise.resolve(0)));
    const closing = startSave(() => pane.destroyItem(editor));
    const notification = await closing.notification;
    expectOriginalFile();
    click(notification, "Yes");
    assert.equal(await closing.operation, true);
    assert.ok(!pane.getItems().includes(editor));
    assert.equal(editor.isDestroyed(), true);
    assert.equal(fs.readFileSync(filePath, "utf8"), changedText);
  });
});
