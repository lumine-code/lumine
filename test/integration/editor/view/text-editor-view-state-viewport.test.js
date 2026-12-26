const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../../src/editor/text-editor");

describe("Text editor viewport restoration", () => {
  let editors;
  const text = Array.from({ length: 240 }, (_, row) => `row-${row}`).join("\n");

  beforeEach(() => {
    editors = [];
  });

  afterEach(() => {
    for (const editor of editors) {
      editor.component?.element.remove();
      editor.destroy();
    }
  });

  function build(text) {
    const editor = new TextEditor({ autoHeight: false, scrollPastEnd: false, softWrapped: false });
    editor.setText(text);
    editors.push(editor);
    return editor;
  }

  function copy(editor) {
    const next = editor.copy();
    editors.push(next);
    return next;
  }

  function attach(editor, height = 300) {
    const element = editor.getElement();
    element.style.height = `${height}px`;
    element.style.width = "620px";
    element.setUpdatedSynchronously(false);
    globalThis.attachToDOM(element);
    const component = element.getComponent();
    component.updateSync();
    return component;
  }

  function expectViewport(component, row, offset) {
    assert.equal(component.getFirstVisibleRow(), row);
    assert.ok(
      Math.abs(component.getScrollTop() - component.pixelPositionAfterBlocksForRow(row) - offset) <
        0.5 * 10 ** -5,
    );
  }

  it("preserves temporary EOF space in copies and JSON view-state round trips", () => {
    const lines = Array.from({ length: 105 }, (_, row) => `row-${row}`);
    lines.fill("", 80, 104);
    const editor = build(lines.join("\n"));
    const component = attach(editor, 430);
    editor.getElement().setScrollTop(component.pixelPositionAfterBlocksForRow(78) + 1.25);
    component.updateSync();
    editor.collapseBlankLines();
    component.updateSync();

    const sourceTop = component.getScrollTop();
    assert.equal(editor.getFirstVisibleScreenRow(), 78);
    assert.ok(
      sourceTop > component.getContentHeight() - component.getScrollContainerClientHeight(),
    );
    const state = JSON.parse(JSON.stringify(editor.serializeViewState()));
    assert.equal(state.scrollAnchor.preserveScrollExtent, true);

    const copied = copy(editor);
    const copiedComponent = attach(copied, 430);
    const restored = build(editor.getText());
    restored.restoreViewState(state);
    const restoredComponent = attach(restored, 430);
    for (const next of [copiedComponent, restoredComponent]) {
      assert.equal(next.getFirstVisibleRow(), 78);
      assert.ok(Math.abs(next.getScrollTop() - sourceTop) < 0.5 * 10 ** -5);
      assert.equal(next.props.model.getScrollPastEnd(), false);
    }
  });

  it("inherits a pending source anchor when copying before either copy attaches", () => {
    const editor = build(text);
    const component = attach(editor);
    const sourceTop = component.pixelPositionAfterBlocksForRow(65) + 1.25;
    editor.getElement().setScrollTop(sourceTop);
    component.updateSync();

    const first = copy(editor);
    const second = copy(first);
    assert.ok(Math.abs(attach(second).getScrollTop() - sourceTop) < 0.5 * 10 ** -5);
  });

  for (const createComponent of [false, true]) {
    const preparation = createComponent ? "with a detached component" : "without a component";
    it(`follows shared-buffer edits before displaying a copy ${preparation}`, () => {
      const editor = build(text);
      const component = attach(editor);
      const topRow = 120;
      const offset = 1.25;
      editor.getElement().setScrollTop(component.pixelPositionAfterBlocksForRow(topRow) + offset);
      component.updateSync();

      const copied = copy(editor);
      if (createComponent) copied.getElement();
      assert.equal(Boolean(copied.component), createComponent);

      const addedRows = 10;
      editor.getBuffer().insert([0, 0], "prefix\n".repeat(addedRows));
      const copiedComponent = attach(copied);

      expectViewport(copiedComponent, topRow + addedRows, offset);
    });
  }

  it("keeps a copied anchor through rollback when the component is created inside the transaction", () => {
    const editor = build(text);
    const component = attach(editor);
    const topRow = 120;
    const offset = 1.25;
    editor.getElement().setScrollTop(component.pixelPositionAfterBlocksForRow(topRow) + offset);
    component.updateSync();
    const buffer = editor.getBuffer();
    const copied = copy(editor);
    assert.ok(!copied.component);

    assert.throws(
      () => {
        buffer.transact(() => {
          buffer.insert([0, 0], "prefix\n".repeat(10));
          copied.getElement();
          throw new Error("Abort copy fixture edit");
        });
      },
      { message: "Abort copy fixture edit" },
    );

    assert.ok(copied.component);
    assert.equal(buffer.getText(), text);
    expectViewport(attach(copied), topRow, offset);
  });

  it("tracks detached view restoration until display or explicit vertical navigation", () => {
    const editor = build(text);
    const component = attach(editor);
    const topRow = 120;
    const offset = 1.25;
    editor.getElement().setScrollTop(component.pixelPositionAfterBlocksForRow(topRow) + offset);
    component.updateSync();
    const state = JSON.parse(JSON.stringify(editor.serializeViewState()));
    const buffer = editor.getBuffer();
    const trackerCount = () => buffer.transactionPositions?.size ?? 0;
    const originalCount = trackerCount();
    const [restored, navigated] = Array.from({ length: 2 }, () => {
      const next = new TextEditor({ buffer, autoHeight: false, softWrapped: false });
      editors.push(next);
      next.restoreViewState(state);
      return next;
    });
    assert.equal(trackerCount(), originalCount + 2);

    const addedRows = 10;
    buffer.insert([0, 0], "prefix\n".repeat(addedRows));
    navigated.setScrollTopRow(40);
    assert.equal(trackerCount(), originalCount + 1);

    expectViewport(attach(restored), topRow + addedRows, offset);
    expectViewport(attach(navigated), 40, 0);
    assert.equal(trackerCount(), originalCount);
  });

  it("releases a pending copy position when its model is destroyed before creating a component", () => {
    const editor = build(text);
    const component = attach(editor);
    editor.setScrollTopRow(65);
    component.updateSync();
    const buffer = editor.getBuffer();
    const trackerCount = () => buffer.transactionPositions?.size ?? 0;
    const originalCount = trackerCount();

    const copied = copy(editor);
    assert.ok(!copied.component);
    assert.equal(trackerCount(), originalCount + 1);

    copied.destroy();

    assert.equal(trackerCount(), originalCount);
  });

  for (const [label, scroll] of [
    ["pixel top", (editor, component, top) => editor.getElement().setScrollTop(top)],
    [
      "pixel bottom",
      (editor, component, top) =>
        editor.getElement().setScrollBottom(top + component.getScrollContainerClientHeight()),
    ],
    ["screen row", (editor, component, top, row) => editor.setScrollTopRow(row)],
  ]) {
    it(`keeps an explicit ${label} scroll across later reflow of a copied editor`, () => {
      const editor = build(text);
      const component = attach(editor);
      editor.setScrollTopRow(65);
      component.updateSync();

      const copied = copy(editor);
      const copiedComponent = attach(copied);
      const requestedRow = 155;
      const top = copiedComponent.pixelPositionAfterBlocksForRow(requestedRow);
      scroll(copied, copiedComponent, top, requestedRow);
      copiedComponent.updateSync();
      assert.equal(copiedComponent.getFirstVisibleRow(), requestedRow);

      copied.setSoftWrapped(true);
      copiedComponent.updateSync();
      assert.equal(copiedComponent.getFirstVisibleRow(), requestedRow);
    });
  }
});
