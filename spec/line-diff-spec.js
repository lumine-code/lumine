const { simpleLineDiff } = require("../src/line-diff");
const GitRepositoryDiffProvider = require("../src/git-repository-diff-provider");
const provider = new GitRepositoryDiffProvider();
function gitHunks(a, b, options = {}) {
  return provider.getBufferHunks(__dirname, a, b, "histogram", options);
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
    expect(compare("unique replacement!")).toBe("reuse");
    for (const replacement of ["original", "match", "extra", "  indented", "", "a\nb"]) {
      expect(compare(replacement)).withContext(replacement).not.toBe("reuse");
    }
    expect(simpleLineDiff(baseline, previous.replace("match", "new"), { previous })).not.toBe(
      "reuse",
    );
    const windows = previous.replaceAll("\n", "\r\n");
    expect(
      simpleLineDiff(baseline, windows.replace("unique replacement", "original"), {
        previous: windows,
        ignoreCrAtEol: true,
      }),
    ).not.toBe("reuse");
  });

  it("handles single-line edits in memory and defers ambiguous alignments to Git", () => {
    const options = { ignoreCrAtEol: true };
    const compare = (text) => simpleLineDiff("one\ntwo\nthree\n", text, options);
    expect(compare("one\r\ntwo\r\nthree\r\n")).toEqual([]);
    expect(compare("one\ntwo \nthree\n")).toEqual([
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 },
    ]);
    expect(compare("one\n\nthree\n")).toEqual([
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 },
    ]);
    expect(compare("one\nthree\n")).toBeFalse();
    expect(compare("one\ntwo\nthree\nfour\n")).toBeFalse();
    expect(compare("one\ntwo\nthree")).toBeFalse();
    expect(compare("ONE\ntwo\nTHREE\n")).toBeFalse();
  });

  it("reports a modified line", () => {
    expect(simpleLineDiff("a\nb\nc\n", "a\nB\nc\n")).toEqual([
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 },
    ]);
  });

  it("reports an inserted line", async () => {
    expect(await gitHunks("a\nb\nc\n", "a\nb\nX\nc\n")).toEqual([
      { oldStart: 3, oldLines: 0, newStart: 3, newLines: 1 },
    ]);
  });

  it("anchors a deleted line to the preceding row", async () => {
    expect(await gitHunks("a\nb\nc\n", "a\nc\n")).toEqual([
      { oldStart: 2, oldLines: 1, newStart: 1, newLines: 0 },
    ]);
  });

  it("anchors a top-of-file deletion to row 0 via newStart 0", async () => {
    expect(await gitHunks("a\nb\nc\n", "b\nc\n")).toEqual([
      { oldStart: 1, oldLines: 1, newStart: 0, newLines: 0 },
    ]);
  });

  it("preserves zero-length ranges around matching lines across EOL styles", async () => {
    expect(await gitHunks("gone\r\nsame\r\n", "same\nadded\n", { ignoreCrAtEol: true })).toEqual([
      { oldStart: 1, oldLines: 1, newStart: 0, newLines: 0 },
      { oldStart: 3, oldLines: 0, newStart: 2, newLines: 1 },
    ]);
  });

  it("returns no hunks for identical text", () => {
    expect(simpleLineDiff("a\nb\nc\n", "a\nb\nc\n")).toEqual([]);
  });

  it("compares a missing baseline as empty text", () => {
    expect(simpleLineDiff(null, "a\nb\n")).toEqual([
      { oldStart: 1, oldLines: 0, newStart: 1, newLines: 2 },
    ]);
    expect(simpleLineDiff(null, "")).toEqual([]);
  });

  it("treats CRLF-vs-LF as unchanged when ignoreCrAtEol is set", () => {
    expect(simpleLineDiff("a\nb\nc\n", "a\r\nb\r\nc\r\n", { ignoreCrAtEol: true })).toEqual([]);
  });

  it("reports every line changed for CRLF-vs-LF when not ignoring EOL whitespace", async () => {
    const hunks = await gitHunks("a\nb\nc\n", "a\r\nb\r\nc\r\n");
    expect(hunks.length).toBeGreaterThan(0);
  });
});
