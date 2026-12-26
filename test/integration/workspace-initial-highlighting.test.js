const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { conditionPromise } = require("../../spec/helpers/async-spec-helpers");

describe("Initial editor highlighting", () => {
  it("does not delay background openings for paint preparation", async (t) => {
    const workspace = lumine.workspace;
    const previous = await workspace.open();
    const factory = workspace.textEditorFactory;
    const build = factory.build.bind(factory);
    const prepare = t.mock.fn(
      ((value) => () => {
        return value;
      })(new Promise(() => {})),
    );
    t.mock.method(factory, "build", (params) => {
      const editor = build(params);
      editor.getBuffer().getLanguageMode().prepareInitialHighlighting = prepare;
      return editor;
    });
    const editor = await workspace.open("background-highlight-fixture.js", { activateItem: false });
    assert.ok(!(prepare.mock.callCount() > 0));
    assert.equal(workspace.getActivePaneItem(), previous);
    editor.destroy();
    previous.destroy();
  });

  for (const cancel of [false, true]) {
    it(
      cancel
        ? "disposes an opening cancelled during paint preparation"
        : "keeps the previous item visible until prepared text is available",
      async (t) => {
        const workspace = lumine.workspace;
        const previous = await workspace.open();
        const factory = workspace.textEditorFactory;
        const build = factory.build.bind(factory);
        let candidate, release;
        const prepared = new Promise((resolve) => {
          release = resolve;
        });
        t.mock.method(factory, "build", (params) => {
          candidate = build(params);
          candidate.getBuffer().getLanguageMode().prepareInitialHighlighting = () => prepared;
          return candidate;
        });
        const controller = new AbortController();
        const opening = workspace.open("initial-highlight-fixture.js", {
          signal: controller.signal,
        });
        await conditionPromise(() => candidate);
        assert.equal(workspace.getActivePaneItem(), previous);
        assert.equal(workspace.paneForItem(candidate), undefined);
        if (cancel) controller.abort();
        release();
        const result = await opening;
        if (cancel) {
          assert.equal(result, undefined);
          assert.equal(candidate.isDestroyed(), true);
          assert.equal(workspace.getActivePaneItem(), previous);
        } else {
          assert.equal(result, candidate);
          assert.equal(workspace.getActivePaneItem(), candidate);
          candidate.destroy();
        }
        previous.destroy();
      },
    );
  }
});
