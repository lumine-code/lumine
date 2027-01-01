"use strict";

// Run from the checkout against an isolated drive.js window. See docs/editor-interactions.md.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { parseArgs } = require("node:util");
const { connect } = require("../script/drive");
const {
  traceTyping,
  marks,
  firstTypingWindow,
  dispatchSamples,
} = require("./helpers/typing-presentation");

const pulses = 36;
const word = "xyz".repeat(pulses / 3);
const expression = " + config.items[0].value";
const identifier = "_długość_podpór_Δσ_αβγδεζηθι";
const multicursor = "thisisalongervariablename";
const completion = "abcdefgh".repeat(3);
const spacingMs = 20;
const holdMs = 1500;
const scopes = {
  js: "source.js",
  py: "source.python",
  ipy: "source.python.ipy",
  dat: "source.sofistik",
};

function fixture(extension, rows, dense, dragReplace) {
  if (dragReplace && extension !== "dat") {
    // Keep both pointer endpoints inside ordinary identifiers, even when
    // the final wheel notification changes which line is under the pointer.
    const js = extension === "js";
    return [
      js ? "function compute(values) {" : "def compute(values):",
      ...Array.from(
        { length: rows - 2 },
        (_, i) =>
          (js ? "  const " : "    ") +
          "scale" +
          String(i).padStart(6, "0") +
          " = values[0]" +
          (js ? ";" : ""),
      ),
      js ? "}" : "    return values",
    ].join("\n");
  }
  if (dense) {
    const values = Array.from({ length: 120 }, (_, i) => i).join(", ");
    return Array.from(
      { length: rows },
      (_, i) => `const data${i} = { row: ${i}, values: [${values}] };`,
    ).join("\n");
  }
  if (extension === "dat") {
    const points = Array.from(
      { length: rows - 4 },
      (_, i) => `spt no ${i + 1} x ${i} y 0 z 0 $ scale`,
    );
    return ["+prog sofimshc", "head Grid", "syst type 3d", ...points, "end"].join("\n");
  }
  const functions = Array.from({ length: Math.floor(rows / 4) }, (_, i) => {
    const data = `{"row": ${i}, "value": scale / ${i + 1}, "samples": [1, 2, 3, 4, 5, 6, 7, 8]}`;
    return extension === "js"
      ? `function score${i}(x) {\n  const scale = Math.abs(x * 2);\n  return ${data};\n}`
      : `def score_${i}(x):\n    scale = abs(x * 2)\n    return ${data}\n`;
  });
  return "\n".repeat(rows % 4) + functions.join("\n");
}

// Serialized into the renderer. Keep documents, paths, input events and individual
// samples here. Geometry reads that can force layout stay outside timed gestures.
function install(home, typed, popup, includeSamples, mark, firstWindow) {
  const suggestions = popup === "open";
  const check = (ok, reason) => {
    if (!ok) throw new Error(`Interaction check failed: ${reason}`);
  };
  const blank = () => {
    const [item, extra] = lumine.workspace.getTextEditors();
    return (
      !item || (!extra && !item.getPath() && item.isEmpty() && item.getFileState() === "unmodified")
    );
  };
  check(
    process.env.LUMINE_HOME === home && process.env.LUMINE_DISABLE_WINDOW_STATE_PERSISTENCE === "1",
    "launch an isolated drive.js window with the specified home",
  );
  check(!window.editorInteractions && blank(), "start with an empty workspace");

  const now = () => performance.now();
  const frame = () => new Promise(requestAnimationFrame);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const round = (n) => Math.round(n * 100) / 100;
  const summary = (values) => {
    check(values.length && values.every(Number.isFinite), "missing timing samples");
    const sorted = values.toSorted((a, b) => a - b);
    const q = (fraction) => round(sorted[Math.ceil(sorted.length * fraction) - 1]);
    return { count: values.length, p50: q(0.5), p95: q(0.95), max: q(1) };
  };

  let editor, element, view, row, column, source, cadence, sample, closeSuggestions;
  const hit = (x, y) =>
    editor.bufferPositionForScreenPosition(
      view.screenPositionForMouseEvent({ clientX: x, clientY: y }),
    );
  const line = (row) => view.lineComponentForRow(row)?.element;
  const focused = () =>
    document.hasFocus() &&
    document.visibilityState === "visible" &&
    lumine.workspace.getActiveTextEditor() === editor &&
    view.getHiddenInput() === document.activeElement;
  const covered = () => {
    const first = view.getFirstVisibleRow(),
      last = view.getLastVisibleRow();
    return (
      first >= view.mountedTileStartRow &&
      last < view.mountedTileEndRow &&
      line(first)?.isConnected &&
      line(last)?.isConnected
    );
  };

  async function open(file, scope, rows, expressions, dense) {
    check(blank(), "unexpected editor");
    const item = await lumine.workspace.open(file, {
      opener: "text-editor",
      pending: false,
      preservePending: true,
    });
    check(item?.getPath?.() === file, "fixture did not open");
    editor = item;
    element = editor.getElement();
    view = element.component;
    element.focus();
    check(await editor.whenGrammarSettled(), "grammar did not settle");
    check(editor.getGrammar().scopeName === scope, `expected ${scope}`);
    check(editor.getLineCount() === rows, "fixture size");
    if (dense) editor.setSoftWrapped(false);
    source = editor.getText();
    row = dense ? Math.floor(rows / 2) : (rows % 4) + 4 * Math.floor(rows / 8) + 1;
    const target = editor.lineTextForBufferRow(row);
    column = dense
      ? "const".length
      : expressions
        ? target.replace(/;$/, "").length
        : target.indexOf("scale") + 5;
    check(column >= 5, "typing position");
    await wait(800);
    check(focused(), "window lost focus");
    const idle = [];
    let last = await frame();
    for (let i = 0; i < 40; i++) {
      const t = await frame();
      idle.push(t - last);
      last = t;
    }
    cadence = summary(idle).p50;
    check(cadence > 0, "idle cadence");
    return {
      scope,
      rows,
      fixture: dense ? "dense" : undefined,
      cadenceMs: cadence,
      electron: process.versions.electron,
      dev: lumine.window.isDevMode(),
      activePackages: lumine.packages.getActivePackages().length,
      focused: focused(),
      themes: lumine.themes.getActiveThemeNames(),
      scale: devicePixelRatio,
      viewport: [element.getWidth(), element.getHeight()],
      lineHeight: view.getLineHeight(),
      screenRows: editor.getApproximateScreenLineCount(),
      softWrap: editor.isSoftWrapped(),
      worker: !!editor.getBuffer().getLanguageMode().asynchronousSyntax,
      nativeScroll: !!view.nativeScroll,
      wheelMultiplier: editor.getWheelScrollMultiplier(),
      wheelDurationMs: editor.getWheelScrollDuration(),
      commandStepPx: view.keyboardScroll.stepDistance,
      commandDurationMs: editor.getCommandScrollDuration(),
    };
  }

  async function checkUndo(selection) {
    const range = selection.getBufferRange();
    const restored = editor.captureSelectionState();
    const offset = (point) => editor.getBuffer().characterIndexForPosition(point);
    const expected = source.slice(0, offset(range.start)) + "x" + source.slice(offset(range.end));
    await editor.dispatchTextInput({ kind: "insert", text: "x" }, () => editor.insertText("x"));
    check(editor.getText() === expected, "replacing selection");
    await lumine.commands.dispatch(element, "core:undo");
    check(editor.getText() === source && restored(), "undo text or selection");
  }

  function checkGeometry() {
    const origin = view.refs.scrollContainer.getBoundingClientRect().top;
    for (const r of [view.getFirstVisibleRow(), view.getLastVisibleRow()]) {
      const expected = origin + view.pixelPositionAfterBlocksForRow(r) - view.renderedScrollTop;
      const aligned = (node) => Math.abs(node?.getBoundingClientRect().top - expected) <= 1;
      check(aligned(line(r)), "line geometry");
      if (view.showLineNumbers) {
        const gutter = element.querySelector(`.line-number[data-screen-row="${r}"]`);
        check(aligned(gutter), "gutter geometry");
      }
    }
  }

  function prepareCursors(count, replace) {
    const stride = editor.getGrammar().scopeName === "source.sofistik" ? 1 : 4;
    const rows = editor.getLineCount();
    const start = row + (count - 1) * stride < rows ? row : (rows % 4) + 1;
    const lines = source.split("\n");
    const targets = Array.from({ length: count }, (_, i) => {
      const r = start + i * stride;
      const end = lines[r].indexOf("scale") + 5;
      check(end >= 5, "multicursor fixture");
      const from = replace ? end - 5 : end;
      lines[r] = lines[r].slice(0, from) + typed + lines[r].slice(end);
      return { row: r, column: from, end };
    });
    editor.setSelectedBufferRanges(
      targets.map(({ row, column, end }) => [
        [row, column],
        [row, end],
      ]),
      { autoscroll: false },
    );
    check(editor.getCursorCount() === count, "initial cursors");
    return { targets, expected: lines.join("\n") };
  }

  function onTypingLayout(inputs, latency, activity, { row, column, end }, delivery) {
    const original = editor.lineTextForBufferRow(row);
    return element.onDidLayoutVisibleLines(() => {
      const pos = editor.getCursorBufferPosition();
      const n = pos.column - column;
      if (pos.row !== row || n <= latency.length || n > inputs.length) return;
      const prefix = typed.slice(0, n);
      const before = original.slice(0, column) + prefix;
      const after = original.slice(end);
      const actual = editor.lineTextForBufferRow(row);
      // A generated close may precede the corresponding physical key.
      // The final text still has to match the complete input exactly.
      const paired = /\[0?$/.test(prefix) && actual === before + "]" + after;
      const r = editor.getCursorScreenPosition().row;
      if (r < view.getFirstVisibleRow() || r > view.getLastVisibleRow()) return;
      if (
        (!paired && actual !== before + after) ||
        line(r)?.textContent !== editor.screenLineForScreenRow(r).lineText
      )
        return;
      const shown = now();
      delivery?.layouts.push([n, Number(process.hrtime.bigint()) / 1e6]);
      if (mark) performance.mark(mark.layout + n);
      activity();
      while (latency.length < n) latency.push(shown - inputs[latency.length]);
    });
  }

  async function settle() {
    await frame();
    await frame();
    const until = now() + 5000;
    while (view.scrollAnimator.isAnimating() || view.nativeScroll?.active) {
      check(now() < until, "scroll did not settle");
      await frame();
    }
  }

  async function showSuggestions() {
    const main = lumine.packages.getActivePackage("autocomplete")?.mainModule;
    check(main?.consumeAutocomplete, "--suggestions needs the autocomplete package");
    check(lumine.config.get("autocomplete.suggestionListFollows") === "Word", "word anchor");
    const list = main.provideAutocompleteSuggestionList();
    const items = (prefix) =>
      Array.from({ length: 12 }, (_, i) => ({
        text: `${prefix}Option${i}`,
        type: "variable",
        replacementPrefix: prefix,
      }));
    const registration = main.consumeAutocomplete({
      scopeSelector: "*",
      inclusionPriority: 10000,
      excludeLowerPriority: true,
      getSuggestions: ({ prefix }) => items(prefix),
    });
    closeSuggestions = () => {
      registration.dispose();
      list.cancel(editor);
    };
    await list.activate(editor, { suggestions: items("scale") });
    const limit = now() + 5000;
    const ready =
      "lumine-overlay.autocomplete autocomplete-suggestion-list:not([data-initializing]):not([data-render-pending]) [role=listbox]";
    while (!element.querySelector(ready)) {
      check(now() < limit, "suggestions did not open");
      await frame();
    }
    await settle();
  }

  // Probe position separately from typing. A native scroll event can see
  // the previous transform, so check both directions after each wheel stops.
  async function suggestionAnchor(previous, direction) {
    if (previous != null) {
      const limit = now() + 5000;
      while (view.getScrollTop() === previous) {
        check(now() < limit, "wheel never reached the editor");
        await frame();
      }
      await settle();
      check((view.getScrollTop() - previous) * direction > 0, "suggestion wheel direction");
    }
    let above = false;
    if (suggestions) {
      const wrapper = element.querySelector("lumine-overlay.autocomplete");
      const anchor = line(editor.getCursorScreenPosition().row);
      check(
        anchor &&
          wrapper?.checkVisibility({ visibilityProperty: true }) &&
          !wrapper.hasAttribute("data-overlay-displaced"),
        "missing or displaced suggestion popup",
      );
      const rect = anchor.getBoundingClientRect();
      const box = wrapper.getBoundingClientRect();
      above = wrapper.dataset.overlayPosition === "above";
      const gap = above ? rect.top - box.bottom : box.top - rect.bottom;
      check(Math.abs(gap) <= 1, `suggestion popup drifted by ${gap}px`);
    }
    const viewport = view.refs.contentViewport;
    const bounds = viewport.getBoundingClientRect();
    const x = Math.floor(bounds.left + bounds.width * 0.7);
    const y = Math.floor(bounds.top + bounds.height * (above ? 0.8 : 0.2));
    check(viewport.contains(document.elementFromPoint(x, y)), "wheel over editor content");
    return { x, y, top: view.getScrollTop() };
  }

  function watchReplacement(signal, anchor, activity, readTurn) {
    let up, input, layout, expected, before, head, range, caret, top, turn;
    const options = { capture: true, passive: true, signal };
    window.addEventListener(
      "mouseup",
      (event) => {
        if (!event.isTrusted || event.button !== 0) return;
        up = now();
        expected = hit(event.clientX, event.clientY);
      },
      options,
    );
    window.addEventListener(
      "textInput",
      (event) => {
        if (!event.isTrusted || event.data !== "x") return;
        input = now();
        top = view.getScrollTop();
        turn = readTurn();
        const selection = editor.getLastSelection();
        before = editor.captureSelectionState();
        head = selection.getHeadBufferPosition();
        const selected = selection.getBufferRange();
        const offset = (point) => editor.getBuffer().characterIndexForPosition(point);
        range = {
          start: offset(selected.start),
          end: offset(selected.end),
          tail: selection.getTailBufferPosition(),
          rows: selected.end.row - selected.start.row + 1,
        };
        caret = selected.start.translate([0, 1]);
      },
      options,
    );
    const subscription = element.onDidLayoutVisibleLines(() => {
      if (!caret || layout != null || !editor.getCursorBufferPosition().isEqual(caret)) return;
      const r = editor.getCursorScreenPosition().row;
      if (r < view.getFirstVisibleRow() || r > view.getLastVisibleRow()) return;
      if (line(r)?.textContent !== editor.screenLineForScreenRow(r).lineText) return;
      layout = now();
      activity();
    });
    return {
      subscription,
      async verify() {
        check(
          up != null && input >= up && layout >= input,
          "missing mouse release or replacement layout",
        );
        check(
          range.rows > 1 && range.tail.isEqual(anchor) && head.isEqual(expected),
          "selection at input",
        );
        check(
          editor.getText() === source.slice(0, range.start) + "x" + source.slice(range.end),
          "replacement text",
        );
        check(
          editor.getCursorBufferPosition().isEqual(caret) && editor.getLastSelection().isEmpty(),
          "caret after replacement",
        );
        const row = editor.getCursorScreenPosition().row;
        check(
          row >= view.getFirstVisibleRow() && row <= view.getLastVisibleRow(),
          "hidden caret after release",
        );
        await lumine.commands.dispatch(element, "core:undo");
        check(editor.getText() === source && before(), "undo the exact released selection");
        await editor.whenGrammarSettled();
        return {
          releasedRows: range.rows,
          reversed: head.isLessThan(anchor),
          scrollTopAtInput: round(top),
          scrollTopAtTurn: round(turn),
          releaseToInputMs: round(input - up),
          replacementToLayoutMs: round(layout - input),
          releaseToLayoutMs: round(layout - up),
        };
      },
    };
  }

  async function begin(op, count, replace, visit) {
    const replacing = op === "replace-held" || op === "replace-moving";
    const page = op === "down" || op === "up";
    const batch = count && prepareCursors(count, replace);
    if (page)
      editor.setSelectedBufferRange(
        [
          [row - 2, 0],
          [row, column],
        ],
        { reversed: true },
      );
    else if (!batch) editor.setCursorBufferPosition([row, column]);
    editor.scrollToCursorPosition({ mode: "center" });
    await wait(600);
    const rect = view.refs.scrollContainer.getBoundingClientRect();
    let x = Math.floor(rect.left + rect.width * 0.3);
    let y = Math.floor(rect.top + rect.height * 0.4);
    if (replacing) {
      const position = view.pixelPositionForScreenPosition(editor.getCursorScreenPosition());
      x = Math.round(rect.left + position.left - view.getScrollLeft());
      y = Math.floor(rect.top + position.top - view.renderedScrollTop + view.getLineHeight() / 2);
    }
    check(
      focused() && element.contains(document.elementFromPoint(x, y)),
      "editor focus or hit test",
    );
    const anchor = hit(x, y);
    if (replacing) check(anchor.row === row && anchor.column === column, "drag start");
    if (suggestions) await showSuggestions();
    const unchanged = editor.captureSelectionState();
    const checkpoint = op === "typing" ? editor.createCheckpoint() : null;
    const delivery = op === "typing" && includeSamples ? { arrivals: [], layouts: [] } : undefined;
    const inputs = [],
      latency = [],
      frames = [];
    const top = view.getScrollTop();
    let first, last, command, extendedWhileScrolling, raf, lostFocus;
    let high = top,
      low = top,
      inputsWithSuggestions = 0,
      gaps = 0,
      selectionChanges = 0,
      scrollChanges = 0;
    const activity = () => {
      if (first != null) last = now();
    };
    const move = op === "select" || op === "edge";
    const type = page ? "keydown" : move ? "mousemove" : op === "typing" ? "textInput" : "wheel";
    const abort = new AbortController();
    // Keep probes out of untraced input. The projection includes marker
    // lookup and range conversion, before the editor writes the line DOM.
    const projection = mark ? { queries: 0, ms: 0 } : undefined;
    if (projection) {
      const owner = view;
      const query = owner.queryDecorationsToRender;
      const own = Object.hasOwn(owner, "queryDecorationsToRender");
      const measure = function (...args) {
        const start = now();
        const result = query.apply(this, args);
        if (first != null && start >= first && start < first + 60) {
          projection.queries++;
          projection.ms += Math.min(now(), first + 60) - start;
        }
        return result;
      };
      owner.queryDecorationsToRender = measure;
      abort.signal.addEventListener(
        "abort",
        () => {
          if (owner.queryDecorationsToRender !== measure) return;
          if (own) owner.queryDecorationsToRender = query;
          else delete owner.queryDecorationsToRender;
        },
        { once: true },
      );
    }
    // The first physical key can initialize the keyboard layout before
    // Chromium dispatches textInput. Only the paired typing trial sends
    // exactly one keydown per character without any modifier presses.
    const keydowns = visit ? [] : null;
    const keydownTimes = visit ? [] : null;
    if (keydowns)
      window.addEventListener(
        "keydown",
        (event) => {
          if (!event.isTrusted) return;
          keydowns.push(now());
          keydownTimes.push(event.timeStamp);
        },
        { capture: true, passive: true, signal: abort.signal },
      );
    window.addEventListener(
      type,
      (event) => {
        if (!event.isTrusted || (type === "mousemove" && !event.buttons)) return;
        last = now();
        first ??= last;
        if (type === "textInput") {
          if (mark && !inputs.length) performance.mark(mark.start);
          inputs.push(last);
          delivery?.arrivals.push(Number(process.hrtime.bigint()) / 1e6);
          if (popup && element.classList.contains("autocomplete-active")) inputsWithSuggestions++;
        }
      },
      { capture: true, passive: true, signal: abort.signal },
    );

    const subscriptions = [
      element.onDidChangeScrollTop((next) => {
        if (popup && first == null) return;
        high = Math.max(high, next);
        low = Math.min(low, next);
        scrollChanges++;
        activity();
      }),
      editor.onDidChangeSelectionRange(() => {
        if (first != null) selectionChanges++;
        if (scrollChanges && view.stopDragging) extendedWhileScrolling = true;
        activity();
      }),
      lumine.commands.onDidDispatch(({ type }) => {
        if (type === `editor:scroll-${op}`) command = true;
      }),
    ];
    const replacement =
      replacing &&
      watchReplacement(abort.signal, anchor, activity, () =>
        op === "replace-moving" ? low : high,
      );
    if (replacement) subscriptions.push(replacement.subscription);
    if (op === "typing") {
      const target = batch?.targets.at(-1) ?? { row, column, end: column };
      subscriptions.push(onTypingLayout(inputs, latency, activity, target, delivery));
    }
    const observe = (t) => {
      frames.push(t);
      if (!document.hasFocus()) lostFocus = true;
      if (!covered()) gaps++;
      raf = requestAnimationFrame(observe);
    };
    const dispose = () => {
      abort.abort();
      cancelAnimationFrame(raf);
      for (const subscription of subscriptions) subscription.dispose();
    };
    const finish = async (endX, endY) => {
      await editor.whenPendingTextInputSettled();
      await settle();
      // Short bursts can finish before the observation window closes.
      while (visit && first != null && !lostFocus && frames.at(-1) < first + 60) await frame();
      dispose();
      const intervals = [];
      const frameStarts = [];
      for (let i = 1; i < frames.length; i++) {
        if (frames[i] >= first && frames[i - 1] <= last) {
          intervals.push(frames[i] - frames[i - 1]);
          if (includeSamples) frameStarts.push(round(frames[i - 1] - first));
        }
      }
      check(focused() && !lostFocus, "window or editor lost focus");
      check(!gaps && covered(), "missing visible rows");
      const delta = view.getScrollTop() - top;
      const selection = editor.getLastSelection();
      if (page) check(command && delta * (op === "down" ? 1 : -1) > 0, "page command or direction");
      if (type === "wheel" && !replacing)
        check(high > top && high > view.getScrollTop(), "wheel reversal");
      if (type === "wheel" && op !== "wheel")
        check(extendedWhileScrolling, "selection froze during scroll");
      if (op === "edge") check(delta > 0, "edge autoscroll");
      if (op === "typing") {
        check(inputs.length === typed.length && latency.length === typed.length, "typing layouts");
        if (keydowns) check(keydowns.length === inputs.length, "physical key count");
        if (suggestions) check(inputsWithSuggestions === inputs.length, "suggestions closed");
        if (popup === "closed")
          check(
            !inputsWithSuggestions && !element.classList.contains("autocomplete-active"),
            "unexpected suggestions",
          );
        if (batch) {
          const positions = editor.getCursorBufferPositions();
          check(
            positions.length === count &&
              batch.targets.every(
                ({ row, column }, i) =>
                  positions[i].row === row && positions[i].column === column + typed.length,
              ),
            "final cursor positions",
          );
          check(editor.getText() === batch.expected, "multicursor text");
        } else {
          const at = editor.getBuffer().characterIndexForPosition({ row, column });
          check(editor.getText() === source.slice(0, at) + typed + source.slice(at), "typed text");
        }
      } else if (!replacing) {
        check(editor.getText() === source, "scroll or selection edited text");
        if (page || op === "wheel") check(unchanged(), "selection moved");
        else
          check(
            selectionChanges > 0 &&
              !selection.isEmpty() &&
              selection.getTailBufferPosition().isEqual(anchor) &&
              selection.getHeadBufferPosition().isEqual(hit(endX, endY)),
            "selection anchor or endpoint",
          );
      }
      checkGeometry();
      const handoff = replacement ? await replacement.verify() : undefined;
      if (handoff) {
        const up = op === "replace-moving";
        const end = handoff.scrollTopAtInput;
        const turn = handoff.scrollTopAtTurn;
        check(
          handoff.reversed === up && (up ? turn < end && end < top : turn > end && end > top),
          "reversal before replacement",
        );
      }
      if (op === "select") await checkUndo(selection);
      if (op === "typing") {
        // Keep the last edit on screen while the compositor returns feedback.
        if (mark) await wait(80);
        editor.revertToCheckpoint(checkpoint);
        check(editor.getText() === source, "restore typed text");
        if (batch) check(unchanged(), "restore multicursor selection");
      }
      const first60Ms = visit ? firstWindow(frames, inputs, latency, cadence) : undefined;
      if (projection) {
        first60Ms.decorationQueries = projection.queries;
        first60Ms.decorationMs = round(projection.ms);
      }
      return {
        op,
        ...handoff,
        delivery,
        first60Ms,
        elapsedMs: round(last - first),
        deltaPx: round(delta),
        scrollChanges,
        selectionChanges,
        popup,
        inputsWithSuggestions: popup ? inputsWithSuggestions : undefined,
        frameMs: summary(intervals),
        missed: intervals.reduce((sum, ms) => sum + Math.max(0, Math.round(ms / cadence) - 1), 0),
        inputToLayoutMs: latency.length ? summary(latency) : undefined,
        firstKeydownToInputMs: keydowns ? round(inputs[0] - keydowns[0]) : undefined,
        firstKeydownToLayoutMs: keydowns ? round(inputs[0] - keydowns[0] + latency[0]) : undefined,
        samples: includeSamples
          ? {
              frameMs: intervals.map(round),
              frameStartMs: frameStarts,
              inputStartMs: inputs.length ? inputs.map((time) => round(time - first)) : undefined,
              inputToLayoutMs: latency.length ? latency.map(round) : undefined,
              keydownQueueMs: keydowns?.map((time, i) => round(time - keydownTimes[i])),
              keydownToLayoutMs: keydowns?.map((time, i) => round(inputs[i] - time + latency[i])),
            }
          : undefined,
      };
    };
    sample = { dispose, finish };
    raf = requestAnimationFrame(observe);
    await frame();
    return { x, y, height: rect.height, edge: Math.floor(rect.bottom) - 3 };
  }

  const activation = "autocomplete.enableAutoActivation";
  let priorActivation;
  if (popup === "closed") {
    check(lumine.packages.getActivePackage("autocomplete"), "inactive autocomplete package");
    priorActivation = lumine.config.inspect(activation).localValue;
    check(lumine.config.set(activation, false, { local: true }), "cannot disable suggestions");
  }
  // A Linux selection normally writes PRIMARY even without a copy command.
  const clipboard = lumine.clipboard;
  const previous = Object.getOwnPropertyDescriptor(clipboard, "writeSelectionText");
  if (process.platform === "linux") clipboard.writeSelectionText = () => Promise.resolve();
  window.editorInteractions = {
    open,
    begin,
    settle,
    suggestionAnchor,
    finish: (...args) => sample.finish(...args),
    close() {
      sample?.dispose();
      closeSuggestions?.();
      closeSuggestions = null;
      editor?.destroy();
      sample = editor = null;
    },
    dispose() {
      this.close();
      if (popup === "closed") lumine.config.set(activation, priorActivation, { local: true });
      if (process.platform === "linux") {
        if (previous) Object.defineProperty(clipboard, "writeSelectionText", previous);
        else delete clipboard.writeSelectionText;
      }
      delete window.editorInteractions;
    },
  };
}

// The device keeps sending while the renderer is busy. Collect replies only
// after scheduling the whole burst, including the release of a held key.
async function acknowledge(events) {
  const failed = (await Promise.allSettled(events)).find(({ status }) => status === "rejected");
  if (failed) throw failed.reason;
}

function keyFor(text) {
  const special = {
    " ": ["Space", 32],
    "+": ["Equal", 187, 8],
    ".": ["Period", 190],
    "[": ["BracketLeft", 219],
    "]": ["BracketRight", 221],
    0: ["Digit0", 48],
  };
  const upper = text.toUpperCase();
  const [code, windowsVirtualKeyCode, modifiers = 0] = special[text] ?? [
    `Key${upper}`,
    upper.charCodeAt(0),
  ];
  return { key: text, code, windowsVirtualKeyCode, modifiers };
}

async function play(client, op, { x, y, height, edge }, typed, typingIntervalMs, sent) {
  const key = (type, options) => client.send("Input.dispatchKeyEvent", { type, ...options });
  if (op === "down" || op === "up") {
    const down = op === "down";
    const name = down ? "PageDown" : "PageUp";
    const code = down ? 34 : 33;
    const page = { key: name, code: name, modifiers: 1, windowsVirtualKeyCode: code };
    const events = [key("rawKeyDown", page)];
    for (let at = 300; at < holdMs; at += 33) {
      events.push(delay(at).then(() => key("rawKeyDown", { ...page, autoRepeat: true })));
    }
    events.push(delay(holdMs).then(() => key("keyUp", page)));
    await acknowledge(events);
    return { x, y };
  }
  const drag = op !== "wheel" && op !== "typing";
  let releaseSent = false;
  const mouse = (type, options) =>
    client.send("Input.dispatchMouseEvent", { type, x, y, ...options });
  try {
    if (op !== "typing") await mouse("mouseMoved");
    if (drag) {
      await mouse("mousePressed", { button: "left", buttons: 1, clickCount: 1 });
      if (op === "edge") {
        y = edge;
        await mouse("mouseMoved", { button: "left", buttons: 1 });
        await delay(700);
        return { x, y };
      }
      if (op === "drag") {
        x += 35;
        y += 45;
        await mouse("mouseMoved", { button: "left", buttons: 1 });
      }
    }
    const initialX = x,
      initialY = y;
    const pending = Array.from(
      { length: op === "typing" ? typed.length : pulses },
      async (_, i) => {
        await delay(i * (op === "typing" ? typingIntervalMs : spacingMs));
        if (op === "typing") {
          const text = typed[i];
          sent?.push(Number(process.hrtime.bigint()) / 1e6);
          if (typed === identifier) return client.send("Input.insertText", { text });
          const letter = keyFor(text);
          return Promise.all([key("keyDown", { ...letter, text }), key("keyUp", letter)]);
        }
        if (op === "select") {
          y = initialY + Math.floor(height * 0.2 * Math.sin(i / 9));
          return mouse("mouseMoved", { button: "left", buttons: 1 });
        }
        const wheel = { buttons: drag ? 1 : 0, deltaX: 0, deltaY: i < 24 ? 100 : -100 };
        if (op === "moving" || op === "replace-moving") {
          if (op === "replace-moving") wheel.deltaY *= -1;
          x =
            op === "moving"
              ? initialX + 35 + Math.round(25 * Math.sin(i / 5))
              : initialX + Math.round(8 * Math.sin(i / 5));
          y = initialY + Math.round(height * 0.1 * Math.sin(i / 9));
          return Promise.all([
            mouse("mouseMoved", { button: "left", buttons: 1 }),
            mouse("mouseWheel", wheel),
          ]);
        }
        return mouse("mouseWheel", wheel);
      },
    );
    await acknowledge(pending);
    if (op === "replace-held" || op === "replace-moving") {
      // Queue all three events together, before waiting for the release.
      // Chromium can still have an unpublished wheel offset at this point.
      const release = mouse("mouseReleased", { button: "left", buttons: 0, clickCount: 1 });
      releaseSent = true;
      const letter = keyFor("x");
      await acknowledge([release, key("keyDown", { ...letter, text: "x" }), key("keyUp", letter)]);
    } else if (op === "drag" || op === "held" || op === "moving")
      await client.evaluate("window.editorInteractions.settle()");
  } finally {
    if (drag && !releaseSent)
      await mouse("mouseReleased", { button: "left", buttons: 0, clickCount: 1 });
  }
  return { x, y };
}

async function exercise(client, home, rows, extension, options, visit) {
  const { typed, typingOnly, presentation, typingIntervalMs } = options;
  const call = (method, ...args) =>
    client.evaluate(`window.editorInteractions.${method}(...${JSON.stringify(args)})`);
  // Language servers can keep their working directory open after the
  // editor closes. Use the existing isolated directory for each fixture.
  const file = path.join(home, `score-${randomUUID()}.${extension}`);
  let workload = "open";
  fs.writeFileSync(file, fixture(extension, rows, options.dense, options.dragReplace), {
    flag: "wx",
  });
  try {
    const metadata = await call(
      "open",
      file,
      scopes[extension],
      rows,
      typed === expression,
      options.dense,
    );
    const run = async (op, name = op, cursors, replace) => {
      workload = name;
      const point = await call("begin", op, cursors, replace, visit);
      if (typed === completion) {
        let target = await call("suggestionAnchor");
        for (const direction of [1, -1]) {
          await client.send("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x: target.x,
            y: target.y,
            deltaX: 0,
            deltaY: 40 * direction,
          });
          target = await call("suggestionAnchor", target.top, direction);
        }
      }
      const sent = options.includeSamples && op === "typing" ? [] : null;
      const measure = async () => {
        const { x, y } = await play(client, op, point, typed, typingIntervalMs, sent);
        return call("finish", x, y);
      };
      const result = presentation ? await traceTyping(client, measure) : await measure();
      if (sent) {
        const { arrivals, layouts } = result.delivery;
        delete result.delivery;
        Object.assign(result.samples, dispatchSamples(sent, arrivals, layouts));
        result.verifiedLayouts = layouts.length;
      }
      if (op === "typing") result.typingIntervalMs = typingIntervalMs;
      if (visit) {
        const [firstInputMs, secondInputMs] = result.samples.inputToLayoutMs;
        Object.assign(result, { visit, firstInputMs, secondInputMs });
      }
      console.log(JSON.stringify({ ...metadata, ...result, op: name, cursors }));
    };
    if (options.dragReplace) {
      await run("replace-held");
      await run("replace-moving");
    } else if (typed === multicursor) {
      for (const count of [2, 16, 128]) {
        await run("typing", "multicursor-append", count, false);
        await run("typing", "multicursor-replace", count, true);
      }
    } else if (typed === completion) {
      await run("typing", "suggestions");
    } else if (typed !== word) {
      await run("typing", typed === identifier ? "identifier" : "expression");
    } else if (typingOnly) {
      await run("typing");
    } else {
      for (const op of [
        "wheel",
        "held",
        "drag",
        "moving",
        "select",
        "edge",
        "down",
        "up",
        "typing",
      ])
        await run(op);
    }
  } catch (error) {
    console.error(`Failed ${workload} in ${scopes[extension]} at ${rows} rows`);
    throw error;
  } finally {
    try {
      await call("close");
    } finally {
      fs.rmSync(file, { force: true });
    }
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      port: { type: "string" },
      home: { type: "string" },
      rows: { type: "string" },
      sofistik: { type: "boolean" },
      dense: { type: "boolean", default: false },
      samples: { type: "boolean", default: false },
      "typing-only": { type: "boolean" },
      "typing-interval": { type: "string" },
      "first-input": { type: "string" },
      "drag-replace": { type: "string" },
      presentation: { type: "boolean" },
      expressions: { type: "boolean" },
      identifiers: { type: "boolean" },
      multicursor: { type: "boolean" },
      suggestions: { type: "boolean" },
      "without-popup": { type: "boolean" },
    },
  });
  const firstInput = values["first-input"];
  const dragReplace = values["drag-replace"];
  const typingIntervalMs = Number(values["typing-interval"] ?? spacingMs);
  const port = Number(values.port),
    sizes =
      values.rows === undefined
        ? values.dense
          ? [3000]
          : firstInput
            ? [480]
            : values.multicursor
              ? [2400]
              : [480, 12000]
        : [Number(values.rows)];
  const inputs = {
    "typing-only": word,
    expressions: expression,
    identifiers: identifier,
    multicursor,
    suggestions: completion,
  };
  const modes = Object.keys(inputs).filter((key) => values[key]);
  if (
    !values.home ||
    (dragReplace !== undefined &&
      (!Object.hasOwn(scopes, dragReplace) ||
        firstInput ||
        values.dense ||
        modes.length ||
        values["typing-interval"] !== undefined)) ||
    !Number.isInteger(typingIntervalMs) ||
    typingIntervalMs < 1 ||
    typingIntervalMs > 1000 ||
    (values.dense &&
      (values.sofistik ||
        (firstInput && firstInput !== "js") ||
        modes.some((mode) => mode !== "typing-only"))) ||
    (firstInput !== undefined &&
      (!Object.hasOwn(scopes, firstInput) ||
        values.sofistik ||
        (modes.length && !values.suggestions))) ||
    (values.presentation && !firstInput) ||
    (values["without-popup"] && !values.suggestions) ||
    modes.length > 1 ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    sizes.some((n) => !Number.isInteger(n) || n < (values.multicursor ? 512 : 480) || n > 200000)
  ) {
    throw new Error(
      "Usage: node benchmark/editor-interactions.js --port N --home DIR [--dense] [--sofistik | --first-input js|py|ipy|dat [--presentation]] [--typing-only | --expressions | --identifiers | --multicursor | --suggestions [--without-popup] | --drag-replace js|py|ipy|dat] [--typing-interval MS] [--rows N] [--samples]",
    );
  }
  const home = path.resolve(values.home);
  const typed = inputs[modes[0]] ?? word;
  const options = {
    dense: values.dense,
    dragReplace,
    typed,
    typingIntervalMs,
    typingOnly: Boolean(firstInput || values["typing-only"]),
    presentation: values.presentation,
    includeSamples: values.samples || Boolean(firstInput),
  };
  const popup = values.suggestions ? (values["without-popup"] ? "closed" : "open") : undefined;
  const { includeSamples } = options;
  const extensions = dragReplace
    ? [dragReplace, ...["js", "ipy", "py"].filter((key) => key !== dragReplace)]
    : values.dense
      ? ["js"]
      : typed !== word
        ? ["js", "py", "ipy"]
        : ["js", "py"];
  if (values.sofistik && dragReplace !== "dat") extensions.push("dat");
  const client = await connect({ port, requireLoadedPage: true });
  try {
    // Validate the clock domain before comparing a driver send with a
    // renderer callback. Do not silently align clocks by subtracting IPC.
    if (includeSamples && !dragReplace) {
      const before = Number(process.hrtime.bigint()) / 1e6;
      const remote = await client.evaluate("Number(process.hrtime.bigint()) / 1e6");
      const after = Number(process.hrtime.bigint()) / 1e6;
      if (!Number.isFinite(remote) || remote < before || remote > after)
        throw new Error("Typing benchmark requires a shared monotonic clock");
    }
    await client.evaluate(
      `(${install})(${JSON.stringify(home)}, ${JSON.stringify(typed)}, ${JSON.stringify(popup)}, ${includeSamples}, ${JSON.stringify(values.presentation ? marks : null)}, ${firstTypingWindow})`,
    );
    try {
      for (const rows of sizes) {
        if (firstInput) {
          // Both files see the same language, position and input. Only the
          // first one exercises the renderer before any earlier gesture.
          for (const visit of [1, 2])
            await exercise(client, home, rows, firstInput, options, visit);
          continue;
        }
        for (const extension of extensions) {
          await exercise(client, home, rows, extension, options);
        }
      }
    } finally {
      await client.evaluate("window.editorInteractions.dispose()");
    }
  } finally {
    client.close();
  }
}

main().catch((error) => {
  console.error(error.message.split("\n")[0]);
  process.exitCode = 1;
});
