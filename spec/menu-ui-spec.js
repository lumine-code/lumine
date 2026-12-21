const { Emitter } = require("@lumine-code/event-kit");
const ContextViewManager = require("../src/context-view-manager");
const { showMenuPopup } = require("../src/menu-view");
const MenuBarView = require("../src/menu-bar-view");
const SelectBoxView = require("../src/select-box-view");
const ContextMenuManager = require("../src/context-menu-manager");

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

  it("anchors and clamps a context view inside the viewport", () => {
    spyOn(target, "getBoundingClientRect").and.returnValue({
      left: window.innerWidth - 5,
      right: window.innerWidth - 1,
      top: window.innerHeight - 5,
      bottom: window.innerHeight - 1,
      width: 4,
      height: 4,
    });
    const handle = contextViews.show({
      anchor: target,
      render(surface) {
        spyOn(surface, "getBoundingClientRect").and.returnValue({ width: 120, height: 80 });
      },
    });
    expect(parseFloat(handle.surface.style.left)).toBeLessThan(window.innerWidth - 120);
    expect(parseFloat(handle.surface.style.top)).toBeLessThan(window.innerHeight - 80);
    expect(handle.surface.dataset.placement).toBe("above");
  });

  it("keeps a fixed popup below its anchor and scrolls in the remaining space", () => {
    const bottom = window.innerHeight - 40;
    spyOn(target, "getBoundingClientRect").and.returnValue({
      left: 20,
      right: 220,
      top: bottom - 28,
      bottom,
      width: 200,
      height: 28,
    });
    const handle = contextViews.show({
      anchor: target,
      placement: "below",
      fixedPlacement: true,
      render(surface) {
        spyOn(surface, "getBoundingClientRect").and.returnValue({ width: 200, height: 300 });
      },
    });
    expect(handle.surface.dataset.placement).toBe("below");
    expect(handle.surface.style.top).toBe(`${bottom + 2}px`);
    expect(handle.surface.style.maxHeight).toBe("30px");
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
    expect(dispatchCount).toBe(1);
    expect(popup.element.isConnected).toBe(false);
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
              expect(event.target).toBe(target);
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
        expect(popup.element.contains(document.activeElement)).toBe(true);
        expect(local.enabled).toBe(origin === editor);
        expect(local.element.getAttribute("aria-disabled")).toBe(origin === tree ? "true" : null);
        expect(global.enabled).toBe(true);
        expect(narrowed.enabled).toBe(origin === editor);
        expect(contextual.enabled).toBe(true);
        expect(local.keystrokeElement.textContent).toBe(
          origin === tree ? "" : process.platform === "darwin" ? "⌃K" : "Ctrl+K",
        );
        if (origin === editor) {
          local.element.click();
          await Promise.resolve();
        } else {
          popup.close({ cancelled: true });
        }
        expect(document.activeElement).toBe(origin);
      }
      expect(calls).toEqual([editor]);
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
      expect(popup.rootList.items[0].enabled).toBe(true);
      popup.rootList.items[0].element.click();
      await Promise.resolve();
      expect(calls).toEqual([content]);
    } finally {
      commands.dispose();
      menu.dispose();
      editor.remove();
    }
  });

  it("rechecks the same command target when its handler or surface disappears", async () => {
    for (const removeTarget of [false, true]) {
      const action = jasmine.createSpy("action");
      const commands = lumine.commands.add(target, { "menu-ui-spec:removed": action });
      const popup = showMenuPopup(contextViews, {
        target,
        anchor: target,
        template: [{ label: "Removed", command: "menu-ui-spec:removed" }],
      });
      const item = popup.rootList.items[0];
      expect(item.enabled).toBe(true);
      if (removeTarget) target.remove();
      else commands.dispose();
      item.element.click();
      await Promise.resolve();
      expect(action).not.toHaveBeenCalled();
      commands.dispose();
      document.body.appendChild(target);
    }
  });

  it("cancels a context menu on native caption input without synthesizing mouse input", () => {
    target.focus();
    const action = jasmine.createSpy("action");
    const commands = lumine.commands.add(target, { "menu-ui-spec:caption-action": action });
    const mouseDown = jasmine.createSpy("mouseDown");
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
      expect(popup.element.contains(document.activeElement)).toBe(true);
      const event = new Event("lumine:native-caption-mousedown", { cancelable: true });

      expect(window.dispatchEvent(event)).toBe(true);

      expect(popup.element.isConnected).toBe(false);
      expect(contextViews.activeHandle).toBeNull();
      expect(closeEvent).toEqual({ cancelled: true, restoreFocus: true });
      expect(document.activeElement).toBe(target);
      expect(action).not.toHaveBeenCalled();
      expect(mouseDown).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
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
    expect(popup.element.querySelector(".menu-item-keystroke").textContent).toBe("Ctrl+K");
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
      expect(popup.rootList.items[0].keystrokeElement.textContent).toBe(
        process.platform === "darwin" ? "⌃K" : "Ctrl+K",
      );
      expect(popup.rootList.items[1].keystrokeElement.textContent).toBe("");
      const submenu = popup.openSubmenu(popup.rootList.items[2]);
      expect(submenu.items.map((item) => item.keystrokeElement.textContent)).toEqual([
        "",
        "Custom",
      ]);
      popup.rootList.items[1].element.click();
      await Promise.resolve();
      expect(details).toEqual([detail]);
    } finally {
      commands.dispose();
      bindings.dispose();
    }
  });

  it("resolves shortcut mappings once per target and refreshes them for the next popup", () => {
    target.className = "menu-ui-binding-cache";
    const commands = lumine.commands.add(target, { "menu-ui-spec:cached-action": () => {} });
    const original = lumine.keymaps.add("menu-ui-binding-cache-default", {
      ".menu-ui-binding-cache": { "ctrl-j": "menu-ui-spec:cached-action" },
    });
    const lookup = spyOn(lumine.keymaps, "findKeyBindings").and.callThrough();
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
      expect(lookup).toHaveBeenCalledTimes(1);
      popup.close();
      override = lumine.keymaps.add("menu-ui-binding-cache-user", {
        ".menu-ui-binding-cache": { "ctrl-u": "menu-ui-spec:cached-action" },
      });
      const next = showMenuPopup(contextViews, options);
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(next.rootList.items[0].keystrokeElement.textContent).toBe(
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
      expect(popup.rootList.items.map((item) => item.keystrokeElement.textContent)).toEqual([
        process.platform === "darwin" ? "⌃R" : "Ctrl+R",
        "",
        "",
      ]);
      popup.rootList.items[0].element.click();
      await Promise.resolve();
      expect(dispatched).toEqual([{ target, detail }]);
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
        expect(invokingElement).toBe(this);
        return this.ownerDocument.getElementById("menu-tooltip-shared-editor");
      },
    };
    const tooltip = lumine.tooltips.add(target, { title: "Action", html: false, ...options });
    try {
      const [tip] = lumine.tooltips.findTooltips(target);
      const title = document.createElement("div");
      title.innerHTML = tip.getTitle();
      const label = title.querySelector(".keystroke").textContent;
      expect(label).toBe(process.platform === "darwin" ? "⌃U" : "Ctrl+U");
      const popup = showMenuPopup(contextViews, {
        target,
        anchor: target,
        template: [{ label: "Action", command: "menu-ui-spec:shared-action", ...options }],
      });
      expect(popup.rootList.items[0].keystrokeElement.textContent).toBe(label);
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
        expect(withoutTarget.rootList.items[0].keystrokeElement.textContent).toBe("");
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
          expect(title.querySelector(".keystroke")).toBeNull();
          const withoutEditor = showMenuPopup(contextViews, {
            target,
            anchor: target,
            template: [{ label: "Action", command: options.keyBindingCommand, keyBindingTarget }],
          });
          expect(withoutEditor.rootList.items[0].keystrokeElement.textContent).toBe("");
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
        advanceClock(visible ? delay : delay - 1);
        if (visible) expect(document.querySelector(".tooltip")).toHaveText("Toolbar action");
        else expect(document.querySelector(".tooltip")).toBeNull();

        popup = showMenuPopup(contextViews, {
          target,
          anchor: target,
          template: [{ label: "Action", command: "spec:action" }],
        });
        expect(document.querySelector(".tooltip")).toBeNull();

        target.dispatchEvent(new MouseEvent("mouseleave"));
        target.dispatchEvent(new MouseEvent("mouseenter"));
        advanceClock(delay);
        expect(document.querySelector(".tooltip")).toBeNull();

        popup.close();
        advanceClock(delay);
        expect(document.querySelector(".tooltip")).toBeNull();
        target.dispatchEvent(new MouseEvent("mouseleave"));
        target.dispatchEvent(new MouseEvent("mouseenter"));
        advanceClock(delay - 1);
        expect(document.querySelector(".tooltip")).toBeNull();
        advanceClock(1);
        expect(document.querySelector(".tooltip")).toHaveText("Toolbar action");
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
      advanceClock(delay);
      expect(document.querySelector(".tooltip")).toHaveText("Toolbar action");

      const [fileButton, editButton] = menuBar.visibleButtons();
      menuBar.openButton(fileButton);
      expect(document.querySelector(".tooltip")).toBeNull();
      target.dispatchEvent(new MouseEvent("mouseleave"));
      target.dispatchEvent(new MouseEvent("mouseenter"));
      advanceClock(delay);
      expect(document.querySelector(".tooltip")).toBeNull();

      editButton.element.dispatchEvent(new MouseEvent("mouseenter"));
      expect(menuBar.activeButton).toBe(editButton);
      expect(menuBar.popup).not.toBeNull();
      target.dispatchEvent(new MouseEvent("mouseleave"));
      target.dispatchEvent(new MouseEvent("mouseenter"));
      advanceClock(delay);
      expect(document.querySelector(".tooltip")).toBeNull();

      menuBar.blur();
      target.dispatchEvent(new MouseEvent("mouseleave"));
      target.dispatchEvent(new MouseEvent("mouseenter"));
      advanceClock(delay - 1);
      expect(document.querySelector(".tooltip")).toBeNull();
      advanceClock(1);
      expect(document.querySelector(".tooltip")).toHaveText("Toolbar action");
    } finally {
      menuBar.destroy();
      tooltip.dispose();
      emitter.dispose();
    }
  });

  it("reserves an indicator column only for checkbox and radio rows", () => {
    const style = document.createElement("style");
    style.textContent = require("node:fs").readFileSync(
      require("node:path").join(__dirname, "../static/lumine-ui/styles/menus.css"),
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
      expect(positions[1]).toBe(positions[2]);
      expect(positions[1] - positions[0]).toBe(26);
      expect(parseFloat(getComputedStyle(rows[0]).paddingLeft)).toBe(14);
      const marker = rows[1].querySelector(".menu-item-indicator");
      expect(marker.getBoundingClientRect().right).toBeLessThan(positions[1]);
      expect(marker.getAttribute("aria-hidden")).toBe("true");
      expect(rows[1].getAttribute("role")).toBe("menuitemcheckbox");
      expect(rows[2].getAttribute("role")).toBe("menuitemradio");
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
    expect(off.element.getAttribute("aria-checked")).toBe("false");
    expect(off.indicatorElement.dataset.checked).toBe("false");
    expect(off.indicatorElement.getBoundingClientRect().width).toBeGreaterThanOrEqual(16);
    expect(mixed.indicatorElement.dataset.checked).toBe("mixed");
    expect(first.indicatorElement.classList.contains("choice-control-radio")).toBe(true);
    expect(second.indicatorElement.dataset.checked).toBe("true");
    expect(second.indicatorElement.dataset.disabled).toBe("true");
    popup.rootList.selectItem(off, { focus: true });
    expect(off.element.classList.contains("selected")).toBe(true);
    expect(off.element.getAttribute("aria-checked")).toBe("false");
    expect(on.element.getAttribute("aria-checked")).toBe("true");
    expect(popup.element.querySelector("input")).toBeNull();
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
      expect(item.element.getAttribute("aria-checked")).toBe("false");
      checked = true;
      lumine.commands.invalidateAvailability({ target });
      await Promise.resolve();
      expect(item.element.getAttribute("aria-checked")).toBe("true");
      expect(item.indicatorElement.dataset.checked).toBe("true");
      registration.dispose();
      await Promise.resolve();
      expect(item.element.getAttribute("role")).toBe("menuitem");
      expect(item.element.hasAttribute("aria-checked")).toBe(false);
      expect(item.indicatorElement).toBeNull();
    } finally {
      registration.dispose();
    }
  });

  it("refreshes an open recent-project menu after removing an entry with RMB", async () => {
    const paths = ["C:\\projects\\one"];
    const remainingPaths = ["C:\\projects\\two"];
    const removeProject = spyOn(lumine.history, "removeProject").and.resolveTo();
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

    expect(event.defaultPrevented).toBe(true);
    expect(removeProject).toHaveBeenCalledWith(paths);
    expect(removeProject).toHaveBeenCalledTimes(1);
    expect(popup.element.isConnected).toBe(true);
    expect(contextViews.activeHandle).toBe(popup.handle);
    expect(popup.rootList.items.length).toBe(1);
    expect(popup.rootList.items[0].template.commandDetail.paths).toBe(remainingPaths);
    expect(popup.rootList.selectedItem).toBeNull();
    expect(document.activeElement).toBe(popup.rootList.element);
    expect(popup.element.textContent).not.toContain(paths[0]);
    expect(popup.element.textContent).toContain(remainingPaths[0]);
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
    expect(popup.element.querySelectorAll(".menu-popup-panel").length).toBe(2);
    expect(popup.element.querySelectorAll(".menu-item")[1].classList).toContain("selected");
  });

  it("places a right-opening submenu against the parent menu edge", () => {
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      template: [{ label: "Parent", submenu: [{ label: "Child" }] }],
    });
    const parent = popup.rootList.items[0];
    const submenu = popup.openSubmenu(parent);
    spyOn(popup.rootList.element, "getBoundingClientRect").and.returnValue({
      left: 100,
      right: 300,
    });
    spyOn(parent.element, "getBoundingClientRect").and.returnValue({ top: 100 });
    spyOn(submenu.element, "getBoundingClientRect").and.returnValue({
      width: 120,
      height: 80,
    });

    popup.positionSubmenu(submenu, parent);

    expect(submenu.element.style.left).toBe("299px");
  });

  it("places a left-opening submenu against the parent menu edge", () => {
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      template: [{ label: "Parent", submenu: [{ label: "Child" }] }],
    });
    const parent = popup.rootList.items[0];
    const submenu = popup.openSubmenu(parent);
    const parentLeft = window.innerWidth - 208;
    spyOn(popup.rootList.element, "getBoundingClientRect").and.returnValue({
      left: parentLeft,
      right: window.innerWidth - 8,
    });
    spyOn(parent.element, "getBoundingClientRect").and.returnValue({ top: 100 });
    spyOn(submenu.element, "getBoundingClientRect").and.returnValue({
      width: 120,
      height: 80,
    });

    popup.positionSubmenu(submenu, parent);

    expect(submenu.element.style.left).toBe(`${parentLeft - 119}px`);
  });

  it("waits for mouse movement before opening a submenu scrolled under the pointer", () => {
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      target,
      template: [{ label: "Parent", submenu: [{ label: "Child" }] }],
    });
    const row = popup.element.querySelector(".menu-item");
    const list = row.closest(".menu-box");
    expect(list.hasAttribute("data-scroll-wheel")).toBeTrue();
    list.setAttribute("data-scroll-hover-muted", "");
    row.dispatchEvent(new MouseEvent("mouseenter"));
    advanceClock(300);
    expect(row.classList).not.toContain("open");
    list.removeAttribute("data-scroll-hover-muted");
    row.dispatchEvent(new MouseEvent("mousemove", { clientX: 40, clientY: 50 }));
    advanceClock(300);
    expect(row.classList).toContain("open");
  });

  it("delays pointer selection while crossing toward an open submenu", () => {
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      target,
      template: [{ label: "Parent", submenu: [{ label: "Child" }] }],
    });
    const parent = popup.element.querySelector(".menu-item");
    parent.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    advanceClock(100);
    parent.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }));
    advanceClock(200);
    expect(parent.classList).not.toContain("selected");
    expect(popup.element.querySelectorAll(".menu-popup-panel").length).toBe(1);

    parent.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    advanceClock(249);
    expect(parent.classList).not.toContain("selected");
    expect(popup.element.querySelectorAll(".menu-popup-panel").length).toBe(1);
    advanceClock(1);
    expect(parent.classList).not.toContain("selected");
    expect(parent.classList).toContain("open");
    expect(popup.element.querySelectorAll(".menu-popup-panel").length).toBe(2);
    parent.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }));
    expect(parent.classList).toContain("open");
  });

  it("does not apply pointer selection to an item without a submenu", () => {
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      target,
      template: [{ label: "Action", command: "spec:action" }],
    });
    const action = popup.element.querySelector(".menu-item");
    action.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    advanceClock(250);
    expect(action.classList).not.toContain("selected");
  });

  it("keeps keyboard selection on an item without a submenu", () => {
    const popup = showMenuPopup(contextViews, {
      anchor: target,
      target,
      autoSelectFirstItem: true,
      template: [{ label: "Action" }],
    });
    const action = popup.element.querySelector(".menu-item");
    expect(action.classList).toContain("selected");

    action.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }));

    expect(action.classList).toContain("selected");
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
    expect(menuBar.element.querySelectorAll(".menu-label:not(.overflow-menu-label)").length).toBe(
      1,
    );
    menuBar.focus();
    menuBar.element
      .querySelector(".menu-label")
      .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.querySelector("lumine-context-view.application-menu-popup")).not.toBeNull();
    menuBar.destroy();
    emitter.dispose();
  });

  it("keeps a tall application menu below the MenuBar", () => {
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
    spyOn(label, "getBoundingClientRect").and.returnValue({
      left: 20,
      right: 120,
      top: 0,
      bottom: 32,
      width: 100,
      height: 32,
    });

    label.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(document.querySelector("lumine-context-view.application-menu-popup")).toBeNull();
    label.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
    label.click();
    const surface = document.querySelector("lumine-context-view.application-menu-popup .menu-box");

    expect(surface.dataset.placement).toBe("below");
    expect(surface.style.top).toBe("34px");
    expect(surface.style.maxHeight).toBe(`${window.innerHeight - 42}px`);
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

    expect(menuBar.activeButton.element).toBe(labels[2]);
    expect(
      Array.from(labels).filter(
        (label) => label.classList.contains("focused") || label.classList.contains("open"),
      ),
    ).toEqual([labels[2]]);
    expect(labels[2].classList).toContain("open");
    expect(labels[2].classList).not.toContain("focused");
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
    expect(firstItem.classList).toContain("selected");
    expect(document.activeElement).toBe(firstItem);

    firstItem.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));

    expect(document.querySelector(".application-menu-popup .menu-item.selected")).toBeNull();
    expect(document.activeElement).toBe(label);
    expect(label.classList).toContain("focused");
    expect(label.classList).toContain("open");
    expect(menuBar.element.classList).toContain("focused");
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
    expect(document.querySelector("lumine-context-view.application-menu-popup")).toBeNull();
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
    expect(menuBar.element.classList).toContain("no-menu-bar");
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
    expect(document.activeElement).toBe(labels[0]);
    expect(menuBar.element.classList).toContain("focused");
    expect(menuBar.element.classList).not.toContain("no-menu-bar");

    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true }));

    expect(menuBar.activeButton.element).toBe(labels[1]);
    expect(menuBar.popup).not.toBeNull();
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

    expect(document.activeElement).not.toBe(
      menuBar.element.querySelector(".menu-label:not(.overflow-menu-label)"),
    );
    expect(menuBar.element.classList).not.toContain("focused");
    expect(menuBar.element.classList).toContain("no-menu-bar");
    wheelTarget.remove();

    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }),
    );
    document.body.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", bubbles: true }));
    expect(document.activeElement).toBe(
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
      expect(document.activeElement).toBe(target);
      expect(menuBar.element.classList).not.toContain("focused");
      expect(menuBar.element.classList).toContain("no-menu-bar");
      expect(menuBar.popup).toBeNull();
    }

    function expectFreshTapWorks() {
      menuBar.blur();
      target.focus();
      key("keydown", "Alt", { altKey: true });
      key("keyup", "Alt");
      expect(document.activeElement).toBe(menuBar.visibleButtons()[0].element);
      expect(menuBar.element.classList).toContain("focused");
    }

    it("keeps plain Alt, an unmodified mnemonic and Escape focus restoration available", () => {
      expectFreshTapWorks();
      document.activeElement.dispatchEvent(
        new KeyboardEvent("keydown", { key: "h", bubbles: true, cancelable: true }),
      );
      expect(menuBar.activeButton).toBe(menuBar.visibleButtons()[1]);
      expect(menuBar.popup).not.toBeNull();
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

    it("removes its global Alt observers when destroyed", () => {
      const keydown = spyOn(menuBar, "onKeyDown").and.callThrough();
      const keyup = spyOn(menuBar, "onKeyUp").and.callThrough();
      const wheel = spyOn(menuBar, "onWheel").and.callThrough();
      const mousedown = spyOn(menuBar, "onMouseDown").and.callThrough();
      menuBar.destroy();
      key("keydown", "Alt", { altKey: true });
      key("keyup", "Alt");
      target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, altKey: true }));
      target.dispatchEvent(new WheelEvent("wheel", { bubbles: true, altKey: true }));

      expect(keydown).not.toHaveBeenCalled();
      expect(keyup).not.toHaveBeenCalled();
      expect(wheel).not.toHaveBeenCalled();
      expect(mousedown).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(target);
      expect(menuBar.element.isConnected).toBe(false);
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
    expect(menuBar.element.classList).toContain("no-menu-bar");

    menuBar.reveal();
    expect(menuBar.element.classList).not.toContain("no-menu-bar");
    target.click();

    expect(menuBar.element.classList).toContain("no-menu-bar");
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
        expect(popup.element.contains(document.activeElement)).toBe(true);
        expect(menuBar.element.classList).not.toContain("no-menu-bar");

        const event = new Event("lumine:native-caption-mousedown", { cancelable: true });
        expect(window.dispatchEvent(event)).toBe(true);

        expect(popup.element.isConnected).toBe(false);
        expect(menuBar.popup).toBeNull();
        expect(menuBar.activeButton).toBeNull();
        expect(menuBar.element.querySelector(".open, .focused")).toBeNull();
        expect(menuBar.element.classList.contains("no-menu-bar")).toBe(autoHide);
        expect(menuBar.element.classList).not.toContain("focused");
        expect(document.activeElement).toBe(target);
        expect(event.defaultPrevented).toBe(false);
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
      expect(menuBar.popup).toBeNull();
      expect(menuBar.element.contains(document.activeElement)).toBe(true);
      expect(menuBar.element.classList).not.toContain("no-menu-bar");

      window.dispatchEvent(new Event("lumine:native-caption-mousedown"));

      expect(menuBar.element.classList).toContain("no-menu-bar");
      expect(menuBar.element.classList).not.toContain("focused");
      expect(menuBar.element.querySelector(".focused")).toBeNull();
      expect(document.activeElement).toBe(target);
    } finally {
      menuBar.destroy();
      emitter.dispose();
    }
  });

  it("removes native caption listeners when a context view and MenuBar are destroyed", () => {
    const handle = contextViews.show({ anchor: target, render() {} });
    const close = spyOn(handle, "close").and.callThrough();
    handle.destroy();
    close.calls.reset();
    const emitter = new Emitter();
    const menuBar = new MenuBarView({
      getTemplate: () => [],
      onDidChange: (callback) => emitter.on("change", callback),
    });
    const blur = spyOn(menuBar, "blur").and.callThrough();
    menuBar.destroy();
    blur.calls.reset();
    try {
      window.dispatchEvent(new Event("lumine:native-caption-mousedown"));

      expect(close).not.toHaveBeenCalled();
      expect(blur).not.toHaveBeenCalled();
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
    expect(menuBar.popup).toBeNull();
    label.click();
    expect(menuBar.popup).not.toBeNull();
    label.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(menuBar.popup).not.toBeNull();
    label.click();

    expect(menuBar.popup).toBeNull();
    expect(document.querySelector("lumine-context-view.application-menu-popup")).toBeNull();
    menuBar.destroy();
    emitter.dispose();
  });

  it("loads and commits options through SelectBox", async () => {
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
    spyOn(selectBox.element, "getBoundingClientRect").and.returnValue({
      left: 20,
      right: 340,
      top: 20,
      bottom: 48,
      width: 320,
      height: 28,
    });
    let change;
    selectBox.onDidChange((event) => (change = event));
    await selectBox.open();
    const list = document.querySelector(".select-box-list");
    expect(list.getBoundingClientRect().width).toBe(320);
    expect(list.style.fontSize).toBe("19px");
    expect(getComputedStyle(list.querySelector(".select-box-option")).fontSize).toBe("19px");
    document.querySelectorAll(".select-box-option")[1].click();
    expect(selectBox.value).toBe("new");
    expect(change).toEqual(jasmine.objectContaining({ value: "new", index: 1 }));
    expect(selectBox.element.getAttribute("aria-expanded")).toBe("false");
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
    expect(selectBox.popup).toBe(popup);

    selectBox.element.click();
    expect(selectBox.popup).toBeNull();
    expect(document.querySelector(".select-box-list")).toBeNull();
    selectBox.destroy();
  });
});
