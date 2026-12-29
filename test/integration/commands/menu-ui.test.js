const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const specClock = require("../../../spec/helpers/test-clock")();
const { Emitter } = require("@lumine-code/event-kit");
const ContextViewManager = require("../../../src/commands/menus/context-view-manager");
const { showMenuPopup } = require("../../../src/commands/menus/menu-view");
const MenuBarView = require("../../../src/commands/menus/menu-bar-view");
const SelectBoxView = require("../../../src/ui/lists/select-box-view");
const ContextMenuManager = require("../../../src/commands/menus/context-menu-manager");

describe("HTML menu UI", () => {
  let contextViews, target;

  beforeEach(() => {
    contextViews = new ContextViewManager({ document, window });
    target = document.createElement("button");
    document.body.appendChild(target);
  });

  afterEach(() => {
    contextViews.destroy();
    target.remove();
  });

  it("anchors and clamps a context view inside the viewport", (t) => {
    const targetBounds = {
      left: window.innerWidth - 5,
      right: window.innerWidth - 1,
      top: window.innerHeight - 5,
      bottom: window.innerHeight - 1,
      width: 4,
      height: 4,
    };
    t.mock.method(target, "getBoundingClientRect", () => targetBounds);
    const handle = contextViews.show({
      anchor: target,
      render(surface) {
        const surfaceBounds = { width: 120, height: 80 };
        t.mock.method(surface, "getBoundingClientRect", () => surfaceBounds);
      },
    });
    assert.ok(parseFloat(handle.surface.style.left) < window.innerWidth - 120);
    assert.ok(parseFloat(handle.surface.style.top) < window.innerHeight - 80);
    assert.equal(handle.surface.dataset.placement, "above");
  });

  it("keeps a fixed popup below its anchor and scrolls in the remaining space", (t) => {
    const bottom = window.innerHeight - 40;
    const targetBounds = {
      left: 20,
      right: 220,
      top: bottom - 28,
      bottom,
      width: 200,
      height: 28,
    };
    t.mock.method(target, "getBoundingClientRect", () => targetBounds);
    const handle = contextViews.show({
      anchor: target,
      placement: "below",
      fixedPlacement: true,
      render(surface) {
        const surfaceBounds = { width: 200, height: 300 };
        t.mock.method(surface, "getBoundingClientRect", () => surfaceBounds);
      },
    });
    assert.equal(handle.surface.dataset.placement, "below");
    assert.equal(handle.surface.style.top, `${bottom + 2}px`);
    assert.equal(handle.surface.style.maxHeight, "30px");
  });

  it("renders a command menu and dispatches against its explicit target", async () => {
    let dispatchCount = 0;
    const commands = lumine.commands.add(target, {
      "menu-ui-spec:run": () => dispatchCount++,
    });
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      target,
      template: [{ label: "Run", command: "menu-ui-spec:run" }],
    });
    popup.element.querySelector(".menu-item").click();
    await Promise.resolve();
    assert.equal(dispatchCount, 1);
    assert.equal(popup.element.isConnected, false);
    commands.dispose();
  });

  it("uses the pre-menu focus for status commands without changing the clicked context", async () => {
    const container = document.createElement("div");
    container.className = "menu-ui-command-workspace";
    const editor = document.createElement("div");
    editor.className = "menu-ui-command-editor";
    editor.tabIndex = -1;
    const tree = document.createElement("div");
    tree.className = "menu-ui-command-tree";
    tree.tabIndex = -1;
    target.className = "menu-ui-status-trigger";
    container.append(editor, tree, target);
    document.body.append(container);
    const contextMenu = new ContextMenuManager({
      keymapManager: lumine.keymaps,
      menuManager: {
        ensureContextViewManager: () => contextViews,
        showPopup: (options) => showMenuPopup(contextViews, options),
      },
    });
    const calls = [];
    const editorCommand = lumine.commands.add(".menu-ui-command-editor", {
      "menu-ui-spec:editor-action": (event) => calls.push(event.target),
    });
    const globalCommand = lumine.commands.add(".menu-ui-command-workspace", {
      "menu-ui-spec:workspace-action": () => {},
    });
    const contextualCommand = lumine.commands.add(target, {
      "menu-ui-spec:status-action": () => {},
    });
    const bindings = lumine.keymaps.add("menu-ui-focus-status", {
      ".menu-ui-command-editor": { "ctrl-k": "menu-ui-spec:editor-action" },
    });
    const menu = contextMenu.add({
      ".menu-ui-status-trigger": {
        commandTarget: "focus",
        items: [
          {
            label: "Editor",
            command: "menu-ui-spec:editor-action",
            created(event) {
              assert.equal(event.target, target);
            },
          },
          { label: "Workspace", command: "menu-ui-spec:workspace-action" },
          {
            label: "Workspace in Editor",
            command: "menu-ui-spec:workspace-action",
            scope: ".menu-ui-command-editor",
          },
          {
            label: "Status Control",
            command: "menu-ui-spec:status-action",
            commandTarget: "context",
          },
        ],
      },
    });
    try {
      for (const origin of [tree, editor]) {
        origin.focus();
        target.dispatchEvent(new MouseEvent("mousedown", { button: 2, bubbles: true }));
        target.focus();
        const popup = contextMenu.showForEvent({ target });
        const [local, global, narrowed, contextual] = popup.rootList.items;
        assert.equal(popup.element.contains(document.activeElement), true);
        assert.equal(local.enabled, origin === editor);
        assert.equal(local.element.getAttribute("aria-disabled"), origin === tree ? "true" : null);
        assert.equal(global.enabled, true);
        assert.equal(narrowed.enabled, origin === editor);
        assert.equal(contextual.enabled, true);
        assert.equal(
          local.keystrokeElement.textContent,
          origin === tree ? "" : process.platform === "darwin" ? "⌃K" : "Ctrl+K",
        );
        if (origin === editor) {
          local.element.click();
          await Promise.resolve();
        } else {
          popup.close({ cancelled: true });
        }
        assert.equal(document.activeElement, origin);
      }
      assert.deepEqual(calls, [editor]);
    } finally {
      menu.dispose();
      bindings.dispose();
      editorCommand.dispose();
      globalCommand.dispose();
      contextualCommand.dispose();
      container.remove();
    }
  });

  it("keeps the clicked surface as the target of an ordinary context menu", async () => {
    const editor = document.createElement("div");
    editor.className = "menu-ui-inactive-editor";
    const content = document.createElement("span");
    editor.append(content);
    document.body.append(editor);
    target.focus();
    const calls = [];
    const commands = lumine.commands.add(".menu-ui-inactive-editor", {
      "menu-ui-spec:context-action": (event) => calls.push(event.target),
    });
    const contextMenu = new ContextMenuManager({
      keymapManager: lumine.keymaps,
      menuManager: {
        ensureContextViewManager: () => contextViews,
        showPopup: (options) => showMenuPopup(contextViews, options),
      },
    });
    const menu = contextMenu.add({
      ".menu-ui-inactive-editor": [
        { label: "Context Action", command: "menu-ui-spec:context-action" },
      ],
    });
    try {
      const popup = contextMenu.showForEvent({ target: content });
      assert.equal(popup.rootList.items[0].enabled, true);
      popup.rootList.items[0].element.click();
      await Promise.resolve();
      assert.deepEqual(calls, [content]);
    } finally {
      commands.dispose();
      menu.dispose();
      editor.remove();
    }
  });

  it("rechecks the same command target when its handler or surface disappears", async (t) => {
    for (const removeTarget of [false, true]) {
      const action = t.mock.fn();
      const commands = lumine.commands.add(target, { "menu-ui-spec:removed": action });
      const popup = showMenuPopup(contextViews, {
        target,
        anchor: target,
        template: [{ label: "Removed", command: "menu-ui-spec:removed" }],
      });
      const item = popup.rootList.items[0];
      assert.equal(item.enabled, true);
      if (removeTarget) target.remove();
      else commands.dispose();
      item.element.click();
      await Promise.resolve();
      assert.equal(action.mock.callCount(), 0);
      commands.dispose();
      document.body.appendChild(target);
    }
  });

  it("cancels a context menu on native caption input without synthesizing mouse input", (t) => {
    target.focus();
    const action = t.mock.fn();
    const commands = lumine.commands.add(target, { "menu-ui-spec:caption-action": action });
    const mouseDown = t.mock.fn();
    window.addEventListener("mousedown", mouseDown);
    let closeEvent;
    try {
      const popup = showMenuPopup(contextViews, {
        anchor: target,
        target,
        autoSelectFirstItem: true,
        template: [{ label: "Run", command: "menu-ui-spec:caption-action" }],
      });
      popup.onDidClose((event) => (closeEvent = event));
      assert.equal(popup.element.contains(document.activeElement), true);
      const event = new Event("lumine:native-caption-mousedown", { cancelable: true });

      assert.equal(window.dispatchEvent(event), true);

      assert.equal(popup.element.isConnected, false);
      assert.equal(contextViews.activeHandle, null);
      assert.deepEqual(closeEvent, { cancelled: true, restoreFocus: true });
      assert.equal(document.activeElement, target);
      assert.equal(action.mock.callCount(), 0);
      assert.equal(mouseDown.mock.callCount(), 0);
      assert.equal(event.defaultPrevented, false);
    } finally {
      window.removeEventListener("mousedown", mouseDown);
      commands.dispose();
    }
  });

  it("shows keyboard shortcuts without extra mouse shortcut labels", () => {
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      target,
      template: [
        {
          label: "Run",
          command: "menu-ui-spec:run",
          mouseBindingLabel: "cmdorctrl+LMB",
          keyBindingLabel: "Ctrl+K",
        },
      ],
    });
    assert.equal(popup.element.querySelector(".menu-item-keystroke").textContent, "Ctrl+K");
  });

  it("infers shortcuts only for plain commands and preserves variant dispatch details", async () => {
    target.classList.add("menu-ui-binding-target");
    const bindings = lumine.keymaps.add("menu-ui-spec", {
      ".menu-ui-binding-target": { "ctrl-k": "menu-ui-spec:run" },
    });
    const details = [];
    const commands = lumine.commands.add(target, {
      "menu-ui-spec:run": (event) => details.push(event.detail),
    });
    const detail = { redistribute: true };
    try {
      const popup = showMenuPopup(contextViews, {
        anchor: target,
        target,
        template: [
          { label: "Run", command: "menu-ui-spec:run" },
          { label: "Run with Options", command: "menu-ui-spec:run", commandDetail: detail },
          {
            label: "Variants",
            submenu: [
              {
                label: "Nested Variant",
                command: "menu-ui-spec:run",
                commandDetail: { sequentize: true },
              },
              {
                label: "Explicit Shortcut",
                command: "menu-ui-spec:run",
                commandDetail: detail,
                keyBindingLabel: "Custom",
              },
            ],
          },
        ],
      });
      assert.equal(
        popup.rootList.items[0].keystrokeElement.textContent,
        process.platform === "darwin" ? "⌃K" : "Ctrl+K",
      );
      assert.equal(popup.rootList.items[1].keystrokeElement.textContent, "");
      const submenu = popup.openSubmenu(popup.rootList.items[2]);
      assert.deepEqual(
        submenu.items.map((item) => item.keystrokeElement.textContent),
        ["", "Custom"],
      );
      popup.rootList.items[1].element.click();
      await Promise.resolve();
      assert.deepEqual(details, [detail]);
    } finally {
      commands.dispose();
      bindings.dispose();
    }
  });

  it("resolves shortcut mappings once per target and refreshes them for the next popup", (t) => {
    target.className = "menu-ui-binding-cache";
    const commands = lumine.commands.add(target, { "menu-ui-spec:cached-action": () => {} });
    const original = lumine.keymaps.add("menu-ui-binding-cache-default", {
      ".menu-ui-binding-cache": { "ctrl-j": "menu-ui-spec:cached-action" },
    });
    const lookup = t.mock.method(lumine.keymaps, "findKeyBindings");
    const options = {
      target,
      anchor: target,
      template: [
        { label: "First", command: "menu-ui-spec:cached-action" },
        { label: "Alias", command: "menu-ui-spec:cached-action" },
        {
          label: "Nested",
          submenu: [{ label: "Action", command: "menu-ui-spec:cached-action" }],
        },
      ],
    };
    let override;
    try {
      const popup = showMenuPopup(contextViews, options);
      popup.openSubmenu(popup.rootList.items[2]);
      assert.equal(lookup.mock.callCount(), 1);
      popup.close();
      override = lumine.keymaps.add("menu-ui-binding-cache-user", {
        ".menu-ui-binding-cache": { "ctrl-u": "menu-ui-spec:cached-action" },
      });
      const next = showMenuPopup(contextViews, options);
      assert.equal(lookup.mock.callCount(), 2);
      assert.equal(
        next.rootList.items[0].keystrokeElement.textContent,
        process.platform === "darwin" ? "⌃U" : "Ctrl+U",
      );
      next.close();
    } finally {
      override?.dispose();
      original.dispose();
      commands.dispose();
    }
  });

  it("shows an equivalent contextual shortcut while dispatching to the original tile", async () => {
    const editor = document.createElement("div");
    editor.classList.add("menu-ui-editor-scope");
    document.body.appendChild(editor);
    target.classList.add("menu-ui-tile-scope");
    const bindings = lumine.keymaps.add("menu-ui-contextual-shortcuts", {
      ".menu-ui-editor-scope": { "ctrl-r": "menu-ui-spec:public-action" },
      ".menu-ui-tile-scope": { "ctrl-k": "menu-ui-spec:contextual-wrapper" },
    });
    const dispatched = [];
    const commands = lumine.commands.add(target, {
      "menu-ui-spec:contextual-wrapper": (event) =>
        dispatched.push({ target: event.target, detail: event.detail }),
    });
    const detail = { editorId: "captured-editor" };
    try {
      const popup = showMenuPopup(contextViews, {
        target,
        anchor: target,
        template: [
          {
            label: "Captured Action",
            command: "menu-ui-spec:contextual-wrapper",
            commandDetail: detail,
            keyBindingCommand: "menu-ui-spec:public-action",
            keyBindingTarget: () => editor,
          },
          {
            label: "No Editor",
            command: "menu-ui-spec:contextual-wrapper",
            keyBindingTarget: () => null,
          },
          {
            label: "Prepared without a Shortcut",
            command: "menu-ui-spec:contextual-wrapper",
            keyBindingLabel: "",
          },
        ],
      });
      assert.deepEqual(
        popup.rootList.items.map((item) => item.keystrokeElement.textContent),
        [process.platform === "darwin" ? "⌃R" : "Ctrl+R", "", ""],
      );
      popup.rootList.items[0].element.click();
      await Promise.resolve();
      assert.deepEqual(dispatched, [{ target, detail }]);
    } finally {
      commands.dispose();
      bindings.dispose();
      editor.remove();
    }
  });

  it("uses tooltip binding options and the same winning user shortcut", () => {
    const editor = document.createElement("div");
    editor.id = "menu-tooltip-shared-editor";
    editor.classList.add("menu-tooltip-shared-scope");
    document.body.appendChild(editor);
    const original = lumine.keymaps.add("menu-tooltip-original", {
      ".menu-tooltip-shared-scope": { "ctrl-j": "menu-ui-spec:shared-action" },
    });
    const user = lumine.keymaps.add("menu-tooltip-user", {
      ".menu-tooltip-shared-scope": { "ctrl-u": "menu-ui-spec:shared-action" },
    });
    const options = {
      keyBindingCommand: "menu-ui-spec:shared-action",
      keyBindingTarget(invokingElement) {
        assert.equal(invokingElement, this);
        return this.ownerDocument.getElementById("menu-tooltip-shared-editor");
      },
    };
    const tooltip = lumine.tooltips.add(target, { title: "Action", html: false, ...options });
    try {
      const [tip] = lumine.tooltips.findTooltips(target);
      const title = document.createElement("div");
      title.innerHTML = tip.getTitle();
      const label = title.querySelector(".keystroke").textContent;
      assert.equal(label, process.platform === "darwin" ? "⌃U" : "Ctrl+U");
      const popup = showMenuPopup(contextViews, {
        target,
        anchor: target,
        template: [{ label: "Action", command: "menu-ui-spec:shared-action", ...options }],
      });
      assert.equal(popup.rootList.items[0].keystrokeElement.textContent, label);
      popup.close();
      const unscoped = lumine.tooltips.add(target, {
        title: "Action",
        html: false,
        keyBindingCommand: options.keyBindingCommand,
      });
      try {
        const tipWithoutTarget = lumine.tooltips.findTooltips(target).at(-1);
        title.innerHTML = tipWithoutTarget.getTitle();
        const withoutTarget = showMenuPopup(contextViews, {
          anchor: target,
          template: [{ label: "Action", command: options.keyBindingCommand }],
        });
        // An unscoped tooltip can describe any binding. A command menu keeps
        // the real focus target and cannot advertise a different surface's key.
        assert.equal(withoutTarget.rootList.items[0].keystrokeElement.textContent, "");
        withoutTarget.close();
      } finally {
        unscoped.dispose();
      }
      for (const keyBindingTarget of [null, () => null]) {
        const suppressed = lumine.tooltips.add(target, {
          title: "Action",
          html: false,
          keyBindingCommand: options.keyBindingCommand,
          keyBindingTarget,
        });
        try {
          title.innerHTML = lumine.tooltips.findTooltips(target).at(-1).getTitle();
          assert.equal(title.querySelector(".keystroke"), null);
          const withoutEditor = showMenuPopup(contextViews, {
            target,
            anchor: target,
            template: [{ label: "Action", command: options.keyBindingCommand, keyBindingTarget }],
          });
          assert.equal(withoutEditor.rootList.items[0].keystrokeElement.textContent, "");
          withoutEditor.close();
        } finally {
          suppressed.dispose();
        }
      }
    } finally {
      tooltip.dispose();
      user.dispose();
      original.dispose();
      editor.remove();
    }
  });

  for (const visible of [false, true]) {
    it(`cancels a ${visible ? "visible" : "pending"} tooltip while a context menu is open`, () => {
      const tooltip = lumine.tooltips.add(target, { title: "Toolbar action" });
      const delay = lumine.tooltips.hoverDefaults.delay.show;
      let popup;
      try {
        // A fresh pointer action also clears follow-through from earlier tooltips.
        target.click();
        target.dispatchEvent(new MouseEvent("mouseenter"));
        specClock.tick(visible ? delay : delay - 1);
        if (visible) assert.equal(document.querySelector(".tooltip").textContent, "Toolbar action");
        else assert.equal(document.querySelector(".tooltip"), null);

        popup = showMenuPopup(contextViews, {
          target,
          anchor: target,
          template: [{ label: "Action", command: "spec:action" }],
        });
        assert.equal(document.querySelector(".tooltip"), null);

        target.dispatchEvent(new MouseEvent("mouseleave"));
        target.dispatchEvent(new MouseEvent("mouseenter"));
        specClock.tick(delay);
        assert.equal(document.querySelector(".tooltip"), null);

        popup.close();
        specClock.tick(delay);
        assert.equal(document.querySelector(".tooltip"), null);
        target.dispatchEvent(new MouseEvent("mouseleave"));
        target.dispatchEvent(new MouseEvent("mouseenter"));
        specClock.tick(delay - 1);
        assert.equal(document.querySelector(".tooltip"), null);
        specClock.tick(1);
        assert.equal(document.querySelector(".tooltip").textContent, "Toolbar action");
      } finally {
        popup?.close();
        tooltip.dispose();
      }
    });
  }

  it("suppresses tooltips while opening and switching application menus", () => {
    const emitter = new Emitter();
    const menuBar = new MenuBarView({
      getTemplate: () => [
        { label: "&File", submenu: [{ label: "Open", command: "core:open" }] },
        { label: "&Edit", submenu: [{ label: "Undo", command: "core:undo" }] },
      ],
      onDidChange: (callback) => emitter.on("change", callback),
      showPopup: (options) => showMenuPopup(contextViews, options),
    });
    document.body.appendChild(menuBar.element);
    const tooltip = lumine.tooltips.add(target, { title: "Toolbar action" });
    const delay = lumine.tooltips.hoverDefaults.delay.show;
    try {
      target.click();
      target.dispatchEvent(new MouseEvent("mouseenter"));
      specClock.tick(delay);
      assert.equal(document.querySelector(".tooltip").textContent, "Toolbar action");

      const [fileButton, editButton] = menuBar.visibleButtons();
      menuBar.openButton(fileButton);
      assert.equal(document.querySelector(".tooltip"), null);
      target.dispatchEvent(new MouseEvent("mouseleave"));
      target.dispatchEvent(new MouseEvent("mouseenter"));
      specClock.tick(delay);
      assert.equal(document.querySelector(".tooltip"), null);

      editButton.element.dispatchEvent(new MouseEvent("mouseenter"));
      assert.equal(menuBar.activeButton, editButton);
      assert.notEqual(menuBar.popup, null);
      target.dispatchEvent(new MouseEvent("mouseleave"));
      target.dispatchEvent(new MouseEvent("mouseenter"));
      specClock.tick(delay);
      assert.equal(document.querySelector(".tooltip"), null);

      menuBar.blur();
      target.dispatchEvent(new MouseEvent("mouseleave"));
      target.dispatchEvent(new MouseEvent("mouseenter"));
      specClock.tick(delay - 1);
      assert.equal(document.querySelector(".tooltip"), null);
      specClock.tick(1);
      assert.equal(document.querySelector(".tooltip").textContent, "Toolbar action");
    } finally {
      menuBar.destroy();
      tooltip.dispose();
      emitter.dispose();
    }
  });

  it("reserves an indicator column only for checkbox and radio rows", () => {
    const style = document.createElement("style");
    style.textContent = require("node:fs").readFileSync(
      require("node:path").join(
        require("node:path").resolve(__dirname, "../../../spec"),
        "../static/lumine-ui/styles/menus.css",
      ),
      "utf8",
    );
    document.head.appendChild(style);
    try {
      const popup = showMenuPopup(contextViews, {
        anchor: target,
        template: [
          { label: "Plain" },
          { label: "Checkbox", type: "checkbox", checked: true },
          { label: "Radio", type: "radio", checked: true },
        ],
      });
      const rows = [...popup.element.querySelectorAll(".menu-item")];
      const positions = rows.map(
        (row) => row.querySelector(".menu-item-name").getBoundingClientRect().left,
      );
      assert.equal(positions[1], positions[2]);
      assert.equal(positions[1] - positions[0], 26);
      assert.equal(parseFloat(getComputedStyle(rows[0]).paddingLeft), 14);
      const marker = rows[1].querySelector(".menu-item-indicator");
      assert.ok(marker.getBoundingClientRect().right < positions[1]);
      assert.equal(marker.getAttribute("aria-hidden"), "true");
      assert.equal(rows[1].getAttribute("role"), "menuitemcheckbox");
      assert.equal(rows[2].getAttribute("role"), "menuitemradio");
    } finally {
      style.remove();
    }
  });

  it("shows typed unchecked controls and keeps stored state separate from navigation", () => {
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      template: [
        { label: "Off", type: "checkbox" },
        { label: "On", type: "checkbox", checked: true },
        { label: "Mixed", type: "checkbox", checked: "mixed" },
        { label: "First", type: "radio", checked: false },
        { label: "Second", type: "radio", checked: true, enabled: false },
      ],
    });
    const [off, on, mixed, first, second] = popup.rootList.items;
    assert.equal(off.element.getAttribute("aria-checked"), "false");
    assert.equal(off.indicatorElement.dataset.checked, "false");
    assert.ok(off.indicatorElement.getBoundingClientRect().width >= 16);
    assert.equal(mixed.indicatorElement.dataset.checked, "mixed");
    assert.equal(first.indicatorElement.classList.contains("choice-control-radio"), true);
    assert.equal(second.indicatorElement.dataset.checked, "true");
    assert.equal(second.indicatorElement.dataset.disabled, "true");
    popup.rootList.selectItem(off, { focus: true });
    assert.equal(off.element.classList.contains("selected"), true);
    assert.equal(off.element.getAttribute("aria-checked"), "false");
    assert.equal(on.element.getAttribute("aria-checked"), "true");
    assert.equal(popup.element.querySelector("input"), null);
  });

  it("refreshes checked command aliases in an open menu and removes retired state", async () => {
    let checked = false;
    const registration = lumine.commands.add(target, {
      "menu-ui-spec:choice": { checked: () => checked, didDispatch() {} },
    });
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      target,
      template: [{ label: "Choice", command: "menu-ui-spec:choice" }],
    });
    try {
      const item = popup.rootList.items[0];
      assert.equal(item.element.getAttribute("aria-checked"), "false");
      checked = true;
      lumine.commands.invalidateAvailability({ target });
      await Promise.resolve();
      assert.equal(item.element.getAttribute("aria-checked"), "true");
      assert.equal(item.indicatorElement.dataset.checked, "true");
      registration.dispose();
      await Promise.resolve();
      assert.equal(item.element.getAttribute("role"), "menuitem");
      assert.equal(item.element.hasAttribute("aria-checked"), false);
      assert.equal(item.indicatorElement, null);
    } finally {
      registration.dispose();
    }
  });

  it("refreshes an open recent-project menu after removing an entry with RMB", async (t) => {
    const paths = ["C:\\projects\\one"];
    const remainingPaths = ["C:\\projects\\two"];
    const removeProject = t.mock.method(lumine.history, "removeProject", async () => undefined);
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      template: [
        {
          label: paths[0],
          command: "application:reopen-project",
          commandDetail: { paths },
        },
        {
          label: remainingPaths[0],
          command: "application:reopen-project",
          commandDetail: { paths: remainingPaths },
        },
      ],
    });
    const item = popup.element.querySelector(".menu-item");
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    popup.rootList.selectItem(popup.rootList.items[0], { focus: true });

    item.dispatchEvent(event);
    item.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await popup.rootList.items[0].removalPromise;

    assert.equal(event.defaultPrevented, true);
    globalThis.assertCalledWith(removeProject, paths);
    assert.equal(removeProject.mock.callCount(), 1);
    assert.equal(popup.element.isConnected, true);
    assert.equal(contextViews.activeHandle, popup.handle);
    assert.equal(popup.rootList.items.length, 1);
    assert.equal(popup.rootList.items[0].template.commandDetail.paths, remainingPaths);
    assert.equal(popup.rootList.selectedItem, null);
    assert.equal(document.activeElement, popup.rootList.element);
    assert.ok(!popup.element.textContent.includes(paths[0]));
    assert.ok(popup.element.textContent.includes(remainingPaths[0]));
  });

  it("opens nested submenus with the keyboard", () => {
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      target,
      autoSelectFirstItem: true,
      template: [{ label: "Parent", submenu: [{ label: "Child" }] }],
    });
    const parent = popup.element.querySelector(".menu-item");
    parent.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    assert.equal(popup.element.querySelectorAll(".menu-popup-panel").length, 2);
    assert.ok(popup.element.querySelectorAll(".menu-item")[1].classList.contains("selected"));
  });

  it("places a right-opening submenu against the parent menu edge", (t) => {
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      template: [{ label: "Parent", submenu: [{ label: "Child" }] }],
    });
    const parent = popup.rootList.items[0];
    const submenu = popup.openSubmenu(parent);
    const listBounds = {
      left: 100,
      right: 300,
    };
    t.mock.method(popup.rootList.element, "getBoundingClientRect", () => listBounds);
    const parentBounds = { top: 100 };
    t.mock.method(parent.element, "getBoundingClientRect", () => parentBounds);
    const submenuBounds = {
      width: 120,
      height: 80,
    };
    t.mock.method(submenu.element, "getBoundingClientRect", () => submenuBounds);

    popup.positionSubmenu(submenu, parent);

    assert.equal(submenu.element.style.left, "299px");
  });

  it("places a left-opening submenu against the parent menu edge", (t) => {
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      template: [{ label: "Parent", submenu: [{ label: "Child" }] }],
    });
    const parent = popup.rootList.items[0];
    const submenu = popup.openSubmenu(parent);
    const parentLeft = window.innerWidth - 208;
    const listBounds = {
      left: parentLeft,
      right: window.innerWidth - 8,
    };
    t.mock.method(popup.rootList.element, "getBoundingClientRect", () => listBounds);
    const parentBounds = { top: 100 };
    t.mock.method(parent.element, "getBoundingClientRect", () => parentBounds);
    const submenuBounds = {
      width: 120,
      height: 80,
    };
    t.mock.method(submenu.element, "getBoundingClientRect", () => submenuBounds);

    popup.positionSubmenu(submenu, parent);

    assert.equal(submenu.element.style.left, `${parentLeft - 119}px`);
  });

  it("waits for mouse movement before opening a submenu scrolled under the pointer", () => {
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      target,
      template: [{ label: "Parent", submenu: [{ label: "Child" }] }],
    });
    const row = popup.element.querySelector(".menu-item");
    const list = row.closest(".menu-box");
    assert.equal(list.hasAttribute("data-scroll-wheel"), true);
    list.setAttribute("data-scroll-hover-muted", "");
    row.dispatchEvent(new MouseEvent("mouseenter"));
    specClock.tick(300);
    assert.ok(!row.classList.contains("open"));
    list.removeAttribute("data-scroll-hover-muted");
    row.dispatchEvent(new MouseEvent("mousemove", { clientX: 40, clientY: 50 }));
    specClock.tick(300);
    assert.ok(row.classList.contains("open"));
  });

  it("delays pointer selection while crossing toward an open submenu", () => {
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      target,
      template: [{ label: "Parent", submenu: [{ label: "Child" }] }],
    });
    const parent = popup.element.querySelector(".menu-item");
    parent.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    specClock.tick(100);
    parent.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }));
    specClock.tick(200);
    assert.ok(!parent.classList.contains("selected"));
    assert.equal(popup.element.querySelectorAll(".menu-popup-panel").length, 1);

    parent.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    specClock.tick(249);
    assert.ok(!parent.classList.contains("selected"));
    assert.equal(popup.element.querySelectorAll(".menu-popup-panel").length, 1);
    specClock.tick(1);
    assert.ok(!parent.classList.contains("selected"));
    assert.ok(parent.classList.contains("open"));
    assert.equal(popup.element.querySelectorAll(".menu-popup-panel").length, 2);
    parent.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }));
    assert.ok(parent.classList.contains("open"));
  });

  it("does not apply pointer selection to an item without a submenu", () => {
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      target,
      template: [{ label: "Action", command: "spec:action" }],
    });
    const action = popup.element.querySelector(".menu-item");
    action.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    specClock.tick(250);
    assert.ok(!action.classList.contains("selected"));
  });

  it("keeps keyboard selection on an item without a submenu", () => {
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      target,
      autoSelectFirstItem: true,
      template: [{ label: "Action" }],
    });
    const action = popup.element.querySelector(".menu-item");
    assert.ok(action.classList.contains("selected"));

    action.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }));

    assert.ok(action.classList.contains("selected"));
  });

  it("creates a menu bar from the canonical template", () => {
    const emitter = new Emitter();
    const fakeManager = {
      getTemplate: () => [{ label: "&File", submenu: [{ label: "Open", command: "core:open" }] }],
      onDidChange: (callback) => emitter.on("change", callback),
      showPopup: (options) => showMenuPopup(contextViews, options),
    };
    const menuBar = new MenuBarView(fakeManager);
    document.body.appendChild(menuBar.element);
    assert.equal(
      menuBar.element.querySelectorAll(".menu-label:not(.overflow-menu-label)").length,
      1,
    );
    menuBar.focus();
    menuBar.element
      .querySelector(".menu-label")
      .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    assert.notEqual(document.querySelector("lumine-context-view.application-menu-popup"), null);
    menuBar.destroy();
    emitter.dispose();
  });

  it("fits menu labels without transiently showing overflowed entries", (t) => {
    const emitter = new Emitter();
    const menu = new MenuBarView({
      getTemplate: () =>
        ["&File", "&Edit", "&View"].map((label) => ({ label, submenu: [{ label: "Action" }] })),
      onDidChange: (callback) => emitter.on("change", callback),
    });
    document.body.appendChild(menu.element);
    const changes = new MutationObserver(() => {});
    t.after(() => {
      changes.disconnect();
      menu.destroy();
      emitter.dispose();
    });
    for (const button of menu.buttons) button.element.style.width = "80px";
    menu.overflowButton.element.style.width = "40px";
    assert.equal(menu.layout(210), 2);
    assert.deepEqual(
      menu.overflowTemplates.map((item) => item.label),
      ["&View"],
    );
    changes.observe(menu.element, { attributes: true, subtree: true, attributeFilter: ["class"] });
    for (const width of [210, 230, 215]) assert.equal(menu.layout(width), 2);
    assert.equal(changes.takeRecords().length, 0);
    const last = menu.buttons[2].element;
    assert.equal(last.checkVisibility({ visibilityProperty: true }), false);
    last.style.width = "48px";
    assert.equal(menu.layout(215), 3);
    assert.equal(last.checkVisibility({ visibilityProperty: true }), true);
    assert.equal(menu.layout(110), 0);
    assert.equal(menu.visibleButtons().length, 1);
    assert.equal(menu.layout(), 3);
    assert.equal(menu.overflowTemplates.length, 0);
  });

  it("leaves an idle menu untouched on repeated tab changes and outside clicks", (t) => {
    const emitter = new Emitter();
    const menu = new MenuBarView({
      getTemplate: () => [{ label: "&File", submenu: [{ label: "Open" }] }],
      onDidChange: (callback) => emitter.on("change", callback),
    });
    document.body.appendChild(menu.element);
    const changes = new MutationObserver(() => {});
    t.after(() => {
      changes.disconnect();
      menu.destroy();
      emitter.dispose();
    });
    menu.focus();
    menu.blur();
    changes.observe(menu.element, { attributes: true, subtree: true });
    for (let i = 0; i < 24; i++) {
      menu.blur();
      menu.onWindowClick({ target });
    }
    assert.equal(changes.takeRecords().length, 0);
    menu.onKeyDown({ key: "Alt", preventDefault() {} });
    assert.ok(menu.element.classList.contains("alt-down"));
    menu.blur();
    assert.ok(!menu.element.classList.contains("alt-down"));
    assert.equal(menu.altPressedAlone, false);
  });

  it("keeps a tall application menu below the MenuBar", (t) => {
    const emitter = new Emitter();
    const fakeManager = {
      getTemplate: () => [
        {
          label: "&Packages",
          submenu: Array.from({ length: 100 }, (_, index) => ({
            label: `Package ${index + 1}`,
            command: `spec:package-${index + 1}`,
          })),
        },
      ],
      onDidChange: (callback) => emitter.on("change", callback),
      showPopup: (options) => showMenuPopup(contextViews, options),
    };
    const menuBar = new MenuBarView(fakeManager);
    document.body.appendChild(menuBar.element);
    const label = menuBar.element.querySelector(".menu-label:not(.overflow-menu-label)");
    const labelBounds = {
      left: 20,
      right: 120,
      top: 0,
      bottom: 32,
      width: 100,
      height: 32,
    };
    t.mock.method(label, "getBoundingClientRect", () => labelBounds);

    label.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    assert.equal(document.querySelector("lumine-context-view.application-menu-popup"), null);
    label.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
    label.click();
    const surface = document.querySelector("lumine-context-view.application-menu-popup .menu-box");

    assert.equal(surface.dataset.placement, "below");
    assert.equal(surface.style.top, "34px");
    assert.equal(surface.style.maxHeight, `${window.innerHeight - 42}px`);
    menuBar.destroy();
    emitter.dispose();
  });

  it("keeps only the active MenuBar label highlighted when keyboard navigation switches menus", () => {
    const emitter = new Emitter();
    const fakeManager = {
      getTemplate: () => [
        { label: "&File", submenu: [{ label: "Open", command: "core:open" }] },
        { label: "&Edit", submenu: [{ label: "Undo", command: "core:undo" }] },
        { label: "&View", submenu: [{ label: "Reload", command: "window:reload" }] },
      ],
      onDidChange: (callback) => emitter.on("change", callback),
      showPopup: (options) => showMenuPopup(contextViews, options),
    };
    const menuBar = new MenuBarView(fakeManager);
    document.body.appendChild(menuBar.element);
    const labels = menuBar.element.querySelectorAll(
      ".menu-label:not(.overflow-menu-label):not(.overflowed)",
    );

    menuBar.focus();
    labels[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    labels[1].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    document
      .querySelector("lumine-context-view.application-menu-popup .menu-box")
      .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));

    assert.equal(menuBar.activeButton.element, labels[2]);
    assert.deepEqual(
      Array.from(labels).filter(
        (label) => label.classList.contains("focused") || label.classList.contains("open"),
      ),
      [labels[2]],
    );
    assert.ok(labels[2].classList.contains("open"));
    assert.ok(!labels[2].classList.contains("focused"));
    menuBar.destroy();
    emitter.dispose();
  });

  it("returns focus to the MenuBar when ArrowUp leaves the first menu item", () => {
    const emitter = new Emitter();
    const fakeManager = {
      getTemplate: () => [
        {
          label: "&File",
          submenu: [{ label: "Open" }, { label: "Save" }],
        },
      ],
      onDidChange: (callback) => emitter.on("change", callback),
      showPopup: (options) => showMenuPopup(contextViews, options),
    };
    const menuBar = new MenuBarView(fakeManager);
    document.body.appendChild(menuBar.element);
    const label = menuBar.element.querySelector(".menu-label:not(.overflow-menu-label)");

    menuBar.focus();
    label.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    const firstItem = document.querySelector(
      "lumine-context-view.application-menu-popup .menu-item",
    );
    assert.ok(firstItem.classList.contains("selected"));
    assert.equal(document.activeElement, firstItem);

    firstItem.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));

    assert.equal(document.querySelector(".application-menu-popup .menu-item.selected"), null);
    assert.equal(document.activeElement, label);
    assert.ok(label.classList.contains("focused"));
    assert.ok(label.classList.contains("open"));
    assert.ok(menuBar.element.classList.contains("focused"));
    menuBar.destroy();
    emitter.dispose();
  });

  it("does not activate a mnemonic directly from global Alt+key", () => {
    const emitter = new Emitter();
    const fakeManager = {
      getTemplate: () => [{ label: "&File", submenu: [{ label: "Open", command: "core:open" }] }],
      onDidChange: (callback) => emitter.on("change", callback),
      showPopup: (options) => showMenuPopup(contextViews, options),
    };
    const menuBar = new MenuBarView(fakeManager);
    document.body.appendChild(menuBar.element);

    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "f", altKey: true, bubbles: true }),
    );
    assert.equal(document.querySelector("lumine-context-view.application-menu-popup"), null);
    menuBar.destroy();
    emitter.dispose();
  });

  it("opens a mnemonic after standalone Alt activates the MenuBar", () => {
    const emitter = new Emitter();
    const fakeManager = {
      getTemplate: () => [
        { label: "&File", submenu: [{ label: "Open", command: "core:open" }] },
        { label: "&Help", submenu: [{ label: "About", command: "application:about" }] },
      ],
      onDidChange: (callback) => emitter.on("change", callback),
      showPopup: (options) => showMenuPopup(contextViews, options),
    };
    const menuBar = new MenuBarView(fakeManager, {
      autoHide: true,
      altGivesFocus: true,
    });
    document.body.appendChild(menuBar.element);

    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }),
    );
    assert.ok(menuBar.element.classList.contains("no-menu-bar"));
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Alt",
        altKey: true,
        repeat: true,
        bubbles: true,
      }),
    );
    document.body.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", bubbles: true }));

    const labels = menuBar.element.querySelectorAll(
      ".menu-label:not(.overflow-menu-label):not(.overflowed)",
    );
    assert.equal(document.activeElement, labels[0]);
    assert.ok(menuBar.element.classList.contains("focused"));
    assert.ok(!menuBar.element.classList.contains("no-menu-bar"));

    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true }));

    assert.equal(menuBar.activeButton.element, labels[1]);
    assert.notEqual(menuBar.popup, null);
    menuBar.destroy();
    emitter.dispose();
  });

  it("does not rearm the MenuBar when Alt repeats after consumed wheel input", () => {
    const emitter = new Emitter();
    const fakeManager = {
      getTemplate: () => [{ label: "&File", submenu: [{ label: "Open", command: "core:open" }] }],
      onDidChange: (callback) => emitter.on("change", callback),
      showPopup: (options) => showMenuPopup(contextViews, options),
    };
    const menuBar = new MenuBarView(fakeManager, { autoHide: true, altGivesFocus: true });
    const wheelTarget = document.createElement("div");
    wheelTarget.addEventListener("wheel", (event) => event.stopPropagation());
    document.body.append(menuBar.element, wheelTarget);

    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }),
    );
    wheelTarget.dispatchEvent(new WheelEvent("wheel", { altKey: true, bubbles: true }));
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Alt",
        altKey: true,
        repeat: true,
        bubbles: true,
      }),
    );
    document.body.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", bubbles: true }));

    assert.notEqual(
      document.activeElement,
      menuBar.element.querySelector(".menu-label:not(.overflow-menu-label)"),
    );
    assert.ok(!menuBar.element.classList.contains("focused"));
    assert.ok(menuBar.element.classList.contains("no-menu-bar"));
    wheelTarget.remove();

    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }),
    );
    document.body.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", bubbles: true }));
    assert.equal(
      document.activeElement,
      menuBar.element.querySelector(".menu-label:not(.overflow-menu-label)"),
    );
    menuBar.destroy();
    emitter.dispose();
  });

  describe("MenuBar Alt coexistence with embedded surfaces", () => {
    let menuBar, emitter, listeners;

    beforeEach(() => {
      emitter = new Emitter();
      listeners = [];
      menuBar = new MenuBarView(
        {
          getTemplate: () => [
            { label: "&File", submenu: [{ label: "Open", command: "core:open" }] },
            { label: "&Help", submenu: [{ label: "About", command: "application:about" }] },
          ],
          onDidChange: (callback) => emitter.on("change", callback),
          showPopup: (options) => showMenuPopup(contextViews, options),
        },
        { autoHide: true, altGivesFocus: true },
      );
      document.body.appendChild(menuBar.element);
      target.focus();
    });

    afterEach(() => {
      for (const [type, handler] of listeners) target.removeEventListener(type, handler);
      menuBar.destroy();
      emitter.dispose();
    });

    function key(type, key, options = {}) {
      target.dispatchEvent(
        new KeyboardEvent(type, { key, bubbles: true, cancelable: true, ...options }),
      );
    }

    function consume(type, stop, predicate = () => true) {
      const handler = (event) => {
        if (!predicate(event)) return;
        event.preventDefault();
        event[stop]();
      };
      target.addEventListener(type, handler);
      listeners.push([type, handler]);
    }

    function expectConsumedTap() {
      assert.equal(document.activeElement, target);
      assert.ok(!menuBar.element.classList.contains("focused"));
      assert.ok(menuBar.element.classList.contains("no-menu-bar"));
      assert.equal(menuBar.popup, null);
    }

    function expectFreshTapWorks() {
      menuBar.blur();
      target.focus();
      key("keydown", "Alt", { altKey: true });
      key("keyup", "Alt");
      assert.equal(document.activeElement, menuBar.visibleButtons()[0].element);
      assert.ok(menuBar.element.classList.contains("focused"));
    }

    it("keeps plain Alt, an unmodified mnemonic and Escape focus restoration available", () => {
      expectFreshTapWorks();
      document.activeElement.dispatchEvent(
        new KeyboardEvent("keydown", { key: "h", bubbles: true, cancelable: true }),
      );
      assert.equal(menuBar.activeButton, menuBar.visibleButtons()[1]);
      assert.notEqual(menuBar.popup, null);
      document.activeElement.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      expectConsumedTap();
    });

    for (const stop of ["stopPropagation", "stopImmediatePropagation"]) {
      it(`does not focus on Alt release before mouseup after a consumed mousedown (${stop})`, () => {
        consume("mousedown", stop);
        key("keydown", "Alt", { altKey: true });
        target.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, altKey: true }),
        );
        key("keydown", "Alt", { altKey: true, repeat: true });
        key("keyup", "Alt");
        expectConsumedTap();
        target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
        expectConsumedTap();
        expectFreshTapWorks();
      });

      it(`does not focus after a target-consumed Alt-letter command (${stop})`, () => {
        consume("keydown", stop, (event) => event.key === "t");
        key("keydown", "Alt", { altKey: true });
        key("keydown", "t", { altKey: true });
        key("keyup", "t", { altKey: true });
        key("keydown", "Alt", { altKey: true, repeat: true });
        key("keyup", "Alt");
        expectConsumedTap();
        expectFreshTapWorks();
      });
    }

    it("removes its global Alt observers when destroyed", (t) => {
      const keydown = t.mock.method(menuBar, "onKeyDown");
      const keyup = t.mock.method(menuBar, "onKeyUp");
      const wheel = t.mock.method(menuBar, "onWheel");
      const mousedown = t.mock.method(menuBar, "onMouseDown");
      menuBar.destroy();
      key("keydown", "Alt", { altKey: true });
      key("keyup", "Alt");
      target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, altKey: true }));
      target.dispatchEvent(new WheelEvent("wheel", { bubbles: true, altKey: true }));

      assert.equal(keydown.mock.callCount(), 0);
      assert.equal(keyup.mock.callCount(), 0);
      assert.equal(wheel.mock.callCount(), 0);
      assert.equal(mousedown.mock.callCount(), 0);
      assert.equal(document.activeElement, target);
      assert.equal(menuBar.element.isConnected, false);
    });
  });

  it("conceals an auto-hidden MenuBar after an outside click", () => {
    const emitter = new Emitter();
    const fakeManager = {
      getTemplate: () => [{ label: "&File", submenu: [{ label: "Open", command: "core:open" }] }],
      onDidChange: (callback) => emitter.on("change", callback),
      showPopup: (options) => showMenuPopup(contextViews, options),
    };
    const menuBar = new MenuBarView(fakeManager, { autoHide: true });
    document.body.appendChild(menuBar.element);
    assert.ok(menuBar.element.classList.contains("no-menu-bar"));

    menuBar.reveal();
    assert.ok(!menuBar.element.classList.contains("no-menu-bar"));
    target.click();

    assert.ok(menuBar.element.classList.contains("no-menu-bar"));
    menuBar.destroy();
    emitter.dispose();
  });

  for (const autoHide of [false, true]) {
    it(`closes an ${autoHide ? "auto-hidden" : "always-visible"} application menu on native caption input`, () => {
      const emitter = new Emitter();
      const menuBar = new MenuBarView(
        {
          getTemplate: () => [
            { label: "&File", submenu: [{ label: "Open", command: "core:open" }] },
          ],
          onDidChange: (callback) => emitter.on("change", callback),
          showPopup: (options) => showMenuPopup(contextViews, options),
        },
        { autoHide },
      );
      document.body.appendChild(menuBar.element);
      try {
        target.focus();
        menuBar.focus();
        menuBar.openButton(menuBar.visibleButtons()[0], { selectFirst: true });
        const popup = menuBar.popup;
        assert.equal(popup.element.contains(document.activeElement), true);
        assert.ok(!menuBar.element.classList.contains("no-menu-bar"));

        const event = new Event("lumine:native-caption-mousedown", { cancelable: true });
        assert.equal(window.dispatchEvent(event), true);

        assert.equal(popup.element.isConnected, false);
        assert.equal(menuBar.popup, null);
        assert.equal(menuBar.activeButton, null);
        assert.equal(menuBar.element.querySelector(".open, .focused"), null);
        assert.equal(menuBar.element.classList.contains("no-menu-bar"), autoHide);
        assert.ok(!menuBar.element.classList.contains("focused"));
        assert.equal(document.activeElement, target);
        assert.equal(event.defaultPrevented, false);
      } finally {
        menuBar.destroy();
        emitter.dispose();
      }
    });
  }

  it("ends a keyboard MenuBar session on native caption input before a popup opens", () => {
    const emitter = new Emitter();
    const menuBar = new MenuBarView(
      {
        getTemplate: () => [{ label: "&File", submenu: [{ label: "Open", command: "core:open" }] }],
        onDidChange: (callback) => emitter.on("change", callback),
        showPopup: (options) => showMenuPopup(contextViews, options),
      },
      { autoHide: true },
    );
    document.body.appendChild(menuBar.element);
    try {
      target.focus();
      menuBar.focus();
      assert.equal(menuBar.popup, null);
      assert.equal(menuBar.element.contains(document.activeElement), true);
      assert.ok(!menuBar.element.classList.contains("no-menu-bar"));

      window.dispatchEvent(new Event("lumine:native-caption-mousedown"));

      assert.ok(menuBar.element.classList.contains("no-menu-bar"));
      assert.ok(!menuBar.element.classList.contains("focused"));
      assert.equal(menuBar.element.querySelector(".focused"), null);
      assert.equal(document.activeElement, target);
    } finally {
      menuBar.destroy();
      emitter.dispose();
    }
  });

  it("removes native caption listeners when a context view and MenuBar are destroyed", (t) => {
    const handle = contextViews.show({ anchor: target, render() {} });
    const close = t.mock.method(handle, "close");
    handle.destroy();
    close.mock.resetCalls();
    const emitter = new Emitter();
    const menuBar = new MenuBarView({
      getTemplate: () => [],
      onDidChange: (callback) => emitter.on("change", callback),
    });
    const blur = t.mock.method(menuBar, "blur");
    menuBar.destroy();
    blur.mock.resetCalls();
    try {
      window.dispatchEvent(new Event("lumine:native-caption-mousedown"));

      assert.equal(close.mock.callCount(), 0);
      assert.equal(blur.mock.callCount(), 0);
    } finally {
      emitter.dispose();
    }
  });

  it("closes an open MenuBar menu when its active label is clicked again", () => {
    const emitter = new Emitter();
    const fakeManager = {
      getTemplate: () => [{ label: "&File", submenu: [{ label: "Open", command: "core:open" }] }],
      onDidChange: (callback) => emitter.on("change", callback),
      showPopup: (options) => showMenuPopup(contextViews, options),
    };
    const menuBar = new MenuBarView(fakeManager);
    document.body.appendChild(menuBar.element);
    const label = menuBar.element.querySelector(".menu-label:not(.overflow-menu-label)");

    label.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    assert.equal(menuBar.popup, null);
    label.click();
    assert.notEqual(menuBar.popup, null);
    label.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    assert.notEqual(menuBar.popup, null);
    label.click();

    assert.equal(menuBar.popup, null);
    assert.equal(document.querySelector("lumine-context-view.application-menu-popup"), null);
    menuBar.destroy();
    emitter.dispose();
  });

  it("loads and commits options through SelectBox", async (t) => {
    const fakeManager = { contextViewManager: contextViews };
    const selectBox = new SelectBoxView(fakeManager, {
      items: [{ value: "old", label: "Old" }],
      value: "old",
      matchTriggerFontSize: true,
      async onWillOpen(controller) {
        controller.setItems([
          { value: "old", label: "Old" },
          { value: "new", label: "New" },
        ]);
      },
    });
    document.body.appendChild(selectBox.element);
    selectBox.element.style.fontSize = "19px";
    const selectBounds = {
      left: 20,
      right: 340,
      top: 20,
      bottom: 48,
      width: 320,
      height: 28,
    };
    t.mock.method(selectBox.element, "getBoundingClientRect", () => selectBounds);
    let change;
    selectBox.onDidChange((event) => (change = event));
    await selectBox.open();
    const list = document.querySelector(".select-box-list");
    assert.equal(list.getBoundingClientRect().width, 320);
    assert.equal(list.style.fontSize, "19px");
    assert.equal(getComputedStyle(list.querySelector(".select-box-option")).fontSize, "19px");
    document.querySelectorAll(".select-box-option")[1].click();
    assert.equal(selectBox.value, "new");
    assert.partialDeepStrictEqual(change, { value: "new", index: 1 });
    assert.equal(selectBox.element.getAttribute("aria-expanded"), "false");
    selectBox.destroy();
  });

  it("closes an open SelectBox when its trigger is clicked again", async () => {
    const fakeManager = { contextViewManager: contextViews };
    const selectBox = new SelectBoxView(fakeManager, {
      items: [{ value: "one", label: "One" }],
      value: "one",
    });
    document.body.appendChild(selectBox.element);
    await selectBox.open();
    const popup = selectBox.popup;

    selectBox.element.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
    );
    assert.equal(selectBox.popup, popup);

    selectBox.element.click();
    assert.equal(selectBox.popup, null);
    assert.equal(document.querySelector(".select-box-list"), null);
    selectBox.destroy();
  });
});
