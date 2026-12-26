const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../../src/editor/text-editor");
const { useEditorComponents } = require("../../../helpers/editor-component");

function createClipboardData(initialData = {}) {
  const data = new Map(Object.entries(initialData));
  return {
    getData(type) {
      return data.get(type) || "";
    },
    setData(type, value) {
      data.set(type, value);
    },
  };
}

describe("TextEditorComponent", () => {
  const { buildComponent } = useEditorComponents();

  describe("clipboard events", () => {
    it("writes linewise copy metadata to the current VS Code clipboard format", (t) => {
      const { component, editor } = buildComponent({ text: "first\nsecond" });
      editor.setCursorBufferPosition([0, 2]);
      const clipboardData = createClipboardData();
      const event = { clipboardData, preventDefault: t.mock.fn() };

      component.didCopy(event);

      assert.equal(clipboardData.getData("text/plain").replace(/\r\n/g, "\n"), "first\n");
      assert.equal(
        JSON.parse(clipboardData.getData("application/vnd.code.copymetadata")).defaultPastePayload
          .pasteOnNewLine,
        true,
      );
      assert.notEqual(event.preventDefault.mock.callCount(), 0);
    });

    it("pastes a linewise copy from another renderer at the start of the line", (t) => {
      const clipboardData = createClipboardData();
      TextEditor.clipboard
        .createDataTransferClipboard(clipboardData)
        .write("first\n", { indentBasis: 0, fullLine: true });
      TextEditor.clipboard.reset();

      const { component, editor } = buildComponent({ text: "target" });
      editor.setCursorBufferPosition([0, 3]);
      const event = { clipboardData, preventDefault: t.mock.fn() };

      // A real Ctrl+V aborts the key binding and records a pending native
      // paste operation before the browser fires the paste event. Without it,
      // Linux suppresses the event (middle-click protection), so simulate it
      // here to exercise the same cross-platform path the keystroke uses.
      component.pendingNativePasteOperation = { options: {} };
      component.didPaste(event);

      assert.equal(editor.getText().replace(/\r\n/g, "\n"), "first\ntarget");
      assert.notEqual(event.preventDefault.mock.callCount(), 0);
    });

    it("offers clipboard event data to paste providers before inserting text", (t) => {
      const { component, editor } = buildComponent({ text: "target" });
      const clipboardData = createClipboardData({ "text/plain": "replacement" });
      const provider = {
        handlePaste: t.mock.fn((context) => {
          assert.deepEqual(context.target, { type: "text-editor", editor });
          assert.equal(context.target.editor, editor);
          assert.equal(context.clipboardData, clipboardData);
          assert.deepEqual(context.clipboard.readWithMetadata(), { text: "replacement" });
          return true;
        }),
      };
      const registration = TextEditor.pasteProviderRegistry.add(provider);
      const event = { clipboardData, preventDefault: t.mock.fn() };

      // Simulate the pending operation a real Ctrl+V establishes so the paste
      // event is honored on Linux as well (see the linewise paste spec above).
      component.pendingNativePasteOperation = { options: {} };
      component.didPaste(event);

      assert.notEqual(provider.handlePaste.mock.callCount(), 0);
      assert.equal(editor.getText(), "target");
      assert.notEqual(event.preventDefault.mock.callCount(), 0);
      registration.dispose();
    });

    it("bypasses paste providers when pasting without reformatting", (t) => {
      const { component, editor } = buildComponent({ text: "target" });
      editor.setCursorBufferPosition([0, 0]);
      const clipboardData = createClipboardData({ "text/plain": "one\ttwo" });
      const provider = {
        handlePaste: t.mock.fn(() => true),
      };
      const registration = TextEditor.pasteProviderRegistry.add(provider);
      const event = { clipboardData, preventDefault: t.mock.fn() };

      component.pendingNativePasteOperation = {
        options: {
          normalizeLineEndings: false,
          autoIndent: false,
          preserveTrailingLineIndentation: true,
          skipPasteProviders: true,
        },
      };
      component.didPaste(event);

      assert.equal(provider.handlePaste.mock.callCount(), 0);
      assert.equal(editor.getText(), "one\ttwotarget");
      assert.notEqual(event.preventDefault.mock.callCount(), 0);
      registration.dispose();
    });

    it("keeps this window's copy metadata when Chromium strips the custom formats", (t) => {
      // Ctrl+Shift+V natively means "paste and match style", so Chromium
      // delivers the paste event with only text/plain. Multi-selection
      // metadata from the window's own copy must still distribute one copied
      // selection per cursor.
      const { component, editor } = buildComponent({ text: "alpha beta\ngamma delta" });
      editor.setSelectedBufferRanges([
        [
          [0, 0],
          [0, 5],
        ],
        [
          [1, 0],
          [1, 5],
        ],
      ]);
      const copyData = createClipboardData();
      component.didCopy({ clipboardData: copyData, preventDefault: () => {} });

      editor.setSelectedBufferRanges([
        [
          [0, 10],
          [0, 10],
        ],
        [
          [1, 11],
          [1, 11],
        ],
      ]);
      const strippedData = createClipboardData({
        "text/plain": copyData.getData("text/plain"),
      });
      const event = {
        clipboardData: strippedData,
        preventDefault: t.mock.fn(),
      };
      component.pendingNativePasteOperation = {
        options: {
          normalizeLineEndings: false,
          autoIndent: false,
          preserveTrailingLineIndentation: true,
          skipPasteProviders: true,
        },
      };
      component.didPaste(event);

      assert.equal(editor.getText(), "alpha betaalpha\ngamma deltagamma");
      assert.notEqual(event.preventDefault.mock.callCount(), 0);
    });

    it("prevents the browser's default processing for the event on Linux", (t) => {
      const { component } = buildComponent({ platform: "linux" });
      const event = { preventDefault: () => {} };
      t.mock.method(event, "preventDefault", () => {});

      component.didPaste(event);
      assert.notEqual(event.preventDefault.mock.callCount(), 0);
    });
  });

  describe("keyboard input", () => {
    it("handles inserted accented characters via the press-and-hold menu on macOS correctly", () => {
      const { editor, component } = buildComponent({
        text: "",
        chromeVersion: 57,
      });
      editor.insertText("x");
      editor.setCursorBufferPosition([0, 1]);

      // Simulate holding the A key to open the press-and-hold menu,
      // then closing it via ESC.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeydown({ code: "KeyA" });
      component.didKeydown({ code: "KeyA" });
      component.didKeyup({ code: "KeyA" });
      component.didKeydown({ code: "Escape" });
      component.didKeyup({ code: "Escape" });
      assert.equal(editor.getText(), "xa");
      // Ensure another "a" can be typed correctly.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeyup({ code: "KeyA" });
      assert.equal(editor.getText(), "xaa");
      editor.undo();
      assert.equal(editor.getText(), "x");

      // Simulate holding the A key to open the press-and-hold menu,
      // then selecting an alternative by typing a number.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeydown({ code: "KeyA" });
      component.didKeydown({ code: "KeyA" });
      component.didKeyup({ code: "KeyA" });
      component.didKeydown({ code: "Digit2" });
      component.didKeyup({ code: "Digit2" });
      component.didTextInput({
        data: "á",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      assert.equal(editor.getText(), "xá");
      // Ensure another "a" can be typed correctly.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeyup({ code: "KeyA" });
      assert.equal(editor.getText(), "xáa");
      editor.undo();
      assert.equal(editor.getText(), "x");

      // Simulate holding the A key to open the press-and-hold menu,
      // then selecting an alternative by clicking on it.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeydown({ code: "KeyA" });
      component.didKeydown({ code: "KeyA" });
      component.didKeyup({ code: "KeyA" });
      component.didTextInput({
        data: "á",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      assert.equal(editor.getText(), "xá");
      // Ensure another "a" can be typed correctly.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeyup({ code: "KeyA" });
      assert.equal(editor.getText(), "xáa");
      editor.undo();
      assert.equal(editor.getText(), "x");

      // Simulate holding the A key to open the press-and-hold menu,
      // cycling through the alternatives with the arrows, then selecting one of them with Enter.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeydown({ code: "KeyA" });
      component.didKeydown({ code: "KeyA" });
      component.didKeyup({ code: "KeyA" });
      component.didKeydown({ code: "ArrowRight" });
      component.didCompositionStart({ data: "" });
      component.didCompositionUpdate({ data: "à" });
      component.didKeyup({ code: "ArrowRight" });
      assert.equal(editor.getText(), "xà");
      component.didKeydown({ code: "ArrowRight" });
      component.didCompositionUpdate({ data: "á" });
      component.didKeyup({ code: "ArrowRight" });
      assert.equal(editor.getText(), "xá");
      component.didKeydown({ code: "Enter" });
      component.didCompositionUpdate({ data: "á" });
      component.didTextInput({
        data: "á",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didCompositionEnd({
        data: "á",
        target: component.refs.cursorsAndInput.refs.hiddenInput,
      });
      component.didKeyup({ code: "Enter" });
      assert.equal(editor.getText(), "xá");
      // Ensure another "a" can be typed correctly.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeyup({ code: "KeyA" });
      assert.equal(editor.getText(), "xáa");
      editor.undo();
      assert.equal(editor.getText(), "x");

      // Simulate holding the A key to open the press-and-hold menu,
      // cycling through the alternatives with the arrows, then closing it via ESC.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeydown({ code: "KeyA" });
      component.didKeydown({ code: "KeyA" });
      component.didKeyup({ code: "KeyA" });
      component.didKeydown({ code: "ArrowRight" });
      component.didCompositionStart({ data: "" });
      component.didCompositionUpdate({ data: "à" });
      component.didKeyup({ code: "ArrowRight" });
      assert.equal(editor.getText(), "xà");
      component.didKeydown({ code: "ArrowRight" });
      component.didCompositionUpdate({ data: "á" });
      component.didKeyup({ code: "ArrowRight" });
      assert.equal(editor.getText(), "xá");
      component.didKeydown({ code: "Escape" });
      component.didCompositionUpdate({ data: "a" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didCompositionEnd({
        data: "a",
        target: component.refs.cursorsAndInput.refs.hiddenInput,
      });
      component.didKeyup({ code: "Escape" });
      assert.equal(editor.getText(), "xa");
      // Ensure another "a" can be typed correctly.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeyup({ code: "KeyA" });
      assert.equal(editor.getText(), "xaa");
      editor.undo();
      assert.equal(editor.getText(), "x");

      // Simulate pressing the O key and holding the A key to open the press-and-hold menu right before releasing the O key,
      // cycling through the alternatives with the arrows, then closing it via ESC.
      component.didKeydown({ code: "KeyO" });
      component.didKeypress({ code: "KeyO" });
      component.didTextInput({
        data: "o",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeyup({ code: "KeyO" });
      component.didKeydown({ code: "KeyA" });
      component.didKeydown({ code: "KeyA" });
      component.didKeydown({ code: "ArrowRight" });
      component.didCompositionStart({ data: "" });
      component.didCompositionUpdate({ data: "à" });
      component.didKeyup({ code: "ArrowRight" });
      assert.equal(editor.getText(), "xoà");
      component.didKeydown({ code: "ArrowRight" });
      component.didCompositionUpdate({ data: "á" });
      component.didKeyup({ code: "ArrowRight" });
      assert.equal(editor.getText(), "xoá");
      component.didKeydown({ code: "Escape" });
      component.didCompositionUpdate({ data: "a" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didCompositionEnd({
        data: "a",
        target: component.refs.cursorsAndInput.refs.hiddenInput,
      });
      component.didKeyup({ code: "Escape" });
      assert.equal(editor.getText(), "xoa");
      // Ensure another "a" can be typed correctly.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeyup({ code: "KeyA" });
      editor.undo();
      assert.equal(editor.getText(), "x");

      // Simulate holding the A key to open the press-and-hold menu,
      // cycling through the alternatives with the arrows, then closing it by changing focus.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeydown({ code: "KeyA" });
      component.didKeydown({ code: "KeyA" });
      component.didKeyup({ code: "KeyA" });
      component.didKeydown({ code: "ArrowRight" });
      component.didCompositionStart({ data: "" });
      component.didCompositionUpdate({ data: "à" });
      component.didKeyup({ code: "ArrowRight" });
      assert.equal(editor.getText(), "xà");
      component.didKeydown({ code: "ArrowRight" });
      component.didCompositionUpdate({ data: "á" });
      component.didKeyup({ code: "ArrowRight" });
      assert.equal(editor.getText(), "xá");
      component.didCompositionUpdate({ data: "á" });
      component.didTextInput({
        data: "á",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didCompositionEnd({
        data: "á",
        target: component.refs.cursorsAndInput.refs.hiddenInput,
      });
      assert.equal(editor.getText(), "xá");
      // Ensure another "a" can be typed correctly.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeyup({ code: "KeyA" });
      assert.equal(editor.getText(), "xáa");
      editor.undo();
      assert.equal(editor.getText(), "x");
    });
  });
});
