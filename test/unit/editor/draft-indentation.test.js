const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { scanDraft } = require("../../../src/editor/operations/indentation/scan");

function fixture(t) {
  const draft = new TextBuffer("a\nb\nc");
  t.after(() => draft.destroy());
  const source = draft.getTextSnapshot();
  const checkpoint = draft.createCheckpoint();
  draft.setTextInRange(
    [
      [0, 0],
      [0, 1],
    ],
    "long",
  );
  draft.setTextInRange(
    [
      [2, 0],
      [2, 1],
    ],
    "d",
  );
  // The draft's own language mode remains intact throughout the request.
  Object.defineProperty(draft.getLanguageMode(), "scanSuggestedIndentation", {
    configurable: true,
    value: () => assert.fail("Draft indentation must use the source mode"),
  });
  const staged = {
    getBuffer: () => draft,
    getTabLength: () => 2,
    getSoftTabs: () => true,
    captureTextMutationGuard: () => () => true,
    withAutomaticIndentation: (callback) => callback(),
  };
  const controller = new AbortController();
  const request = {
    mode: {},
    source,
    softTabs: true,
    tabLength: 2,
    signal: controller.signal,
    isCurrent: () => !controller.signal.aborted,
    check: () => controller.signal.throwIfAborted(),
  };
  const run = () =>
    scanDraft(staged, [[2, 2]], {}, {}, request, { draft, checkpoint, mutation: {} });
  return { draft, run, controller, mode: request.mode };
}

test("a bounded draft sends sequential offsets and applies one in-memory batch", async (t) => {
  const { draft, run, mode } = fixture(t);
  const apply = t.mock.method(draft, "setTextInIndependentRanges");
  mode.scanPreparedIndentation = () => assert.fail("Unexpected bulk operation");
  mode.prepareInputIndentation = async ({ changes, options }) => {
    assert.deepEqual(
      changes.map(({ startIndex, oldEndIndex }) => [startIndex, oldEndIndex]),
      [
        [0, 1],
        [7, 8],
      ],
    );
    assert.equal(options.isPastedText, false);
    return { kind: "ready", levels: [[2, 1]] };
  };
  await run();
  assert.equal(apply.mock.callCount(), 1);
  assert.equal(draft.getText(), "long\nb\n  d");
});

test("an inline draft scans its private buffer without constructing a change journal", async (t) => {
  const { draft, run, mode } = fixture(t);
  const history = t.mock.method(draft, "getChangesSinceCheckpoint");
  mode.scanDraftIndentation = async function* (buffer, ranges, tabLength, options) {
    assert.equal(buffer, draft);
    assert.deepEqual(ranges, [[2, 2]]);
    assert.equal(tabLength, 2);
    assert.equal(options.isCurrent(), true);
    yield [[2, 1]];
  };
  await run();
  assert.equal(history.mock.callCount(), 0);
  assert.equal(draft.getText(), "long\nb\n  d");
});

test("a cancelled draft discards an obsolete bounded result before validation or application", async (t) => {
  const { draft, run, mode, controller } = fixture(t);
  mode.prepareInputIndentation = async () => {
    controller.abort();
    return null;
  };
  await assert.rejects(run(), { name: "AbortError" });
  assert.equal(draft.getText(), "long\nb\nd");
});
