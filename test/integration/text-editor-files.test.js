const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const path = require("path");
const TextEditor = require("../../src/editor/text-editor");
const { openSampleEditor } = require("../helpers/text-editor");

describe("TextEditor", () => {
  let editor, buffer;
  beforeEach(async () => {
    editor = await openSampleEditor();
    buffer = editor.getBuffer();
  });

  describe("title", () => {
    describe(".getTitle()", () => {
      it("uses the basename of the buffer's path as its title, or 'untitled' if the path is undefined", () => {
        assert.equal(editor.getTitle(), "sample.js");
        buffer.setPath(undefined);
        assert.equal(editor.getTitle(), "untitled");
      });
    });

    describe(".getLongTitle()", () => {
      it("returns file name when there is no opened file with identical name", () => {
        assert.equal(editor.getLongTitle(), "sample.js");
        buffer.setPath(undefined);
        assert.equal(editor.getLongTitle(), "untitled");
      });

      it("returns '<filename> — <parent-directory>' when opened files have identical file names", async () => {
        const editor1 = await lumine.workspace.open(path.join("sample-theme-1", "readme"));
        const editor2 = await lumine.workspace.open(path.join("sample-theme-2", "readme"));
        assert.equal(editor1.getLongTitle(), "readme \u2014 sample-theme-1");
        assert.equal(editor2.getLongTitle(), "readme \u2014 sample-theme-2");
      });

      it("returns '<filename> — <parent-directories>' when opened files have identical file names in subdirectories", async () => {
        const path1 = path.join("sample-theme-1", "src", "js");
        const path2 = path.join("sample-theme-2", "src", "js");
        const editor1 = await lumine.workspace.open(path.join(path1, "main.js"));
        const editor2 = await lumine.workspace.open(path.join(path2, "main.js"));
        assert.equal(editor1.getLongTitle(), `main.js \u2014 ${path1}`);
        assert.equal(editor2.getLongTitle(), `main.js \u2014 ${path2}`);
      });

      it("returns '<filename> — <parent-directories>' when opened files have identical file and same parent dir name", async () => {
        const editor1 = await lumine.workspace.open(
          path.join("sample-theme-2", "src", "js", "main.js"),
        );
        const editor2 = await lumine.workspace.open(
          path.join("sample-theme-2", "src", "js", "plugin", "main.js"),
        );
        assert.equal(editor1.getLongTitle(), "main.js \u2014 js");
        assert.equal(editor2.getLongTitle(), `main.js \u2014 ${path.join("js", "plugin")}`);
      });

      it("returns the filename when the editor is not in the workspace", async () => {
        editor.onDidDestroy(() => {
          assert.equal(editor.getLongTitle(), "sample.js");
        });

        await lumine.workspace.getActivePane().close();
        assert.equal(editor.isDestroyed(), true);
      });

      // `computeLongTitles` derives the shared-prefix length from per-position
      // tallies rather than by comparing every path against every other, so it
      // is checked against a transcription of the pairwise definition it
      // replaced. The shapes below are the ones that definition is sensitive
      // to: a path that is a prefix of another, siblings, a lone file, and
      // directory names repeating at different depths.
      it("agrees with the pairwise definition of a long title", () => {
        const referenceLongTitle = (segmentsForEditor, fileName, mySegments) => {
          if (segmentsForEditor.length === 1) return fileName;
          let commonPathSegmentCount;
          for (let i = 0, { length } = mySegments; i < length; i++) {
            const myPathSegment = mySegments[i];
            if (
              segmentsForEditor.some(
                (segments) => segments.length === i + 1 || segments[i] !== myPathSegment,
              )
            ) {
              commonPathSegmentCount = i;
              break;
            }
          }
          return `${fileName} — ${path.join(...mySegments.slice(commonPathSegmentCount))}`;
        };

        const cases = [
          [["a"]],
          [["a"], ["b"]],
          [
            ["a", "b"],
            ["a", "c"],
          ],
          [["a"], ["a", "b"]],
          [
            ["a", "b", "c"],
            ["a", "b"],
            ["a", "b", "c", "d"],
          ],
          [
            ["src", "js"],
            ["src", "js", "plugin"],
          ],
          [
            ["x", "y"],
            ["x", "y"],
            ["x", "z"],
          ],
          [
            ["deep", "a", "b", "c"],
            ["deep", "a", "b", "d"],
            ["other", "a", "b", "c"],
          ],
          [["a"], ["b"], ["c"], ["d"], ["e"]],
        ];

        for (const segmentsList of cases) {
          const editors = segmentsList.map((segments) => ({
            getPath: () => `/${segments.join("/")}/shared.txt`,
            getFileName: () => "shared.txt",
            getTildifiedDirectorySegments: () => segments,
          }));
          const computed = TextEditor.computeLongTitles(editors);
          for (let i = 0; i < editors.length; i++) {
            assert.equal(
              computed.get(editors[i]),
              referenceLongTitle(segmentsList, "shared.txt", segmentsList[i]),
              `case ${JSON.stringify(segmentsList)} member ${i}`,
            );
          }
        }
      });

      it("groups by file name, so unrelated names never disambiguate each other", () => {
        const make = (name, segments) => ({
          getPath: () => `/${segments.join("/")}/${name}`,
          getFileName: () => name,
          getTildifiedDirectorySegments: () => segments,
        });
        const only = make("alone.txt", ["a"]);
        const first = make("shared.txt", ["a"]);
        const second = make("shared.txt", ["b"]);

        const computed = TextEditor.computeLongTitles([only, first, second]);

        assert.equal(computed.get(only), "alone.txt");
        assert.equal(computed.get(first), "shared.txt — a");
        assert.equal(computed.get(second), "shared.txt — b");
      });
    });

    it("notifies ::onDidChangeTitle observers when the underlying buffer path changes", () => {
      const observed = [];
      editor.onDidChangeTitle((title) => observed.push(title));

      buffer.setPath("/foo/bar/baz.txt");
      buffer.setPath(undefined);

      assert.ok(isEqual(observed, ["baz.txt", "untitled"]));
    });
  });

  describe("path", () => {
    it("notifies ::onDidChangePath observers when the underlying buffer path changes", () => {
      const observed = [];
      editor.onDidChangePath((filePath) => observed.push(filePath));

      buffer.setPath(__filename);
      buffer.setPath(undefined);

      assert.ok(isEqual(observed, [__filename, undefined]));
    });
  });

  describe("encoding", () => {
    it("notifies ::onDidChangeEncoding observers when the editor encoding changes", () => {
      const observed = [];
      editor.onDidChangeEncoding((encoding) => observed.push(encoding));

      editor.setEncoding("utf16le");
      editor.setEncoding("utf16le");
      editor.setEncoding("utf16be");
      editor.setEncoding();
      editor.setEncoding();

      assert.ok(isEqual(observed, ["utf16le", "utf16be", "utf8"]));
    });
  });
});
