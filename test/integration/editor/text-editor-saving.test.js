const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { conditionPromise } = require("../../../spec/helpers/async-spec-helpers");
const { CompositeDisposable } = require("lumine");
const fs = require("node:fs");
const path = require("path");
const Pane = require("../../../src/workspace/panes/pane");

describe("TextEditor advanced behavior", () => {
  let editor;
  afterEach(() => editor?.destroy());
  describe("when the file on disk is changed while we have pending modifications", () => {
    let destination;
    let disposables;
    let promptOnSaveConflictedFileOutcome;
    beforeEach(async (t) => {
      lumine.config.set("core.promptOnSaveConflictedFile", true);
      let projectPath = globalThis.createTempDirectory("project-with-file-modification");
      destination = path.resolve(projectPath, "sample.js");
      fs.copyFileSync(
        path.resolve(
          require("node:path").resolve(__dirname, "../../../spec"),
          "fixtures",
          "sample.js",
        ),
        destination,
      );
      disposables?.dispose();
      disposables = new CompositeDisposable();
      lumine.project.setPaths([projectPath]);
      editor = await lumine.workspace.open(destination);
      const buffer = editor.buffer;
      editor.update({ autoIndent: false });

      // Mock `Pane::promptOnSaveConflictedFile` in order to skip the presentation of the
      // dialog. Instead, we can choose the outcome of the prompt on a per-call
      // basis.
      // Built when the prompt is answered rather than ahead of it: a rejected
      // promise sitting in a variable counts as unhandled until something
      // finally asks for it.
      promptOnSaveConflictedFileOutcome = () => Promise.resolve();
      if (!Pane.prototype.promptOnSaveConflictedFile.calls) {
        t.mock.method(Pane.prototype, "promptOnSaveConflictedFile", () =>
          promptOnSaveConflictedFileOutcome(),
        );
      }

      await lumine.packages.activatePackage("language-javascript");
      const languageMode = buffer.getLanguageMode();
      if ("useAsyncParsing" in languageMode) {
        languageMode.useAsyncParsing = false;
        languageMode.useAsyncIndent = false;
      }
      if (languageMode.ready) {
        await languageMode.ready;
      }
      let contents = fs.readFileSync(destination, "utf8").toString();

      // Modify the buffer (replacing `var` with `let`) so that the buffer is
      // dirty…
      editor.setTextInBufferRange(
        [
          [0, 0],
          [0, 3],
        ],
        "let",
      );
      assert.equal(editor.getFileState(), "modified");

      // …then change the file on disk so that our modifications are orphaned.
      fs.writeFileSync(destination, `${contents}\n\n// changed`);

      // TEMP: The infrastructure is present to make this a more rigorous
      // end-to-end test (temp directories, etc.) but `pathwatcher` seems to
      // have trouble keeping up.
      //
      // Since the effect of conflict detection is to flip a particular flag on
      // the `TextBuffer`, we'll flip it manually here. The purpose of these
      // specs is to verify that the correct things happen _after_ a certain
      // condition is met; it's the job of `TextBuffer`’s specs to prove that
      // file-watching produces that condition.
      editor.buffer.setFileState("conflicted");
      assert.equal(editor.getFileState(), "conflicted");
    });

    afterEach(() => {
      return disposables?.dispose();
    });

    it("is considered to be in a conflicted state, but will overwrite with user confirmation", async () => {
      assert.equal(editor.getFileState(), "conflicted");

      let uncommittedContents = editor.getText();

      // We've got to save this editor via the `Pane::saveItem` interface to
      // trigger this conflict warning.
      let activePane = lumine.workspace.getActivePane();
      activePane.saveItem(editor);

      // User should be shown the dialog…
      await conditionPromise(() => {
        return Pane.prototype.promptOnSaveConflictedFile.mock.callCount() > 0;
      });

      await conditionPromise(() => editor.getFileState() === "unmodified");

      // …and whatever was in the buffer when we chose to overwrite should
      // match what's now present on disk.
      assert.equal(fs.readFileSync(destination, "utf8").toString(), uncommittedContents);

      // Now that we've written to disk, there's no longer a conflict.
      assert.equal(editor.getFileState(), "unmodified");
    });

    it("is considered to be in conflicted state and will not overwrite if user declines", async () => {
      let contentsOnDisk = fs.readFileSync(destination, "utf8").toString();
      assert.equal(editor.getFileState(), "conflicted");

      const rejection = new Pane.SaveConflictedError("Save cancelled due to conflict");
      rejection.path = destination;
      promptOnSaveConflictedFileOutcome = () => Promise.reject(rejection);
      let uncommittedContents = editor.getText();

      let activePane = lumine.workspace.getActivePane();
      const save = activePane.saveItem(editor);
      await conditionPromise(() => {
        return Pane.prototype.promptOnSaveConflictedFile.mock.callCount() > 0;
      });

      assert.equal(fs.readFileSync(destination, "utf8").toString(), contentsOnDisk);

      assert.equal(editor.getText(), uncommittedContents);

      // Since we cancelled the write, the conflict state should still be
      // present and unresolved.
      assert.equal(editor.getFileState(), "conflicted");
      await assert.rejects(save, (thrown) => thrown === rejection);
    });

    describe("but core.promptOnSaveConflictedFile is false", () => {
      beforeEach(() => {
        lumine.config.set("core.promptOnSaveConflictedFile", false);
      });

      it("is considered to be in a conflicted state, but will not prompt the user", async () => {
        assert.equal(editor.getFileState(), "conflicted");
        assert.equal(lumine.config.get("core.promptOnSaveConflictedFile"), false);

        let uncommittedContents = editor.getText();

        // We've got to save this editor via the `Pane::saveItem` interface to
        // trigger this conflict warning.
        let activePane = lumine.workspace.getActivePane();
        activePane.saveItem(editor);

        await conditionPromise(() => editor.getFileState() === "unmodified");

        // User should not have been shown the dialog…
        assert.equal(Pane.prototype.promptOnSaveConflictedFile.mock.callCount(), 0);

        // …yet whatever was in the buffer when we chose to overwrite should
        // match what's now present on disk.
        assert.equal(fs.readFileSync(destination, "utf8").toString(), uncommittedContents);

        // Now that we've written to disk, there's no longer a conflict.
        assert.equal(editor.getFileState(), "unmodified");
      });
    });
  });

  describe(".shouldPromptToSave()", () => {
    beforeEach(async (t) => {
      editor = await lumine.workspace.open("sample.js");
      editor.shouldPromptToSave.mock.restore();
      t.mock.method(lumine.stateStore, "isConnected", () => true);
    });

    it("returns true when buffer has unsaved changes", () => {
      assert.ok(!editor.shouldPromptToSave());
      editor.setText("changed");
      assert.ok(editor.shouldPromptToSave());
    });

    it("returns false when an editor's buffer is in use by more than one buffer", async () => {
      editor.setText("changed");

      lumine.workspace.getActivePane().splitRight();
      const editor2 = await lumine.workspace.open("sample.js", {
        autoIndent: false,
      });
      assert.ok(!editor.shouldPromptToSave());

      editor2.destroy();
      assert.ok(editor.shouldPromptToSave());
    });

    describe("when core.promptOnCloseDirtyBuffer is configured", () => {
      it("prompts for every dirty file state by default", () => {
        for (const fileState of ["modified", "conflicted", "removed"]) {
          editor.buffer.setFileState(fileState);
          assert.ok(editor.shouldPromptToSave());
        }
      });

      it("does not prompt for any dirty file state when disabled", () => {
        lumine.config.set("core.promptOnCloseDirtyBuffer", false);
        for (const fileState of ["modified", "conflicted", "removed"]) {
          editor.buffer.setFileState(fileState);
          assert.ok(!editor.shouldPromptToSave());
        }
      });
    });

    it("returns true when the window is closing if the file has changed on disk", async () => {
      editor.setText("initial stuff");
      const destination = path.join(globalThis.createTempDirectory("editor-save-"), "test-file");
      fs.writeFileSync(destination, "", { flag: "wx", mode: 0o600 });
      await editor.saveAs(destination);
      assert.equal(fs.readFileSync(destination, "utf8").toString(), "initial stuff");

      editor.setText("other stuff");
      let promise = new Promise((resolve) =>
        editor.onDidChangeFileState((fileState) => {
          if (fileState === "conflicted") resolve();
        }),
      );
      // Wait for the file watcher to be armed before mutating the file on disk;
      // otherwise the external change can land before the watch is live and the
      // conflict is never observed.
      await editor.getBuffer().getFileWatchStartPromise();
      fs.writeFileSync(editor.getPath(), "new stuff");
      assert.ok(
        !editor.shouldPromptToSave({
          windowCloseRequested: true,
          projectHasPaths: true,
        }),
      );

      await promise;
      assert.ok(
        editor.shouldPromptToSave({
          windowCloseRequested: true,
          projectHasPaths: true,
        }),
      );
    });

    it("returns true when the window is closing after the file was removed", () => {
      editor.buffer.setFileState("removed");
      assert.ok(
        editor.shouldPromptToSave({
          windowCloseRequested: true,
          projectHasPaths: true,
        }),
      );
    });

    it("returns false when the window is closing and the project has one or more directory paths", () => {
      editor.setText("changed");
      assert.ok(
        !editor.shouldPromptToSave({
          windowCloseRequested: true,
          projectHasPaths: true,
        }),
      );
    });

    it("returns false when the window is closing and the project has no directory paths", () => {
      editor.setText("changed");
      assert.ok(
        editor.shouldPromptToSave({
          windowCloseRequested: true,
          projectHasPaths: false,
        }),
      );
    });
  });
});
