const TextEditor = require("../src/text-editor");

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
    jasmine.attachToDOM(element);
    const component = element.getComponent();
    component.updateSync();
    return component;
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
    expect(editor.getFirstVisibleScreenRow()).toBe(78);
    expect(sourceTop).toBeGreaterThan(
      component.getContentHeight() - component.getScrollContainerClientHeight(),
    );
    const state = JSON.parse(JSON.stringify(editor.serializeViewState()));
    expect(state.scrollAnchor.preserveScrollExtent).toBe(true);

    const copied = copy(editor);
    const copiedComponent = attach(copied, 430);
    const restored = build(editor.getText());
    restored.restoreViewState(state);
    const restoredComponent = attach(restored, 430);
    for (const next of [copiedComponent, restoredComponent]) {
      expect(next.getFirstVisibleRow()).toBe(78);
      expect(next.getScrollTop()).toBeCloseTo(sourceTop, 5);
      expect(next.props.model.getScrollPastEnd()).toBe(false);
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
    expect(attach(second).getScrollTop()).toBeCloseTo(sourceTop, 5);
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
      expect(copiedComponent.getFirstVisibleRow()).toBe(requestedRow);

      copied.setSoftWrapped(true);
      copiedComponent.updateSync();
      expect(copiedComponent.getFirstVisibleRow()).toBe(requestedRow);
    });
  }
});
