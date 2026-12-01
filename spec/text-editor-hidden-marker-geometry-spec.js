const TextBuffer = require("../src/text-buffer");
const TextEditor = require("../src/text-editor");

describe("Screen marker notifications in hidden editors", () => {
  let editor, buffer;

  beforeEach(() => {
    buffer = new TextBuffer(("word ".repeat(36) + "\n").repeat(1000));
    editor = new TextEditor({ buffer, softWrapped: true, editorWidthInChars: 80 });
    editor.setCursorBufferPosition([900, 0], { autoscroll: false });
  });

  afterEach(() => editor.destroy());

  it("leaves a hidden wrapped index cold and coalesces screen changes at show", () => {
    const listener = jasmine.createSpy("cursor position");
    const oldScreenPosition = editor.getCursorScreenPosition();
    editor.onDidChangeCursorPosition(listener);
    editor.setVisible(false);

    editor.update({ softWrapMaxColumn: 40 });
    editor.update({ softWrapMaxColumn: 25 });

    expect(editor.displayLayer.indexedBufferRowCount).toBe(0);
    expect(listener).not.toHaveBeenCalled();

    editor.setVisible(true);

    expect(listener).toHaveBeenCalledTimes(1);
    const change = listener.calls.mostRecent().args[0];
    const newScreenPosition = editor.getCursorScreenPosition();
    expect(change.oldScreenPosition).toEqual(oldScreenPosition);
    expect(change.newScreenPosition).toEqual(newScreenPosition);
    expect(change.textChanged).toBe(false);
    expect(newScreenPosition).not.toEqual(oldScreenPosition);
  });

  it("keeps coordinate reads exact without consuming pending screen change notifications", () => {
    const listener = jasmine.createSpy("cursor position");
    const oldScreenPosition = editor.getCursorScreenPosition();
    editor.onDidChangeCursorPosition(listener);
    editor.setVisible(false);
    editor.update({ softWrapMaxColumn: 40 });
    buffer.insert([0, 0], "x");

    const screenPosition = editor.getCursorScreenPosition();

    expect(screenPosition).toEqual(editor.screenPositionForBufferPosition([900, 0]));
    expect(screenPosition).not.toEqual(oldScreenPosition);
    expect(listener).not.toHaveBeenCalled();
    editor.setVisible(true);
    expect(listener).toHaveBeenCalledTimes(1);
    const change = listener.calls.mostRecent().args[0];
    expect(change.oldScreenPosition).toEqual(oldScreenPosition);
    expect(change.newScreenPosition).toEqual(screenPosition);
  });

  it("delivers direct and text-based changes while only the owning editor is hidden", () => {
    const copy = editor.copy();
    try {
      const hidden = jasmine.createSpy("hidden cursor");
      const visible = jasmine.createSpy("visible cursor");
      editor.onDidChangeCursorPosition(hidden);
      copy.onDidChangeCursorPosition(visible);
      editor.setVisible(false);
      copy.setVisible(true);

      editor.update({ softWrapMaxColumn: 40 });
      copy.update({ softWrapMaxColumn: 30 });
      expect(hidden).not.toHaveBeenCalled();
      expect(visible).toHaveBeenCalledTimes(1);

      editor.setCursorBufferPosition([800, 0], { autoscroll: false });
      expect(hidden.calls.mostRecent().args[0].newBufferPosition).toEqual([800, 0]);
      expect(hidden.calls.mostRecent().args[0].textChanged).toBe(false);

      buffer.insert([0, 0], "prefix\n");
      expect(hidden.calls.mostRecent().args[0].newBufferPosition).toEqual([801, 0]);
      expect(hidden.calls.mostRecent().args[0].textChanged).toBe(true);
      expect(hidden.calls.count()).toBe(2);

      editor.setVisible(true);
      expect(hidden.calls.count()).toBe(2);
    } finally {
      copy.destroy();
    }
  });

  it("delivers logical marker events without warming a hidden screen index", () => {
    const marker = editor.markBufferPosition([950, 0]);
    const listener = jasmine.createSpy("logical marker");
    editor.setVisible(false);
    editor.update({ softWrapMaxColumn: 40 });
    marker.onDidChangeBufferRange(listener);
    expect(editor.displayLayer.indexedBufferRowCount).toBe(0);

    // Keep the editor's exact cursor observer off the cold suffix.
    editor.setCursorBufferPosition([0, 0], { autoscroll: false });
    editor.update({ softWrapMaxColumn: 35 });
    buffer.insert([1, 0], "prefix\n");

    expect(editor.displayLayer.indexedBufferRowCount).toBeLessThan(16);
    expect(listener).toHaveBeenCalledTimes(1);
    const change = listener.calls.mostRecent().args[0];
    expect(change.oldBufferRange).toEqual([
      [950, 0],
      [950, 0],
    ]);
    expect(change.newBufferRange).toEqual([
      [951, 0],
      [951, 0],
    ]);
    expect(change.newHeadScreenPosition).toBeUndefined();
  });

  it("publishes settled screen positions for an opt-in listener after an exact observer attaches", () => {
    editor.setCursorBufferPosition([0, 0], { autoscroll: false });
    const marker = editor.markBufferPosition([950, 0]);
    const deferred = jasmine.createSpy("deferred marker");
    const exact = jasmine.createSpy("exact marker");
    marker.onDidChange(deferred, { deferScreenPositionsWhenHidden: true });
    editor.setVisible(false);
    editor.update({ softWrapMaxColumn: 40 });

    buffer.insert([1, 0], "prefix\n");

    expect(editor.displayLayer.indexedBufferRowCount).toBeLessThan(16);
    expect(deferred).toHaveBeenCalledTimes(1);
    expect(deferred.calls.mostRecent().args[0].newHeadBufferPosition).toEqual([951, 0]);
    expect(deferred.calls.mostRecent().args[0].newHeadScreenPosition).toBeUndefined();

    marker.onDidChange(exact);
    const settled = marker.getHeadScreenPosition();
    editor.setVisible(true);

    expect(deferred).toHaveBeenCalledTimes(2);
    expect(deferred.calls.mostRecent().args[0].newHeadScreenPosition).toEqual(settled);
    expect(exact).not.toHaveBeenCalled();

    marker.setHeadBufferPosition([952, 0]);

    expect(exact).toHaveBeenCalledTimes(1);
    expect(exact.calls.mostRecent().args[0].oldHeadScreenPosition).toEqual(settled);
    expect(exact.calls.mostRecent().args[0].newHeadScreenPosition).toEqual(
      marker.getHeadScreenPosition(),
    );
  });

  it("keeps first opt-in attachment cold and supplies its first screen baseline on show", () => {
    editor.setCursorBufferPosition([0, 0], { autoscroll: false });
    editor.setVisible(false);
    editor.update({ softWrapMaxColumn: 40 });
    const marker = editor.markBufferPosition([950, 0]);
    const listener = jasmine.createSpy("deferred marker");
    marker.onDidChange(listener, { deferScreenPositionsWhenHidden: true });

    expect(editor.displayLayer.indexedBufferRowCount).toBe(0);
    expect(listener).not.toHaveBeenCalled();

    editor.setVisible(true);

    expect(listener).toHaveBeenCalledTimes(1);
    const change = listener.calls.mostRecent().args[0];
    const position = marker.getHeadScreenPosition();
    expect(change.oldHeadScreenPosition).toEqual(position);
    expect(change.newHeadScreenPosition).toEqual(position);
    expect(change.textChanged).toBe(false);
  });
});
