const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { PieceTree } = require("../../src/text-model");

describe("Dialog query input budgets", () => {
  let view, host;

  afterEach(async () => {
    if (host) await host.destroy();
    else if (view) await view.destroy();
    view = host = null;
  });
  function giantSource() {
    let source = new PieceTree("x".repeat(32768));
    for (let index = 0; index < 15; index++)
      source = source.replace(source.length, source.length, source);
    return source;
  }
  it("preserves oversized snapshots, suspends callbacks and actions, and recovers after shrinking", async (t) => {
    view = lumine.workspace.buildInputDialog({ maxQueryLength: 8 });
    const changed = t.mock.fn(),
      confirmed = t.mock.fn();
    view.onDidChangeQuery(changed);
    view.onDidConfirm(confirmed);
    const source = giantSource();
    await view.setQuery(source);
    const editor = view.getQueryEditor();
    assert.equal(editor.getBuffer().getTextSnapshot().equals(source), true);
    const read = t.mock.method(editor, "getText", () => {
      throw new Error("must not read giant query");
    });
    assert.deepEqual(view.getQueryStatus(), {
      available: false,
      length: source.length,
      maxLength: 8,
    });
    assert.equal(view.canConfirm(), false);
    assert.equal(view.hasAvailableActions(), false);
    assert.deepEqual(view.getAvailableActions(), []);
    view.getElement();
    assert.ok(view.getElement().textContent.includes("Shorten it to resume"));
    view.confirm();
    assert.equal(confirmed.mock.callCount(), 0);
    assert.equal(changed.mock.callCount(), 0);
    assert.throws(
      () => view.getQuery(),
      (error) => error instanceof Error && /Query exceeds/.test(error.message),
    );
    assert.equal(read.mock.callCount(), 0);
    read.mock.restore();
    await view.setQuery("small");
    assert.equal(view.getQuery(), "small");
    view.confirm();
    assert.notEqual(confirmed.mock.callCount(), 0);
    assert.equal(changed.mock.callCount(), 1);
    assert.ok(!view.getElement().textContent.includes("Shorten it to resume"));
  });

  it("aborts and suppresses late source results, then reloads once with the recovered complete query", async (t) => {
    let resolve, signal;
    const load = t.mock.fn((context) => {
      signal = context.signal;
      if (context.query === "good") return { status: { message: "fresh" } };
      return new Promise((finish) => {
        resolve = finish;
      });
    });
    host = lumine.workspace.addInputDialog({
      query: "old",
      maxQueryLength: 8,
      source: { mode: "query", debounceMs: 0, load },
    });
    view = host.getModel();
    host.show({ query: "old" });
    await Promise.resolve();
    await view.setQuery("oversized query");
    assert.equal(signal.aborted, true);
    resolve({ status: { message: "stale" } });
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(!view.getElement().textContent.includes("stale"));
    await view.setQuery("good");
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(load.mock.callCount(), 2);
    assert.equal(load.mock.calls.at(-1).arguments[0].query, "good");
  });

  it("retains an oversized draft through hiding and explicit restoration without flattening it", async (t) => {
    host = lumine.workspace.addInputDialog({ maxQueryLength: 8 });
    view = host.getModel();
    await host.show({ query: "small" });
    const source = giantSource();
    await view.setQuery(source);
    const read = t.mock.method(view.getQueryEditor(), "getText", () => {
      throw new Error("must not flatten draft");
    });
    host.hide();
    assert.equal(host.lastDraft.query.equals(source), true);
    read.mock.restore();
    await host.show({ query: "new" });
    host.restoreQuery();
    assert.equal(view.getQueryEditor().getBuffer().getTextSnapshot().equals(source), true);
    assert.equal(view.getQueryStatus().available, false);
  });

  it("keeps oversized SelectList queries out of custom parsers and matchers during updates", async (t) => {
    const parse = t.mock.fn((value) => value);
    view = lumine.workspace.buildSelectList({
      maxQueryLength: 8,
      items: ["one", "two"],
      search: { parseQuery: parse },
      renderItem: (item) => {
        const li = document.createElement("li");
        li.textContent = item;
        return li;
      },
    });
    view.getElement();
    parse.mock.resetCalls();
    await view.setQuery(giantSource());
    assert.equal(parse.mock.callCount(), 0);
    assert.ok(view.getElement().textContent.includes("Shorten it to resume"));
    await view.update({ items: ["changed"], source: null });
    assert.ok(view.getElement().querySelectorAll("li").length === 0);
    assert.equal(view.canConfirm(), false);
    await view.setQuery("change");
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        parse.mock.calls,
        ["change"],
      ),
    );
    assert.ok(view.getElement().textContent.includes("changed"));
  });

  it("supports configured smaller query limits and validates finite upper bounds", async () => {
    assert.throws(() => lumine.workspace.buildInputDialog({ maxQueryLength: Infinity }));
    view = lumine.workspace.buildInputDialog({ query: "complete", maxQueryLength: 8 });
    await view.update({ maxQueryLength: 4 });
    assert.equal(view.getQueryStatus().available, false);
    await view.update({ maxQueryLength: 8 });
    assert.equal(view.getQuery(), "complete");
    assert.equal(view.canConfirm(), true);
  });
});
