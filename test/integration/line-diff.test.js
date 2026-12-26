const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { simpleLineDiff } = require("../../src/git/diff/line-diff");
const GitRepositoryDiffProvider = require("../../src/git/providers/diff-provider");
const provider = new GitRepositoryDiffProvider();
function gitHunks(a, b, options = {}) {
  return provider.getBufferHunks(
    require("node:path").resolve(__dirname, "../../spec"),
    a,
    b,
    "histogram",
    options,
  );
}

// Gutter decorations read {newStart, oldLines, newLines} from these hunks to place
// added/modified/removed gutter marks. These assertions pin Git's deletion
// new-start convention so removed markers remain correctly anchored.
describe("editor line diffs", () => {
  it("reuses alignment only for an isolated edit to an unmatched line", () => {
    const baseline = "start\noriginal\nmatch\nend\n";
    const previous = "start\nunique replacement\nmatch\nextra\nend\n";
    const compare = (replacement) =>
      simpleLineDiff(baseline, previous.replace("unique replacement", replacement), { previous });
    assert.equal(compare("unique replacement!"), "reuse");
    for (const replacement of ["original", "match", "extra", "  indented", "", "a\nb"]) {
      assert.notEqual(compare(replacement), "reuse", replacement);
    }
    assert.notEqual(
      simpleLineDiff(baseline, previous.replace("match", "new"), { previous }),
      "reuse",
    );
    const windows = previous.replaceAll("\n", "\r\n");
    assert.notEqual(
      simpleLineDiff(baseline, windows.replace("unique replacement", "original"), {
        previous: windows,
        ignoreCrAtEol: true,
      }),
      "reuse",
    );
  });

  it("handles single-line edits in memory and defers ambiguous alignments to Git", () => {
    const options = { ignoreCrAtEol: true };
    const compare = (text) => simpleLineDiff("one\ntwo\nthree\n", text, options);
    assert.deepEqual(compare("one\r\ntwo\r\nthree\r\n"), []);
    assert.deepEqual(compare("one\ntwo \nthree\n"), [
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 },
    ]);
    assert.deepEqual(compare("one\n\nthree\n"), [
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 },
    ]);
    assert.equal(compare("one\nthree\n"), false);
    assert.equal(compare("one\ntwo\nthree\nfour\n"), false);
    assert.equal(compare("one\ntwo\nthree"), false);
    assert.equal(compare("ONE\ntwo\nTHREE\n"), false);
  });

  it("reports a modified line", () => {
    assert.deepEqual(simpleLineDiff("a\nb\nc\n", "a\nB\nc\n"), [
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 },
    ]);
  });

  it("reports an inserted line", async () => {
    assert.deepEqual(await gitHunks("a\nb\nc\n", "a\nb\nX\nc\n"), [
      { oldStart: 3, oldLines: 0, newStart: 3, newLines: 1 },
    ]);
  });

  it("anchors a deleted line to the preceding row", async () => {
    assert.deepEqual(await gitHunks("a\nb\nc\n", "a\nc\n"), [
      { oldStart: 2, oldLines: 1, newStart: 1, newLines: 0 },
    ]);
  });

  it("anchors a top-of-file deletion to row 0 via newStart 0", async () => {
    assert.deepEqual(await gitHunks("a\nb\nc\n", "b\nc\n"), [
      { oldStart: 1, oldLines: 1, newStart: 0, newLines: 0 },
    ]);
  });

  it("preserves zero-length ranges around matching lines across EOL styles", async () => {
    assert.deepEqual(await gitHunks("gone\r\nsame\r\n", "same\nadded\n", { ignoreCrAtEol: true }), [
      { oldStart: 1, oldLines: 1, newStart: 0, newLines: 0 },
      { oldStart: 3, oldLines: 0, newStart: 2, newLines: 1 },
    ]);
  });

  it("returns no hunks for identical text", () => {
    assert.deepEqual(simpleLineDiff("a\nb\nc\n", "a\nb\nc\n"), []);
  });

  it("compares a missing baseline as empty text", () => {
    assert.deepEqual(simpleLineDiff(null, "a\nb\n"), [
      { oldStart: 1, oldLines: 0, newStart: 1, newLines: 2 },
    ]);
    assert.deepEqual(simpleLineDiff(null, ""), []);
  });

  it("treats CRLF-vs-LF as unchanged when ignoreCrAtEol is set", () => {
    assert.deepEqual(simpleLineDiff("a\nb\nc\n", "a\r\nb\r\nc\r\n", { ignoreCrAtEol: true }), []);
  });

  it("reports every line changed for CRLF-vs-LF when not ignoring EOL whitespace", async () => {
    const hunks = await gitHunks("a\nb\nc\n", "a\r\nb\r\nc\r\n");
    assert.ok(hunks.length > 0);
  });
});
