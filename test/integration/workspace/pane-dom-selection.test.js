const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { copyableElement } = require("../../../spec/helpers/pane-item-fixtures");

describe("Native selections during pane moves", () => {
  let container, source, item, first, last, selection;

  beforeEach(() => {
    const workspace = lumine.workspace.getElement();
    workspace.style.cssText = "width:800px;height:500px";
    globalThis.attachToDOM(workspace);
    container = lumine.workspace.getMainWindow().getEditorContainer();
    source = container.getActivePane();
    item = copyableElement("pre");
    item.tabIndex = 0;
    item.style.userSelect = "text";
    first = document.createTextNode("alpha");
    last = document.createTextNode("omega");
    item.append(first, last);
    source.activateItem(item, { activatePane: true });
    selection = document.getSelection();
    selection.removeAllRanges();
  });

  afterEach(() => {
    selection.removeAllRanges();
    container.dismissPanePresentation();
  });

  function select(backward) {
    item.focus();
    if (backward) selection.setBaseAndExtent(last, 4, first, 1);
    else selection.setBaseAndExtent(first, 1, last, 4);
    check(backward);
  }

  function check(backward) {
    assert.ok(document.activeElement === item);
    assert.equal(selection.toString(), "lphaomeg");
    assert.ok(selection.anchorNode === (backward ? last : first));
    assert.ok(selection.focusNode === (backward ? first : last));
    assert.equal(selection.anchorOffset, backward ? 4 : 1);
    assert.equal(selection.focusOffset, backward ? 1 : 4);
  }

  for (const direction of ["up", "down", "left", "right"]) {
    it(`keeps both selection directions when splitting ${direction} and moving back`, async () => {
      select(true);
      await lumine.workspace.movePaneItem(item, { splitDirection: direction });
      check(true);
      select(false);
      await lumine.workspace.movePaneItem(item, { targetPane: source });
      check(false);
    });
  }

  it("preserves text when wrapping the pane in an axis or a temporary presentation", () => {
    select(true);
    const neighbor = source.splitRight({ activate: false });
    check(true);
    const presentation = container.presentPane(source);
    check(true);
    presentation.dispose();
    check(true);
    neighbor.destroy();
    check(true);
  });

  it("keeps the original range when the destination rejects a live item", async (t) => {
    const targetPane = source.splitRight({ activate: false });
    select(true);
    t.mock.method(targetPane, "addItem", () => {
      throw Error("Rejected move");
    });
    await assert.rejects(lumine.workspace.movePaneItem(item, { targetPane }), /Rejected move/);
    assert.ok(lumine.workspace.paneForItem(item) === source);
    assert.ok(source.getElement().contains(item));
    check(true);
  });

  for (const tag of ["input", "textarea"]) {
    it(`leaves the focused ${tag} to Chromium without querying document selection`, async (t) => {
      const field = document.createElement(tag);
      item.append(field);
      field.value = "native selection";
      field.focus();
      field.setSelectionRange(1, 8, "backward");
      const read = t.mock.method(document, "getSelection");
      await lumine.workspace.movePaneItem(item, { splitDirection: "right" });
      assert.equal(read.mock.callCount(), 0);
      assert.ok(document.activeElement === field);
      assert.equal(field.selectionStart, 1);
      assert.equal(field.selectionEnd, 8);
      assert.equal(field.selectionDirection, "backward");
    });
  }

  it("checks the native selection once before a multi-step split starts changing geometry", async (t) => {
    item.focus();
    const read = t.mock.method(document, "getSelection");
    const split = source.splitRight.bind(source);
    t.mock.method(source, "splitRight", (...args) => {
      assert.equal(read.mock.callCount(), 1);
      return split(...args);
    });
    await lumine.workspace.movePaneItem(item, { splitDirection: "right" });
    assert.equal(source.splitRight.mock.callCount(), 1);
    assert.equal(read.mock.callCount(), 1);
  });

  const updates = {
    select: "a newer selection",
    collapse: "a new caret position",
    replace: "a replaced endpoint",
    edit: "an edit of the same length",
    clear: "an explicit selection clear",
    focus: "a focus change",
  };
  for (const [action, description] of Object.entries(updates)) {
    it(`respects ${description} during reparenting`, async (t) => {
      const targetPane = source.splitRight({ activate: false });
      const parent = targetPane.getElement().itemViews;
      const move = parent.moveBefore.bind(parent);
      const outside = document.createElement("button");
      globalThis.attachToDOM(outside);
      select(false);
      t.mock.method(parent, "moveBefore", (...args) => {
        move(...args);
        if (action === "select") selection.setBaseAndExtent(last, 4, last, 1);
        if (action === "collapse") selection.collapse(last, 1);
        if (action === "replace") first.replaceWith(first.cloneNode());
        if (action === "edit") first.data = "other";
        if (action === "clear") selection.removeAllRanges();
        if (action === "focus") outside.focus();
      });
      await lumine.workspace.movePaneItem(item, { targetPane });
      assert.equal(parent.moveBefore.mock.callCount(), 1);
      if (action === "select") {
        assert.equal(selection.toString(), "meg");
        assert.equal(selection.anchorOffset, 4);
      } else if (action === "collapse") {
        assert.ok(selection.isCollapsed && selection.anchorNode === last);
        assert.equal(selection.anchorOffset, 1);
      } else assert.equal(selection.toString(), "");
    });
  }
});
