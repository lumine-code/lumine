const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");
const { conditionPromise } = require("../../../spec/helpers/async-spec-helpers");

describe("TextEditor auto-height layout outside the viewport", () => {
  let host;
  let editor;
  let component;

  beforeEach(() => {
    host = document.createElement("div");
    host.style.cssText =
      "position:fixed;left:0;top:0;width:420px;height:120px;overflow:auto;display:none;";
    const spacer = document.createElement("div");
    spacer.style.height = "1000px";
    host.appendChild(spacer);
    editor = new TextEditor({
      autoHeight: true,
      autoWidth: false,
      softWrapped: true,
      softWrapMinColumn: 0,
      softWrapMaxColumn: 0,
      showInvisibles: false,
    });
    editor.setText("a long example with enough words to wrap ".repeat(16));
    host.appendChild(editor.getElement());
    globalThis.attachToDOM(host);
    component = editor.getElement().getComponent();
    assert.equal(component.hasInitialMeasurements, false);
    assert.equal(component.visible, false);
  });

  afterEach(() => {
    editor.destroy();
    host.remove();
  });

  function expandHost() {
    host.style.display = "block";
    // ResizeObserver delivers this same callback after the collapsed parent
    // expands. Invoke it directly to keep the layout assertion deterministic.
    component.didResize();
  }

  function expectFullContentHeight() {
    const lineCount = editor.getApproximateScreenLineCount();
    assert.equal(lineCount, editor.getScreenLineCount());
    assert.ok(
      Math.abs(editor.getElement().offsetHeight - lineCount * component.getLineHeight()) <
        0.5 * 10 ** -0,
    );
    assert.equal(component.visible, false);
  }

  it("establishes wrapped height when its collapsed parent expands offscreen", async (t) => {
    const setVisible = t.mock.method(editor, "setVisible");
    const render = t.mock.method(component, "renderSync");
    expandHost();

    assert.equal(component.hasInitialMeasurements, true);
    assert.ok(editor.getElement().offsetHeight > component.getLineHeight());
    expectFullContentHeight();
    assert.equal(render.mock.callCount(), 0);
    assert.equal(editor.getElement().querySelector(".line:not(.dummy)"), null);
    assert.equal(editor.getElement().querySelector(".line-number:not(.dummy)"), null);
    await conditionPromise(() => !component.visible);
    assert.equal(
      globalThis.callArgs(setVisible).some(([visible]) => visible),
      false,
    );
    const height = host.scrollHeight;
    host.scrollTop = 1000;
    await conditionPromise(() => component.visible);
    assert.equal(host.scrollHeight, height);
    assert.notEqual(render.mock.callCount(), 0);
    assert.notEqual(editor.getElement().querySelector(".line:not(.dummy)"), null);
    assert.notEqual(editor.getElement().querySelector(".line-number:not(.dummy)"), null);
  });

  it("prepares read-only examples without exposing them or changing their scroll extent", async (t) => {
    const element = editor.getElement();
    expandHost();
    assert.equal(element.prepareOffscreenLines(), false);
    editor.setReadOnly(true);
    const visibility = t.mock.fn();
    const subscription = element.onDidChangeVisibility(visibility);
    const height = host.scrollHeight;
    assert.equal(element.prepareOffscreenLines(), true);
    assert.equal(element.prepareOffscreenLines(), false);
    const line = element.querySelector(".line:not(.dummy)");
    assert.ok(line.textContent.includes("a long example"));
    assert.equal(element.isVisible(), false);
    assert.equal(visibility.mock.callCount(), 0);
    assert.equal(host.scrollHeight, height);
    host.scrollTop = 1000;
    await conditionPromise(() => element.isVisible());
    assert.equal(element.prepareOffscreenLines(), false);
    assert.equal(host.scrollHeight, height);
    host.scrollTop = 0;
    await conditionPromise(() => !element.isVisible());
    const render = t.mock.method(component, "renderSync");
    component.updateSync();
    assert.equal(render.mock.callCount(), 0);
    subscription.dispose();
  });

  it("skips collapsed and detached examples and releases preparation on detach", () => {
    editor.setReadOnly(true);
    const element = editor.getElement();
    assert.equal(element.prepareOffscreenLines(), false);
    expandHost();
    assert.equal(element.prepareOffscreenLines(), true);
    element.remove();
    assert.equal(element.prepareOffscreenLines(), false);
    assert.equal(component.preparingOffscreenLines, false);
  });

  it("measures a viewport-wrapped example only when its intrinsic width is requested", (t) => {
    editor.setReadOnly(true);
    expandHost();
    assert.equal(editor.getElement().prepareOffscreenLines(), true);
    const line = component.longestLineToMeasure;
    const content = component.lineComponentsByScreenLineId.get(line.id).element.firstChild;
    const expected = content.getBoundingClientRect().width;
    const read = t.mock.method(content, "getBoundingClientRect");
    component.didShow();
    assert.equal(component.getScrollWidth(), component.getScrollContainerClientWidth());
    assert.equal(component.canScrollHorizontally(), false);
    assert.equal(read.mock.callCount(), 0);
    assert.ok(Math.abs(component.getLongestLineWidth() - expected) < 1);
    assert.equal(component.getLongestLineWidth(), component.measurements.longestLineWidth);
    assert.equal(read.mock.callCount(), 1);
  });

  it("measures deferred text as soon as the wrap column can overflow", () => {
    editor.setReadOnly(true);
    expandHost();
    component.didShow();
    assert.equal(component.canScrollHorizontally(), false);
    editor.update({ softWrapMinColumn: 120, softWrapMaxColumn: 120 });
    component.updateSync();
    assert.equal(component.longestLineToMeasure, null);
    assert.equal(component.canScrollHorizontally(), true);
    assert.ok(component.getScrollWidth() > component.getScrollContainerClientWidth());
  });

  it("keeps cursor measurements out of unfocused examples and restores them on focus", (t) => {
    editor.update({ readOnly: true, keyboardInputEnabled: false });
    expandHost();
    const measure = t.mock.method(component, "requestHorizontalMeasurement");
    assert.equal(editor.getElement().prepareOffscreenLines(), true);
    component.didShow();
    assert.equal(measure.mock.callCount(), 0);
    assert.ok(editor.getElement().querySelector(".line-number:not(.dummy)"));

    component.didFocus();
    component.updateSync();
    assert.ok(measure.mock.callCount() > 0);
    assert.ok(editor.getElement().querySelector(".cursor"));
    editor.setSelectedBufferRange(
      [
        [0, 0],
        [0, 6],
      ],
      { autoscroll: false },
    );
    component.updateSync();
    assert.equal(editor.getSelectedText(), "a long");
    assert.ok(component.decorationsToRender.highlights.length > 0);
  });

  it("still measures styled cursors on unfocused examples", () => {
    editor.update({ readOnly: true, keyboardInputEnabled: false });
    editor.decorateMarker(editor.getLastCursor().getMarker(), {
      type: "cursor",
      class: "example-cursor",
    });
    expandHost();
    component.didShow();
    assert.ok(editor.getElement().querySelector(".cursor.example-cursor"));
  });

  function prepareColoredExample() {
    editor.setText("=> example");
    editor.update({ readOnly: true, keyboardInputEnabled: false });
    const element = editor.getElement();
    editor.decorateMarker(
      editor.markBufferRange([
        [0, 1],
        [0, 2],
      ]),
      {
        type: "text",
        class: "example-operator",
        style: { color: "rgb(255, 0, 0)" },
      },
    );
    expandHost();
    element.setUpdatedSynchronously(false);
    assert.equal(element.prepareOffscreenLines(), true);
    const token = element.querySelector(".line:not(.dummy) .example-operator");
    assert.equal(token.textContent, ">");
    assert.ok(element.querySelector(".line-number:not(.dummy)"));
    assert.equal(component.visible, false);
    return () => token.querySelector('span[aria-hidden="true"]');
  }

  it("prepares offscreen colors and numbers, then splits ligatures on reveal", (t) => {
    const shape = t.mock.method(component, "updateShapingBoundaries");
    const boundary = prepareColoredExample();
    const height = host.scrollHeight;
    assert.equal(boundary(), null);
    assert.equal(shape.mock.callCount(), 0);
    component.didShow();
    assert.ok(boundary());
    assert.equal(component.shapingUpdates.size, 0);
    assert.equal(host.scrollHeight, height);
  });

  for (const [name, read] of [
    ["line width", (view) => view.getLongestLineWidth()],
    ["cursor position", (view) => view.pixelPositionForScreenPosition({ row: 0, column: 1 }).left],
    ["hit testing", (view) => view.screenPositionForPixelPosition({ top: 0, left: 3 }).column],
  ]) {
    it(`finishes shaping for offscreen ${name} before reveal`, () => {
      const boundary = prepareColoredExample();
      assert.equal(boundary(), null);
      const measured = read(component);
      assert.ok(Number.isFinite(measured));
      assert.ok(boundary());
      assert.equal(component.visible, false);
      component.didShow();
      assert.equal(read(component), measured);
    });
  }

  function prepareExamples(t) {
    const other = new TextEditor({ autoHeight: true, readOnly: true });
    t.after(() => other.destroy());
    other.setText("second example", { bypassReadOnly: true });
    host.appendChild(other.getElement());
    editor.setReadOnly(true);
    expandHost();
    const views = [editor, other].map((model) => {
      const element = model.getElement();
      assert.equal(element.prepareOffscreenLines(), true);
      element.setUpdatedSynchronously(false);
      return element.getComponent();
    });
    const frames = [];
    t.mock.method(window, "requestAnimationFrame", (fn) => frames.push(fn));
    t.mock.method(window, "cancelAnimationFrame", () => {});
    return { views, frames };
  }

  function sendSyntax(view) {
    view.didChangeDisplayLayer([
      { origin: "highlight", newRange: { start: { row: 0 }, end: { row: 1 } } },
    ]);
  }

  it("coalesces colors and fold markers and measures one prepared example per frame", async (t) => {
    const { views, frames } = prepareExamples(t);
    const first = t.mock.method(views[0], "updateSync");
    const second = t.mock.method(views[1], "updateSync");
    const height = host.scrollHeight;
    const updates = views.map((view) => view.getNextUpdatePromise());
    for (const view of views) {
      view.didChangeFoldability(new Set([0]));
      sendSyntax(view);
      sendSyntax(view);
    }
    assert.equal(first.mock.callCount(), 0);
    assert.equal(second.mock.callCount(), 0);
    assert.equal(frames.length, 1);
    frames.shift()();
    assert.equal(first.mock.callCount(), 1);
    assert.equal(second.mock.callCount(), 0);
    assert.equal(frames.length, 1);
    frames.shift()();
    assert.equal(second.mock.callCount(), 1);
    assert.equal(frames.length, 0);
    await Promise.all(updates);
    assert.equal(host.scrollHeight, height);
    expectFullContentHeight();
  });

  it("reveals immediately and retires queued work on detach, even for an already copied frame", async (t) => {
    const { views, frames } = prepareExamples(t);
    const [revealed, detached] = views;
    const updates = views.map((view) => view.getNextUpdatePromise());
    views.forEach(sendSyntax);
    const stale = frames.shift();
    revealed.didShow();
    assert.equal(revealed.visible, true);
    detached.element.remove();
    await Promise.all(updates);
    const render = t.mock.method(revealed, "updateSync");
    const removed = t.mock.method(detached, "updateSync");
    stale();
    assert.equal(render.mock.callCount(), 0);
    assert.equal(removed.mock.callCount(), 0);
  });

  it("reflows and updates its content height while outside the viewport", async () => {
    expandHost();
    const wideHeight = editor.getElement().offsetHeight;
    host.style.width = "220px";
    component.didResize();

    assert.ok(editor.getElement().offsetHeight > wideHeight);
    expectFullContentHeight();
    const wrappedHeight = editor.getElement().offsetHeight;
    editor.setText(`${editor.getText()}\n${editor.getText()}`);
    await conditionPromise(() => editor.getElement().offsetHeight > wrappedHeight);
    expectFullContentHeight();
  });

  for (const layout of ["gutter", "overlay"]) {
    it(`includes horizontal overflow when fixed-column content expands offscreen with ${layout} scrollbars`, () => {
      editor.getElement().dataset.scrollbarLayout = layout;
      editor.update({ softWrapMinColumn: 80, softWrapMaxColumn: 80 });
      host.style.width = "220px";
      expandHost();
      component.updateSync();

      assert.equal(component.visible, false);
      assert.equal(editor.getSoftWrapColumn(), 80);
      assert.equal(component.canScrollHorizontally(), true);
      const height =
        editor.getScreenLineCount() * component.getLineHeight() +
        component.getHorizontalScrollbarHeight();
      assert.ok(Math.abs(editor.getElement().offsetHeight - height) < 0.5 * 10 ** -0);
      assert.ok(component.getMaxScrollLeft() > 0);
      component.setScrollLeft(component.getMaxScrollLeft());
      assert.ok(component.getScrollRight() >= component.getContentWidth());

      const offscreenHeight = host.scrollHeight;
      component.didShow();
      assert.equal(host.scrollHeight, offscreenHeight);
    });
  }

  it("shrinks previously rendered content without painting it again offscreen", async (t) => {
    expandHost();
    component.didShow();
    const oldHeight = editor.getElement().offsetHeight;
    assert.notEqual(editor.getElement().querySelector(".line:not(.dummy)"), null);
    component.didHide();
    const render = t.mock.method(component, "renderSync");

    editor.setText("Short example.");
    await conditionPromise(() => editor.getElement().offsetHeight < oldHeight);
    expectFullContentHeight();
    assert.equal(render.mock.callCount(), 0);
    const height = host.scrollHeight;
    component.didShow();
    assert.equal(host.scrollHeight, height);
    assert.ok(
      editor.getElement().querySelector(".line:not(.dummy)").textContent.includes("Short example."),
    );
  });

  it("reconciles wider gutter digits before sizing offscreen content", () => {
    expandHost();
    const oldGutterWidth = component.getGutterContainerWidth();
    editor.setText(Array.from({ length: 100 }, () => "long wrapped example ".repeat(8)).join("\n"));
    component.updateSync();

    assert.ok(component.getGutterContainerWidth() > oldGutterWidth);
    assert.equal(component.lineNumbersToRender.maxDigits, 3);
    expectFullContentHeight();
    const height = host.scrollHeight;
    component.didShow();
    assert.equal(host.scrollHeight, height);
  });

  it("fully measures custom gutters before sizing offscreen content", (t) => {
    editor.addGutter({
      name: "custom-numbers",
      type: "line-number",
      labelFn: ({ bufferRow }) => `label ${bufferRow}`,
    });
    const render = t.mock.method(component, "renderSync");
    expandHost();

    assert.notEqual(render.mock.callCount(), 0);
    expectFullContentHeight();
    const height = host.scrollHeight;
    component.didShow();
    assert.equal(host.scrollHeight, height);
  });

  it("keeps offscreen block growth in the parent's layout", async () => {
    const item = document.createElement("div");
    item.style.height = "20px";
    const decoration = editor.decorateMarker(editor.markBufferPosition([0, 0]), {
      type: "block",
      position: "after",
      item,
    });
    expandHost();
    const oldHeight = editor.getElement().offsetHeight;
    const oldScrollHeight = host.scrollHeight;
    assert.equal(component.heightsByBlockDecoration.get(decoration), 20);
    assert.equal(component.visible, false);

    item.style.height = "120px";
    await conditionPromise(
      () => component.heightsByBlockDecoration.get(decoration) === 120,
      "offscreen block resize measurement",
    );
    assert.equal(editor.getElement().offsetHeight, oldHeight + 100);
    assert.equal(host.scrollHeight, oldScrollHeight + 100);
    assert.equal(component.visible, false);
    component.didShow();
    assert.equal(host.scrollHeight, oldScrollHeight + 100);
  });

  it("ignores block resize callbacks without an eligible offscreen layout", (t) => {
    const item = document.createElement("div");
    item.style.height = "20px";
    editor.decorateMarker(editor.markBufferPosition([0, 0]), {
      type: "block",
      position: "after",
      item,
    });
    expandHost();
    assert.equal(editor.getElement().contains(item), true);
    const invalidate = t.mock.method(component, "invalidateBlockDecorationDimensions");
    const entries = [{ target: item, contentRect: { height: 120 } }];
    host.style.display = "none";
    component.didResizeBlockDecorations(entries);
    assert.equal(invalidate.mock.callCount(), 0);

    host.style.display = "block";
    editor.update({ autoHeight: false });
    component.didResizeBlockDecorations(entries);
    assert.equal(invalidate.mock.callCount(), 0);

    editor.update({ autoHeight: true });
    host.remove();
    component.didResizeBlockDecorations(entries);
    assert.equal(invalidate.mock.callCount(), 0);
  });

  it("keeps display:none and fixed-height editors suppressed", (t) => {
    const measure = t.mock.method(component, "measureDimensions");
    component.updateSync();
    assert.equal(measure.mock.callCount(), 0);
    assert.equal(component.hasInitialMeasurements, false);

    editor.update({ autoHeight: false });
    host.style.display = "block";
    component.didResize();
    component.updateSync();
    assert.equal(measure.mock.callCount(), 0);
    assert.equal(component.hasInitialMeasurements, false);
    assert.equal(component.visible, false);
  });
});
