const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const specClock = require("../../spec/helpers/test-clock")();
const path = require("path");
const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const MenuManager = require("../../src/menu-manager");
const WindowEventHandler = require("../../src/window-event-handler");

describe("MenuManager", function () {
  let menu = null;

  beforeEach(function (t) {
    menu = new MenuManager({
      keymapManager: lumine.keymaps,
      packageManager: lumine.packages,
      commandRegistry: lumine.commands,
    });
    t.mock.method(menu, "sendToBrowserProcess", () => {}); // Do not modify Lumine's actual menus
    menu.initialize({ resourcePath: lumine.application.getResourcePath() });
  });

  afterEach(() => {
    return menu.destroy();
  });

  describe("::transactAsync(callback)", () => {
    let changed, scheduleNativeUpdate;

    beforeEach((t) => {
      menu.destroy();
      menu = new MenuManager({
        keymapManager: lumine.keymaps,
        packageManager: lumine.packages,
      });
      changed = t.mock.fn();
      menu.onDidChange(changed);
      scheduleNativeUpdate = t.mock.method(menu, "scheduleNativeUpdate", () => {});
    });

    it("keeps menu changes synchronous outside a transaction", () => {
      const registration = menu.add([{ label: "First" }]);
      assert.equal(changed.mock.callCount(), 1);
      assert.deepEqual(changed.mock.calls.at(-1).arguments[0], menu.getTemplate());
      registration.dispose();
      assert.equal(changed.mock.callCount(), 2);
      assert.equal(scheduleNativeUpdate.mock.callCount(), 2);
    });

    it("publishes one final snapshot while template reads include every pending change", async () => {
      const result = await menu.transactAsync(async () => {
        const registration = menu.add([{ label: "First" }]);
        assert.deepEqual(
          menu.getTemplate().map((item) => item.label),
          ["First"],
        );
        assert.equal(changed.mock.callCount(), 0);
        await Promise.resolve();
        menu.add([{ label: "Second" }]);
        registration.dispose();
        assert.deepEqual(
          menu.getTemplate().map((item) => item.label),
          ["Second"],
        );
        assert.equal(changed.mock.callCount(), 0);
        assert.equal(scheduleNativeUpdate.mock.callCount(), 0);
        return "finished";
      });

      assert.equal(result, "finished");
      assert.deepEqual(
        changed.mock.calls.map((call) => call.arguments),
        [[menu.getTemplate()]],
      );
      assert.equal(scheduleNativeUpdate.mock.callCount(), 1);
    });

    for (const asynchronous of [false, true]) {
      it(`publishes changes when the callback ${asynchronous ? "rejects" : "throws"}`, async () => {
        const failure = new Error("Menu transaction failed");
        const transaction = menu.transactAsync(() => {
          menu.add([{ label: "Retained" }]);
          if (asynchronous) return Promise.reject(failure);
          throw failure;
        });

        await assert.rejects(transaction, (thrown) => thrown === failure);
        assert.deepEqual(
          changed.mock.calls.map((call) => call.arguments),
          [[menu.getTemplate()]],
        );
        assert.equal(scheduleNativeUpdate.mock.callCount(), 1);
        menu.add([{ label: "Afterwards" }]);
        assert.equal(changed.mock.callCount(), 2);
      });
    }

    it("waits for the outermost transaction after a nested rejection", async () => {
      await menu.transactAsync(async () => {
        menu.add([{ label: "Outer" }]);
        const failure = new Error("Nested transaction failed");
        await assert.rejects(
          menu.transactAsync(async () => {
            menu.add([{ label: "Inner" }]);
            throw failure;
          }),
          (thrown) => thrown === failure,
        );
        assert.equal(changed.mock.callCount(), 0);
        assert.equal(scheduleNativeUpdate.mock.callCount(), 0);
        menu.add([{ label: "After inner" }]);
      });

      assert.deepEqual(
        changed.mock.calls.map((call) => call.arguments),
        [[menu.getTemplate()]],
      );
      assert.equal(scheduleNativeUpdate.mock.callCount(), 1);
    });

    it("does not publish when the transaction did not change the menu", async () => {
      await menu.transactAsync(async () => {});
      assert.equal(changed.mock.callCount(), 0);
      assert.equal(scheduleNativeUpdate.mock.callCount(), 0);
    });
  });

  describe("::add(items)", function () {
    it("renders a contributed mnemonic without changing the registered item identity", function () {
      const item = { label: "Find All", mnemonic: "L", command: "fixture:find-all" };
      const contribution = menu.add([{ label: "Actions", submenu: [item] }]);
      for (const [platform, expectedLabel] of [
        ["win32", "Find A&ll"],
        ["linux", "Find A&ll"],
        ["darwin", "Find All"],
      ]) {
        menu.platform = platform;
        const [row] = menu.getTemplate()[0].submenu;
        assert.deepEqual(row, {
          label: expectedLabel,
          id: "Find All",
          command: "fixture:find-all",
        });
        const [nativeRow] = menu.prepareNativeTemplate(document.body)[0].submenu;
        assert.equal(nativeRow.label, expectedLabel);
        assert.equal(nativeRow.id, "Find All");
      }
      assert.deepEqual(item, { label: "Find All", mnemonic: "L", command: "fixture:find-all" });
      contribution.dispose();
      assert.deepEqual(menu.getTemplate(), []);
    });

    it("shares package configuration files under App on every platform", function () {
      for (const platform of ["win32", "linux", "darwin"]) {
        menu.clear();
        menu.platform = platform;
        const parent = "App";
        menu.add([
          {
            label: parent,
            submenu: [
              {
                label: "Configuration Files",
                groupOrder: ["editor", "packages", "extensions"],
                submenu: [{ label: "Config", command: "config", group: "editor", order: 10 }],
              },
            ],
          },
        ]);
        const contribution = [
          {
            label: "File",
            submenu: [{ label: "New Notebook", command: "new-notebook" }],
          },
          {
            label: "App",
            submenu: [
              {
                label: "Configuration Files",
                submenu: [
                  {
                    label: "Project List",
                    command: "edit-projects",
                    group: "packages",
                    order: 10,
                  },
                ],
              },
            ],
          },
        ];
        const original = JSON.stringify(contribution);
        const registration = menu.add(contribution);
        const configuration = () =>
          menu
            .getTemplate()
            .find((item) => item.id === parent)
            .submenu.find((item) => item.id === "Configuration Files").submenu;
        assert.deepEqual(
          configuration().map((item) => item.command ?? item.type),
          ["config", "separator", "edit-projects"],
        );
        const file = menu.getTemplate().find((item) => item.id === "File");
        assert.equal(
          file.submenu.some((item) => item.command === "new-notebook"),
          true,
        );
        assert.equal(
          file.submenu.some((item) => item.id === "Configuration Files"),
          false,
        );
        assert.equal(JSON.stringify(contribution), original);
        registration.dispose();
        assert.deepEqual(
          configuration().map((item) => item.command),
          ["config"],
        );
        assert.equal(
          menu.getTemplate().some((item) => item.id === "File"),
          false,
        );
      }
    });

    it("drops the positioning keys, which the application menu never reads", function () {
      // sortMenuItems is the context menu's; nothing applies these here. Left
      // in place they would reach Menu.buildFromTemplate, which reads the same
      // four keys against `id` rather than `command`.
      const items = [
        {
          label: "A",
          submenu: [{ label: "B", command: "b", after: ["c"], beforeGroupContaining: ["d"] }],
        },
      ];
      const disposable = menu.add(items);

      assert.deepEqual(menu.template, [
        { label: "A", id: "A", submenu: [{ label: "B", id: "B", command: "b" }] },
      ]);
      // The caller's own object is untouched — `add` clones before stripping.
      assert.deepEqual(items[0].submenu[0].after, ["c"]);
      disposable.dispose();
      assert.deepEqual(menu.template, []);
    });

    it("can add new menus that can be removed with the returned disposable", function () {
      const disposable = menu.add([{ label: "A", submenu: [{ label: "B", command: "b" }] }]);
      assert.deepEqual(menu.template, [
        {
          label: "A",
          id: "A",
          submenu: [{ label: "B", id: "B", command: "b" }],
        },
      ]);
      disposable.dispose();
      assert.deepEqual(menu.template, []);
    });

    it("can add submenu items to existing menus that can be removed with the returned disposable", function () {
      const disposable1 = menu.add([{ label: "A", submenu: [{ label: "B", command: "b" }] }]);
      const disposable2 = menu.add([
        {
          label: "A",
          submenu: [{ label: "C", submenu: [{ label: "D", command: "d" }] }],
        },
      ]);
      const disposable3 = menu.add([
        {
          label: "A",
          submenu: [{ label: "C", submenu: [{ label: "E", command: "e" }] }],
        },
      ]);

      assert.deepEqual(menu.template, [
        {
          label: "A",
          id: "A",
          submenu: [
            { label: "B", id: "B", command: "b" },
            {
              label: "C",
              id: "C",
              submenu: [
                { label: "D", id: "D", command: "d" },
                { label: "E", id: "E", command: "e" },
              ],
            },
          ],
        },
      ]);

      disposable3.dispose();
      assert.deepEqual(menu.template, [
        {
          label: "A",
          id: "A",
          submenu: [
            { label: "B", id: "B", command: "b" },
            {
              label: "C",
              id: "C",
              submenu: [{ label: "D", id: "D", command: "d" }],
            },
          ],
        },
      ]);

      disposable2.dispose();
      assert.deepEqual(menu.template, [
        {
          label: "A",
          id: "A",
          submenu: [{ label: "B", id: "B", command: "b" }],
        },
      ]);

      disposable1.dispose();
      assert.deepEqual(menu.template, []);
    });

    it("does not add duplicate labels to the same menu", function () {
      const originalItemCount = menu.template.length;
      menu.add([{ label: "A", submenu: [{ label: "B", command: "b" }] }]);
      menu.add([{ label: "A", submenu: [{ label: "B", command: "b" }] }]);
      assert.deepEqual(menu.template[originalItemCount], {
        label: "A",
        id: "A",
        submenu: [{ label: "B", id: "B", command: "b" }],
      });
    });
  });

  describe("::update()", function () {
    let target, commands, bindings;

    beforeEach(() => {
      menu.platform = "darwin";
      target = document.createElement("button");
      target.className = "native-menu-target";
      document.body.appendChild(target);
      target.focus();
      commands = lumine.commands.add(target, { b() {}, c() {}, d() {} });
      bindings = [];
    });

    afterEach(() => {
      for (const binding of bindings) binding.dispose();
      commands.dispose();
      target.remove();
    });

    const addBindings = (keymap) => bindings.push(lumine.keymaps.add("native-menu-spec", keymap));
    const sentItems = () => menu.sendToBrowserProcess.mock.calls.at(-1).arguments[0][0].submenu;
    const attachDocument = () =>
      menu.attachWorkspace({
        observeWindows(callback) {
          callback({ getDocument: () => document });
          return new Disposable();
        },
        getFocusedWindow: () => null,
      });

    it("prepares one native snapshot when flushing a batch of changes", (t) => {
      t.mock.method(menu, "getTemplate");
      menu.update();
      menu.update();
      assert.equal(menu.getTemplate.mock.callCount(), 0);
      specClock.tick(1);
      assert.equal(menu.getTemplate.mock.callCount(), 1);
    });

    it("delivers canonical change snapshots synchronously to observers", (t) => {
      const changed = t.mock.fn();
      const subscription = menu.onDidChange(changed);
      menu.add([{ label: "Startup", submenu: [{ label: "Action", command: "spec:action" }] }]);
      assert.equal(changed.mock.callCount(), 1);
      assert.deepEqual(changed.mock.calls.at(-1).arguments[0], menu.getTemplate());
      subscription.dispose();
    });

    it("uses the real target for availability, scope, and effective shortcuts", () => {
      menu.add([
        {
          label: "Actions",
          submenu: [
            { label: "Available", command: "b", scope: ".native-menu-target" },
            { label: "Wrong Scope", command: "b", scope: ".other-target" },
            { label: "Missing", command: "missing" },
            { label: "Explicitly Disabled", command: "b", enabled: false },
            { label: "System", command: "application:quit" },
            { label: "Native", role: "hide" },
          ],
        },
      ]);
      addBindings({ ".native-menu-target": { "ctrl-b": "b" } });
      specClock.tick(1);
      assert.deepEqual(
        sentItems().map((item) => item.enabled),
        [true, false, false, false, true, true],
      );
      assert.deepEqual(
        sentItems()
          .slice(0, 4)
          .map((item) => item.keystrokes),
        [["ctrl-b"], [], [], []],
      );
      assert.deepEqual(sentItems()[5].keystrokes, []);
    });

    it("does not infer an editor binding while an unrelated input has focus", () => {
      menu.add([{ label: "Actions", submenu: [{ label: "B", command: "b" }] }]);
      addBindings({ "lumine-text-editor": { "ctrl-b": "b" } });
      specClock.tick(1);
      assert.deepEqual(sentItems()[0].keystrokes, []);
    });

    it("disables native submenus when every visible action is unavailable", () => {
      menu.add([
        {
          label: "Actions",
          submenu: [
            { label: "Missing", command: "menu-manager:unregistered" },
            { type: "separator" },
            { label: "Hidden", command: "application:new-window", visible: false },
            { label: "Disabled", command: "application:new-window", enabled: false },
          ],
        },
      ]);
      assert.equal(menu.prepareNativeTemplate(target)[0].enabled, false);
      menu.add([
        { label: "Actions", submenu: [{ label: "New Window", command: "application:new-window" }] },
      ]);
      assert.equal(menu.prepareNativeTemplate(target)[0].enabled, true);
    });

    it("leaves native Services available for the operating system to populate", () => {
      menu.add([
        { label: "Services", role: "services", submenu: [] },
        { label: "Empty Extension", submenu: [] },
      ]);
      assert.deepEqual(
        menu.prepareNativeTemplate(target).map((item) => item.enabled),
        [true, false],
      );
    });

    it("refreshes native availability without moving focus and passes variant details", (t) => {
      let available = false;
      const detail = { repository: "selected" };
      const handler = t.mock.fn();
      const registration = lumine.commands.add(target, "menu-manager:conditional", {
        isAvailable: (context) => available && context.detail?.repository === detail.repository,
        didDispatch: handler,
      });
      menu.add([
        {
          label: "Git",
          submenu: [{ label: "Run", command: "menu-manager:conditional", commandDetail: detail }],
        },
      ]);
      try {
        specClock.tick(1);
        assert.equal(sentItems()[0].enabled, false);
        available = true;
        lumine.commands.invalidateAvailability();
        specClock.tick(1);
        assert.equal(sentItems()[0].enabled, true);
        available = false;
        assert.equal(
          menu.dispatchNativeMenuCommand("menu-manager:conditional", detail, {}, document),
          null,
        );
        assert.equal(handler.mock.callCount(), 0);
      } finally {
        registration.dispose();
      }
    });

    it("keeps native editing commands available on supported Chromium inputs", (t) => {
      const subscriptions = new CompositeDisposable();
      const performWebContentsAction = t.mock.fn();
      WindowEventHandler.prototype.handleNativeKeybindings.call({
        lumineEnvironment: lumine,
        subscriptions,
        applicationDelegate: { performWebContentsAction },
      });
      const input = document.createElement("input");
      input.className = "native-key-bindings";
      document.body.appendChild(input);
      menu.add([
        {
          label: "Edit",
          submenu: ["copy", "paste", "undo", "redo", "select-all", "cut"].map((name) => ({
            label: name,
            command: `core:${name}`,
          })),
        },
      ]);
      try {
        assert.deepEqual(
          menu.prepareNativeTemplate(input)[0].submenu.map((item) => item.enabled),
          [true, true, true, true, true, true],
        );
        lumine.commands.dispatch(input, "core:copy");
        assert.deepEqual(
          performWebContentsAction.mock.calls.map((call) => call.arguments),
          [["copy"]],
        );
        input.className = "";
        assert.deepEqual(
          menu.prepareNativeTemplate(input)[0].submenu.map((item) => item.enabled),
          [false, false, false, false, false, false],
        );
      } finally {
        subscriptions.dispose();
        input.remove();
      }
    });

    it("respects overrides and unset bindings only in the current target ancestry", () => {
      menu.add([{ label: "Actions", submenu: [{ label: "B", command: "b" }] }]);
      addBindings({ ".native-menu-target": { "ctrl-b": "b", "ctrl-c": "b" } });
      addBindings({ ".unrelated-target": { "ctrl-b": "unset!" } });
      addBindings({ ".native-menu-target": { "ctrl-c": "c" } });
      specClock.tick(1);
      assert.deepEqual(sentItems()[0].keystrokes, ["ctrl-b"]);
      addBindings({ ".native-menu-target": { "ctrl-b": "unset!" } });
      menu.update();
      specClock.tick(1);
      assert.deepEqual(sentItems()[0].keystrokes, []);
    });

    it("scans bindings once for rows sharing the same target", (t) => {
      menu.add([
        {
          label: "Actions",
          submenu: [
            { label: "B", command: "b" },
            { label: "C", command: "c" },
          ],
        },
      ]);
      const find = t.mock.method(lumine.keymaps, "findKeyBindings");
      menu.prepareNativeTemplate(target);
      assert.deepEqual(
        find.mock.calls.map((call) => call.arguments),
        [[]],
      );
    });

    it("resolves explicit shortcut targets before sending serializable row state", () => {
      menu.add([
        {
          label: "Actions",
          submenu: [
            { label: "Plain", command: "b" },
            { label: "Variant", command: "b", commandDetail: { alternate: true } },
            {
              label: "Equivalent",
              command: "b",
              commandDetail: { alternate: true },
              keyBindingCommand: "c",
              keyBindingTarget: () => target,
            },
          ],
        },
      ]);
      addBindings({ ".native-menu-target": { "ctrl-b": "b", "ctrl-c": "c" } });
      specClock.tick(1);
      assert.deepEqual(
        sentItems().map((item) => item.keystrokes),
        [["ctrl-b"], [], ["ctrl-c"]],
      );
      assert.equal(sentItems()[2].keyBindingTarget, undefined);
      assert.equal(sentItems()[2].keyBindingCommand, undefined);
      assert.doesNotThrow(() => structuredClone(sentItems()));
    });

    it("omits shortcuts that conflict with AltGraph characters on macOS", () => {
      menu.add([
        {
          label: "Actions",
          submenu: [
            { label: "B", command: "b" },
            { label: "C", command: "c" },
            { label: "D", command: "d" },
          ],
        },
      ]);
      addBindings({
        ".native-menu-target": { "alt-b": "b", "alt-shift-c": "c", "alt-cmd-d": "d" },
      });
      specClock.tick(1);
      assert.deepEqual(
        sentItems().map((item) => item.keystrokes),
        [[], [], ["alt-cmd-d"]],
      );
    });

    it("refreshes native availability after command registration and removal", (t) => {
      menu.add([{ label: "Actions", submenu: [{ label: "Later", command: "native-menu:later" }] }]);
      specClock.tick(1);
      assert.equal(sentItems()[0].enabled, false);
      const changed = t.mock.fn();
      const subscription = menu.onDidChange(changed);
      const later = lumine.commands.add(target, "native-menu:later", () => {});
      specClock.tick(1);
      assert.equal(sentItems()[0].enabled, true);
      later.dispose();
      specClock.tick(1);
      assert.equal(sentItems()[0].enabled, false);
      assert.equal(changed.mock.callCount(), 0);
      subscription.dispose();
    });

    it("refreshes a focused row when its scope attributes change", async () => {
      attachDocument();
      menu.add([
        {
          label: "Actions",
          submenu: [{ label: "Scoped", command: "b", scope: ".native-menu-target" }],
        },
      ]);
      specClock.tick(1);
      assert.equal(sentItems()[0].enabled, true);
      target.className = "changed-context";
      await Promise.resolve();
      specClock.tick(1);
      assert.equal(sentItems()[0].enabled, false);
    });

    it("releases a cancelled session on a genuine later focus change", (t) => {
      attachDocument();
      menu.beginNativeMenu(document);
      menu.endNativeMenu();
      const other = document.createElement("button");
      document.body.appendChild(other);
      const handler = t.mock.fn();
      const registration = lumine.commands.add(other, "native-menu:other", handler);
      try {
        other.focus();
        menu.dispatchNativeMenuCommand("native-menu:other", null, {}, document);
        assert.equal(handler.mock.callCount(), 1);
        assert.equal(handler.mock.calls.at(-1).arguments[0].target, other);
      } finally {
        registration.dispose();
        other.remove();
      }
    });

    it("preserves the source target while the title-bar menubar owns focus", async () => {
      menu.add([{ label: "Actions", submenu: [{ label: "B", command: "b" }] }]);
      const menuBar = menu.createMenuBar({ document });
      menuBar.element.classList.add("title-bar-menu-bar");
      document.body.appendChild(menuBar.element);
      attachDocument();
      try {
        menuBar.focus();
        assert.equal(document.activeElement, menuBar.buttons[0].element);
        await Promise.resolve();
        specClock.tick(1);
        assert.equal(sentItems()[0].enabled, true);
        menu.beginNativeMenu(document);
        menu.update();
        specClock.tick(1);
        assert.equal(sentItems()[0].enabled, true);
      } finally {
        menuBar.destroy();
      }
    });

    it("cancels a pending browser-process update when destroyed", () => {
      menu.update();
      menu.destroy();
      specClock.tick(1);
      assert.equal(menu.sendToBrowserProcess.mock.callCount(), 0);
    });
  });
  describe("core-owned menu layout", () => {
    it("retains the core layout through extension insertion and disposal", () => {
      menu.loadPlatformItems();
      const fileMenu = () => menu.getTemplate().find((item) => item.id === "File").submenu;
      const initial = fileMenu();
      const disposable = menu.add([
        {
          label: "File",
          groupOrder: ["close", "open", "new"],
          submenu: [
            { label: "New Fixture", command: "fixture:new", group: "new", order: 20 },
            { label: "Browse Fixture", command: "fixture:open", group: "open", order: 20 },
            { label: "Unclassified Fixture", command: "fixture:unknown" },
          ],
        },
      ]);
      const items = fileMenu();
      assert.equal(items.at(-1).command, "pane:close");
      assert.ok(
        items.findIndex((item) => item.command === "fixture:new") <
          items.findIndex((item) => item.command === "fixture:open"),
      );
      assert.ok(
        items.findIndex((item) => item.command === "fixture:unknown") <
          items.findIndex((item) => item.command === "core:close"),
      );
      disposable.dispose();
      assert.deepEqual(fileMenu(), initial);
      assert.ok(!JSON.stringify(menu.getTemplate()).includes('"groupOrder"'));
    });
  });

  it("updates the application menu when a keymap is reloaded", function (t) {
    t.mock.method(menu, "update", () => {});
    const keymapPath = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
      "packages",
      "package-with-keymaps",
      "keymaps",
      "keymap-1.json",
    );
    lumine.keymaps.reloadKeymap(keymapPath);
    assert.notEqual(menu.update.mock.callCount(), 0);
  });
});
