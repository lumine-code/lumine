const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("@lumine-code/fs-plus");
const path = require("node:path");
const { join } = require("node:path");
const temp = require("../../../spec/text-buffer-helpers/temp");
const { useFileBuffers } = require("../../helpers/text-buffer");
const { createBuffer, loadBufferSync, loadBuffer, deserializeBuffer } = useFileBuffers();

describe("TextBuffer", () => {
  let buffer;
  describe("::destroy()", () => {
    it("clears the buffer's state", async () => {
      const filePath = temp.openSync("lumine").path;
      buffer = createBuffer();
      buffer.setPath(filePath);
      buffer.append("a");
      buffer.append("b");
      buffer.destroy();

      assert.equal(buffer.getText(), "");
      buffer.undo();
      assert.equal(buffer.getText(), "");
      await assert.rejects(buffer.save(), /Can't save destroyed buffer/);
    });
  });

  describe("::onDidChangePath()", function () {
    let filePath, newPath, bufferToChange;

    beforeEach(function () {
      const tempDir = fs.realpathSync(temp.mkdirSync("text-buffer"));
      filePath = join(tempDir, "manipulate-me");
      newPath = `${filePath}-i-moved`;
      fs.writeFileSync(filePath, "");
      bufferToChange = loadBufferSync(filePath);
    });

    afterEach(function () {
      fs.removeSync(filePath);
      fs.removeSync(newPath);
    });

    it("notifies observers when the buffer is saved to a new path", async () => {
      const finished = Promise.withResolvers();

      bufferToChange.onDidChangePath(function (p) {
        assert.equal(p, newPath);
        finished.resolve();
      });
      bufferToChange.saveAs(newPath);

      await finished.promise;
    });

    it("keeps the original path when the file is moved externally", async function (t) {
      await bufferToChange.getFileWatchStartPromise();
      const pathChanged = t.mock.fn();
      bufferToChange.onDidChangePath(pathChanged);
      const deleted = new Promise((resolve) => {
        const subscription = bufferToChange.onDidChangeFileState((state) => {
          if (state === "removed") {
            subscription.dispose();
            resolve();
          }
        });
      });
      fs.moveSync(filePath, newPath);
      await deleted;
      assert.equal(bufferToChange.getPath(), filePath);
      assert.equal(pathChanged.mock.callCount(), 0);
    });
  });

  describe("::getLines()", () => {
    it("returns an array of lines in the text contents", function () {
      const filePath = require.resolve("../../../spec/fixtures/sample.js");
      const fileContents = fs.readFileSync(filePath, "utf8");
      buffer = loadBufferSync(filePath);
      assert.equal(buffer.getLines().length, fileContents.split("\n").length);
      assert.equal(buffer.getLines().join("\n"), fileContents);
    });
  });

  describe("::getTextInRange(range) on a loaded buffer", function () {
    beforeEach(async () => {
      const filePath = require.resolve("../../../spec/fixtures/sample.js");
      buffer = await loadBuffer(filePath);
    });

    describe("when range is empty", () => {
      it("returns an empty string", function () {
        const range = [
          [1, 1],
          [1, 1],
        ];
        assert.equal(buffer.getTextInRange(range), "");
      });
    });

    describe("when range spans one line", () => {
      it("returns characters in range", function () {
        let range = [
          [2, 8],
          [2, 13],
        ];
        assert.equal(buffer.getTextInRange(range), "items");

        const lineLength = buffer.lineForRow(2).length;
        range = [
          [2, 0],
          [2, lineLength],
        ];
        assert.equal(buffer.getTextInRange(range), "    if (items.length <= 1) return items;");
      });
    });

    describe("when range spans multiple lines", () => {
      it("returns characters in range (including newlines)", function () {
        let range = [
          [2, 0],
          [3, 0],
        ];
        assert.equal(buffer.getTextInRange(range), "    if (items.length <= 1) return items;\n");

        range = [
          [2, 10],
          [4, 10],
        ];
        assert.equal(
          buffer.getTextInRange(range),
          "ems.length <= 1) return items;\n    var pivot = items.shift(), current, left = [], right = [];\n    while(",
        );
      });
    });

    describe("when the range starts before the start of the buffer", () => {
      it("clips the range to the start of the buffer", () => {
        return assert.equal(
          buffer.getTextInRange([
            [-Infinity, -Infinity],
            [0, Infinity],
          ]),
          buffer.lineForRow(0),
        );
      });
    });

    describe("when the range ends after the end of the buffer", () => {
      it("clips the range to the end of the buffer", () => {
        return assert.equal(buffer.getTextInRange([[12], [13, Infinity]]), buffer.lineForRow(12));
      });
    });
  });

  describe("::replace(regex, replacementText)", function () {
    const cases = [
      {
        name: "numbered captures across multiple matches",
        text: "alpha beta",
        regex: /(alpha|beta)/,
        replacementText: "<$1>",
      },
      {
        name: "named and unmatched captures",
        text: "first last; second third; fourth",
        regex: /(?<first>\w+) (?<last>\w+)(!)?/,
        replacementText: "$<last>, $<first>$3",
      },
      {
        name: "replacement tokens and numeric capture fallback",
        text: "abc",
        regex: /(b)/,
        replacementText: "[$$][$&][$`][$'][$10][$01][$99]",
      },
      {
        name: "lookaround",
        text: "foo1 foo2",
        regex: /(?<=foo)(\d)(?=\s|$)/,
        replacementText: "<$1>",
      },
      {
        name: "zero-width Unicode matches",
        text: "😀a",
        regex: /(?=.)/u,
        replacementText: "|",
      },
      {
        name: "dot-all matches",
        text: "a\nb a\nb",
        regex: /a.b/s,
        replacementText: "<$&>",
      },
    ];

    for (const { name, text, regex, replacementText } of cases) {
      it(`matches String.replace semantics for ${name}`, function () {
        const flags = regex.global ? regex.flags : `${regex.flags}g`;
        const expectedText = text.replace(new RegExp(regex.source, flags), replacementText);
        const expectedCount = text.match(new RegExp(regex.source, flags))?.length ?? 0;
        buffer = createBuffer(text);

        const replacementCount = buffer.replace(regex, replacementText);

        assert.equal(replacementCount, expectedCount);
        assert.equal(buffer.getText(), expectedText);
      });
    }

    it("groups granular edits into one undo operation, preserves markers, and performs no I/O", function (t) {
      const filePath = temp.openSync("replace").path;
      const originalText = "foo foo tail";
      fs.writeFileSync(filePath, originalText);
      buffer = loadBufferSync(filePath);
      const marker = buffer.markRange([
        [0, 8],
        [0, 12],
      ]);
      t.mock.method(buffer, "save", () => {});

      assert.equal(buffer.replace(/foo/, "longer"), 2);
      assert.equal(buffer.getText(), "longer longer tail");
      assert.equal(buffer.getTextInRange(marker.getRange()), "tail");
      assert.deepEqual(marker.getRange().serialize(), [
        [0, 14],
        [0, 18],
      ]);
      assert.equal(buffer.save.mock.callCount(), 0);
      assert.equal(fs.readFileSync(filePath, "utf8"), originalText);

      buffer.undo();
      assert.equal(buffer.getText(), originalText);
      buffer.redo();
      assert.equal(buffer.getText(), "longer longer tail");
    });
  });

  describe("::characterIndexForPosition(position) on a loaded buffer", function () {
    beforeEach(function () {
      const filePath = require.resolve("../../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
    });

    it("returns the total number of characters that precede the given position", function () {
      assert.equal(buffer.characterIndexForPosition([0, 0]), 0);
      assert.equal(buffer.characterIndexForPosition([0, 1]), 1);
      assert.equal(buffer.characterIndexForPosition([0, 29]), 29);
      assert.equal(buffer.characterIndexForPosition([1, 0]), 30);
      assert.equal(buffer.characterIndexForPosition([2, 0]), 61);
      assert.equal(buffer.characterIndexForPosition([12, 2]), 408);
      assert.equal(buffer.characterIndexForPosition([Infinity]), 408);
    });

    describe("when the buffer contains crlf line endings", () => {
      it("returns the total number of characters that precede the given position", function () {
        buffer.setText("line1\r\nline2\nline3\r\nline4");
        assert.equal(buffer.characterIndexForPosition([1]), 7);
        assert.equal(buffer.characterIndexForPosition([2]), 13);
        assert.equal(buffer.characterIndexForPosition([3]), 20);
      });
    });
  });

  describe("::positionForCharacterIndex(position)", function () {
    beforeEach(function () {
      const filePath = require.resolve("../../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
    });

    it("returns the position based on character index", function () {
      assert.deepEqual(buffer.positionForCharacterIndex(0).serialize(), [0, 0]);
      assert.deepEqual(buffer.positionForCharacterIndex(1).serialize(), [0, 1]);
      assert.deepEqual(buffer.positionForCharacterIndex(29).serialize(), [0, 29]);
      assert.deepEqual(buffer.positionForCharacterIndex(30).serialize(), [1, 0]);
      assert.deepEqual(buffer.positionForCharacterIndex(61).serialize(), [2, 0]);
      assert.deepEqual(buffer.positionForCharacterIndex(408).serialize(), [12, 2]);
    });

    describe("when the buffer contains crlf line endings", () => {
      it("returns the position based on character index", function () {
        buffer.setText("line1\r\nline2\nline3\r\nline4");
        assert.deepEqual(buffer.positionForCharacterIndex(7).serialize(), [1, 0]);
        assert.deepEqual(buffer.positionForCharacterIndex(13).serialize(), [2, 0]);
        assert.deepEqual(buffer.positionForCharacterIndex(20).serialize(), [3, 0]);
      });
    });
  });

  describe("::isEmpty()", function () {
    beforeEach(function () {
      const filePath = require.resolve("../../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
    });

    it("returns true for an empty buffer", function () {
      buffer.setText("");
      assert.ok(buffer.isEmpty());
    });

    it("returns false for a non-empty buffer", function () {
      buffer.setText("a");
      assert.ok(!buffer.isEmpty());
      buffer.setText("a\nb\nc");
      assert.ok(!buffer.isEmpty());
      buffer.setText("\n");
      assert.ok(!buffer.isEmpty());
    });
  });

  describe("line ending support", function () {
    beforeEach(function () {
      const filePath = require.resolve("../../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
    });

    describe(".getText()", () => {
      it("returns the text with the corrent line endings for each row", function () {
        buffer.setText("a\r\nb\nc");
        assert.equal(buffer.getText(), "a\r\nb\nc");
        buffer.setText("a\r\nb\nc\n");
        assert.equal(buffer.getText(), "a\r\nb\nc\n");
      });
    });

    describe("when editing a line", () => {
      it("preserves the existing line ending", function () {
        buffer.setText("a\r\nb\nc");
        buffer.insert([0, 1], "1");
        assert.equal(buffer.getText(), "a1\r\nb\nc");
      });
    });

    describe("when inserting text with multiple lines", function () {
      describe("when the current line has a line ending", () => {
        it("uses the same line ending as the line where the text is inserted", function () {
          buffer.setText("a\r\n");
          buffer.insert([0, 1], "hello\n1\n\n2");
          assert.equal(buffer.getText(), "ahello\r\n1\r\n\r\n2\r\n");
        });
      });

      describe("when the current line has no line ending (because it's the last line of the buffer)", function () {
        describe("when the buffer contains only a single line", () => {
          it("honors the line endings in the inserted text", function () {
            buffer.setText("initialtext");
            buffer.append("hello\n1\r\n2\n");
            assert.equal(buffer.getText(), "initialtexthello\n1\r\n2\n");
          });
        });

        describe("when the buffer contains a preceding line", () => {
          it("uses the line ending of the preceding line", function () {
            buffer.setText("\ninitialtext");
            buffer.append("hello\n1\r\n2\n");
            assert.equal(buffer.getText(), "\ninitialtexthello\n1\n2\n");
          });
        });
      });
    });

    describe("::setPreferredLineEnding(lineEnding)", function () {
      it("uses the given line ending when normalizing, rather than inferring one from the surrounding text", function () {
        buffer = createBuffer({ text: "a \r\n" });

        assert.equal(buffer.getPreferredLineEnding(), null);
        buffer.append(" b \n");
        assert.equal(buffer.getText(), "a \r\n b \r\n");

        buffer.setPreferredLineEnding("\n");
        assert.equal(buffer.getPreferredLineEnding(), "\n");
        buffer.append(" c \n");
        assert.equal(buffer.getText(), "a \r\n b \r\n c \n");

        buffer.setPreferredLineEnding(null);
        buffer.append(" d \r\n");
        assert.equal(buffer.getText(), "a \r\n b \r\n c \n d \n");
      });

      it("persists across serialization and deserialization", async () => {
        const bufferA = createBuffer();
        bufferA.setPreferredLineEnding("\r\n");

        const bufferB = await deserializeBuffer(bufferA.serialize());

        assert.equal(bufferB.getPreferredLineEnding(), "\r\n");
      });
    });
  });
});
describe("when a buffer is already open", () => {
  const filePath = path.join(
    require("node:path").resolve(__dirname, "../../../spec"),
    "fixtures",
    "sample.js",
  );
  let buffer;
  beforeEach(() => {
    buffer = createBuffer();
  });

  it("replaces foo( with bar( using /\bfoo\\(\b/gim", () => {
    buffer.setPath(filePath);
    buffer.setText("foo(x)");
    buffer.replace(/\bfoo\(\b/gim, "bar(");

    assert.equal(buffer.getText(), "bar(x)");
  });

  describe("Texts should be replaced properly with strings containing literals when using the regex option", () => {
    it("replaces tstat_fvars()->curr_setpoint[HEAT_EN] with tstat_set_curr_setpoint($1, $2);", () => {
      buffer.setPath(filePath);
      buffer.setText("tstat_fvars()->curr_setpoint[HEAT_EN] = new_tptr->heat_limit;");
      buffer.replace(
        /tstat_fvars\(\)->curr_setpoint\[(.+?)\] = (.+?);/,
        "tstat_set_curr_setpoint($1, $2);",
      );

      assert.equal(buffer.getText(), "tstat_set_curr_setpoint(HEAT_EN, new_tptr->heat_limit);");
    });

    it("leaves unrelated text unchanged", () => {
      buffer.setText("example/project-name");
      buffer.replace(/\.(example)\./, "$1");

      assert.equal(buffer.getText(), "example/project-name");
    });
  });
});
