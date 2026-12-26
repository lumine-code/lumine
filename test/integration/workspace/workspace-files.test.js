const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");

const path = require("node:path");
const fs = require("@lumine-code/fs-plus");
const { conditionPromise, timeoutPromise } = require("../../../spec/helpers/async-spec-helpers");
const { Emitter } = require("@lumine-code/event-kit");
const { openFixtureDirectory, temporaryDirectory } = require("../../helpers/workspace");

describe("Workspace", () => {
  beforeEach(openFixtureDirectory);
  let workspace;
  beforeEach(() => {
    workspace = lumine.workspace;
  });

  describe("::openLicense()", () => {
    it("opens the license as plain-text in a buffer", async () => {
      await workspace.openLicense();
      assert.match(workspace.getActivePaneItem().getText(), /Copyright/);
    });
  });

  describe("::openThirdPartyNotices()", () => {
    it("opens inherited terms separately from the editor's own license", async () => {
      const license = await workspace.openLicense();
      assert.doesNotMatch(license.getText(), /BEGIN THIRD-PARTY LICENSE/);
      const notices = await workspace.openThirdPartyNotices();
      assert.match(notices.getText(), /BEGIN THIRD-PARTY LICENSE/);
      assert.notEqual(notices.getPath(), license.getPath());
    });
  });

  describe("document.title", () => {
    it("is not changed by workspace activity", async () => {
      document.title = "Lumine";

      await lumine.workspace.open("b");
      lumine.project.setPaths([]);
      lumine.workspace
        .getActiveTextEditor()
        .buffer.setPath(path.join(require("node:os").tmpdir(), "renamed"));

      assert.equal(document.title, "Lumine");
    });
  });

  describe("document edited status", () => {
    function observeEditedState(t) {
      const changes = [];
      t.mock.method(lumine.applicationDelegate, "setWindowDocumentEdited", (value) => {
        changes.push(value);
      });
      return changes;
    }

    it("updates document status when the active item changes", async (t) => {
      const first = await workspace.open("a");
      const second = await workspace.open("b");
      assert.equal(workspace.getActivePaneItem(), second);
      first.insertText("a");
      assert.equal(first.getFileState(), "modified");
      const changes = observeEditedState(t);
      workspace.getActivePane().activateNextItem();
      assert.equal(changes.at(-1), true);
    });
    it("updates document status when the active item is edited and restored", async (t) => {
      const editor = await workspace.open("b");
      assert.equal(workspace.getActivePaneItem(), editor);
      const changes = observeEditedState(t);
      editor.insertText("a");
      await conditionPromise(() => changes.at(-1) === true, "document to be marked edited");
      assert.equal(editor.getFileState(), "modified");
      editor.undo();
      await conditionPromise(() => changes.at(-1) === false, "document to be marked unmodified");
      assert.equal(editor.getFileState(), "unmodified");
    });
    it("does not mark a read-only removed item as document-edited", (t) => {
      const changes = observeEditedState(t);
      const item = {
        getFileState: () => "removed",
        canCopy: () => false,
        onDidChangeFileState: () => ({ dispose() {} }),
      };
      workspace.getActivePane().addItem(item);
      workspace.getActivePane().activateItem(item);
      assert.equal(changes.at(-1), false);
    });
  });

  describe("core.closeDeletedFileTabs", () => {
    function addFileBackedItem(initialState) {
      const emitter = new Emitter();
      const item = {
        canCopy: () => false,
        fileState: initialState,
        destroyed: false,
        getFileState() {
          return this.fileState;
        },
        onDidChangeFileState(callback) {
          return emitter.on("did-change-file-state", callback);
        },
        setFileState(fileState) {
          this.fileState = fileState;
          emitter.emit("did-change-file-state", fileState);
        },
        destroy() {
          this.destroyed = true;
        },
      };
      lumine.workspace.getActivePane().addItem(item);
      return item;
    }

    it("closes any file-backed item on an unmodified to removed transition", async () => {
      lumine.config.set("core.closeDeletedFileTabs", true);
      const item = addFileBackedItem("unmodified");

      item.setFileState("removed");
      await conditionPromise(() => item.destroyed);

      assert.equal(lumine.workspace.paneForItem(item), undefined);
    });

    it("does not close an item that was dirty before removal", async () => {
      lumine.config.set("core.closeDeletedFileTabs", true);
      const item = addFileBackedItem("modified");

      item.setFileState("removed");
      await timeoutPromise(20);

      assert.equal(item.destroyed, false);
      assert.notEqual(lumine.workspace.paneForItem(item), undefined);
    });
  });

  describe("::saveActivePaneItem()", () => {
    for (const [code, message, includeCode] of [
      ["directory without a code", "'/some/file' is a directory", false],
      ["ENOTDIR", "ENOTDIR, not a directory '/Some/dir/and-a-file.js'", false],
      ["EACCES", "permission denied", true],
      ["EPERM", "operation not permitted", true],
      ["EBUSY", "resource busy or locked", true],
      ["EROFS", "read-only file system", true],
    ]) {
      it("warns on a save failure for " + code, async (t) => {
        const editor = await lumine.workspace.open("sample.js");
        const file = "/Some/dir/and-a-file.js";
        const error = includeCode
          ? Object.assign(new Error(code + ", " + message + " '" + file + "'"), {
              code,
              path: file,
            })
          : new Error(message);
        t.mock.method(editor, "save", () => {
          throw error;
        });
        const notifications = [];
        const registration = lumine.notifications.onDidAddNotification((note) =>
          notifications.push(note),
        );
        t.after(() => registration.dispose());
        await lumine.workspace.saveActivePaneItem();
        const note = notifications.at(-1);
        assert.equal(note.getType(), "warning");
        assert.ok(note.getMessage().includes("Unable to save"));
      });
    }
    it("rejects when the save error is not recognized", async (t) => {
      const editor = await lumine.workspace.open("sample.js");
      const error = new Error("Unexpected save failure");
      t.mock.method(editor, "save", () => {
        throw error;
      });
      await assert.rejects(lumine.workspace.saveActivePaneItem(), error);
    });
  });

  describe(".checkoutHeadRevision()", () => {
    it("reverts to the version of its file checked into the project repository", async (t) => {
      lumine.config.set("git.confirmCheckoutHeadRevision", false);
      const directory = temporaryDirectory(t, "workspace-git-restore");
      const repository = await lumine.repositories.initialize(directory, {
        initialBranch: "spec-restore",
      });
      try {
        const operations = repository.getOperations();
        await operations.setConfig("user.name", "Workspace Specs");
        await operations.setConfig("user.email", "specs@lumine.invalid");
        const filePath = path.join(directory, "sample.js");
        fs.writeFileSync(filePath, "\n// Committed source\n");
        await operations.stageFiles(["sample.js"]);
        await operations.commit("Track the restore fixture");
        lumine.project.setPaths([directory]);
        const editor = await lumine.workspace.open(filePath);
        editor.setCursorBufferPosition([0, 0]);
        editor.insertText("---\n");
        assert.equal(editor.lineTextForBufferRow(0), "---");

        await lumine.workspace.checkoutHeadRevision(editor);
        assert.equal(editor.lineTextForBufferRow(0), "");
      } finally {
        lumine.repositories.forget(repository);
      }
    });

    it("leaves an untitled editor unchanged", async () => {
      const editor = await workspace.open();
      editor.setText("stuff");
      await workspace.checkoutHeadRevision(editor);
      assert.equal(editor.getText(), "stuff");
    });
  });
});
