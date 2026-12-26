const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable, Emitter } = require("@lumine-code/event-kit");
const ContextViewManager = require("../../../src/commands/menus/context-view-manager");
const ContextMenuManager = require("../../../src/commands/menus/context-menu-manager");
const MenuBarView = require("../../../src/commands/menus/menu-bar-view");
const { showMenuPopup } = require("../../../src/commands/menus/menu-view");

describe("application menu command targets", () => {
  let contextViews, menuBar, container, subscriptions, emitter;

  beforeEach(() => {
    contextViews = new ContextViewManager({ document, window });
    subscriptions = new CompositeDisposable();
    emitter = new Emitter();
    container = document.createElement("div");
    document.body.append(container);
  });

  afterEach(() => {
    menuBar?.destroy();
    contextViews.destroy();
    subscriptions.dispose();
    emitter.dispose();
    container.remove();
  });

  function createMenu(item) {
    menuBar = new MenuBarView({
      getTemplate: () => [{ label: "Actions", submenu: [item] }],
      onDidChange: (callback) => emitter.on("change", callback),
      showPopup: (options) => showMenuPopup(contextViews, options),
    });
    container.append(menuBar.element);
    return menuBar;
  }

  it("uses the new editor when the keyboard menu reopens before its focusout frame", async (t) => {
    const first = document.createElement("button");
    const second = document.createElement("button");
    container.append(first, second);
    const command = "menu-command-target:reopen";
    const handler = t.mock.fn();
    subscriptions.add(lumine.commands.add(second, command, handler));
    createMenu({ label: "Run", command });
    first.focus();
    menuBar.focus();
    second.focus();
    menuBar.openButton(menuBar.buttons[0], { selectFirst: true });

    const item = menuBar.popup.rootList.items[0];
    assert.equal(item.commandTarget, second);
    assert.equal(item.enabled, true);
    item.activate();
    await Promise.resolve();
    assert.equal(handler.mock.callCount(), 1);
    assert.equal(document.activeElement, second);
  });

  it("retires the keyboard menu without restoring focus on window blur", (t) => {
    const editor = document.createElement("button");
    container.append(editor);
    createMenu({ label: "Action" });
    editor.focus();
    menuBar.focus();
    const restore = t.mock.method(editor, "focus", () => {});

    menuBar.onWindowBlur();

    assert.equal(menuBar.temporarilyVisible, false);
    assert.equal(menuBar.previousFocus, null);
    assert.equal(menuBar.element.classList.contains("focused"), false);
    assert.equal(restore.mock.callCount(), 0);
  });

  it("keeps workspace commands available when the body had focus", async (t) => {
    let workspace = document.querySelector("lumine-workspace");
    if (!workspace) {
      // A non-HTML namespace avoids constructing another editor workspace.
      workspace = document.createElementNS("urn:menu-command-target-spec", "lumine-workspace");
      container.append(workspace);
    }
    const handler = t.mock.fn();
    subscriptions.add(lumine.commands.add(workspace, "menu-command-target:workspace", handler));
    createMenu({ label: "Workspace Action", command: "menu-command-target:workspace" });
    const input = document.createElement("button");
    container.append(input);
    input.focus();
    input.blur();
    assert.equal(document.activeElement, document.body);

    menuBar.openButton(menuBar.buttons[0], { selectFirst: true });
    const item = menuBar.popup.rootList.items[0];
    assert.equal(item.enabled, true);
    assert.equal(item.commandTarget, workspace);
    item.activate();
    await Promise.resolve();

    assert.equal(handler.mock.callCount(), 1);
    assert.equal(handler.mock.calls.at(-1).arguments[0].target, workspace);
  });

  it("uses the saved focus for an explicit focus row after the menu button takes focus", async (t) => {
    const editor = document.createElement("button");
    editor.className = "menu-command-target-editor";
    container.append(editor);
    const handler = t.mock.fn();
    subscriptions.add(
      lumine.commands.add(".menu-command-target-editor", "menu-command-target:editor", handler),
    );
    createMenu({
      label: "Editor Action",
      command: "menu-command-target:editor",
      commandTarget: "focus",
    });
    editor.focus();

    menuBar.openButton(menuBar.buttons[0], { selectFirst: true });
    const item = menuBar.popup.rootList.items[0];
    assert.equal(document.activeElement, item.element);
    assert.equal(item.enabled, true);
    assert.equal(item.commandTarget, editor);
    item.activate();
    await Promise.resolve();

    assert.equal(handler.mock.callCount(), 1);
    assert.equal(handler.mock.calls.at(-1).arguments[0].target, editor);
  });

  it("does not select another open editor when focus came from a different surface", () => {
    const editor = document.createElement("button");
    editor.className = "menu-command-target-editor";
    const tree = document.createElement("button");
    container.append(editor, tree);
    subscriptions.add(
      lumine.commands.add(".menu-command-target-editor", "menu-command-target:editor", () => {}),
    );
    createMenu({
      label: "Editor Action",
      command: "menu-command-target:editor",
      commandTarget: "focus",
    });
    tree.focus();

    menuBar.openButton(menuBar.buttons[0], { selectFirst: true });
    const item = menuBar.popup.rootList.items[0];
    assert.equal(item.commandTarget, tree);
    assert.equal(item.enabled, false);
    assert.equal(item.element.getAttribute("aria-disabled"), "true");
  });

  it("disables a submenu with no visible available action", () => {
    const target = document.createElement("button");
    target.className = "menu-command-target-editor";
    container.append(target);
    subscriptions.add(lumine.commands.add(target, "menu-command-target:available", () => {}));
    const template = {
      label: "Editor Actions",
      submenu: [
        { label: "Missing", command: "menu-command-target:missing" },
        { type: "separator" },
        { label: "Hidden", command: "menu-command-target:available", visible: false },
        { label: "Disabled", command: "menu-command-target:available", enabled: false },
      ],
    };
    createMenu(template);
    target.focus();
    menuBar.openButton(menuBar.buttons[0]);
    assert.equal(menuBar.popup.rootList.items[0].enabled, false);
    menuBar.blur();
    template.submenu.push({ label: "Available", command: "menu-command-target:available" });
    target.focus();
    menuBar.openButton(menuBar.buttons[0]);
    assert.equal(menuBar.popup.rootList.items[0].enabled, true);
  });

  it("grays a scoped command when its state declines and rechecks before execution", async (t) => {
    const target = document.createElement("button");
    container.append(target);
    let enabled = false;
    const handler = t.mock.fn();
    subscriptions.add(
      lumine.commands.add(target, "menu-command-target:conditional", {
        isAvailable: () => enabled,
        didDispatch: handler,
      }),
    );
    createMenu({ label: "Conditional", command: "menu-command-target:conditional" });
    target.focus();
    menuBar.openButton(menuBar.buttons[0]);
    assert.equal(menuBar.popup.rootList.items[0].enabled, false);
    assert.equal(menuBar.popup.rootList.items[0].element.getAttribute("aria-disabled"), "true");
    menuBar.blur();
    enabled = true;
    target.focus();
    menuBar.openButton(menuBar.buttons[0]);
    const row = menuBar.popup.rootList.items[0];
    assert.equal(row.enabled, true);
    enabled = false;
    row.activate();
    await Promise.resolve();
    assert.equal(handler.mock.callCount(), 0);
  });

  it("uses each menu row's command detail for availability and dispatch", async (t) => {
    const target = document.createElement("button");
    container.append(target);
    const detail = { allowed: true };
    const handler = t.mock.fn();
    subscriptions.add(
      lumine.commands.add(target, "menu-command-target:variant", {
        isAvailable: ({ detail }) => detail?.allowed === true,
        didDispatch: handler,
      }),
    );
    createMenu({ label: "Variant", command: "menu-command-target:variant", commandDetail: detail });
    target.focus();
    menuBar.openButton(menuBar.buttons[0]);
    const row = menuBar.popup.rootList.items[0];
    assert.equal(row.enabled, true);
    row.activate();
    await Promise.resolve();
    assert.equal(handler.mock.callCount(), 1);
    assert.equal(handler.mock.calls.at(-1).arguments[0].detail, detail);
  });

  it("refreshes open menus and closes a submenu when all its actions become unavailable", async () => {
    const target = document.createElement("button");
    container.append(target);
    let available = false;
    subscriptions.add(
      lumine.commands.add(target, "menu-command-target:live", {
        isAvailable: () => available,
        didDispatch() {},
      }),
    );
    createMenu({ label: "Live", submenu: [{ label: "Run", command: "menu-command-target:live" }] });
    target.focus();
    menuBar.openButton(menuBar.buttons[0]);
    const parent = menuBar.popup.rootList.items[0];
    assert.equal(parent.enabled, false);
    available = true;
    lumine.commands.invalidateAvailability();
    await Promise.resolve();
    assert.equal(parent.enabled, true);
    const submenu = menuBar.popup.openSubmenu(parent, { selectFirst: true });
    assert.equal(submenu.items[0].enabled, true);
    available = false;
    lumine.commands.invalidateAvailability();
    await Promise.resolve();
    assert.equal(parent.enabled, false);
    assert.equal(parent.element.getAttribute("aria-disabled"), "true");
    assert.equal(parent.open, false);
    assert.equal(menuBar.popup.lists.length, 1);
    assert.equal(menuBar.popup.commandTarget, target);
    menuBar.blur();
    // Closed popups must not retain a live registry subscription.
    lumine.commands.invalidateAvailability();
    await Promise.resolve();
  });

  it("reads each open submenu action once per refresh and skips choices until opened", async (t) => {
    const target = document.createElement("button");
    container.append(target);
    const isAvailable = t.mock.fn(() => true);
    const checked = t.mock.fn(() => false);
    const command = "menu-command-target:choice";
    subscriptions.add(
      lumine.commands.add(target, command, { isAvailable, checked, didDispatch() {} }),
    );
    createMenu({ label: "Choices", submenu: [{ label: "First", command }] });
    target.focus();
    menuBar.openButton(menuBar.buttons[0]);
    const popup = menuBar.popup;
    const parent = popup.rootList.items[0];
    assert.equal(parent.enabled, true);
    assert.equal(checked.mock.callCount(), 0);

    const submenu = popup.openSubmenu(parent);
    assert.equal(submenu.items[0].element.getAttribute("aria-checked"), "false");
    isAvailable.mock.resetCalls();
    checked.mock.resetCalls();
    checked.mock.mockImplementation(() => true);
    lumine.commands.invalidateAvailability({ target });
    await Promise.resolve();
    assert.equal(isAvailable.mock.callCount(), 1);
    assert.equal(checked.mock.callCount(), 1);
    assert.equal(submenu.items[0].element.getAttribute("aria-checked"), "true");
    assert.equal(parent.enabled, true);
  });

  it("keeps a removed session target disabled when its submenu is created later", async (t) => {
    const editor = document.createElement("button");
    editor.className = "menu-command-target-editor";
    container.append(editor);
    const handler = t.mock.fn();
    subscriptions.add(
      lumine.commands.add(".menu-command-target-editor", "menu-command-target:editor", handler),
    );
    createMenu({
      label: "Nested Actions",
      submenu: [{ label: "Editor Action", command: "menu-command-target:editor" }],
    });
    editor.focus();
    menuBar.openButton(menuBar.buttons[0], { selectFirst: true });
    const popup = menuBar.popup;
    const parentItem = popup.rootList.items[0];
    editor.remove();

    parentItem.activate();
    const item = popup.lists[1].items[0];
    assert.equal(item.commandTarget, editor);
    assert.equal(item.enabled, false);
    item.activate();
    await Promise.resolve();

    assert.equal(handler.mock.callCount(), 0);
  });

  it("retains the original focus when a pointer gesture replaces an open status menu", async (t) => {
    const editor = document.createElement("button");
    editor.className = "menu-command-target-editor";
    const status = document.createElement("button");
    status.className = "menu-command-target-status";
    container.append(editor, status);
    const handler = t.mock.fn();
    subscriptions.add(
      lumine.commands.add(".menu-command-target-editor", "menu-command-target:editor", handler),
    );
    const contextMenus = new ContextMenuManager({
      keymapManager: lumine.keymaps,
      menuManager: {
        ensureContextViewManager: () => contextViews,
        showPopup: (options) => showMenuPopup(contextViews, options),
      },
    });
    subscriptions.add(
      contextMenus.add({
        ".menu-command-target-status": {
          commandTarget: "focus",
          items: [{ label: "Editor Action", command: "menu-command-target:editor" }],
        },
      }),
    );
    editor.focus();
    const first = contextMenus.showForEvent({ target: status });
    assert.equal(first.element.contains(document.activeElement), true);

    status.dispatchEvent(new PointerEvent("pointerdown", { button: 2, bubbles: true }));
    status.dispatchEvent(new MouseEvent("mousedown", { button: 2, bubbles: true }));
    status.focus();
    const second = contextMenus.showForEvent({ target: status });
    const item = second.rootList.items[0];
    assert.equal(first.closed, true);
    assert.equal(item.commandTarget, editor);
    assert.equal(item.enabled, true);
    item.activate();
    await Promise.resolve();

    assert.equal(handler.mock.callCount(), 1);
    assert.equal(handler.mock.calls.at(-1).arguments[0].target, editor);
  });
});
