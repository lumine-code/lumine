"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { parseArgs } = require("node:util");
const { coreSource } = require("./helpers/core-source");

const { values } = parseArgs({
  options: {
    source: { type: "string", default: path.join(__dirname, "..") },
    output: { type: "string" },
    samples: { type: "string", default: "9" },
    warmups: { type: "string", default: "3" },
  },
});
const TextBuffer = require(coreSource(path.resolve(values.source), "buffer/text-buffer"));
const samples = Number(values.samples);
const warmups = Number(values.warmups);
assert.ok(Number.isSafeInteger(samples) && samples > 0);
assert.ok(Number.isSafeInteger(warmups) && warmups >= 0);

function document(pairs, version) {
  const lines = [];
  for (let i = 0; i < pairs; i++) {
    lines.push(
      `// context ${i}\nconst item_${i} = previous_${i};\nconst result_${i} = next_${i}_${version};`,
    );
  }
  return TextBuffer.createTextSnapshot(lines.join("\n"));
}

// A renderer-owned scratch buffer is populated after construction. A saved
// document must keep a patch relative to an existing nonempty revision.
function measure(pairs, saved) {
  const original = document(pairs, 0);
  const versions = [1, 2, 3].map((version) => document(pairs, version));
  const buffer = new TextBuffer({ text: saved ? original : "" });
  try {
    if (!saved) buffer.setTextViaDiff(original);
    buffer.clearUndoStack();
    const row = 3 * Math.floor(pairs / 2);
    const display = buffer.addDisplayLayer({ tabLength: 2 });
    // A replacement ending in LF touches column zero of the next row.
    const anchor = [
      [row, 1],
      [row, 5],
    ];
    const marker = buffer.markRange(anchor, { invalidate: "touch" });
    let applied;
    buffer.onDidApplyChanges((batch) => {
      applied = batch;
    });
    function check(expected) {
      assert.ok(buffer.getTextSnapshot().equals(expected));
      assert.ok(marker.isValid());
      assert.deepEqual(marker.getRange().serialize(), anchor);
      assert.equal(display.getScreenLines(row, row + 1)[0].lineText, "// context " + row / 3);
    }
    check(original);
    const times = [];
    let previous;
    for (let i = 0; i < warmups + samples; i++) {
      previous = buffer.getTextSnapshot();
      const next = versions[i % versions.length];
      const revision = buffer.getTextRevision();
      const start = performance.now();
      buffer.setTextViaDiff(next);
      const duration = performance.now() - start;
      if (i >= warmups) times.push(duration);
      assert.equal(applied.beforeRevision, revision);
      assert.equal(applied.changes.length, pairs);
      assert.equal(applied.afterRevision, revision + pairs);
      check(next);
    }
    const last = buffer.getTextSnapshot();
    assert.ok(buffer.undo());
    check(previous);
    assert.ok(buffer.redo());
    check(last);
    const sorted = times.toSorted((a, b) => a - b);
    const median = (sorted[(samples - 1) >> 1] + sorted[samples >> 1]) / 2;
    return { pairs, base: saved ? "saved" : "empty", median, times };
  } finally {
    buffer.destroy();
  }
}

const results = [120, 2400].flatMap((pairs) => [measure(pairs, true), measure(pairs, false)]);
const report = { node: process.version, samples, warmups, results };
if (values.output) fs.writeFileSync(values.output, JSON.stringify(report, null, 2) + "\n");
console.table(results.map(({ pairs, base, median }) => ({ pairs, base, median })));
