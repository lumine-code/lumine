const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("pane split command availability", () => {
  const directions = ["up", "down", "left", "right"];
  let workspace, pane, menuRegistration, contextRegistration, popup;

  beforeEach(() => {
    workspace = lumine.workspace;
    globalThis.attachToDOM(workspace.getElement());
    pane = workspace.getCenter().getActivePane();
  });

  afterEach(async () => {
    popup?.close();
    menuRegistration?.dispose();
    contextRegistration?.dispose();
    await workspace.discardEditorWindows();
  });

  for (const direction of directions) {
    for (const action of ["copy", "move"]) {
      it(`splits an empty pane ${direction} through the split-and-${action} command`, async (t) => {
        const command = `pane:split-${direction}-and-${action}-active-item`;
        const transfer = t.mock.method(workspace, `${action}PaneItem`);
        assert.equal(lumine.commands.canDispatch(pane.getElement(), command), true);
        await lumine.commands.dispatch(pane.getElement(), command);
        const destination = workspace.getCenter().getActivePane();
        assert.equal(workspace.getCenter().getPanes().length, 2);
        assert.notEqual(destination, pane);
        assert.deepEqual(destination.getItems(), []);
        assert.deepEqual(pane.getItems(), []);
        assert.equal(
          pane.parent.orientation,
          ["left", "right"].includes(direction) ? "horizontal" : "vertical",
        );
        assert.deepEqual(
          pane.parent.children,
          ["up", "left"].includes(direction) ? [destination, pane] : [pane, destination],
        );
        assert.equal(transfer.mock.callCount(), 0);
      });
    }

    it(`still copies the active document when splitting ${direction}`, async () => {
      const editor = await workspace.open();
      editor.setText("source document");
      const command = `pane:split-${direction}-and-copy-active-item`;
      assert.equal(lumine.commands.canDispatch(editor.getElement(), command), true);
      await lumine.commands.dispatch(editor.getElement(), command);
      const copy = workspace.getCenter().getActivePaneItem();
      assert.notEqual(copy, editor);
      assert.equal(copy.getBuffer(), editor.getBuffer());
      assert.deepEqual(pane.getItems(), [editor]);
    });
  }

  it("keeps item-only move and copy unavailable in an empty pane", () => {
    for (const direction of directions)
      for (const action of ["copy", "move"])
        assert.equal(
          lumine.commands.canDispatch(pane.getElement(), `pane:${action}-active-item-${direction}`),
          false,
        );
  });

  it("does not split to copy an item that does not support copying", (t) => {
    const item = {
      element: document.createElement("div"),
      getTitle: () => "Singleton",
      copy: t.mock.fn(),
      canCopy: () => false,
    };
    pane.addItem(item);
    for (const direction of directions) {
      const command = `pane:split-${direction}-and-copy-active-item`;
      assert.equal(lumine.commands.canDispatch(pane.getElement(), command), false);
      assert.equal(lumine.commands.dispatch(pane.getElement(), command), null);
    }
    assert.deepEqual(workspace.getMainWindow().getEditorContainer().getPanes(), [pane]);
    assert.equal(item.copy.mock.callCount(), 0);
  });

  it("splits the clicked empty pane while another pane holds the active editor", async (t) => {
    const editor = await workspace.open();
    const empty = pane.splitDown({ activate: false });
    const copy = t.mock.method(workspace, "copyPaneItem");
    await lumine.commands.dispatch(empty.getElement(), "pane:split-right-and-copy-active-item");
    assert.equal(workspace.getCenter().getPanes().length, 3);
    assert.equal(workspace.getCenter().getActivePane().parent.children[0], empty);
    assert.deepEqual(pane.getItems(), [editor]);
    assert.equal(copy.mock.callCount(), 0);
  });

  it("splits the invoking empty window without using the main window's document", async () => {
    const editor = await workspace.open();
    const secondary = await workspace.openEditorWindow({ show: false });
    await lumine.commands.dispatch(secondary.getElement(), "pane:split-right-and-copy-active-item");
    assert.equal(secondary.getEditorContainer().getPanes().length, 2);
    assert.deepEqual(secondary.getEditorContainer().getPaneItems(), []);
    assert.deepEqual(workspace.getMainWindow().getEditorContainer().getPanes(), [pane]);
    assert.deepEqual(pane.getItems(), [editor]);
  });

  it("enables the four application and context menu rows for an empty pane", () => {
    menuRegistration = lumine.menu.loadPlatformItems();
    contextRegistration = lumine.contextMenu.loadPlatformItems();
    const template = lumine.menu.prepareNativeTemplate(pane.getElement());
    const { normalizeLabel } = require("../../../src/commands/menus/menu-helpers");
    const panes = template
      .find((row) => normalizeLabel(row.label) === "View")
      .submenu.find((row) => normalizeLabel(row.label) === "Panes");
    const surface = pane.getElement().querySelector(".item-views");
    popup = lumine.menu.showPopup({
      target: surface,
      anchor: surface,
      template: lumine.contextMenu.templateForElement(surface),
    });
    for (const direction of directions) {
      const command = `pane:split-${direction}-and-copy-active-item`;
      assert.equal(panes.submenu.find((row) => row.command === command)?.enabled, true);
      assert.equal(
        popup.rootList.items.find((row) => row.template.command === command)?.enabled,
        true,
      );
    }
  });
});
