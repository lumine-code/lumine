const { describe, beforeEach, afterEach, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const { ipcRenderer } = require("electron");
const { Disposable } = require("@lumine-code/event-kit");
const ContextViewManager = require("../../../src/commands/menus/context-view-manager");
const ContextMenuManager = require("../../../src/commands/menus/context-menu-manager");
const MenuBarView = require("../../../src/commands/menus/menu-bar-view");
const SelectBoxView = require("../../../src/ui/lists/select-box-view");
const { showMenuPopup } = require("../../../src/commands/menus/menu-view");

describe("Context views above window drag regions", () => {
  let contextViews, dragStrip, target, commands;

  beforeEach(() => {
    commands = null;
    contextViews = new ContextViewManager({ document, window });
    dragStrip = document.createElement("div");
    dragStrip.style.cssText =
      "position:fixed;inset:0 0 auto;height:100px;z-index:90000;app-region:drag";
    target = document.createElement("button");
    target.style.cssText =
      "position:absolute;left:calc(50% - 100px);top:0;width:180px;height:8px;app-region:no-drag";
    dragStrip.appendChild(target);
    attachToDOM(dragStrip);
  });

  afterEach(async () => {
    try {
      // Trusted clicks change Chromium's focus modality across spec boundaries.
      // Restore keyboard modality before removing the currently focused surface.
      for (const type of ["keyDown", "keyUp"]) {
        await ipcRenderer.invoke("lumine:window", "sendInputEvent", {
          type,
          keyCode: "Shift",
        });
      }
    } finally {
      commands?.dispose();
      contextViews.destroy();
      dragStrip.remove();
    }
  });

  function manager(template = []) {
    return {
      getTemplate: () => template,
      onDidChange: () => new Disposable(),
      ensureContextViewManager: () => contextViews,
      showPopup: (options) => showMenuPopup(contextViews, options),
    };
  }

  function expectInteractiveSurface(surface, root) {
    // Trusted renderer input bypasses the operating system's caption hit test,
    // so checking the actual base stylesheet's exclusion is essential too.
    assert.equal(getComputedStyle(surface).getPropertyValue("app-region"), "no-drag");
    assert.notEqual(getComputedStyle(root).getPropertyValue("app-region"), "no-drag");
    assert.equal(getComputedStyle(dragStrip).getPropertyValue("app-region"), "drag");
    assert.equal(document.elementFromPoint(16, 20), dragStrip);
    assert.ok(surface.getBoundingClientRect().top < dragStrip.getBoundingClientRect().bottom);
  }

  async function click(element) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const rect = element.getBoundingClientRect();
    const x = Math.floor(rect.left + rect.width / 2);
    const y = Math.floor(rect.top + rect.height / 2);
    assert.ok(y < dragStrip.getBoundingClientRect().bottom);
    assert.equal(document.elementFromPoint(x, y)?.closest("[role], button"), element);
    for (const type of ["mouseMove", "mouseDown", "mouseUp"]) {
      await ipcRenderer.invoke("lumine:window", "sendInputEvent", {
        type,
        x,
        y,
        button: "left",
        clickCount: 1,
      });
    }
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }

  function registerAction() {
    const action = mock.fn();
    commands = lumine.commands.add(target, { "context-view-drag-spec:run": action });
    return action;
  }

  it("keeps application menu rows clickable over the title bar", async () => {
    const action = registerAction();
    const menuBar = new MenuBarView(
      manager([
        {
          label: "Actions",
          submenu: [{ label: "Run", command: "context-view-drag-spec:run" }],
        },
      ]),
    );
    menuBar.element.style.cssText =
      "position:absolute;left:calc(50% - 100px);top:0;height:8px;app-region:no-drag";
    dragStrip.appendChild(menuBar.element);
    target.focus();
    try {
      menuBar.openButton(menuBar.buttons[0]);
      const popup = menuBar.popup;
      assert.equal(popup.element.classList.contains("application-menu-popup"), true);
      expectInteractiveSurface(popup.rootList.element, popup.element);

      await click(popup.rootList.items[0].element);

      assert.equal(action.mock.callCount(), 1);
      assert.equal(menuBar.popup, null);
    } finally {
      menuBar.destroy();
    }
  });

  it("excludes both context menu roots and separately portaled submenus", async () => {
    const action = registerAction();
    const contextMenu = new ContextMenuManager({
      keymapManager: lumine.keymaps,
      menuManager: manager(),
    });
    const popup = contextMenu.show(target, [
      {
        label: "Actions",
        submenu: [{ label: "Run", command: "context-view-drag-spec:run" }],
      },
    ]);
    const submenu = popup.openSubmenu(popup.rootList.items[0]);
    assert.equal(submenu.element.parentElement, popup.element);
    assert.equal(submenu.element.classList.contains("context-view-surface"), false);
    expectInteractiveSurface(popup.rootList.element, popup.element);
    expectInteractiveSurface(submenu.element, popup.element);

    await click(submenu.items[0].element);

    assert.equal(action.mock.callCount(), 1);
    assert.equal(popup.element.isConnected, false);
  });

  it("keeps select-box options selectable over the title bar", async (t) => {
    const select = new SelectBoxView(manager(), {
      popupAnchor: target,
      items: ["First", "Second"],
      value: "First",
    });
    select.element.style.cssText = "position:absolute;left:50%;top:60px";
    dragStrip.appendChild(select.element);
    const changed = t.mock.fn();
    select.onDidChange(changed);
    try {
      const popup = await select.open();
      expectInteractiveSurface(popup.surface, popup.element);

      await click(select.optionElements[1]);

      assert.equal(select.value, "Second");
      assert.equal(changed.mock.callCount(), 1);
      assert.equal(select.popup, null);
    } finally {
      select.destroy();
    }
  });

  it("protects generic context surfaces without excluding the whole viewport", async (t) => {
    const clicked = t.mock.fn();
    let button;
    const popup = contextViews.show({
      anchor: target,
      render(surface) {
        button = document.createElement("button");
        button.textContent = "Run";
        button.style.cssText = "width:180px;height:28px";
        button.addEventListener("click", clicked);
        surface.appendChild(button);
      },
    });
    expectInteractiveSurface(popup.surface, popup.element);

    await click(button);

    assert.equal(clicked.mock.callCount(), 1);
    assert.equal(clicked.mock.calls.at(-1).arguments[0].isTrusted, true);
    assert.equal(popup.element.isConnected, true);
  });
});
