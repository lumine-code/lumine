const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const MenuHelpers = require("../../src/menu-helpers");
const MenuManager = require("../../src/menu-manager");

// The application-menu path normalizes nothing: `merge` only ever appends,
// `unmerge` can never match a separator, and the template goes straight to
// Electron. Every menu convention in the workspace CLAUDE.md follows from that,
// so pin the behaviour here rather than rediscovering it from a broken menu.
describe("MenuHelpers", function () {
  describe("command availability", () => {
    it("combines the registered command with an additional ancestor scope", (t) => {
      const surface = document.createElement("div");
      surface.className = "menu-command-surface";
      const target = document.createElement("span");
      surface.append(target);
      const commands = {
        canDispatch: t.mock.fn(() => true),
      };
      const item = { command: "test:run", scope: ".menu-command-surface" };
      assert.equal(MenuHelpers.isMenuItemEnabled(item, target, commands), true);
      assert.deepEqual(
        commands.canDispatch.mock.calls.map((call) => call.arguments),
        [[target, "test:run", undefined]],
      );
      commands.canDispatch.mock.resetCalls();
      surface.className = "other-surface";
      assert.equal(MenuHelpers.isMenuItemEnabled(item, target, commands), false);
      assert.equal(commands.canDispatch.mock.callCount(), 0);
      surface.className = "menu-command-surface";
      commands.canDispatch.mock.mockImplementation(() => false);
      assert.equal(MenuHelpers.isMenuItemEnabled(item, target, commands), false);
      assert.equal(
        MenuHelpers.isMenuItemEnabled({ ...item, enabled: false }, target, commands),
        false,
      );
    });

    it("preserves and validates the optional scope and command target policy", () => {
      assert.deepEqual(
        MenuHelpers.cloneMenuItem({
          label: "Editor",
          scope: "lumine-text-editor:not([mini])",
          commandTarget: "focus",
        }),
        {
          id: "Editor",
          label: "Editor",
          scope: "lumine-text-editor:not([mini])",
          commandTarget: "focus",
        },
      );
      assert.throws(() => MenuHelpers.cloneMenuItem({ label: "Invalid", scope: 1 }), TypeError);
      assert.throws(() => MenuHelpers.cloneMenuItem({ label: "Invalid", scope: "[" }), SyntaxError);
      assert.throws(
        () => MenuHelpers.cloneMenuItem({ label: "Invalid", commandTarget: "active-editor" }),
        TypeError,
      );
    });
  });

  describe("::stripPositioningKeys", function () {
    it("removes all four keys at every depth and leaves everything else", function () {
      const items = [
        {
          label: "A",
          id: "A",
          before: ["x"],
          submenu: [
            { type: "separator" },
            { label: "B", id: "B", command: "b", after: ["y"], afterGroupContaining: ["z"] },
          ],
        },
        { label: "C", id: "C", command: "c", beforeGroupContaining: ["w"] },
      ];

      assert.deepEqual(MenuHelpers.stripPositioningKeys(items), [
        {
          label: "A",
          id: "A",
          submenu: [{ type: "separator" }, { label: "B", id: "B", command: "b" }],
        },
        { label: "C", id: "C", command: "c" },
      ]);
    });
  });

  describe("::merge", function () {
    it("appends rather than inserting", function () {
      const menu = [
        { label: "A", id: "A" },
        { label: "B", id: "B" },
      ];
      MenuHelpers.merge(menu, { label: "C", command: "c" });
      assert.deepEqual(
        menu.map(({ label }) => label),
        ["A", "B", "C"],
      );
    });

    it("merges by id, which defaults to the label with mnemonics stripped", function () {
      const menu = [];
      MenuHelpers.merge(menu, {
        label: process.platform === "darwin" ? "Packages" : "&Packages",
        submenu: [{ label: "One", command: "one" }],
      });
      MenuHelpers.merge(menu, {
        label: "Packages",
        submenu: [{ label: "Two", command: "two" }],
      });
      assert.equal(menu.length, 1);
      assert.deepEqual(
        menu[0].submenu.map(({ label }) => label),
        ["One", "Two"],
      );
    });

    it("never matches a separator, so consecutive merges keep every one", function () {
      const menu = [];
      MenuHelpers.merge(menu, { label: "A", command: "a" });
      MenuHelpers.merge(menu, { type: "separator" });
      MenuHelpers.merge(menu, { label: "B", command: "b" });
      MenuHelpers.merge(menu, { type: "separator" });
      assert.deepEqual(
        menu.map((item) => item.label || item.type),
        ["A", "separator", "B", "separator"],
      );
    });

    describe("specificity", function () {
      // `merge`'s third argument is a specificity, except for one value: `false`
      // means "never override", which ContextMenuManager passes when folding a
      // shallower element's items into a template a deeper one already filled.
      it("lets an equal specificity replace, so the later contributor wins", function () {
        const menu = [];
        MenuHelpers.merge(menu, { label: "A", command: "first" }, 10);
        MenuHelpers.merge(menu, { label: "A", command: "second" }, 10);
        assert.deepEqual(menu, [{ label: "A", id: "A", command: "second" }]);
      });

      it("keeps the more specific item when a less specific one follows", function () {
        const menu = [];
        MenuHelpers.merge(menu, { label: "A", command: "specific" }, 20);
        MenuHelpers.merge(menu, { label: "A", command: "vague" }, 10);
        assert.deepEqual(menu, [{ label: "A", id: "A", command: "specific" }]);
      });

      it("treats a specificity of zero as a specificity, not as the sentinel", function () {
        // `calculateSpecificity` legitimately answers 0 — for `*`, for a
        // selector whose first comma-branch is empty, for a bare combinator.
        // A truthiness check made such an item unable to override anything,
        // including another item scoring 0.
        const menu = [];
        MenuHelpers.merge(menu, { label: "A", command: "first" }, 0);
        MenuHelpers.merge(menu, { label: "A", command: "second" }, 0);
        assert.deepEqual(menu, [{ label: "A", id: "A", command: "second" }]);
      });

      it("never lets the false sentinel replace, even against a stored zero", function () {
        const menu = [];
        MenuHelpers.merge(menu, { label: "A", command: "kept" }, 0);
        MenuHelpers.merge(menu, { label: "A", command: "ignored" }, false);
        assert.deepEqual(menu, [{ label: "A", id: "A", command: "kept" }]);
      });
    });

    it("keeps the positioning keys, which the context menu's sort still has to read", function () {
      const menu = [];
      MenuHelpers.merge(menu, { label: "A", command: "a", after: ["b"] });
      assert.deepEqual(menu[0].after, ["b"]);
    });

    it("refuses a separator only when the menu already ends in one", function () {
      const menu = [{ label: "A", id: "A" }, { type: "separator" }];
      MenuHelpers.merge(menu, { type: "separator" });
      assert.equal(menu.length, 2);
    });

    it("drops keys outside the whitelist, including functions", function () {
      const menu = [];
      MenuHelpers.merge(menu, {
        label: "A",
        command: "a",
        shouldDisplay: () => true,
        created: () => {},
      });
      assert.equal(menu[0].shouldDisplay, undefined);
      assert.equal(menu[0].created, undefined);
    });
  });

  describe("::unmerge", function () {
    it("never removes a separator", function () {
      const menu = [{ label: "A", id: "A" }, { type: "separator" }];
      MenuHelpers.unmerge(menu, { type: "separator" });
      assert.equal(menu.length, 2);
    });

    it("splices a parent once its non-separator children are gone", function () {
      const menu = [];
      MenuHelpers.merge(menu, {
        label: "Search",
        submenu: [{ label: "Find", command: "find" }, { type: "separator" }],
      });
      MenuHelpers.unmerge(menu, {
        label: "Search",
        submenu: [{ label: "Find", command: "find" }],
      });
      assert.deepEqual(menu, []);
    });

    it("keeps a structural id in place when it empties", function () {
      const menu = [];
      MenuHelpers.merge(menu, { label: "Search", submenu: [{ label: "Find", command: "find" }] });
      MenuHelpers.merge(menu, { label: "Packages", submenu: [{ label: "Manage", command: "m" }] });
      const structuralIds = new Set(["Search", "Packages"]);

      MenuHelpers.unmerge(
        menu,
        { label: "Search", submenu: [{ label: "Find", command: "find" }] },
        structuralIds,
      );

      assert.deepEqual(
        menu.map(({ label }) => label),
        ["Search", "Packages"],
      );
      assert.deepEqual(menu[0].submenu, []);
    });

    it("only protects the top level, never a nested item", function () {
      const menu = [];
      MenuHelpers.merge(menu, {
        label: "Packages",
        submenu: [{ label: "Search", submenu: [{ label: "Find", command: "find" }] }],
      });

      MenuHelpers.unmerge(
        menu,
        {
          label: "Packages",
          submenu: [{ label: "Search", submenu: [{ label: "Find", command: "find" }] }],
        },
        new Set(["Packages", "Search"]),
      );

      assert.deepEqual(
        menu.map(({ label }) => label),
        ["Packages"],
      );
      assert.deepEqual(menu[0].submenu, []);
    });

    it("keeps a declared nested submenu in place through package reactivation", function () {
      const menu = [];
      MenuHelpers.merge(menu, {
        label: "View",
        submenu: [
          { label: "Toggle View", submenu: [] },
          { label: "Open View", submenu: [] },
        ],
      });
      const contribution = {
        label: "View",
        submenu: [
          { label: "Toggle View", submenu: [{ label: "Tree View", command: "tree-view:toggle" }] },
        ],
      };
      MenuHelpers.merge(menu, contribution);
      MenuHelpers.unmerge(
        menu,
        contribution,
        new Set(["View", "View/Toggle View", "View/Open View"]),
      );
      assert.deepEqual(
        menu[0].submenu.map(({ label }) => label),
        ["Toggle View", "Open View"],
      );
      assert.deepEqual(menu[0].submenu[0].submenu, []);
      MenuHelpers.merge(menu, contribution);
      assert.deepEqual(
        menu[0].submenu.map(({ label }) => label),
        ["Toggle View", "Open View"],
      );
      assert.equal(menu[0].submenu[0].submenu[0].command, "tree-view:toggle");
    });
  });

  describe("::normalizeLabel", function () {
    it("strips mnemonics everywhere but darwin", function () {
      const normalized = MenuHelpers.normalizeLabel("&Packages");
      if (process.platform === "darwin") {
        assert.equal(normalized, "&Packages");
      } else {
        assert.equal(normalized, "Packages");
      }
    });

    it("returns undefined for a missing label", function () {
      assert.equal(MenuHelpers.normalizeLabel(null), undefined);
    });
  });
});

describe("MenuManager::sortPackagesMenu", function () {
  let menu = null;

  beforeEach(function (t) {
    menu = new MenuManager({
      keymapManager: lumine.keymaps,
      packageManager: lumine.packages,
    });
    t.mock.method(menu, "sendToBrowserProcess", () => {});
    menu.initialize({ resourcePath: lumine.application.getResourcePath() });
    menu.template = [
      {
        label: "Packages",
        id: "Packages",
        submenu: [
          { label: "Open Package Manager", id: "Open Package Manager", command: "s" },
          { type: "separator" },
        ],
      },
    ];
  });

  afterEach(() => {
    return menu.destroy();
  });

  const labels = () => menu.template[0].submenu.map((item) => item.label || item.type);

  it("sorts only the items after the platform file's separator", function () {
    menu.add([{ label: "Packages", submenu: [{ label: "Zulu", command: "z" }] }]);
    menu.add([{ label: "Packages", submenu: [{ label: "Alpha", command: "a" }] }]);
    menu.sortPackagesMenu();
    assert.deepEqual(labels(), ["Open Package Manager", "separator", "Alpha", "Zulu"]);
  });

  it("re-sorts a package that arrives after the initial activation", function () {
    menu.add([{ label: "Packages", submenu: [{ label: "Alpha", command: "a" }] }]);
    menu.add([{ label: "Packages", submenu: [{ label: "Zulu", command: "z" }] }]);
    menu.sortPackagesMenu();

    menu.add([{ label: "Packages", submenu: [{ label: "Mike", command: "m" }] }]);
    assert.deepEqual(labels(), ["Open Package Manager", "separator", "Alpha", "Zulu", "Mike"]);

    menu.sortPackagesMenu();
    assert.deepEqual(labels(), ["Open Package Manager", "separator", "Alpha", "Mike", "Zulu"]);
  });

  it("sorts when a package activates after startup", function () {
    menu.add([{ label: "Packages", submenu: [{ label: "Zulu", command: "z" }] }]);
    menu.add([{ label: "Packages", submenu: [{ label: "Alpha", command: "a" }] }]);
    lumine.packages.emitter.emit("did-activate-package", {});
    assert.deepEqual(labels(), ["Open Package Manager", "separator", "Alpha", "Zulu"]);
  });

  it("publishes both sorted lists once and skips activations without menu changes", (t) => {
    const contribution = menu.add([
      {
        label: "Packages",
        submenu: [
          { label: "Zulu", command: "fixture:z" },
          { label: "Alpha", command: "fixture:a" },
        ],
      },
      {
        label: "View",
        submenu: [
          {
            label: "Toggle View",
            submenu: [
              { label: "Zulu", command: "fixture:z" },
              { label: "Alpha", command: "fixture:a" },
            ],
          },
        ],
      },
    ]);
    const changed = t.mock.fn();
    menu.onDidChange(changed);
    const activate = () => lumine.packages.emitter.emit("did-activate-package", {});

    activate();
    assert.deepEqual(
      changed.mock.calls.map((call) => call.arguments),
      [[menu.getTemplate()]],
    );
    const [packages, view] = changed.mock.calls.at(-1).arguments[0];
    assert.deepEqual(
      packages.submenu.map(({ label }) => label),
      ["Open Package Manager", undefined, "Alpha", "Zulu"],
    );
    assert.deepEqual(
      view.submenu[0].submenu.map(({ label }) => label),
      ["Alpha", "Zulu"],
    );

    activate();
    assert.equal(changed.mock.callCount(), 1);

    contribution.dispose();
    assert.equal(changed.mock.callCount(), 2);
    assert.ok(!JSON.stringify(changed.mock.calls.at(-1).arguments[0]).includes("fixture:"));
  });

  it("sorts shared View lists while preserving the action order inside packages", function () {
    menu.add([
      {
        label: "View",
        submenu: [
          { label: "Toggle View", submenu: [{ label: "Zulu", command: "z" }] },
          { label: "Editor", submenu: [{ label: "Zoom", command: "zoom" }] },
          { label: "Open or Focus View", submenu: [{ label: "Zulu", command: "open-z" }] },
          { label: "Panes", submenu: [{ label: "Split Up" }, { label: "Split Down" }] },
        ],
      },
      {
        label: "Packages",
        submenu: [{ label: "Sample", submenu: [{ label: "Run" }, { label: "Configure" }] }],
      },
    ]);
    menu.add([
      {
        label: "View",
        submenu: [
          { label: "Toggle View", submenu: [{ label: "Alpha", command: "a" }] },
          { label: "Editor", submenu: [{ label: "Guides", command: "guides" }] },
          { label: "Open or Focus View", submenu: [{ label: "Alpha", command: "open-a" }] },
        ],
      },
    ]);
    lumine.packages.emitter.emit("did-activate-package", {});
    const view = menu.template.find(({ id }) => id === "View");
    assert.deepEqual(
      view.submenu.map(({ label }) => label),
      ["Toggle View", "Editor", "Open or Focus View", "Panes"],
    );
    assert.deepEqual(
      view.submenu[0].submenu.map(({ label }) => label),
      ["Alpha", "Zulu"],
    );
    assert.deepEqual(
      view.submenu[1].submenu.map(({ label }) => label),
      ["Guides", "Zoom"],
    );
    assert.deepEqual(
      view.submenu[2].submenu.map(({ label }) => label),
      ["Alpha", "Zulu"],
    );
    assert.deepEqual(
      view.submenu[3].submenu.map(({ label }) => label),
      ["Split Up", "Split Down"],
    );
    const sample = menu.template[0].submenu.find(({ label }) => label === "Sample");
    assert.deepEqual(
      sample.submenu.map(({ label }) => label),
      ["Run", "Configure"],
    );
  });
});
