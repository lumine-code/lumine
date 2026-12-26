const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const path = require("node:path");
const TextBuffer = require("../../src/buffer/text-buffer");
const Task = require("../../src/platform/process/task");
const fs = require("@lumine-code/fs-plus");
const { temporaryDirectory } = require("../helpers/workspace");

describe("Workspace", () => {
  let workspace;
  beforeEach(() => {
    workspace = lumine.workspace;
  });

  describe("::replace(regex, replacementText, paths, iterator)", () => {
    let fixturesDir, projectDir;

    beforeEach((t) => {
      fixturesDir = path.resolve(__dirname, "../../spec/fixtures");
      projectDir = temporaryDirectory(t, "lumine");
      lumine.project.setPaths([projectDir]);
    });

    it("does not start a worker when no paths are requested", async (t) => {
      t.mock.method(Task, "once");

      await lumine.workspace.replace(/items/g, "replacement", [], () => {});

      assert.equal(Task.once.mock.callCount(), 0);
    });

    describe("when a file doesn't exist", () => {
      it("calls back with an error", async () => {
        const errors = [];
        const missingPath = path.resolve("/not-a-file.js");
        assert.ok(!fs.existsSync(missingPath));

        await lumine.workspace.replace(/items/gi, "items", [missingPath], (result, error) =>
          errors.push(error),
        );

        assert.equal(errors.length, 1);
        assert.equal(errors[0].path, missingPath);
      });
    });

    describe("when called with unopened files", () => {
      it("replaces properly", async () => {
        const filePath = path.join(projectDir, "sample.js");
        fs.copyFileSync(path.join(fixturesDir, "sample.js"), filePath);

        const results = [];
        await lumine.workspace.replace(/items/gi, "items", [filePath], (result) => {
          results.push(result);
        });

        assert.equal(results.length, 1);
        assert.equal(results[0].filePath, filePath);
        assert.equal(results[0].replacements, 6);
      });

      it("does not discard the multiline flag", async () => {
        const filePath = path.join(projectDir, "sample.js");
        fs.copyFileSync(path.join(fixturesDir, "sample.js"), filePath);

        const results = [];
        await lumine.workspace.replace(/;$/gim, "items", [filePath], (result) => {
          results.push(result);
        });

        assert.equal(results.length, 1);
        assert.equal(results[0].filePath, filePath);
        assert.equal(results[0].replacements, 8);
      });

      it("preserves the unicode flag", async () => {
        const filePath = path.join(projectDir, "unicode.txt");
        fs.writeFileSync(filePath, "😀 😀");
        const results = [];

        await lumine.workspace.replace(/[😀]/gu, "X", [filePath], (result) => {
          results.push(result);
        });

        assert.ok(isEqual(results, [{ filePath, replacements: 2 }]));
        assert.equal(fs.readFileSync(filePath, "utf8"), "X X");
      });
    });

    describe("when a buffer is already open", () => {
      async function openFile(fileName, contents) {
        const filePath = path.join(projectDir, fileName);
        fs.writeFileSync(filePath, contents);
        const editor = await lumine.workspace.open(filePath);
        await editor.buffer.getFileWatchStartPromise();
        return { filePath, editor };
      }

      it("synchronizes an unmodified buffer before reporting the disk replacement", async (t) => {
        const filePath = path.join(projectDir, "sample.js");
        fs.copyFileSync(path.join(fixturesDir, "sample.js"), path.join(projectDir, "sample.js"));
        const results = [];
        const editor = await lumine.workspace.open("sample.js");
        await editor.buffer.getFileWatchStartPromise();
        t.mock.method(editor.buffer, "save");

        assert.equal(editor.getFileState(), "unmodified");

        await lumine.workspace.replace(/items/gi, "okthen", [filePath], (result) => {
          results.push(result);
          assert.equal(editor.getFileState(), "unmodified");
          assert.equal(editor.getText(), fs.readFileSync(filePath, "utf8"));
        });

        assert.equal(results.length, 1);
        assert.equal(results[0].filePath, filePath);
        assert.equal(results[0].replacements, 6);
        assert.equal(editor.buffer.save.mock.callCount(), 0);
        assert.equal(editor.getFileState(), "unmodified");
        assert.ok(editor.getText().includes("okthen"));
        assert.ok(fs.readFileSync(filePath, "utf8").includes("okthen"));
      });

      it("produces the same capture replacements for open and unopened files", async () => {
        const openPath = path.join(projectDir, "open.txt");
        const closedPath = path.join(projectDir, "closed.txt");
        fs.writeFileSync(openPath, "alpha beta");
        fs.writeFileSync(closedPath, "alpha beta");
        const editor = await lumine.workspace.open(openPath);
        await editor.buffer.getFileWatchStartPromise();
        const results = [];

        await lumine.workspace.replace(
          /(alpha|beta)/g,
          "<$1>",
          [openPath, closedPath],
          (result) => {
            results.push(result);
          },
        );

        results.sort((a, b) => a.filePath.localeCompare(b.filePath));
        assert.ok(
          isEqual(
            results,
            [
              { filePath: openPath, replacements: 2 },
              { filePath: closedPath, replacements: 2 },
            ].sort((a, b) => a.filePath.localeCompare(b.filePath)),
          ),
        );
        assert.equal(editor.getText(), "<alpha> <beta>");
        assert.equal(fs.readFileSync(openPath, "utf8"), "<alpha> <beta>");
        assert.equal(fs.readFileSync(closedPath, "utf8"), "<alpha> <beta>");
      });

      it("does not replace when the path is not specified", async () => {
        const filePath = path.join(projectDir, "sample.js");
        const commentFilePath = path.join(projectDir, "sample-with-comments.js");
        fs.copyFileSync(path.join(fixturesDir, "sample.js"), filePath);
        fs.copyFileSync(
          path.join(fixturesDir, "sample-with-comments.js"),
          path.join(projectDir, "sample-with-comments.js"),
        );
        const results = [];

        await lumine.workspace.open("sample-with-comments.js");

        await lumine.workspace.replace(/items/gi, "items", [commentFilePath], (result) =>
          results.push(result),
        );

        assert.equal(results.length, 1);
        assert.equal(results[0].filePath, commentFilePath);
      });

      it("merges disk replacements with unrelated unsaved edits before reporting them", async (t) => {
        const { filePath, editor } = await openFile(
          "modified.txt",
          "header\nitems on disk\nfooter\n",
        );
        editor.buffer.insert([0, 0], "local heading\n");
        t.mock.method(editor.buffer, "save");
        const results = [];

        assert.equal(editor.getFileState(), "modified");

        await lumine.workspace.replace(/items/gi, "okthen", [filePath], (result) => {
          results.push(result);
          assert.equal(editor.getText(), "local heading\nheader\nokthen on disk\nfooter\n");
          assert.equal(editor.getFileState(), "modified");
        });

        assert.ok(isEqual(results, [{ filePath, replacements: 1 }]));
        assert.equal(editor.buffer.save.mock.callCount(), 0);
        assert.equal(editor.getText(), "local heading\nheader\nokthen on disk\nfooter\n");
        assert.equal(editor.getFileState(), "modified");
        assert.equal(fs.readFileSync(filePath, "utf8"), "header\nokthen on disk\nfooter\n");

        await editor.buffer.save();

        assert.equal(fs.readFileSync(filePath, "utf8"), editor.getText());
        assert.equal(editor.getFileState(), "unmodified");
      });

      it("undoes the project replacement without undoing earlier unsaved edits", async () => {
        const { filePath, editor } = await openFile("undo.txt", "header\nitems\nfooter\n");
        const localText = "local heading\nheader\nitems\nfooter\n";
        editor.buffer.insert([0, 0], "local heading\n");

        await lumine.workspace.replace(/items/g, "replacement", [filePath], () => {});

        editor.undo();
        assert.equal(editor.getText(), localText);
        assert.equal(editor.getFileState(), "modified");
        assert.equal(fs.readFileSync(filePath, "utf8"), "header\nreplacement\nfooter\n");

        editor.redo();
        assert.equal(editor.getText(), "local heading\nheader\nreplacement\nfooter\n");
        assert.equal(editor.getFileState(), "modified");
      });

      it("does not search newly inserted buffer text or persist unsaved edits", async () => {
        const { filePath, editor } = await openFile(
          "disk-scope.txt",
          "header\nitems on disk\nfooter\n",
        );
        editor.buffer.insert([0, 0], "items only in buffer\n");
        const results = [];

        await lumine.workspace.replace(/items/g, "replacement", [filePath], (result) =>
          results.push(result),
        );

        assert.ok(isEqual(results, [{ filePath, replacements: 1 }]));
        assert.equal(
          editor.getText(),
          "items only in buffer\nheader\nreplacement on disk\nfooter\n",
        );
        assert.equal(editor.getFileState(), "modified");
        assert.equal(fs.readFileSync(filePath, "utf8"), "header\nreplacement on disk\nfooter\n");
      });

      it("leaves buffer-only matches unchanged when the disk has no matches", async () => {
        const contents = "header\nfooter\n";
        const { filePath, editor } = await openFile("buffer-only.txt", contents);
        editor.buffer.append("items only in buffer\n");
        const results = [];

        await lumine.workspace.replace(/items/g, "replacement", [filePath], (result) =>
          results.push(result),
        );

        assert.ok(isEqual(results, []));
        assert.equal(editor.getText(), contents + "items only in buffer\n");
        assert.equal(editor.getFileState(), "modified");
        assert.equal(fs.readFileSync(filePath, "utf8"), contents);
      });

      it("preserves overlapping local edits, applies other replacements and reports a conflict", async () => {
        const { filePath, editor } = await openFile(
          "overlap.txt",
          "header\nitems one\nitems two\nfooter\n",
        );
        editor.buffer.setTextInRange(
          [
            [1, 0],
            [1, 5],
          ],
          "local",
        );
        const results = [];

        await lumine.workspace.replace(/items/g, "replacement", [filePath], (result) => {
          results.push(result);
          assert.equal(editor.getFileState(), "conflicted");
        });

        assert.ok(isEqual(results, [{ filePath, replacements: 2 }]));
        assert.equal(editor.getText(), "header\nlocal one\nreplacement two\nfooter\n");
        assert.equal(editor.getFileState(), "conflicted");
        assert.equal(
          fs.readFileSync(filePath, "utf8"),
          "header\nreplacement one\nreplacement two\nfooter\n",
        );
      });

      for (const { name, contents, regex, replacement } of [
        {
          name: "capture and literal dollar substitutions",
          contents: "header\nalpha beta\nfooter\n",
          regex: /(alpha) (beta)/g,
          replacement: "[$2] $1 $& $$",
        },
        {
          name: "prefix and suffix substitutions",
          contents: "header\nalpha beta\nfooter\n",
          regex: /alpha/g,
          replacement: "$`<$&>$'",
        },
        {
          name: "multiline matches and replacements",
          contents: "header\nalpha\nbeta\nfooter\n",
          regex: /^alpha\nbeta$/gm,
          replacement: "delta\nepsilon",
        },
        {
          name: "unicode matches",
          contents: "header\n😀 😀\nfooter\n",
          regex: /[😀]/gu,
          replacement: "X",
        },
        {
          name: "CRLF matches and replacements",
          contents: "header\r\nalpha\r\nbeta\r\nfooter\r\n",
          regex: /alpha\r\nbeta/g,
          replacement: "delta\r\nepsilon",
        },
      ]) {
        it(`uses disk replacement semantics for ${name} in a modified buffer`, async () => {
          const { filePath, editor } = await openFile("substitutions.txt", contents);
          const closedPath = path.join(projectDir, "closed-substitutions.txt");
          fs.writeFileSync(closedPath, contents);
          const localSuffix = contents.includes("\r\n") ? "local only\r\n" : "local only\n";
          editor.buffer.append(localSuffix);
          const expectedDiskText = contents.replace(regex, replacement);

          await lumine.workspace.replace(regex, replacement, [filePath, closedPath], () => {});

          assert.equal(fs.readFileSync(filePath, "utf8"), expectedDiskText);
          assert.equal(fs.readFileSync(closedPath, "utf8"), expectedDiskText);
          assert.equal(editor.getText(), expectedDiskText + localSuffix);
          assert.equal(editor.getFileState(), "modified");
        });
      }

      it("replaces a repeated path only once", async () => {
        const { filePath, editor } = await openFile("duplicate.txt", "header\nitems\nfooter\n");
        editor.buffer.append("local only\n");
        const results = [];

        await lumine.workspace.replace(
          /items/g,
          "items items",
          [filePath, filePath, filePath],
          (result) => results.push(result),
        );

        assert.ok(isEqual(results, [{ filePath, replacements: 1 }]));
        assert.equal(fs.readFileSync(filePath, "utf8"), "header\nitems items\nfooter\n");
        assert.equal(editor.getText(), "header\nitems items\nfooter\nlocal only\n");
        assert.equal(editor.getFileState(), "modified");
      });

      it("merges disk edits into each target buffer without suspending unrelated documents", async (t) => {
        const { filePath, editor } = await openFile("shared-target.txt", "items\n");
        const other = await openFile("unrelated.txt", "items\n");
        const hidden = (await TextBuffer.load(filePath)).retain();
        lumine.project.addBuffer(hidden);
        try {
          await hidden.getFileWatchStartPromise();
          hidden.append("hidden edit\n");
          editor.getBuffer().append("visible edit\n");
          // Other editor observers may read paths while the worker runs.
          // Check the replacement's own lookup and file-operation boundary.
          const lookup = t.mock.method(lumine.project, "findBuffersForPaths");
          const unrelated = t.mock.method(other.editor.getBuffer(), "beginFileOperation");
          const apply = t.mock.method(other.editor.getBuffer(), "applyFileChanges");
          const result = [];
          await workspace.replace(/items/g, "new", [filePath, filePath], (change) =>
            result.push(change),
          );
          assert.ok(isEqual(result, [{ filePath, replacements: 1 }]));
          assert.deepEqual(globalThis.callArgs(lookup), [[[filePath]]]);
          assert.equal(unrelated.mock.callCount(), 0);
          assert.equal(apply.mock.callCount(), 0);
          assert.equal(editor.getText(), "new\nvisible edit\n");
          assert.equal(hidden.getText(), "new\nhidden edit\n");
          assert.equal(other.editor.getText(), "items\n");
        } finally {
          hidden.release();
        }
      });

      it("does not add an undo step when the replacement leaves disk text unchanged", async () => {
        const contents = "header\nitems\nfooter\n";
        const { filePath, editor } = await openFile("unchanged.txt", contents);
        editor.buffer.append("local only\n");
        const results = [];

        await lumine.workspace.replace(/items/g, "items", [filePath], (result) =>
          results.push(result),
        );

        assert.ok(isEqual(results, [{ filePath, replacements: 1 }]));
        assert.equal(editor.getText(), contents + "local only\n");
        assert.equal(editor.getFileState(), "modified");
        editor.undo();
        assert.equal(editor.getText(), contents);
        assert.equal(editor.getFileState(), "unmodified");
      });

      it("retains edits made after the replacement worker starts", async (t) => {
        const { filePath, editor } = await openFile("during-worker.txt", "header\nitems\nfooter\n");
        const taskOnce = Task.once;
        t.mock.method(Task, "once", (...args) => {
          const task = taskOnce(...args);
          if (args[0] === require.resolve("../../src/project/search/replace-handler")) {
            editor.buffer.insert([0, 0], "items inserted during replace\n");
          }
          return task;
        });

        await lumine.workspace.replace(/items/g, "replacement", [filePath], () => {});

        assert.notEqual(Task.once.mock.callCount(), 0);
        assert.equal(fs.readFileSync(filePath, "utf8"), "header\nreplacement\nfooter\n");
        assert.equal(
          editor.getText(),
          "items inserted during replace\nheader\nreplacement\nfooter\n",
        );
        assert.equal(editor.getFileState(), "modified");
      });

      it("does not apply the result to a buffer whose path changed during replacement", async (t) => {
        const contents = "header\nitems\nfooter\n";
        const { filePath, editor } = await openFile("retargeted.txt", contents);
        const newPath = path.join(projectDir, "new-path.txt");
        fs.writeFileSync(newPath, contents);
        editor.buffer.append("local only\n");
        const taskOnce = Task.once;
        t.mock.method(Task, "once", (...args) => {
          const task = taskOnce(...args);
          if (args[0] === require.resolve("../../src/project/search/replace-handler")) {
            editor.buffer.setPath(newPath);
          }
          return task;
        });

        await lumine.workspace.replace(/items/g, "replacement", [filePath], () => {});

        assert.equal(fs.readFileSync(filePath, "utf8"), "header\nreplacement\nfooter\n");
        assert.equal(fs.readFileSync(newPath, "utf8"), contents);
        assert.equal(editor.getPath(), newPath);
        assert.equal(editor.getText(), contents + "local only\n");
      });

      it("finishes replacing the file when its buffer is destroyed during replacement", async (t) => {
        const { filePath, editor } = await openFile("destroyed.txt", "header\nitems\nfooter\n");
        const buffer = editor.buffer;
        const taskOnce = Task.once;
        t.mock.method(Task, "once", (...args) => {
          const task = taskOnce(...args);
          if (args[0] === require.resolve("../../src/project/search/replace-handler"))
            buffer.destroy();
          return task;
        });
        const results = [];

        await lumine.workspace.replace(/items/g, "replacement", [filePath], (result) =>
          results.push(result),
        );

        assert.ok(isEqual(results, [{ filePath, replacements: 1 }]));
        assert.equal(buffer.isDestroyed(), true);
        assert.equal(fs.readFileSync(filePath, "utf8"), "header\nreplacement\nfooter\n");
      });
    });
  });
});
