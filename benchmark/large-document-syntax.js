// The host generates a deterministic file. The normal renderer opens it through
// the same workspace path and grammar policy as any other JavaScript document.
const fs = require("node:fs");
const { pipeline } = require("node:stream/promises");

const BLOCK_ROWS = 16;
const GRAMMAR = "source.js";
const NONE = "text.plain.null-grammar";
const EXPRESSION = "value / 2;";
const COMMENT_EXPRESSION = "value // 2;";
const MEMORY_TIMEOUT_MS = 5000;
const OPERATION_TIMEOUT_MS = 60000;

const sectionName = (index) => `section${String(index).padStart(6, "0")}`;

async function writeSyntaxFixture(file, rows) {
  const phrase = " A cached snapshot preserves the state until the next sample.";
  const padding = `//${phrase.repeat(17)}\n`.repeat(8);
  function* blocks() {
    for (let index = 0; index < Math.ceil(rows / BLOCK_ROWS); index++) {
      const increment = index % 256 === 0 ? "/[a-z]+/i.test(value)" : "1";
      yield (
        `function ${sectionName(index)}(value) {\n` +
        "  if (value) {\n" +
        `    ${EXPRESSION}\n` +
        `    value += ${increment};\n` +
        "  }\n" +
        "  return value;\n" +
        "}\n" +
        padding +
        "\n"
      );
    }
  }
  await pipeline(blocks(), fs.createWriteStream(file, { flags: "wx" }));
}

function mountedLine(editor, row) {
  const screenRow = editor.screenPositionForBufferPosition([row, 0]).row;
  const [first, last] = editor.getVisibleRowRange();
  if (screenRow < first || screenRow > last) return;
  return editor
    .getElement()
    .querySelector(`.line[data-screen-row="${screenRow}"]:not([data-off-screen])`);
}

async function runBenchmark(config) {
  // Load renderer-only dependencies here so the launcher can generate the
  // fixture in ordinary Node without loading the editor.
  const {
    frame,
    settle,
    monitorFrames,
    summarize,
    snapshotDigest,
    invariant,
  } = require("./large-document-benchmark");
  const WorkerMode = require("../src/syntax/tree-sitter/worker-language-mode");
  const report = {
    version: 1,
    status: "running",
    phase: "setup",
    recordedAt: new Date().toISOString(),
    runtime: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      devicePixelRatio: window.devicePixelRatio,
      visibilityState: document.visibilityState,
      specMode: lumine.window.isSpecMode(),
    },
    settings: {
      grammarLoadLimitMiB: lumine.config.get("core.grammarLoadLimit"),
      samplesPerLocation: config.inputCount,
    },
    input: {},
    open: {},
    locations: [],
    asyncErrorCount: 0,
  };
  let editor, buffer, pane, component, workerMode;
  const countError = () => report.asyncErrorCount++;
  window.addEventListener("error", countError);
  window.addEventListener("unhandledrejection", countError);

  function checkWorker() {
    const availability = editor.getSyntaxAvailability();
    invariant(
      availability.available && buffer.getLanguageMode() === workerMode,
      "BENCHMARK_WORKER_UNAVAILABLE",
    );
  }

  // Independent observations share the operation start. A frame presenting
  // text can precede both syntax settlement and an exact token in that frame.
  async function observeText(target, started, row, expected, selector, signal) {
    const revision = buffer.getTextRevision();
    const observeFrame = async () => {
      while (true) {
        const now = await frame();
        invariant(!signal.aborted, "BENCHMARK_TEXT_PRESENTATION_TIMEOUT");
        const line = mountedLine(editor, row);
        if (line?.textContent.trim() !== expected) continue;
        target.textFrameMs ??= now - started;
        if (!workerMode) break;
        checkWorker();
        if (line.querySelector(selector)) {
          target.syntaxFrameMs = now - started;
          break;
        }
      }
    };
    const observeWorker = async () => {
      if (!workerMode) return;
      const settled = await editor.whenGrammarSettled({ signal });
      checkWorker();
      invariant(settled && buffer.getTextRevision() === revision, "BENCHMARK_SYNTAX_NOT_SETTLED");
      target.syntaxSettledMs = performance.now() - started;
    };
    await Promise.all([observeFrame(), observeWorker()]);
    target.usableMs = target.syntaxFrameMs ?? target.textFrameMs;
  }

  async function measure(target, operation, run) {
    report.phase = operation;
    target.operation = operation;
    const stop = monitorFrames();
    const controller = new AbortController();
    const deadline = Promise.withResolvers();
    const timeout = setTimeout(() => {
      deadline.reject(
        Object.assign(new Error("BENCHMARK_OPERATION_TIMEOUT"), {
          code: "BENCHMARK_OPERATION_TIMEOUT",
        }),
      );
      controller.abort();
    }, OPERATION_TIMEOUT_MS);
    try {
      await Promise.race([run(performance.now(), controller.signal), deadline.promise]);
    } finally {
      clearTimeout(timeout);
      controller.abort();
      target.frames = stop();
    }
  }

  function command(name) {
    const result = lumine.commands.dispatch(editor.getElement(), name);
    invariant(result, "BENCHMARK_COMMAND_NOT_DISPATCHED");
    return result;
  }

  async function measureFolds(target, row) {
    const ends = workerMode ? [row + 6, row + 4] : [row + 5, row + 3];
    for (const [operation, cursor, ranges, visible] of [
      ["fold-inner", row + 1, [1], [1]],
      ["fold-outer", row, [0, 1], [0]],
      ["unfold-outer", row, [1], [1]],
      ["unfold-inner", row + 1, [], []],
    ]) {
      editor.setCursorBufferPosition([cursor, 0], { autoscroll: false });
      const sample = {};
      target.folds.push(sample);
      await measure(sample, operation, async (started, signal) => {
        const folding = operation.startsWith("fold");
        const work = command(folding ? "editor:fold-current-row" : "editor:unfold-current-row");
        sample.commandMs = performance.now() - started;
        await work;
        sample.appliedMs = performance.now() - started;
        sample.ranges = editor.displayLayer
          .foldRangesSnapshot()
          .map(({ start, end }) => [start.row - row, end.row - row])
          .sort((a, b) => a[0] - b[0]);
        invariant(
          sample.ranges.length === ranges.length &&
            sample.ranges.every(
              ([start, end], index) => start === ranges[index] && end === ends[start] - row,
            ),
          "BENCHMARK_FOLD_RANGE_MISMATCH",
        );
        while (true) {
          const now = await frame();
          invariant(!signal.aborted, "BENCHMARK_FOLD_PRESENTATION_TIMEOUT");
          const outer = mountedLine(editor, row);
          const inner = mountedLine(editor, row + 1);
          if (
            outer?.textContent.includes(sectionName(row / BLOCK_ROWS)) &&
            Boolean(outer.querySelector(".fold-marker")) === visible.includes(0) &&
            (!visible.includes(0)
              ? inner?.textContent.includes("if (value)") &&
                Boolean(inner.querySelector(".fold-marker")) === visible.includes(1)
              : !inner?.textContent.includes("if (value)"))
          ) {
            sample.usableMs = now - started;
            break;
          }
        }
      });
    }
  }

  async function measureEdits(target, row, original) {
    const editRow = row + 2;
    const column = buffer.lineForRow(editRow).indexOf("/") + 1;
    const input = component.refs.cursorsAndInput.refs.hiddenInput;
    for (let index = 0; index < config.inputCount; index++) {
      const inserting = index % 2 === 0;
      editor.setCursorBufferPosition([editRow, column + Number(!inserting)]);
      await frame();
      const sample = { textFrameMs: null, syntaxFrameMs: null, syntaxSettledMs: null };
      target.edits.push(sample);
      await measure(
        sample,
        inserting ? "insert-slash" : "backspace-slash",
        async (start, signal) => {
          const revisionBefore = buffer.getTextRevision();
          const applied = Promise.withResolvers();
          const onAbort = () => applied.resolve(false);
          const change = buffer.onDidApplyChanges(() => {
            sample.appliedMs = performance.now() - start;
            applied.resolve(true);
          });
          signal.addEventListener("abort", onAbort, { once: true });
          let work;
          try {
            if (inserting) {
              const event = new InputEvent("textInput", {
                data: "/",
                bubbles: true,
                cancelable: true,
              });
              input.dispatchEvent(event);
              invariant(event.defaultPrevented, "BENCHMARK_INPUT_NOT_HANDLED");
            } else {
              work = command("core:backspace");
            }
            sample.dispatchMs = performance.now() - start;
            const presented = applied.promise.then(async (didApply) => {
              invariant(
                didApply && buffer.getTextRevision() > revisionBefore,
                "BENCHMARK_EDIT_NOT_APPLIED",
              );
              await observeText(
                sample,
                start,
                editRow,
                inserting ? COMMENT_EXPRESSION : EXPRESSION,
                inserting ? ".syntax--comment.syntax--line" : ".syntax--constant.syntax--numeric",
                signal,
              );
            });
            await Promise.all([presented, work]);
          } finally {
            signal.removeEventListener("abort", onAbort);
            change.dispose();
          }
        },
      );
    }
    if (config.inputCount % 2) {
      await command("core:undo");
      if (workerMode) {
        invariant(
          await editor.whenGrammarSettled({ signal: AbortSignal.timeout(OPERATION_TIMEOUT_MS) }),
          "BENCHMARK_UNDO_SYNTAX_NOT_SETTLED",
        );
      }
      await settle();
    }
    invariant(buffer.getTextSnapshot().equals(original), "BENCHMARK_EDIT_CHANGED_FIXTURE");
  }

  let blocks;
  try {
    invariant(!config.requireProduction || !report.runtime.specMode, "BENCHMARK_SPEC_RENDERER");
    invariant(lumine.grammars.syntaxExecution === "worker", "BENCHMARK_SYNTAX_WORKER_REQUIRED");
    await lumine.packages.activatePackage("language-javascript");
    for (const name of config.packages) await lumine.packages.activatePackage(name);
    invariant(lumine.grammars.grammarForScopeName(GRAMMAR), "BENCHMARK_JAVASCRIPT_GRAMMAR_MISSING");
    report.packages = lumine.packages
      .getActivePackages()
      .map(({ name, metadata }) => ({ name, version: metadata.version }))
      .sort((a, b) => a.name.localeCompare(b.name));
    report.memoryBeforeOpen = process.memoryUsage();
    await frame();
    await measure(report.open, "open", async (start, signal) => {
      editor = await lumine.workspace.open(config.inputFile);
      report.open.workspaceOpenMs = performance.now() - start;
      invariant(editor?.getBuffer, "BENCHMARK_TEXT_EDITOR_NOT_OPENED");
      buffer = editor.getBuffer();
      pane = lumine.workspace.paneForItem(editor);
      const denySave = async () => invariant(false, "BENCHMARK_INPUT_SAVE_DISABLED");
      buffer.save = buffer.saveAs = buffer.saveTo = denySave;
      const element = editor.getElement();
      element.setUpdatedSynchronously(false);
      editor.update({ undoGroupingInterval: 0 });
      element.focus();
      component = element.getComponent();
      invariant(component.updatedSynchronously === false, "SYNCHRONOUS_TEST_RENDERING_ENABLED");
      const mode = buffer.getLanguageMode();
      workerMode = mode instanceof WorkerMode ? mode : null;
      const grammar = editor.getGrammar().scopeName;
      const availability = editor.getSyntaxAvailability();
      report.settings.grammar = grammar;
      report.settings.worker = Boolean(workerMode);
      report.settings.syntaxAvailability = {
        available: availability.available,
        reason: availability.reason ?? null,
      };
      report.settings.encoding = buffer.getEncoding();
      report.input.units = buffer.getLength();
      report.input.lines = buffer.getLineCount();
      blocks = (buffer.getLineCount() - 1) / BLOCK_ROWS;
      invariant(
        Number.isInteger(blocks) &&
          blocks >= 3 &&
          buffer.lineForRow(2) === `    ${EXPRESSION}` &&
          buffer.lineForRow(buffer.getLastRow()) === "",
        "BENCHMARK_INVALID_SYNTAX_FIXTURE",
      );
      invariant(
        (workerMode && grammar === GRAMMAR && availability.available) ||
          (config.syntax === "auto" &&
            !availability.available &&
            (grammar === NONE || (grammar === GRAMMAR && availability.reason === "size"))),
        "BENCHMARK_UNEXPECTED_GRAMMAR",
      );
      report.open.textFrameMs = report.open.syntaxFrameMs = report.open.syntaxSettledMs = null;
      await observeText(
        report.open,
        start,
        2,
        EXPRESSION,
        ".syntax--constant.syntax--numeric",
        signal,
      );
    });
    report.memoryAfterOpen = process.memoryUsage();
    Object.assign(report.settings, {
      largeDocumentView: editor.usesLargeDocumentView(),
      softWrapped: editor.isSoftWrapped(),
      fontFamily: getComputedStyle(editor.getElement()).fontFamily,
      fontSize: getComputedStyle(editor.getElement()).fontSize,
      viewport: {
        width: component.getScrollContainerClientWidth(),
        height: component.getScrollContainerClientHeight(),
      },
    });
    const original = buffer.getTextSnapshot();
    for (const [name, index] of [
      ["start", 0],
      ["middle", Math.floor(blocks / 2)],
      ["end", blocks - 1],
    ]) {
      const row = index * BLOCK_ROWS;
      report.phase = `navigate-${name}`;
      invariant(
        buffer.lineForRow(row) === `function ${sectionName(index)}(value) {` &&
          buffer.lineForRow(row + 2) === `    ${EXPRESSION}`,
        "BENCHMARK_INVALID_SYNTAX_FIXTURE",
      );
      editor.setCursorBufferPosition([row + 1, 0], { mode: "center" });
      await settle();
      const target = { name, row, folds: [], edits: [] };
      report.locations.push(target);
      if (report.settings.syntaxAvailability.reason === "size") {
        target.foldsSkipped = "syntax-size-limit";
      } else {
        await measureFolds(target, row);
      }
      await measureEdits(target, row, original);
      target.editTextFrame = summarize(target.edits.map((edit) => edit.textFrameMs));
      target.editUsable = summarize(target.edits.map((edit) => edit.usableMs));
    }
    report.memoryAfterOperations = process.memoryUsage();
    if (workerMode) {
      report.phase = "worker-verification";
      const data = await editor.analyzeSyntax(
        require.resolve("./syntax-system-analysis"),
        "inspect",
        {},
        {
          signal: AbortSignal.timeout(MEMORY_TIMEOUT_MS),
        },
      );
      invariant(
        data?.revision === buffer.getTextRevision() &&
          data.rootHasError === false &&
          data.rootEndIndex === buffer.getLength(),
        "BENCHMARK_SYNTAX_TREE_MISMATCH",
      );
      report.worker = {
        scopes: workerMode
          .getUsedGrammars()
          .map((grammar) => grammar.scopeName)
          .sort(),
        wasmCapacityBytes: data.allocatedMemoryBytes,
        peakWasmCapacityBytes: data.resources?.peakAllocatedMemoryBytes ?? null,
        heapUsedBytes: data.processMemory?.heapUsed ?? null,
      };
    }
    report.phase = "snapshot-hash";
    report.input.snapshotUtf16leSha256 = await snapshotDigest(original);
    invariant(report.asyncErrorCount === 0, "BENCHMARK_ASYNC_RENDERER_ERROR");
    report.phase = "complete";
    report.status = "complete";
  } catch (error) {
    report.status = "failed";
    const availability = editor?.getSyntaxAvailability?.();
    report.failure = {
      code: error.code || error.name,
      syntaxCode: availability?.failure?.code,
    };
  } finally {
    window.removeEventListener("error", countError);
    window.removeEventListener("unhandledrejection", countError);
    if (editor?.getBuffer) {
      pane?.removeItem(editor);
      editor.destroy();
    }
    if (buffer && !buffer.isDestroyed()) buffer.destroy();
  }
  return report;
}

module.exports = { writeSyntaxFixture, runBenchmark };
