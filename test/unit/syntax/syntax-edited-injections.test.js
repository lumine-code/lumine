const { test } = require("node:test");
const assert = require("node:assert/strict");
const LanguageLayer = require("../../../src/syntax/tree-sitter/language-layer");
const LanguageMode = require("../../../src/syntax/tree-sitter/language-mode");
const scheduler = require("../../../src/syntax/tree-sitter/scheduler");
const openSyntaxDocument = require("../../helpers/syntax-worker-document");

const script = "<script>\nfunction run() {\n    \n</script>\n";
const cases = [
  { languages: ["html", "javascript"], block: script, dedent: "}" },
  {
    languages: ["gfm", "html", "javascript"],
    block: "```html\n" + script + "```\n",
    dedent: "}",
  },
  {
    languages: ["ipython", "python"],
    block: "# %%\nif active:\n    work()\n    \n# %%\nif ready: pass\n",
    dedent: "else",
    combined: true,
  },
];

for (const { languages, block, dedent, combined } of cases) {
  test(`edited ${languages[0]} rows only need a second scan for a combined correction`, async (t) => {
    const text = block.repeat(3);
    const files = languages.map((name) => `language-${name}/grammars/${name}.json`);
    const { host, data } = await openSyntaxDocument({ text, files });
    t.after(() => host.close());
    const index = text.indexOf("    \n", block.length) + 4;
    const row = text.slice(0, index).split("\n").length - 1;
    const scans = [];
    const query = LanguageLayer.prototype._queryStaticInjectionCandidates;
    t.mock.method(LanguageLayer.prototype, "_queryStaticInjectionCandidates", function (...args) {
      const result = query.apply(this, args);
      if (result && this.languageMode.indentationOnly && this.depth === 0)
        scans.push([args[2].row, args[3].row]);
      return result;
    });
    for (const inserted of [dedent, "s"]) {
      scans.length = 0;
      const reply = await host.dispatch("input-indent", {
        ...data,
        target: 2,
        changes: [{ startIndex: index, oldEndIndex: index, text: inserted }],
        ranges: [[row, row]],
        tabLength: 4,
        inline: true,
        options: { isPastedText: false, rowOptions: new Map([[row, { edited: true }]]) },
      });
      assert.deepEqual(reply.value.levels, [[row, inserted === dedent ? 0 : 1]]);
      const expected = [[row - 1, row + 1]];
      if (combined && inserted === dedent) expected.push([0, text.split("\n").length - 1]);
      assert.deepEqual(scans, expected);
      assert.equal(host.sessions.size, 1);
      assert.equal(host.sessions.get(1).buffer.getText(), text);
    }
  });
}

function queuedLayer({ edited = true, budget = 8 } = {}) {
  const events = [];
  const mode = Object.assign(Object.create(LanguageMode.prototype), {
    editedIndentationRows: edited ? [4] : null,
    pendingInitialInjectionUpdates: [],
    initialInjectionUpdateBudgetMs: budget,
    syncTimeoutMicros: 4000,
    async _yieldForInitialInjectionUpdates() {
      events.push("turn");
    },
  });
  const schedule = (name) =>
    mode.scheduleInitialInjectionUpdate(() => {
      events.push(name);
      return name;
    });
  return { mode, events, schedule };
}

test("a single edited-row owner can start in the remaining parser budget", async (t) => {
  const budget = t.mock.method(scheduler, "hasBudget", () => true);
  const { schedule, events } = queuedLayer();
  const task = schedule("script");
  assert.deepEqual(events, []);
  assert.equal(await task, "script");
  assert.deepEqual(events, ["script"]);
  assert.deepEqual(budget.mock.calls[0].arguments, [4000]);
});

test("pending initial injections yield between bounded batches of parser starts", async () => {
  const { schedule, events } = queuedLayer({ edited: false, budget: Infinity });
  const count = scheduler.maxCallbacksPerTurn;
  const jobs = Array.from({ length: 2 * count + 1 }, (_, index) => index);
  assert.deepEqual(await Promise.all(jobs.map(schedule)), jobs);
  assert.deepEqual(events, [
    "turn",
    ...jobs.slice(0, count),
    "turn",
    ...jobs.slice(count, 2 * count),
    "turn",
    jobs.at(-1),
  ]);
});

test("sibling owners, ordinary updates and exhausted budgets retain their task boundary", async (t) => {
  t.mock.method(scheduler, "hasBudget", () => true);
  const siblings = queuedLayer();
  await Promise.all([siblings.schedule("first"), siblings.schedule("second")]);
  assert.equal(siblings.events[0], "turn");
  assert.deepEqual(
    siblings.events.filter((name) => name !== "turn"),
    ["first", "second"],
  );
  for (const options of [{ edited: false }, { budget: 0 }]) {
    const { schedule, events } = queuedLayer(options);
    await schedule("row");
    assert.deepEqual(events, ["turn", "row"]);
  }
  scheduler.hasBudget.mock.mockImplementation(() => false);
  const { schedule, events } = queuedLayer();
  await schedule("row");
  assert.deepEqual(events, ["turn", "row"]);
});

test("a nested child rechecks the budget consumed by its parent", async (t) => {
  let available = true;
  t.mock.method(scheduler, "hasBudget", () => available);
  const { mode, schedule, events } = queuedLayer();
  let child;
  await mode.scheduleInitialInjectionUpdate(() => {
    events.push("parent");
    available = false;
    child = schedule("child");
  });
  assert.equal(await child, "child");
  assert.deepEqual(events, ["parent", "turn", "child"]);
});

test("closing the private mode before a queued child starts releases it", async (t) => {
  t.mock.method(scheduler, "hasBudget", () => true);
  const { mode, schedule, events } = queuedLayer();
  const task = schedule("child");
  mode.destroyed = true;
  assert.equal(await task, false);
  assert.deepEqual(events, []);
  assert.equal(mode.pendingInitialInjectionUpdates.length, 0);
});
