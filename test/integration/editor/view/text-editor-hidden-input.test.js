const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../../src/editor/text-editor");
const TextEditorComponent = require("../../../../src/editor/view/text-editor-component");
const { ipcRenderer } = require("electron");

// Exercises the browser default actions around the editor's hidden input with
// trusted input events, which `webContents.sendInputEvent` can generate even
// when the window is unfocused. This guards the removal of the historical
// space-character workarounds (see didTextInput): a cancelled space must not
// page-scroll anything, and typing must never move the editor's own
// containers, whose scrolling is synthetic and transform-based.
describe("TextEditorComponent hidden input", () => {
  it("inserts a trusted space without scrolling any editor container or changing the input value", async () => {
    const editor = new TextEditor({ autoHeight: false });
    editor.setText(Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n"));

    const component = new TextEditorComponent({
      model: editor,
      updatedSynchronously: true,
    });
    const element = component.element;
    element.style.height = "200px";
    element.style.width = "400px";
    element.style.font = "14px monospace";
    globalThis.attachToDOM(element);

    const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
    for (let i = 0; i < 10; i++) await frame();
    component.updateSync();

    const hiddenInput = component.refs.cursorsAndInput.refs.hiddenInput;
    hiddenInput.focus();
    for (let i = 0; i < 5; i++) await frame();

    // Scroll far away from the cursor so the hidden input sits well outside
    // the visible area: the historical failure mode was the browser
    // force-scrolling the scroll container to reveal it on input.
    editor.setCursorBufferPosition([0, 0]);
    component.updateSync();
    component.setScrollTop(2000);
    component.updateSync();

    const scrolled = [];
    for (const target of [
      component.refs.clientContainer,
      component.refs.scrollContainer,
      component.refs.content,
      component.refs.lineTiles,
    ]) {
      target.addEventListener("scroll", () => scrolled.push(target.className));
    }

    const changed = new Promise((resolve) => {
      const subscription = editor.getBuffer().onDidChange(() => {
        subscription.dispose();
        resolve();
      });
    });
    await ipcRenderer.invoke("lumine:window", "sendInputEvent", {
      type: "char",
      keyCode: " ",
    });
    await changed;
    for (let i = 0; i < 10; i++) await frame();

    assert.equal(editor.lineTextForBufferRow(0), " line 0");
    assert.equal(hiddenInput.value, "");
    // The editor's own synthetic autoscroll moves the view back to the cursor
    // via transforms; the native scroll positions of its containers must not
    // move at all.
    assert.deepEqual(scrolled, []);
    assert.equal(component.refs.clientContainer.scrollTop, 0);
    assert.equal(component.refs.clientContainer.scrollLeft, 0);
    assert.equal(component.refs.scrollContainer.scrollTop, 0);
    assert.equal(component.refs.scrollContainer.scrollLeft, 0);

    editor.destroy();
  });

  it("keeps the synthetic scroll container from acquiring a native scroll offset", async () => {
    const editor = new TextEditor({ autoHeight: false });
    editor.setText(Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n"));

    const component = new TextEditorComponent({
      model: editor,
      updatedSynchronously: true,
    });
    const element = component.element;
    element.style.height = "200px";
    element.style.width = "400px";
    element.style.font = "14px monospace";
    globalThis.attachToDOM(element);

    const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
    for (let i = 0; i < 10; i++) await frame();
    component.updateSync();

    const { scrollContainer } = component.refs;
    const firstLine = element.querySelector('.line[data-screen-row="0"]');
    const firstLineNumber = element.querySelector('.line-number[data-screen-row="0"]');
    const lineNumberTop = firstLineNumber.getBoundingClientRect().top;
    assert.equal(firstLine.getBoundingClientRect().top, lineNumberTop);

    // Chromium can perform this same native scroll while revealing the
    // focused hidden input. The editor scrolls synthetically with transforms,
    // so any native offset shears the text away from its gutter.
    scrollContainer.scrollTop = 100;

    assert.equal(scrollContainer.scrollTop, 0);
    assert.equal(firstLine.getBoundingClientRect().top, lineNumberTop);

    editor.destroy();
  });

  // The scroll shear this guards against is triggered by the browser's own focus
  // handling, which does nothing unless the document owns the focus.
  window.itWithDocumentFocus(
    "prevents a browser-forced scroll offset when the hidden input regains focus",
    async () => {
      const editor = new TextEditor({ autoHeight: false });
      editor.setText(Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n"));

      const component = new TextEditorComponent({
        model: editor,
        updatedSynchronously: true,
        rowsPerTile: 6,
      });
      const element = component.element;
      element.style.height = "200px";
      element.style.width = "400px";
      element.style.font = "14px monospace";
      globalThis.attachToDOM(element);

      const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
      for (let i = 0; i < 10; i++) await frame();
      component.updateSync();

      const hiddenInput = component.refs.cursorsAndInput.refs.hiddenInput;
      const { scrollContainer } = component.refs;

      // Keep the cursor in rendered overscan below the visible viewport. A
      // cursor outside the rendered range correctly clears its input anchor,
      // so it cannot supply an off-screen position for this focus regression.
      const cursorRow = component.getLastVisibleRow() + 2;
      editor.setCursorBufferPosition([cursorRow, 0]);
      component.updateSync();
      component.setScrollTop(0);
      component.updateSync();
      assert.notEqual(component.hiddenInputPosition, null);
      const containerRect = scrollContainer.getBoundingClientRect();
      assert.ok(hiddenInput.getBoundingClientRect().top > containerRect.bottom);

      // Browser-initiated focus (window refocus, IME, execCommand) bypasses the
      // preventScroll option our own focus() calls pass. The clipping viewport
      // must reject Chromium's attempt to reveal the off-screen input rather
      // than natively scroll and shear the transform-scrolled lines.
      hiddenInput.blur();
      hiddenInput.focus();
      for (let i = 0; i < 5; i++) await frame();

      for (const name of ["clientContainer", "scrollContainer", "content", "lineTiles"]) {
        assert.equal(component.refs[name].scrollTop, 0);
        assert.equal(component.refs[name].scrollLeft, 0);
      }
      assert.equal(component.getScrollTop(), 0);

      editor.destroy();
    },
  );
});
