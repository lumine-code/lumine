const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Matcher } = require("@lumine-code/fuzzy-search");

describe("SelectList scoring profiles", () => {
  for (const worker of [false, true]) {
    it(
      "uses the same label, profile and highlights as the installed matcher, worker=" + worker,
      async (t) => {
        const labels = [
          "Open Repository: File",
          "Application: Open File",
          "Editor: Fold All",
          "Editor: Refresh",
        ];
        const values = labels.map(
          (v, i) => v + (i === 3 ? " Open File" : " Additional information"),
        );
        const search = {
          worker,
          scoringProfile: "command",
          getFilterText: (i) => values[i],
          getPrimaryText: (i) => labels[i],
        };
        const items = Object.freeze([0, 1, 2, 3]);
        const list = lumine.workspace.buildSelectList({ items, search });
        t.after(() => list.destroy());
        const check = async (query, profile, primaryTexts) => {
          const matcher = new Matcher([...items], values, { primaryTexts });
          const expected = matcher.match(query, {
            algorithm: "fuzzaldrin",
            scoringProfile: profile,
            recordMatchIndexes: true,
          });
          await list.setQuery(query);
          assert.deepEqual(
            list.getFilteredItems(),
            expected.map((x) => x.id),
          );
          for (const x of expected) assert.deepEqual(list.getMatchIndices(x.id), x.matchIndexes);
        };
        await check("open file", "command", labels);
        await check("fold all editor", "command", labels);
        await list.update({ search: { ...search, scoringProfile: "default" } });
        await check("fold all editor", "default", labels);
        await check("open file", "default", labels);
        labels[1] = "Application";
        await list.setItems([...items]);
        await check("open file", "default", labels);
      },
    );
  }

  it("uses path scoring with a shared upload, a modifier and a dense result", async (t) => {
    const values = Object.freeze(
      Array.from(
        { length: 16384 },
        (_, i) =>
          "src/" + i + "/doc-12-1" + (i === 33 ? " 2020-03 Descriptive title.pdf" : "0.pdf"),
      ),
    );
    const search = {
      sharedCandidateProjection: (text) => text,
      algorithm: "command-t",
      scoringProfile: "path",
      scoreModifier: (score) => score,
    };
    const list = lumine.workspace.buildSelectList({ items: values, search });
    t.after(() => list.destroy());
    const matcher = lumine.tools.fuzzyMatcher.setCandidates(values);
    await list.setQuery("doc-12-1");
    assert.deepEqual(
      list.getFilteredItems(),
      matcher.matchIds("doc-12-1", search).map((i) => values[i]),
    );
    assert.deepEqual(
      list.getMatchIndices(values[100]),
      matcher.getMatchIndexes(100, "doc-12-1", search),
    );
  });
});
