"use strict";

const assert = require("node:assert/strict");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const letters = "sample_value";

// Each key has its own arrival time. A slow operation must not slow down the
// generator and hide backlog. Validate retained text snapshots after timing.
async function trial(editor, input, intervalMs) {
  const buffer = editor.getBuffer();
  const element = editor.getElement();
  const start = buffer.positionForCharacterIndex(input.insertionIndex);
  const row = start.row + 1;
  const inserted = input.insertionIndex + input.inserted.length;
  const line = input.inserted.slice(input.newline.length);
  const expected = (count) =>
    input.expected.slice(0, inserted) + letters.slice(0, count) + input.expected.slice(inserted);
  editor.setCursorBufferPosition(start);
  editor.scrollToCursorPosition({ mode: "center" });
  buffer.clearUndoStack();
  element.getComponent().updateSync();
  await new Promise(requestAnimationFrame);
  const actions = [];
  const publications = [];
  const tasks = [];
  const visible = Promise.withResolvers();
  let started, timeout;
  const changed = buffer.onDidApplyChanges(() => {
    publications.push({ at: performance.now() - started, source: buffer.getTextSnapshot() });
  });
  // The fixture uses unwrapped, unfolded lines. A layout can cover several
  // publications. Only the last one actually appeared in the rendered line.
  const layouts = element.onDidLayoutVisibleLines(({ firstScreenRow, lastScreenRow }) => {
    const index = publications.length - 1;
    if (index < 0 || row < firstScreenRow || row > lastScreenRow || actions[index]?.layout != null)
      return;
    const component = element.getComponent();
    const screenLine = component.renderedScreenLineForRow(row);
    const node = component.lineComponentsByScreenLineId.get(screenLine?.id)?.element;
    if (!node || node.textContent.replaceAll("\u00a0", " ") !== line + letters.slice(0, index))
      return;
    actions[index].layout = performance.now() - started;
    if (index === letters.length) visible.resolve();
  });
  let complete, settled;
  try {
    started = performance.now();
    for (const text of ["\n", ...letters]) {
      const due = actions.length * intervalMs;
      if (due) await wait(Math.max(0, started + due - performance.now()));
      const action = { text, due, arrival: performance.now() - started };
      actions.push(action);
      const task = editor.dispatchTextInput({ kind: "insert", text }, () => {
        action.invoked = performance.now() - started;
        return text === "\n"
          ? editor.insertNewline()
          : editor.insertText(text, { groupUndo: true });
      });
      const done = Promise.resolve(task).then((value) => {
        action.complete = performance.now() - started;
        assert.notEqual(value, false, "input cancelled");
      });
      done.catch(() => {});
      tasks.push(done);
    }
    const limit = new Promise((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error("Paced input did not reach the rendered line")),
        30000,
      );
    });
    await Promise.race([Promise.all(tasks), limit]);
    complete = performance.now() - started;
    const settlement = editor.whenGrammarSettled().then((ready) => {
      assert.equal(ready, true, "typed syntax did not settle");
      settled = performance.now() - started;
    });
    await Promise.race([Promise.all([visible.promise, settlement]), limit]);
  } finally {
    clearTimeout(timeout);
    layouts.dispose();
    changed.dispose();
  }
  assert.equal(publications.length, actions.length);
  for (const [index, publication] of publications.entries()) {
    actions[index].published = publication.at;
    assert.ok(publication.source.toString() === expected(index), `incorrect publication ${index}`);
  }
  assert.deepEqual(editor.getCursorBufferPosition().serialize(), [
    row,
    line.length + letters.length,
  ]);
  for (const _ of actions) editor.undo();
  assert.ok(editor.getText() === input.source, "Undo did not restore the source");
  assert.deepEqual(editor.getCursorBufferPosition(), start);
  for (const _ of actions) editor.redo();
  assert.ok(
    editor.getText() === expected(letters.length),
    "Redo did not restore the edited source",
  );
  for (const _ of actions) editor.undo();
  assert.equal(await editor.whenGrammarSettled(), true, "restored syntax did not settle");
  assert.ok(editor.getText() === input.source);
  return { actions, complete, settled };
}

function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = (fraction) => sorted[Math.ceil(sorted.length * fraction) - 1];
  return {
    count: values.length,
    median: percentile(0.5),
    p95: percentile(0.95),
    p99: values.length >= 100 ? percentile(0.99) : undefined,
    max: sorted.at(-1),
  };
}

module.exports = async function pacedInput(editor, input, { samples, warmups, intervalMs }) {
  assert.ok(Number.isInteger(samples) && samples > 0);
  assert.ok(Number.isInteger(warmups) && warmups >= 0);
  assert.ok(Number.isFinite(intervalMs) && intervalMs >= 0);
  editor.setSoftWrapped(false);
  editor.getElement().setUpdatedSynchronously(false);
  const results = [];
  for (let i = -warmups; i < samples; i++) {
    const sample = await trial(editor, input, intervalMs);
    if (i >= 0) results.push(sample);
  }
  const actions = results.flatMap((sample) => sample.actions);
  const visible = actions.filter((action) => action.layout != null);
  // Every edit appends to the same line. When the renderer combines edits,
  // its next verified line contains all preceding prefixes in that trial.
  const visibleText = [];
  for (const sample of results) {
    let layout;
    for (const action of sample.actions.toReversed()) {
      layout = action.layout ?? layout;
      assert.ok(layout >= action.published, "No rendered line included a published edit");
      visibleText.push(layout - action.arrival);
    }
  }
  return {
    intervalMs,
    schedulingDelay: distribution(actions.map((a) => a.arrival - a.due)),
    queue: distribution(actions.map((a) => a.invoked - a.arrival)),
    publication: distribution(actions.map((a) => a.published - a.arrival)),
    visibleText: distribution(visibleText),
    visibleLayout: distribution(visible.map((a) => a.layout - a.arrival)),
    withoutSeparateLayout: actions.length - visible.length,
    results,
  };
};
