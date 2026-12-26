const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../src/text-editor");
const TextEditorElement = require("../../src/text-editor-element");

describe("TextEditorElement", () => {
  let testContent;

  beforeEach(() => {
    testContent = document.body.querySelector("#test-content");
    // Force scrollbars to be visible regardless of local system configuration
    const scrollbarStyle = document.createElement("style");
    scrollbarStyle.textContent =
      "lumine-text-editor ::-webkit-scrollbar { -webkit-appearance: none }";
    globalThis.attachToDOM(scrollbarStyle);
  });

  function buildTextEditorElement(options = {}) {
    const element = TextEditorElement.createTextEditorElement();
    element.setUpdatedSynchronously(false);
    if (options.attach !== false) globalThis.attachToDOM(element);
    return element;
  }

  it("reports hide and reveal even when the editor renders the same scroll geometry", (t) => {
    const element = buildTextEditorElement({ attach: false });
    element.style.cssText = "width:600px;height:300px";
    const observed = t.mock.fn();
    const geometryChanged = t.mock.fn();
    const subscriptions = [
      element.onDidChangeVisibility(observed),
      element.onDidChangeScrollGeometry(geometryChanged),
    ];
    try {
      assert.equal(element.isVisible(), false);
      globalThis.attachToDOM(element);
      assert.equal(element.isVisible(), true);
      assert.notEqual(geometryChanged.mock.callCount(), 0);
      geometryChanged.mock.resetCalls();

      const component = element.getComponent();
      for (let cycle = 0; cycle < 2; cycle++) {
        element.style.display = "none";
        component.didHide();
        assert.equal(element.isVisible(), false);
        element.style.removeProperty("display");
        component.didShow();
        assert.equal(element.isVisible(), true);
      }

      assert.deepEqual(
        observed.mock.calls.map((call) => call.arguments),
        [[true], [false], [true], [false], [true]],
      );
      assert.equal(geometryChanged.mock.callCount(), 0);
    } finally {
      for (const subscription of subscriptions) subscription.dispose();
      element.getModel().destroy();
      element.remove();
    }
  });

  it("reports the measured viewport on reveal after moving between window documents", async (t) => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const destination = extra.getDocument();
    const element = buildTextEditorElement({ attach: false });
    const editor = element.getModel();
    editor.update({ autoHeight: false });
    editor.setText("text\n".repeat(300));
    element.style.cssText = "width:600px;height:180px";

    const NativeIntersectionObserver = window.IntersectionObserver;
    const queuedEntries = new WeakMap();
    t.mock.method(window, "IntersectionObserver", function (callback, options) {
      const observer = new NativeIntersectionObserver(callback, options);
      queuedEntries.set(observer, callback);
      return observer;
    });

    let geometry;
    const events = [];
    const reveals = [];
    const subscriptions = [
      element.onDidChangeScrollGeometry((snapshot) => (geometry = snapshot)),
      element.onDidAttach(() => events.push("attached")),
      element.onDidDetach(() => events.push("detached")),
      element.onDidChangeVisibility((visible) => {
        events.push(visible ? "shown" : "hidden");
        if (visible) {
          reveals.push({
            document: element.ownerDocument,
            visible: element.isVisible(),
            viewportHeight: geometry?.viewportHeight,
            rows: element.getVisibleRowRange(),
          });
        }
      }),
    ];
    try {
      globalThis.attachToDOM(element);
      const retiredObserver = element.getComponent().intersectionObserver;
      element.remove();
      assert.equal(element.isVisible(), false);
      element.style.height = "360px";
      destination.body.appendChild(element);
      element.remove();
      element.style.height = "180px";
      globalThis.attachToDOM(element);

      queuedEntries.get(retiredObserver)(
        [{ target: element, intersectionRect: { width: 0, height: 0 } }],
        retiredObserver,
      );

      assert.equal(element.isVisible(), true);
      assert.deepEqual(events, [
        "shown",
        "attached",
        "detached",
        "hidden",
        "shown",
        "attached",
        "detached",
        "hidden",
        "shown",
        "attached",
      ]);
      assert.deepEqual(
        reveals.map((reveal) => reveal.document),
        [document, destination, document],
      );
      assert.equal(
        reveals.every((reveal) => reveal.visible),
        true,
      );
      const [original, moved, returned] = reveals;
      assert.ok(original.viewportHeight > 0);
      assert.ok(moved.viewportHeight > original.viewportHeight);
      assert.ok(moved.rows[1] > original.rows[1]);
      assert.deepEqual(returned, original);
    } finally {
      for (const subscription of subscriptions) subscription.dispose();
      editor.destroy();
      element.remove();
      await lumine.workspace.discardEditorWindows();
    }
  });

  it("exposes viewport row geometry before blocks without scanning document layout", (t) => {
    const element = buildTextEditorElement({ attach: false });
    const component = element.getComponent();
    component.lineTopIndex.setDefaultLineHeight(20);
    component.lineTopIndex.insertBlock("before", 2, 30);
    component.lineTopIndex.insertBlock("after", 2, 10, true);
    t.mock.method(component, "getScrollTop", () => 85);
    t.mock.method(element.getModel(), "getScreenLineCount", () => {
      throw new Error("No full layout scan");
    });
    t.mock.method(component, "updateSync", () => {
      throw new Error("No recursive render");
    });
    assert.equal(element.pixelPositionBeforeBlocksForScreenRow(2), 40);
    assert.equal(element.pixelPositionAfterBlocksForScreenRow(2), 70);
    assert.equal(element.pixelPositionAfterBlocksForScreenRow(2, { viewport: true }), -15);
    assert.equal(element.pixelPositionBeforeBlocksForScreenRow(3, { viewport: true }), 15);
    component.getScrollTop.mock.mockImplementation(() => 250608700);
    assert.equal(element.pixelPositionBeforeBlocksForScreenRow(12530436, { viewport: true }), 60);
    assert.throws(() => element.pixelPositionBeforeBlocksForScreenRow(Infinity), RangeError);
    for (const row of [-1, 0.5, Infinity])
      assert.throws(() => element.pixelPositionAfterBlocksForScreenRow(row), RangeError);
    element.getModel().destroy();
  });

  it("honors the 'mini' attribute", () => {
    testContent.innerHTML = "<lumine-text-editor mini>";
    const element = testContent.firstChild;
    assert.equal(element.getModel().isMini(), true);

    element.removeAttribute("mini");
    assert.equal(element.getModel().isMini(), false);
    assert.equal(element.getComponent().getGutterContainerWidth(), 0);

    element.setAttribute("mini", "");
    assert.equal(element.getModel().isMini(), true);
  });

  it("sets the editor to mini if the model is accessed prior to attaching the element", () => {
    const parent = document.createElement("div");
    parent.innerHTML = "<lumine-text-editor mini>";
    const element = parent.firstChild;
    assert.equal(element.getModel().isMini(), true);
  });

  it("honors the 'placeholder-text' attribute", () => {
    testContent.innerHTML = "<lumine-text-editor placeholder-text='testing'>";
    const element = testContent.firstChild;
    assert.equal(element.getModel().getPlaceholderText(), "testing");

    element.setAttribute("placeholder-text", "placeholder");
    assert.equal(element.getModel().getPlaceholderText(), "placeholder");

    element.removeAttribute("placeholder-text");
    assert.equal(element.getModel().getPlaceholderText(), null);
  });

  it("only assigns 'placeholder-text' on the model if the attribute is present", () => {
    const editor = new TextEditor({ placeholderText: "placeholder" });
    editor.getElement();
    assert.equal(editor.getPlaceholderText(), "placeholder");
  });

  it("honors the 'gutter-hidden' attribute", () => {
    testContent.innerHTML = "<lumine-text-editor gutter-hidden>";
    const element = testContent.firstChild;
    assert.equal(element.getModel().isLineNumberGutterVisible(), false);

    element.removeAttribute("gutter-hidden");
    assert.equal(element.getModel().isLineNumberGutterVisible(), true);

    element.setAttribute("gutter-hidden", "");
    assert.equal(element.getModel().isLineNumberGutterVisible(), false);
  });

  it("honors the 'readonly' attribute", async function () {
    testContent.innerHTML = "<lumine-text-editor readonly>";
    const element = testContent.firstChild;

    assert.equal(element.getComponent().isInputEnabled(), false);

    element.removeAttribute("readonly");
    assert.equal(element.getComponent().isInputEnabled(), true);

    element.setAttribute("readonly", true);
    assert.equal(element.getComponent().isInputEnabled(), false);
  });

  it("honors the text content", () => {
    testContent.innerHTML = "<lumine-text-editor>testing</lumine-text-editor>";
    const element = testContent.firstChild;
    assert.equal(element.getModel().getText(), "testing");
  });

  it("uses automatic plain text for an element-created model", async () => {
    await lumine.packages.activatePackage("language-text");
    const element = buildTextEditorElement({ attach: false });
    const editor = element.getModel();

    assert.equal(editor.getGrammar().scopeName, "text.plain");

    editor.destroy();
  });

  describe("tabIndex", () => {
    it("uses a default value of -1", () => {
      testContent.innerHTML = "<lumine-text-editor />";
      const element = testContent.firstChild;
      assert.equal(element.tabIndex, -1);
      assert.equal(element.querySelector("input").tabIndex, -1);
    });

    it("uses the custom value when given", () => {
      testContent.innerHTML = '<lumine-text-editor tabIndex="42" />';
      const element = testContent.firstChild;
      assert.equal(element.tabIndex, -1);
      assert.equal(element.querySelector("input").tabIndex, 42);
    });
  });

  describe("when the model is assigned", () => {
    it("adds the 'mini' attribute if .isMini() returns true on the model", async () => {
      const element = buildTextEditorElement();
      element.getModel().update({ mini: true });
      await lumine.views.getNextUpdatePromise();
      assert.equal(element.hasAttribute("mini"), true);
    });
  });

  describe("when the editor is attached to the DOM", () => {
    it("mounts the component and unmounts when removed from the dom", () => {
      const element = buildTextEditorElement();

      const { component } = element;
      assert.equal(component.attached, true);
      element.remove();
      assert.equal(component.attached, false);

      globalThis.attachToDOM(element);
      assert.equal(element.component.attached, true);
    });
  });

  describe("when the editor is detached from the DOM and then reattached", () => {
    it("does not render duplicate line numbers", () => {
      const editor = new TextEditor();
      editor.setText("1\n2\n3");
      const element = editor.getElement();
      globalThis.attachToDOM(element);

      const initialCount = element.querySelectorAll(".line-number").length;

      element.remove();
      globalThis.attachToDOM(element);
      assert.equal(element.querySelectorAll(".line-number").length, initialCount);
    });

    it("does not render duplicate decorations in custom gutters", () => {
      const editor = new TextEditor();
      editor.setText("1\n2\n3");
      editor.addGutter({ name: "test-gutter" });
      const marker = editor.markBufferRange([
        [0, 0],
        [2, 0],
      ]);
      editor.decorateMarker(marker, {
        type: "gutter",
        gutterName: "test-gutter",
      });
      const element = editor.getElement();

      globalThis.attachToDOM(element);
      const initialDecorationCount = element.querySelectorAll(".decoration").length;

      element.remove();
      globalThis.attachToDOM(element);
      assert.equal(element.querySelectorAll(".decoration").length, initialDecorationCount);
    });

    window.itWithDocumentFocus(
      "can be re-focused using the previous `document.activeElement`",
      () => {
        const editorElement = buildTextEditorElement();
        editorElement.focus();

        const { activeElement } = document;

        editorElement.remove();
        globalThis.attachToDOM(editorElement);
        activeElement.focus();

        assert.equal(editorElement.hasFocus(), true);
      },
    );
  });

  window.describeWithDocumentFocus("focus and blur handling", () => {
    it("proxies focus/blur events to/from the hidden input", () => {
      const element = buildTextEditorElement();
      testContent.appendChild(element);

      let blurCalled = false;
      element.addEventListener("blur", () => {
        blurCalled = true;
      });

      element.focus();
      assert.equal(blurCalled, false);
      assert.equal(element.hasFocus(), true);
      assert.equal(document.activeElement, element.querySelector("input"));

      document.body.focus();
      assert.equal(blurCalled, true);
    });

    it("doesn't trigger a blur event on the editor element when focusing an already focused editor element", () => {
      let blurCalled = false;
      const element = buildTextEditorElement();
      element.addEventListener("blur", () => {
        blurCalled = true;
      });

      testContent.appendChild(element);
      assert.equal(document.activeElement, document.body);
      assert.equal(blurCalled, false);

      element.focus();
      assert.equal(document.activeElement, element.querySelector("input"));
      assert.equal(blurCalled, false);

      element.focus();
      assert.equal(document.activeElement, element.querySelector("input"));
      assert.equal(blurCalled, false);
    });

    describe("when focused while a parent node is being attached to the DOM", () => {
      class ElementThatFocusesChild extends HTMLElement {
        connectedCallback() {
          this.firstChild.focus();
        }
      }

      window.customElements.define("element-that-focuses-child", ElementThatFocusesChild);

      it("proxies the focus event to the hidden input", () => {
        const element = buildTextEditorElement();
        const parentElement = document.createElement("element-that-focuses-child");
        parentElement.appendChild(element);
        testContent.appendChild(parentElement);
        assert.equal(document.activeElement, element.querySelector("input"));
      });
    });

    describe("if focused when invisible due to a zero height and width", () => {
      it("focuses the hidden input and does not throw an exception", () => {
        const parentElement = document.createElement("div");
        parentElement.style.position = "absolute";
        parentElement.style.width = "0px";
        parentElement.style.height = "0px";

        const element = buildTextEditorElement({ attach: false });
        parentElement.appendChild(element);
        testContent.appendChild(parentElement);

        element.focus();
        assert.equal(document.activeElement, element.component.getHiddenInput());
      });
    });
  });

  describe("::setModel", () => {
    describe("when the element does not have an editor yet", () => {
      it("uses the supplied one", () => {
        const element = buildTextEditorElement({ attach: false });
        const editor = new TextEditor();
        element.setModel(editor);
        globalThis.attachToDOM(element);
        assert.equal(editor.element, element);
        assert.equal(element.getModel(), editor);
      });
    });

    describe("when the element already has an editor", () => {
      it("unbinds it and then swaps it with the supplied one", async () => {
        const element = buildTextEditorElement({ attach: true });
        const previousEditor = element.getModel();
        assert.equal(previousEditor.element, element);

        const newEditor = new TextEditor();
        element.setModel(newEditor);
        assert.notEqual(previousEditor.element, element);
        assert.equal(newEditor.element, element);
        assert.equal(element.getModel(), newEditor);
      });
    });
  });

  describe("::onDidAttach and ::onDidDetach", () => {
    it("invokes callbacks when the element is attached and detached", (t) => {
      const element = buildTextEditorElement({ attach: false });

      const attachedCallback = t.mock.fn();
      const detachedCallback = t.mock.fn();

      element.onDidAttach(attachedCallback);
      element.onDidDetach(detachedCallback);

      globalThis.attachToDOM(element);
      assert.notEqual(attachedCallback.mock.callCount(), 0);
      assert.equal(detachedCallback.mock.callCount(), 0);

      attachedCallback.mock.resetCalls();
      element.remove();

      assert.equal(attachedCallback.mock.callCount(), 0);
      assert.notEqual(detachedCallback.mock.callCount(), 0);
    });
  });

  describe("::setUpdatedSynchronously", () => {
    it("controls whether the text editor is updated synchronously", async (t) => {
      const element = buildTextEditorElement();
      const component = element.getComponent();
      const update = t.mock.method(component, "updateSync");

      assert.equal(element.isUpdatedSynchronously(), false);

      element.getModel().setText("hello");
      assert.equal(update.mock.callCount(), 0);
      await component.getNextUpdatePromise();
      assert.notEqual(update.mock.callCount(), 0);
      assert.ok(element.textContent.includes("hello"));

      update.mock.resetCalls();
      element.setUpdatedSynchronously(true);
      element.getModel().setText("goodbye");
      assert.notEqual(update.mock.callCount(), 0);
      assert.ok(element.textContent.includes("goodbye"));
    });
  });

  describe("::getDefaultCharacterWidth", () => {
    it("returns 0 before the element is attached", () => {
      const element = buildTextEditorElement({ attach: false });
      assert.equal(element.getDefaultCharacterWidth(), 0);
    });

    it("returns the width of a character in the root scope", () => {
      const element = buildTextEditorElement();
      globalThis.attachToDOM(element);
      assert.ok(element.getDefaultCharacterWidth() > 0);
    });
  });

  describe("::getMaxScrollTop", () => {
    it("returns the maximum scroll top that can be applied to the element", async () => {
      const editor = new TextEditor();
      editor.setText("1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16");
      const element = editor.getElement();
      element.style.lineHeight = "10px";
      element.style.width = "200px";
      globalThis.attachToDOM(element);

      assert.equal(element.getMaxScrollTop(), 0);
      await editor.update({ autoHeight: false });
      assert.equal(element.component.canScrollHorizontally(), false);

      element.style.height = "100px";
      await element.getNextUpdatePromise();
      assert.equal(element.getMaxScrollTop(), 60);

      element.style.height = "120px";
      await element.getNextUpdatePromise();
      assert.equal(element.getMaxScrollTop(), 40);

      element.style.height = "200px";
      await element.getNextUpdatePromise();
      assert.equal(element.getMaxScrollTop(), 0);
    });
  });

  describe("::setScrollTop and ::setScrollLeft", () => {
    it("changes the scroll position", async () => {
      lumine.config.set("editor.softWrap", false);
      const element = buildTextEditorElement();
      element.getModel().update({ autoHeight: false });
      element.getModel().setText("lorem\nipsum\ndolor\nsit\namet");
      element.setHeight(20);
      await element.getNextUpdatePromise();
      element.setWidth(20);
      await element.getNextUpdatePromise();

      element.setScrollTop(22);
      await element.getNextUpdatePromise();
      assert.equal(element.getScrollTop(), 22);

      element.setScrollLeft(32);
      await element.getNextUpdatePromise();
      assert.equal(element.getScrollLeft(), 32);
    });
  });

  describe("on TextEditor::setMini", () => {
    it("changes the element's 'mini' attribute", async () => {
      const element = buildTextEditorElement();
      assert.equal(element.hasAttribute("mini"), false);
      element.getModel().setMini(true);
      await element.getNextUpdatePromise();
      assert.equal(element.hasAttribute("mini"), true);
      element.getModel().setMini(false);
      await element.getNextUpdatePromise();
      assert.equal(element.hasAttribute("mini"), false);
    });
  });

  describe("::intersectsVisibleRowRange(start, end)", () => {
    it("returns true if the given row range intersects the visible row range", async () => {
      const element = buildTextEditorElement();
      const editor = element.getModel();
      const horizontalScrollbarHeight = element.component.getHorizontalScrollbarHeight();

      editor.update({ autoHeight: false });
      element.getModel().setText("x\n".repeat(20));
      element.style.height = 120 + horizontalScrollbarHeight + "px";
      // Let the auto-height and text renders settle before re-measuring:
      // measuring earlier can capture the inner container's stale auto-height
      // geometry. The manual `didResize` still avoids waiting on
      // ResizeObserver, which CI can starve into leaving a smaller viewport.
      await element.getNextUpdatePromise();
      element.component.didResize();
      element.setScrollTop(80);
      await element.getNextUpdatePromise();
      // Line height (and therefore the exact visible range) depends on the
      // platform's font metrics, so derive the expected rows instead of
      // hardcoding them.
      const lineHeight = editor.getLineHeightInPixels();
      const [firstVisibleRow, lastVisibleRow] = element.getVisibleRowRange();
      assert.equal(firstVisibleRow, Math.floor(80 / lineHeight));
      assert.ok(lastVisibleRow > firstVisibleRow + 1);

      assert.equal(element.intersectsVisibleRowRange(0, firstVisibleRow), false);
      assert.equal(element.intersectsVisibleRowRange(0, firstVisibleRow + 1), true);
      assert.equal(element.intersectsVisibleRowRange(firstVisibleRow + 1, lastVisibleRow), true);
      assert.equal(element.intersectsVisibleRowRange(lastVisibleRow, lastVisibleRow + 1), false);
      assert.equal(
        element.intersectsVisibleRowRange(lastVisibleRow + 1, lastVisibleRow + 2),
        false,
      );
    });
  });

  describe("::pixelRectForScreenRange(range)", () => {
    it("returns a {top/left/width/height} object describing the rectangle between two screen positions, even if they are not on screen", async () => {
      const element = buildTextEditorElement();
      const editor = element.getModel();
      const horizontalScrollbarHeight = element.component.getHorizontalScrollbarHeight();

      editor.update({ autoHeight: false });
      element.getModel().setText("xxxxxxxxxxxxxxxxxxxxxx\n".repeat(20));
      element.style.height = 120 + horizontalScrollbarHeight + "px";
      await element.getNextUpdatePromise();
      element.setScrollTop(80);
      await element.getNextUpdatePromise();
      // The exact visible range depends on platform font metrics; just verify
      // the scroll landed where requested. The rectangle math below is already
      // derived from the editor's own metrics.
      assert.equal(
        element.getVisibleRowRange()[0],
        Math.floor(80 / editor.getLineHeightInPixels()),
      );

      const top = 2 * editor.getLineHeightInPixels();
      const bottom = 13 * editor.getLineHeightInPixels();
      const left = Math.round(3 * editor.getDefaultCharWidth());
      const right = Math.round(11 * editor.getDefaultCharWidth());

      const pixelRect = element.pixelRectForScreenRange([
        [2, 3],
        [13, 11],
      ]);

      assert.deepEqual(pixelRect.top, top);
      assert.deepEqual(pixelRect.left, left);
      assert.deepEqual(pixelRect.height, bottom + editor.getLineHeightInPixels() - top);
      assert.ok(Math.abs(pixelRect.width - (right - left)) <= 1);
    });
  });

  describe("events", () => {
    let element = null;

    beforeEach(async () => {
      lumine.config.set("editor.softWrap", false);
      element = buildTextEditorElement();
      element.getModel().update({ autoHeight: false });
      element.getModel().setText("lorem\nipsum\ndolor\nsit\namet");
      element.setHeight(20);
      await element.getNextUpdatePromise();
      element.setWidth(20);
      await element.getNextUpdatePromise();
    });

    describe("::onDidChangeScrollTop(callback)", () => {
      it("triggers even when subscribing before attaching the element", () => {
        const positions = [];
        const subscription1 = element.onDidChangeScrollTop((p) => positions.push(p));
        element.onDidChangeScrollTop((p) => positions.push(p));

        positions.length = 0;
        element.setScrollTop(10);
        assert.deepEqual(positions, [10, 10]);

        element.remove();
        globalThis.attachToDOM(element);

        positions.length = 0;
        element.setScrollTop(20);
        assert.deepEqual(positions, [20, 20]);

        subscription1.dispose();

        positions.length = 0;
        element.setScrollTop(30);
        assert.deepEqual(positions, [30]);
      });
    });

    describe("::onDidChangeScrollLeft(callback)", () => {
      it("triggers even when subscribing before attaching the element", () => {
        const positions = [];
        const subscription1 = element.onDidChangeScrollLeft((p) => positions.push(p));
        element.onDidChangeScrollLeft((p) => positions.push(p));

        positions.length = 0;
        element.setScrollLeft(10);
        assert.deepEqual(positions, [10, 10]);

        element.remove();
        globalThis.attachToDOM(element);

        positions.length = 0;
        element.setScrollLeft(20);
        assert.deepEqual(positions, [20, 20]);

        subscription1.dispose();

        positions.length = 0;
        element.setScrollLeft(30);
        assert.deepEqual(positions, [30]);
      });
    });
  });
});
