const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const TextBuffer = require("../../src/text-buffer");
const temp = require("../../spec/text-buffer-helpers/temp");
const TextStore = require("../../src/text-store");

describe("TextBuffer known file changes", () => {
  let buffer, filePath;

  afterEach(async () => {
    buffer?.destroy();
    buffer = null;
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  async function openFile(text) {
    filePath = temp.openSync("known-file-changes").path;
    fs.writeFileSync(filePath, text);
    buffer = await TextBuffer.load(filePath);
    await buffer.getFileWatchStartPromise();
    await buffer.beginFileOperation();
    return buffer;
  }

  function fileChange(oldText, changes) {
    let newText = oldText;
    for (let index = changes.length - 1; index >= 0; index--) {
      const { start, end, newText: replacement } = changes[index];
      newText = newText.slice(0, start) + replacement + newText.slice(end);
    }
    return { oldText, newText, changes };
  }

  function replaceTargets(oldText, replacement = "replacement") {
    const changes = [];
    for (const match of oldText.matchAll(/target/g)) {
      changes.push({
        start: match.index,
        end: match.index + match[0].length,
        newText: replacement,
      });
    }
    return fileChange(oldText, changes);
  }

  function apply(change) {
    fs.writeFileSync(filePath, change.newText);
    buffer.applyFileChanges(change);
  }

  it("merges a large unsaved source and adopts its disk baseline without string reads", async (t) => {
    const oldText = "target\nunchanged\n";
    await openFile(oldText);
    const inserted = "unsaved".repeat(500000);
    buffer.append(inserted);
    const change = fileChange(oldText, [{ start: 0, end: 6, newText: "updated" }]);
    t.mock.method(
      buffer,
      "getText",
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })("full buffer read"),
    );
    t.mock.method(
      buffer,
      "getTextInRange",
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })("full range read"),
    );

    apply(change);

    const source = buffer.getTextSnapshot();
    assert.equal(source.slice(0, 18), "updated\nunchanged\n");
    assert.equal(source.slice(18), inserted);
    assert.equal(buffer.getFileState(), "modified");
    assert.equal(buffer.buffer.baseTextDigest(), new TextStore(change.newText).baseTextDigest());
    buffer.undo();
    assert.equal(buffer.getTextSnapshot().slice(0, 6), "target");
  });

  it("applies the supplied changes to a clean buffer and adopts the written base", async (t) => {
    const oldText = "first target\nsecond target\n";
    await openFile(oldText);
    const changed = t.mock.fn();
    const applied = t.mock.fn();
    buffer.onDidChangeText(changed);
    buffer.onDidApplyChanges(applied);

    const change = replaceTargets(oldText);
    apply(change);

    assert.equal(buffer.getText(), change.newText);
    assert.equal(buffer.getFileState(), "unmodified");
    assert.equal(buffer.buffer.baseTextDigest(), new TextStore(change.newText).baseTextDigest());
    assert.equal(changed.mock.callCount(), 1);
    assert.equal(changed.mock.calls.at(-1).arguments[0].origin, "reload");
    assert.equal(applied.mock.callCount(), 1);
    assert.equal(applied.mock.calls.at(-1).arguments[0].origin, "reload");
  });

  it("treats a file buffer as clean when disjoint edits restore its saved text", async () => {
    const oldText = "aaaa";
    await openFile(oldText);

    buffer.delete([
      [0, 0],
      [0, 1],
    ]);
    assert.equal(buffer.getFileState(), "modified");
    buffer.append("a");
    assert.equal(buffer.getText(), oldText);
    assert.equal(buffer.getFileState(), "unmodified");

    fs.writeFileSync(filePath, "baaa");
    await buffer.endFileOperation();

    assert.equal(buffer.getText(), "baaa");
    assert.equal(buffer.getFileState(), "unmodified");
  });

  it("maps disk edits through unsaved rows and columns before their targets", async () => {
    const oldText = "heading\ntarget and target\n";
    await openFile(oldText);
    buffer.insert([0, 0], "unsaved\n");
    buffer.insert([2, 0], "prefix ");

    apply(replaceTargets(oldText));

    assert.equal(buffer.getText(), "unsaved\nheading\nprefix replacement and replacement\n");
    assert.equal(buffer.getFileState(), "modified");
    assert.equal(fs.readFileSync(filePath, "utf8"), "heading\nreplacement and replacement\n");
  });

  it("leaves matches introduced only in unsaved text untouched", async () => {
    const oldText = "disk target\n";
    await openFile(oldText);
    buffer.append("unsaved target\n");

    apply(replaceTargets(oldText));

    assert.equal(buffer.getText(), "disk replacement\nunsaved target\n");
    assert.equal(buffer.getFileState(), "modified");
  });

  it("accounts for edits made by a will-reload observer before applying disk edits", async () => {
    const oldText = "target";
    await openFile(oldText);
    buffer.onWillReload(() => buffer.insert([0, 0], "observer "));

    apply(replaceTargets(oldText));

    assert.equal(buffer.getText(), "observer replacement");
    assert.equal(buffer.getFileState(), "modified");
  });

  it("stops applying disk edits if a will-reload observer destroys the buffer", async () => {
    const oldText = "target";
    await openFile(oldText);
    buffer.onWillReload(() => buffer.destroy());

    apply(replaceTargets(oldText));

    assert.equal(buffer.isDestroyed(), true);
    assert.equal(buffer.getText(), "");
  });

  it("stops applying disk edits if a will-reload observer retargets the buffer", async () => {
    const oldText = "target";
    await openFile(oldText);
    const otherPath = temp.openSync("retargeted-file-changes").path;
    fs.writeFileSync(otherPath, oldText);
    buffer.onWillReload(() => buffer.setPath(otherPath));

    apply(replaceTargets(oldText));

    assert.equal(buffer.getPath(), otherPath);
    assert.equal(buffer.getText(), oldText);
    assert.equal(fs.readFileSync(otherPath, "utf8"), oldText);
  });

  it("keeps adjacent local insertions outside the replacement range", async () => {
    const oldText = "left target right";
    await openFile(oldText);
    const start = oldText.indexOf("target");
    buffer.insert(buffer.positionForCharacterIndex(start), "(");
    buffer.insert(buffer.positionForCharacterIndex(start + "(target".length), ")");

    apply(replaceTargets(oldText));

    assert.equal(buffer.getText(), "left (replacement) right");
    assert.equal(buffer.getFileState(), "modified");
  });

  it("preserves overlapping local edits while applying other disk edits", async () => {
    const oldText = "first target\nsecond target\n";
    await openFile(oldText);
    buffer.setTextInRange(
      [
        [0, 6],
        [0, 12],
      ],
      "typed",
    );
    const originalBase = buffer.buffer.baseTextDigest();

    apply(replaceTargets(oldText));

    assert.equal(buffer.getText(), "first typed\nsecond replacement\n");
    assert.equal(buffer.getFileState(), "conflicted");
    assert.equal(buffer.buffer.baseTextDigest(), originalBase);
    assert.equal(fs.readFileSync(filePath, "utf8"), "first replacement\nsecond replacement\n");
  });

  it("preserves a local deletion of a disk match and updates later matches", async () => {
    const oldText = "target\nkeep target\n";
    await openFile(oldText);
    buffer.delete([
      [0, 0],
      [1, 0],
    ]);

    apply(replaceTargets(oldText));

    assert.equal(buffer.getText(), "keep replacement\n");
    assert.equal(buffer.getFileState(), "conflicted");
  });

  it("adopts the new saved base when local edits already produced the disk replacement", async (t) => {
    const oldText = "target";
    await openFile(oldText);
    buffer.setText("replacement");
    const changed = t.mock.fn();
    buffer.onDidChangeText(changed);

    apply(replaceTargets(oldText));

    assert.equal(buffer.getText(), "replacement");
    assert.equal(buffer.getFileState(), "unmodified");
    assert.ok(!(changed.mock.callCount() > 0));
    assert.equal(buffer.undo(), true);
    assert.equal(buffer.getText(), oldText);
    assert.equal(buffer.getFileState(), "modified");
    assert.equal(buffer.redo(), true);
    assert.equal(buffer.getText(), "replacement");
    assert.equal(buffer.getFileState(), "unmodified");
  });

  it("keeps an identical local replacement and unrelated unsaved edits without a conflict", async (t) => {
    const oldText = "before target after";
    await openFile(oldText);
    buffer.setTextInRange(
      [
        [0, 7],
        [0, 13],
      ],
      "replacement",
    );
    buffer.append("\nunsaved");
    const changed = t.mock.fn();
    buffer.onDidChangeText(changed);

    apply(replaceTargets(oldText));

    assert.equal(buffer.getText(), "before replacement after\nunsaved");
    assert.equal(buffer.getFileState(), "modified");
    assert.ok(!(changed.mock.callCount() > 0));
    assert.equal(buffer.undo(), true);
    assert.equal(buffer.getText(), "before replacement after");
    assert.equal(buffer.getFileState(), "unmodified");
  });

  it("adopts an identical local insertion at a zero-width disk edit", async () => {
    const oldText = "left right";
    await openFile(oldText);
    buffer.insert([0, 4], " disk");
    buffer.append(" unsaved");

    apply(fileChange(oldText, [{ start: 4, end: 4, newText: " disk" }]));

    assert.equal(buffer.getText(), "left disk right unsaved");
    assert.equal(buffer.getFileState(), "modified");
    assert.equal(buffer.undo(), true);
    assert.equal(buffer.getText(), "left disk right");
    assert.equal(buffer.getFileState(), "unmodified");
  });

  it("adopts a shifted equivalent insertion while applying a separate disk edit", async () => {
    const oldText = "left right target";
    await openFile(oldText);
    buffer.insert([0, 4], " disk");
    buffer.append(" unsaved");
    const target = oldText.indexOf("target");

    apply(
      fileChange(oldText, [
        { start: 4, end: 4, newText: " disk" },
        { start: target, end: target + "target".length, newText: "replacement" },
      ]),
    );

    assert.equal(buffer.getText(), "left disk right replacement unsaved");
    assert.equal(buffer.getFileState(), "modified");
    assert.equal(buffer.undo(), true);
    assert.equal(buffer.getText(), "left disk right target unsaved");
  });

  it("keeps insertions distinct when another disk edit crosses their equivalent shift", async () => {
    const oldText = "aaab";
    await openFile(oldText);
    buffer.insert([0, 0], "a");

    apply(
      fileChange(oldText, [
        { start: 0, end: 0, newText: "a" },
        { start: 1, end: 2, newText: "X" },
      ]),
    );

    assert.equal(buffer.getText(), "aaXaab");
    assert.equal(buffer.getFileState(), "modified");
    assert.equal(fs.readFileSync(filePath, "utf8"), "aaXab");
    assert.equal(buffer.undo(), true);
    assert.equal(buffer.getText(), "aaaab");
  });

  it("treats a zero-width disk edit at a local insertion as a conflict", async () => {
    const oldText = "left right";
    await openFile(oldText);
    buffer.insert([0, 4], "local");

    apply(fileChange(oldText, [{ start: 4, end: 4, newText: "disk" }]));

    assert.equal(buffer.getText(), "leftlocal right");
    assert.equal(buffer.getFileState(), "conflicted");
  });

  it("maps a zero-width disk edit past a separate local insertion", async () => {
    const oldText = "left right";
    await openFile(oldText);
    buffer.insert([0, 0], "local ");

    apply(fileChange(oldText, [{ start: 4, end: 4, newText: " disk" }]));

    assert.equal(buffer.getText(), "local left disk right");
    assert.equal(buffer.getFileState(), "modified");
  });

  it("refuses changes whose source does not match the saved buffer base", async (t) => {
    await openFile("newer target");
    buffer.append(" unsaved");
    const originalText = buffer.getText();
    const originalBase = buffer.buffer.baseTextDigest();
    const changed = t.mock.fn();
    buffer.onDidChangeText(changed);

    apply(replaceTargets("older target"));

    assert.equal(buffer.getText(), originalText);
    assert.equal(buffer.buffer.baseTextDigest(), originalBase);
    assert.equal(buffer.getFileState(), "conflicted");
    assert.ok(!(changed.mock.callCount() > 0));
  });

  it("does not reapply an already synchronized disk generation", async (t) => {
    const oldText = "target";
    await openFile(oldText);
    const change = replaceTargets(oldText);
    apply(change);
    buffer.append(" unsaved");
    const changed = t.mock.fn();
    buffer.onDidChangeText(changed);

    buffer.applyFileChanges(change);

    assert.equal(buffer.getText(), "replacement unsaved");
    assert.equal(buffer.getFileState(), "modified");
    assert.ok(!(changed.mock.callCount() > 0));
    buffer.undo();
    assert.equal(buffer.getText(), "replacement");
    assert.equal(buffer.getFileState(), "unmodified");
  });

  it("keeps a no-op file replacement out of buffer events and undo history", async (t) => {
    const oldText = "target";
    await openFile(oldText);
    buffer.append(" unsaved");
    const changed = t.mock.fn();
    buffer.onDidChangeText(changed);

    apply({ oldText, newText: oldText, changes: [] });

    assert.equal(buffer.getText(), "target unsaved");
    assert.equal(buffer.getFileState(), "modified");
    assert.ok(!(changed.mock.callCount() > 0));
    buffer.undo();
    assert.equal(buffer.getText(), oldText);
    assert.equal(buffer.getFileState(), "unmodified");
  });

  it("preserves UTF-16 offsets and CRLF line endings", async () => {
    const oldText = "😀 target\r\nsecond target\r\n";
    await openFile(oldText);
    buffer.insert([0, 0], "unsaved\r\n", { normalizeLineEndings: false });

    apply(replaceTargets(oldText, "ok\nnext"));

    assert.equal(buffer.getText(), "unsaved\r\n😀 ok\nnext\r\nsecond ok\nnext\r\n");
    assert.equal(buffer.getFileState(), "modified");
    assert.equal(fs.readFileSync(filePath, "utf8"), "😀 ok\nnext\r\nsecond ok\nnext\r\n");
  });

  it("removes only carriage returns from CRLF while keeping a clean buffer synchronized", async () => {
    const oldText = "first\r\nsecond\r\n";
    await openFile(oldText);
    const changes = [...oldText.matchAll(/\r/g)].map((match) => ({
      start: match.index,
      end: match.index + 1,
      newText: "",
    }));

    apply(fileChange(oldText, changes));

    assert.equal(buffer.getText(), "first\nsecond\n");
    assert.equal(buffer.getFileState(), "unmodified");
    assert.equal(buffer.undo(), true);
    assert.equal(buffer.getText(), oldText);
    assert.equal(buffer.redo(), true);
    assert.equal(buffer.getText(), "first\nsecond\n");
    assert.equal(buffer.getFileState(), "unmodified");
  });

  it("coalesces distinct disk edits to the two characters in each CRLF ending", async () => {
    const oldText = "first\r\nsecond\r\n";
    await openFile(oldText);
    const changes = [...oldText.matchAll(/[\r\n]/g)].map((match) => ({
      start: match.index,
      end: match.index + 1,
      newText: "X",
    }));

    apply(fileChange(oldText, changes));

    assert.equal(buffer.getText(), "firstXXsecondXX");
    assert.equal(buffer.getFileState(), "unmodified");
    assert.equal(buffer.undo(), true);
    assert.equal(buffer.getText(), oldText);
    assert.equal(buffer.redo(), true);
    assert.equal(buffer.getText(), "firstXXsecondXX");
  });

  it("applies zero-width disk edits between carriage return and newline", async () => {
    const oldText = "first\r\nsecond";
    await openFile(oldText);
    const newline = oldText.indexOf("\n");

    apply(fileChange(oldText, [{ start: newline, end: newline, newText: "X" }]));

    assert.equal(buffer.getText(), "first\rX\nsecond");
    assert.equal(buffer.getFileState(), "unmodified");
    assert.equal(buffer.undo(), true);
    assert.equal(buffer.getText(), oldText);
    assert.equal(buffer.redo(), true);
    assert.equal(buffer.getText(), "first\rX\nsecond");
  });

  it("moves markers only through the mapped replacements", async () => {
    const oldText = "target middle target";
    await openFile(oldText);
    buffer.insert([0, 0], "unsaved ");
    const layer = buffer.addMarkerLayer({ maintainHistory: true });
    const marker = layer.markRange(
      [
        [0, 15],
        [0, 21],
      ],
      { invalidate: "never" },
    );

    apply(replaceTargets(oldText));

    assert.equal(buffer.getTextInRange(marker.getRange()), "middle");
    assert.deepEqual(marker.getRange().start.toArray(), [0, 20]);
    assert.deepEqual(marker.getRange().end.toArray(), [0, 26]);
    buffer.undo();
    assert.deepEqual(marker.getRange().start.toArray(), [0, 15]);
    assert.deepEqual(marker.getRange().end.toArray(), [0, 21]);
    buffer.redo();
    assert.deepEqual(marker.getRange().start.toArray(), [0, 20]);
    assert.deepEqual(marker.getRange().end.toArray(), [0, 26]);
  });

  it("groups mapped edits into one undo step without reverting the file on disk", async () => {
    const oldText = "target and target\n";
    await openFile(oldText);
    buffer.insert([0, 0], "unsaved ");
    const beforeReplacement = buffer.getText();
    const change = replaceTargets(oldText);

    apply(change);

    assert.equal(buffer.getText(), "unsaved replacement and replacement\n");
    assert.equal(buffer.undo(), true);
    assert.equal(buffer.getText(), beforeReplacement);
    assert.equal(buffer.getFileState(), "modified");
    assert.equal(fs.readFileSync(filePath, "utf8"), change.newText);
    assert.equal(buffer.undo(), true);
    assert.equal(buffer.getText(), oldText);
    assert.equal(buffer.redo(), true);
    assert.equal(buffer.getText(), beforeReplacement);
    assert.equal(buffer.redo(), true);
    assert.equal(buffer.getText(), "unsaved replacement and replacement\n");
    assert.equal(buffer.getFileState(), "modified");
    assert.equal(fs.readFileSync(filePath, "utf8"), change.newText);
  });
});
