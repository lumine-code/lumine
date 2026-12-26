const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { buildKeydownEvent } = require("../../spec/keymap-spec-helpers/helpers");

describe("closing the active center document", () => {
  let centerItem;

  beforeEach(async (t) => {
    await lumine.reset();
    attachToDOM(lumine.workspace.getElement());
    centerItem = await lumine.workspace.open();
    t.mock.method(lumine.window, "close", () => {});
  });

  function createItem(location, { mini = false } = {}) {
    const element = document.createElement("div");
    element.tabIndex = -1;
    const input = document.createElement("input");
    input.classList.add("native-key-bindings");
    element.appendChild(input);
    const editor = mini ? lumine.workspace.buildTextEditor({ mini: true }) : null;
    if (editor) element.appendChild(lumine.views.getView(editor));
    return {
      element,
      input,
      editor,
      getTitle: () => "Dock item",
      getDefaultLocation: () => location,
      destroy() {
        editor?.destroy();
      },
    };
  }

  function pressClose(target) {
    lumine.keymaps.handleKeyboardEvent(
      buildKeydownEvent({
        key: "w",
        target,
        ctrlKey: process.platform !== "darwin",
        metaKey: process.platform === "darwin",
      }),
    );
  }

  for (const location of ["left", "right", "bottom"]) {
    it(`closes the center document from the ${location} dock's native input`, async () => {
      const firstItem = createItem(location);
      const item = createItem(location);
      await lumine.workspace.open(firstItem);
      await lumine.workspace.open(item);
      const pane = lumine.workspace.paneForItem(item);

      pressClose(item.input);

      assert.equal(centerItem.isDestroyed(), true);
      assert.deepEqual(pane.getItems(), [firstItem, item]);
      assert.equal(pane.getActiveItem(), item);
      assert.equal(lumine.workspace.paneContainerForItem(item).isVisible(), true);
      assert.ok(!(lumine.window.close.mock.callCount() > 0));
    });
  }

  it("keeps the host dock tab open when its mini editor has focus", async () => {
    const item = createItem("left", { mini: true });
    await lumine.workspace.open(item);

    pressClose(lumine.views.getView(item.editor));

    assert.equal(centerItem.isDestroyed(), true);
    assert.equal(item.editor.isDestroyed(), false);
    assert.deepEqual(lumine.workspace.getLeftDock().getPaneItems(), [item]);
    assert.equal(lumine.workspace.getLeftDock().isVisible(), true);
  });

  it("preserves the center close cancellation without closing a dock instead", async () => {
    const item = createItem("right");
    await lumine.workspace.open(item);
    const subscription = lumine.workspace.onWillDestroyPaneItem(
      ({ item: closingItem, prevent }) => {
        if (closingItem === centerItem) prevent();
      },
    );
    try {
      await lumine.commands.dispatch(item.input, "core:close");
      assert.equal(centerItem.isDestroyed(), false);
      assert.deepEqual(lumine.workspace.getRightDock().getPaneItems(), [item]);
      assert.ok(!(lumine.window.close.mock.callCount() > 0));
    } finally {
      subscription.dispose();
    }
  });

  it("closes the center document while an empty dock has focus", async () => {
    const dock = lumine.workspace.getLeftDock();
    dock.activate();

    await lumine.commands.dispatch(dock.getElement(), "core:close");

    assert.equal(centerItem.isDestroyed(), true);
    assert.equal(dock.isVisible(), true);
    assert.ok(!(lumine.window.close.mock.callCount() > 0));
  });

  it("keeps an empty dock split when closing the center document", async () => {
    const item = createItem("bottom");
    await lumine.workspace.open(item);
    const pane = lumine.workspace.paneForItem(item);
    const emptyPane = pane.splitRight();

    await lumine.commands.dispatch(emptyPane.getElement(), "core:close");

    assert.equal(centerItem.isDestroyed(), true);
    assert.equal(emptyPane.isDestroyed(), false);
    assert.deepEqual(lumine.workspace.getBottomDock().getPanes(), [pane, emptyPane]);
  });

  it("closes the center document from fixed footer controls", () => {
    const button = document.createElement("button");
    const panel = lumine.workspace.addFooterPanel({ item: button });
    try {
      pressClose(button);
      assert.equal(centerItem.isDestroyed(), true);
      assert.equal(panel.isVisible(), true);
      assert.ok(!(lumine.window.close.mock.callCount() > 0));
    } finally {
      panel.destroy();
    }
  });

  it("keeps modal cancellation separate from closing the center document", (t) => {
    const input = document.createElement("input");
    input.classList.add("native-key-bindings");
    const panel = lumine.workspace.addModalPanel({ item: input });
    const cancel = t.mock.fn(() => panel.destroy());
    const subscription = lumine.commands.add(input, "core:cancel", cancel);
    try {
      pressClose(input);
      assert.equal(centerItem.isDestroyed(), true);
      assert.ok(!(cancel.mock.callCount() > 0));
      assert.equal(panel.isVisible(), true);
      lumine.commands.dispatch(input, "core:cancel");
      assert.equal(cancel.mock.callCount(), 1);
      assert.ok(!lumine.workspace.getModalPanels().includes(panel));
    } finally {
      subscription.dispose();
      panel.destroy();
    }
  });
});
