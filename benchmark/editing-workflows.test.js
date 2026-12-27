"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");
const { createHash } = require("node:crypto");

const hash = (text) => createHash("sha256").update(text).digest("hex");
// Run with LUMINE_SYNTAX_EXECUTION=worker in an isolated renderer profile.
// The optional JSON config accepts counts, cases, samples, warmups and crlf.
// The fixtures and the clipboard are private to the benchmark.
const config = JSON.parse(process.env.LUMINE_EDITING_WORKFLOWS_CONFIG ?? "{}");
const frame = () => new Promise(requestAnimationFrame);
const names = [
  "indent",
  "outdent",
  "tab",
  "comment",
  "join",
  "move",
  "duplicate",
  "paste",
  "replace",
  "apply-diff",
  "rename",
  "duplicate-cursors",
];

function fixture(count, name, lineEnding) {
  const start = 80;
  const lines = Array.from({ length: 720 + count * 2 }, (_, row) => {
    const method = row >= start && row < start + count ? "parse" : "read";
    return `    const item_${row} = ${method}(data[${row}]);`;
  });
  const expected = [...lines];
  const last = start + count - 1;
  let selections = [
    [
      [start, 1],
      [last, lines[last].length],
    ],
  ];
  let run;
  switch (name) {
    case "tab":
    case "indent":
    case "outdent":
      for (let i = start; i <= last; i++)
        expected[i] = name === "outdent" ? lines[i].slice(2) : "  " + lines[i];
      run = (editor) =>
        name === "tab"
          ? editor.indent()
          : name === "indent"
            ? editor.indentSelectedRows()
            : editor.outdentSelectedRows();
      break;
    case "comment":
      for (let i = start; i <= last; i++) expected[i] = lines[i].replace("const ", "// const ");
      run = (editor) => editor.toggleLineCommentsInSelection();
      break;
    case "join":
      expected.splice(
        start,
        count,
        lines
          .slice(start, last + 1)
          .map((text, i) => (i ? text.trimStart() : text))
          .join(" "),
      );
      run = (editor) => editor.joinLines();
      break;
    case "move":
      expected.splice(start, 0, expected.splice(last + 1, 1)[0]);
      run = (editor) => editor.moveLineDown();
      break;
    case "duplicate":
      expected.splice(start, 0, ...lines.slice(start, last + 1));
      run = (editor) => editor.duplicateLines();
      break;
    case "paste": {
      const pasted = Array.from({ length: count }, (_, i) => `    log(${i});`);
      const clipboard = {
        readWithMetadata: () => ({ text: pasted.join(lineEnding) + lineEnding }),
      };
      expected.splice(start, 0, ...pasted);
      selections = [
        [
          [start, 0],
          [start, 0],
        ],
      ];
      run = (editor) => editor.pasteText({ clipboard, autoIndent: false });
      break;
    }
    case "replace":
      for (let i = start; i <= last; i++) expected[i] = lines[i].replace("parse(", "transform(");
      run = (editor) => editor.getBuffer().replaceAllMatches(/parse\(/g, "transform(");
      break;
    case "apply-diff": {
      for (let i = start; i <= last; i++) expected[i] = lines[i].replace("parse(", "build(");
      const target = expected.join(lineEnding);
      run = (editor) => editor.getBuffer().setTextViaDiff(target);
      break;
    }
    case "rename":
    case "duplicate-cursors":
      selections = Array.from({ length: count }, (_, index) => {
        const row = start + index * 2;
        return [
          [row, 10],
          [row, name === "rename" ? 14 : 10],
        ];
      });
      for (const [[row]] of selections.toReversed()) {
        if (name === "rename") expected[row] = lines[row].replace("item_", "entry_");
        else expected.splice(row, 0, lines[row]);
      }
      run = (editor) =>
        name === "rename"
          ? editor.insertText("entry", { autoDecreaseIndent: false })
          : editor.duplicateLines();
      break;
    default:
      throw new Error("Unknown editing case " + name);
  }
  return { source: lines.join(lineEnding), expected: expected.join(lineEnding), selections, run };
}

async function measure(editor, sample, label) {
  const el = editor.getElement();
  const component = el.getComponent();
  const buffer = editor.getBuffer();
  editor.setSelectedBufferRanges(sample.selections, { autoscroll: false });
  editor.scrollToCursorPosition({ mode: "center" });
  component.updateSync();
  buffer.clearUndoStack();
  await frame();
  const before = editor.getSelectedBufferRanges();
  const changes = [];
  const observer = buffer.onDidApplyChanges((batch) => changes.push(batch.changes.length));
  let dispatch, complete, layout, ready;
  try {
    const start = performance.now();
    const result = sample.run(editor);
    dispatch = performance.now() - start;
    await result;
    complete = performance.now() - start;
    component.updateSync();
    layout = performance.now() - start;
    const settled = await editor.whenGrammarSettled();
    ready = performance.now() - start;
    assert.equal(settled, true, label + " syntax");
  } finally {
    observer.dispose();
  }
  assert.ok(editor.getText() === sample.expected, label + " result");
  assert.equal(changes.length, 1, label + " publications");
  const after = editor.getSelectedBufferRanges();
  assert.equal(after.length, sample.selections.length, label + " selection count");
  const visible = el.querySelectorAll(".line[data-screen-row]");
  assert.ok(visible.length, label + " visible rows");
  for (const node of visible) {
    const row = Number(node.dataset.screenRow);
    const actual = node.textContent.replaceAll("\u00a0", " ");
    if (row < editor.getFirstVisibleScreenRow() || row > editor.getLastVisibleScreenRow()) continue;
    // A long joined line can occupy several screen rows. The independent
    // source check above covers the complete text across those boundaries.
    assert.equal(actual, editor.lineTextForScreenRow(row), label + " screen row " + row);
  }
  const updated = performance.now();
  editor.undo();
  component.updateSync();
  const undo = performance.now() - updated;
  assert.ok(editor.getText() === sample.source, label + " undo");
  assert.deepEqual(editor.getSelectedBufferRanges(), before, label + " undo selection");
  assert.equal(await editor.whenGrammarSettled(), true, label + " undo syntax");
  const restored = performance.now();
  editor.redo();
  component.updateSync();
  const redo = performance.now() - restored;
  assert.ok(editor.getText() === sample.expected, label + " redo");
  assert.deepEqual(editor.getSelectedBufferRanges(), after, label + " redo selection");
  assert.equal(await editor.whenGrammarSettled(), true, label + " redo syntax");
  editor.undo();
  assert.equal(await editor.whenGrammarSettled(), true, label + " restored syntax");
  assert.ok(editor.getText() === sample.source, label + " restored");
  return {
    dispatch,
    complete,
    layout,
    ready,
    undo,
    redo,
    splices: changes[0],
    selections: after.map((r) => r.serialize()),
  };
}

test(
  "edit blocks and disjoint selections, then undo and redo every command",
  { timeout: 600000 },
  async () => {
    const samples = config.samples ?? 5;
    const warmups = config.warmups ?? 1;
    const grammar = config.grammar ?? "source.js";
    const lineEnding = config.crlf ? "\r\n" : "\n";
    assert.ok(Number.isInteger(samples) && samples > 0);
    assert.ok(Number.isInteger(warmups) && warmups >= 0);
    assert.equal(lumine.grammars.syntaxExecution, "worker");
    for (const pack of ["language-javascript", "tabs", "whitespace"])
      await lumine.packages.activatePackage(pack);
    const workspace = lumine.workspace.getElement();
    workspace.style.cssText = "width:1080px;height:720px";
    globalThis.attachToDOM(workspace);
    const report = {
      runtime: process.versions,
      samples,
      warmups,
      grammar,
      crlf: Boolean(config.crlf),
      results: [],
    };
    for (const count of config.counts ?? [12, 128]) {
      assert.ok(Number.isInteger(count) && count >= 2 && count <= 2000);
      for (const name of config.cases ?? names) {
        const editor = await lumine.workspace.open();
        try {
          const input = fixture(count, name, lineEnding);
          editor.getElement().setUpdatedSynchronously(false);
          editor.update({
            autoIndent: false,
            softTabs: true,
            tabLength: 2,
            undoGroupingInterval: 0,
            softWrapped: false,
          });
          editor.setText(input.source);
          if (grammar)
            assert.equal(lumine.grammars.assignLanguageMode(editor.getBuffer(), grammar), true);
          assert.equal(await editor.whenGrammarSettled(), true, name + " initial syntax");
          if (grammar) assert.equal(editor.getBuffer().getLanguageMode().asynchronousSyntax, true);
          const result = {
            count,
            name,
            source: hash(input.source),
            output: hash(input.expected),
            timings: [],
          };
          for (let i = -warmups; i < samples; i++) {
            const { selections, ...timing } = await measure(editor, input, `${name}/${count}/${i}`);
            const selectionHash = hash(JSON.stringify(selections));
            result.selectionHash ??= selectionHash;
            assert.equal(selectionHash, result.selectionHash);
            if (i >= 0) result.timings.push(timing);
          }
          report.results.push(result);
        } finally {
          editor.destroy();
        }
      }
    }
    if (process.env.LUMINE_EDITING_WORKFLOWS_OUTPUT)
      fs.writeFileSync(process.env.LUMINE_EDITING_WORKFLOWS_OUTPUT, JSON.stringify(report));
    else console.log("LUMINE_EDITING_WORKFLOWS=" + JSON.stringify(report));
  },
);
