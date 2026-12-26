const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

// `menus/{win32,linux,darwin}.json` are three spellings of one menu bar. They
// diverge only where a platform requires it, and every such divergence is named
// in ALLOWED_DIVERGENCES below with the reason. Anything else is drift: the swap
// of two Selection items on darwin, the Cut/Copy mnemonics that disagreed
// between win32 and linux, and the four update items that outlived the code
// that flipped them all shipped that way and none of them was deliberate.
const PLATFORMS = ["win32", "linux", "darwin"];

// Paths whose presence, label or position is platform-specific. A path listed
// here is excluded from the cross-platform comparison entirely.
const ALLOWED_DIVERGENCES = [
  // macOS adds native application services and visibility actions to App.
  "/App/Install Shell Commands",
  "/App/Services",
  "/App/Hide Lumine",
  "/App/Hide Others",
  "/App/Show All",
  // macOS ships a Window menu with the standard role.
  "/Window",
  // Quit is spelled by platform convention, under App on every platform.
  "/App/Exit",
  "/App/Quit",
  "/App/Quit Lumine",
  // There is no in-window menu bar to toggle on macOS.
  "/View/Toggle Menu Bar",
];

// Paths whose own attributes are platform-specific but whose children are not.
// Unlike ALLOWED_DIVERGENCES these match exactly, so the submenu is still
// compared item by item.
const ALLOWED_NODE_DIVERGENCES = [
  // macOS wires the Help menu to the system help search field through its role.
  "/Help",
];

// Menu commands this repository does not register itself. Everything else must
// resolve, which is what keeps a menu item from outliving its command — the way
// `application:install-update` did after its main-process handler went away.
const EXTERNALLY_PROVIDED = [/^settings-view:/, /^launcher:/];

// Not every core command is registered in the renderer a spec runs in: the
// `window:*` family lives in WindowEventHandler, `application:*` is handled in
// the main process, and HistoryManager registers its own. Reading src/ catches
// what the registry cannot see, and is what fails when a command is deleted.
function sourceText() {
  const srcDir = path.join(require("node:path").resolve(__dirname, "../../../spec"), "..", "src");
  const read = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) return read(entryPath);
      return entry.name.endsWith(".js") ? [fs.readFileSync(entryPath, "utf8")] : [];
    });
  return read(srcDir).join("\n");
}

// A trailing separator anchors the package contributions appended later.
// Recent projects use named groups instead; anywhere else
// a trailing separator renders as a rule with nothing under it.
const TRAILING_SEPARATOR_ANCHORS = ["/Packages"];

const readMenu = (platform) =>
  JSON.parse(
    fs.readFileSync(
      path.join(
        require("node:path").resolve(__dirname, "../../../spec"),
        "..",
        "menus",
        `${platform}.json`,
      ),
      "utf8",
    ),
  );

const strip = (label) => (label == null ? "" : label.replace(/&/g, ""));

// Flatten to `path -> what the item does`, dropping separators: their position
// is checked by the hygiene test, and identical sibling separators would
// collapse into one entry here anyway.
function flatten(items, prefix = "", out = new Map()) {
  for (const item of items) {
    if (item.type === "separator") continue;
    const itemPath = `${prefix}/${strip(item.label)}`;
    out.set(itemPath, item.command || item.role || (item.submenu ? "(submenu)" : "(inert)"));
    if (item.submenu) flatten(item.submenu, itemPath, out);
  }
  return out;
}

const isAllowed = (itemPath) =>
  ALLOWED_DIVERGENCES.some((allowed) => itemPath === allowed || itemPath.startsWith(`${allowed}/`));

const isAllowedNode = (itemPath) =>
  isAllowed(itemPath) || ALLOWED_NODE_DIVERGENCES.includes(itemPath);

function eachSubmenu(items, prefix, visit) {
  visit(items, prefix);
  for (const item of items) {
    if (item.submenu) eachSubmenu(item.submenu, `${prefix}/${strip(item.label)}`, visit);
  }
}

describe("platform menus", function () {
  const menus = {};

  beforeEach(function () {
    for (const platform of PLATFORMS) menus[platform] = readMenu(platform);
  });

  it("reserves the Selection occurrence group for package contributions", function () {
    for (const platform of PLATFORMS) {
      const selection = menus[platform].menu.find((item) => strip(item.label) === "Selection");
      const occurrencesIndex = selection.groupOrder.indexOf("occurrences");
      assert.ok(occurrencesIndex > 0);
      assert.deepEqual(selection.groupOrder.slice(occurrencesIndex - 1, occurrencesIndex + 2), [
        "cursors",
        "occurrences",
        "units",
      ]);
      assert.equal(
        selection.submenu.some((item) => item.command?.startsWith("search-panel:")),
        false,
      );
    }
  });

  it("declares the Search groups for package contributions on every platform", function () {
    for (const platform of PLATFORMS) {
      const search = menus[platform].menu.find((item) => strip(item.label) === "Search");
      assert.equal(search.label, platform === "darwin" ? "Search" : "Sea&rch");
      assert.deepEqual(search.groupOrder, [
        "buffer",
        "project",
        "results",
        "extensions",
        "history",
      ]);
      assert.deepEqual(search.submenu, []);
    }
  });

  it("declares the shared View sections in the same position on every platform", function () {
    for (const platform of PLATFORMS) {
      const items = menus[platform].menu.find((item) => strip(item.label) === "View").submenu;
      const index = items.findIndex((item) => item.command === "window:toggle-full-screen");
      assert.deepEqual(
        items.slice(index + 1, index + 4).map((item) => strip(item.label)),
        ["Toggle View", "Open or Focus View", "Editor"],
      );
      for (const section of items.slice(index + 1, index + 4))
        assert.deepEqual(section.submenu, []);
    }
  });

  it("places the shared-session window action beside New Window", function () {
    for (const platform of PLATFORMS) {
      const app = menus[platform].menu.find((item) => strip(item.label) === "App");
      const items = app.submenu;
      assert.equal(
        items.some((item) => strip(item.label) === "Windows"),
        false,
      );
      assert.equal(app.groupOrder[0], "windows");
      assert.equal(items[0].command, "application:new-window");
      const index = items.findIndex((item) => item.command === "application:new-window");
      assert.equal(items[index + 1].command, "window:new-detached-window");
      assert.equal(strip(items[index + 1].label), "New Detached Window");
    }
  });

  it("keeps development-window actions directly in Developer", function () {
    for (const platform of PLATFORMS) {
      const developer = menus[platform].menu.find((item) => strip(item.label) === "Developer");
      const windows = developer.submenu.filter((item) => item.group === "windows");
      assert.deepEqual(
        windows.map((item) => item.command),
        ["application:open-dev", "application:restart-window-in-developer-mode"],
      );
      assert.equal(
        windows.every((item) => !item.submenu),
        true,
      );
      assert.equal(
        developer.submenu.some((item) => strip(item.label) === "Development Windows"),
        false,
      );
      const specs = developer.submenu.find((item) => item.command === "window:run-package-specs");
      assert.equal(specs.group, "authoring");
      assert.equal(specs.order, 20);
    }
  });

  it("places Reload All Windows beside Reload Window in Developer on every platform", function () {
    for (const platform of PLATFORMS) {
      const items = menus[platform].menu.find((item) => strip(item.label) === "Developer").submenu;
      const index = items.findIndex((item) => item.command === "window:reload");
      const item = items[index + 1];

      assert.equal(item.command, "application:reload-all-windows");
      assert.equal(strip(item.label), "Reload All Windows");
      assert.equal(item.group, "tools");
      assert.equal(item.order, 30);
      assert.equal(items.filter((entry) => entry.command === item.command).length, 1);
    }
  });

  it("distinguishes content pickers from direct file and folder actions on every platform", function () {
    for (const platform of PLATFORMS) {
      const items = menus[platform].menu.find((item) => strip(item.label) === "File").submenu;
      const action = (command) => items.find((item) => item.command === command);
      assert.equal(strip(action("launcher:new").label), "New Content…");
      assert.equal(strip(action("launcher:open").label), "Open File…");
      assert.equal(strip(action("application:open-folder").label), "Open Folder");
      assert.equal(strip(action("application:new-file").label), "New Text File");
      assert.ok(
        items.indexOf(action("application:new-file")) < items.indexOf(action("launcher:new")),
      );
      assert.ok(action("application:new-file").order < action("launcher:new").order);
    }
  });

  it("puts application administration first and keeps File focused on documents and projects", function () {
    for (const platform of PLATFORMS) {
      const roots = menus[platform].menu;
      assert.equal(strip(roots[0].label), "App");
      assert.equal(
        roots.some((item) => strip(item.label) === "Lumine"),
        false,
      );
      const app = flatten(roots[0].submenu);
      assert.equal(app.get("/Settings"), "application:show-settings");
      assert.equal(app.get("/Configuration Files"), "(submenu)");
      assert.equal(app.get("/Close Window"), "window:close");
      assert.equal(app.get("/About Lumine"), "application:about");
      assert.equal(app.get("/Legal Information/License"), "application:open-license");
      const file = flatten(roots.find((item) => strip(item.label) === "File").submenu);
      for (const command of [
        "application:show-settings",
        "application:new-window",
        "window:new-detached-window",
        "window:close",
        "application:quit",
      ]) {
        assert.ok(![...file.values()].includes(command));
      }
      for (const submenu of [
        "Browse",
        "Projects",
        "Recent Projects",
        "File Properties",
        "External",
      ]) {
        assert.equal(file.get(`/${submenu}`), "(submenu)");
      }
      assert.equal(file.get("/Projects/Add Folder to Project…"), "application:add-project-folder");
      assert.equal(
        file.get("/Recent Projects/Clear Project History"),
        "application:clear-project-history",
      );
      assert.equal(
        [...flatten(roots).keys()].some((itemPath) => itemPath.endsWith("/VERSION")),
        false,
      );
    }
  });

  it("declares the same items on every platform outside the allow-list", function () {
    const flattened = {};
    for (const platform of PLATFORMS) flattened[platform] = flatten(menus[platform].menu);

    for (const platform of PLATFORMS) {
      for (const other of PLATFORMS) {
        if (platform === other) continue;
        const missing = [];
        for (const [itemPath, action] of flattened[platform]) {
          if (isAllowedNode(itemPath)) continue;
          if (flattened[other].get(itemPath) !== action) {
            missing.push(`${itemPath} -> ${action}`);
          }
        }
        assert.deepEqual({ platform, other, missing }, { platform, other, missing: [] });
      }
    }
  });

  it("orders every shared submenu identically", function () {
    const sequences = {};
    for (const platform of PLATFORMS) {
      sequences[platform] = new Map();
      eachSubmenu(menus[platform].menu, "", (items, prefix) => {
        sequences[platform].set(
          prefix,
          items
            .filter((item) => item.type !== "separator")
            .map((item) => `${prefix}/${strip(item.label)}`)
            .filter((itemPath) => !isAllowed(itemPath)),
        );
      });
    }

    for (const prefix of sequences.win32.keys()) {
      if (isAllowed(prefix)) continue;
      for (const platform of PLATFORMS) {
        if (!sequences[platform].has(prefix)) continue;
        assert.deepEqual(
          { prefix, platform, order: sequences[platform].get(prefix) },
          {
            prefix,
            platform,
            order: sequences.win32.get(prefix),
          },
        );
      }
    }
  });

  it("keeps separators off the edges of every submenu", function () {
    for (const platform of PLATFORMS) {
      const problems = [];
      eachSubmenu(menus[platform].menu, "", (items, prefix) => {
        items.forEach((item, index) => {
          if (item.type !== "separator") return;
          if (index === 0) problems.push(`leading separator in ${prefix}`);
          if (index > 0 && items[index - 1].type === "separator") {
            problems.push(`doubled separator in ${prefix}`);
          }
          if (index === items.length - 1 && !TRAILING_SEPARATOR_ANCHORS.includes(prefix)) {
            problems.push(`trailing separator in ${prefix}`);
          }
        });
      });
      assert.deepEqual({ platform, problems }, { platform, problems: [] });
    }
  });

  it("writes mnemonics on win32 and linux only", function () {
    assert.ok(!JSON.stringify(menus.darwin.menu).includes("&"));

    for (const platform of ["win32", "linux"]) {
      const problems = [];
      eachSubmenu(menus[platform].menu, "", (items, prefix) => {
        const claimed = new Map();
        for (const item of items) {
          if (item.label == null) continue;
          const matches = item.label.match(/&(.)/g) || [];
          if (matches.length > 1) problems.push(`${prefix}/${strip(item.label)} has two mnemonics`);
          if (matches.length === 0) continue;
          const letter = matches[0][1].toUpperCase();
          if (claimed.has(letter)) {
            problems.push(
              `${prefix}: ${claimed.get(letter)} and ${item.label} both claim ${letter}`,
            );
          }
          claimed.set(letter, item.label);
        }
      });
      assert.deepEqual({ platform, problems }, { platform, problems: [] });
    }
  });

  it("uses the same mnemonic letter on win32 and linux", function () {
    const letters = {};
    for (const platform of ["win32", "linux"]) {
      letters[platform] = new Map();
      eachSubmenu(menus[platform].menu, "", (items, prefix) => {
        for (const item of items) {
          if (item.label == null) continue;
          const match = item.label.match(/&(.)/);
          letters[platform].set(`${prefix}/${strip(item.label)}`, match ? match[1] : null);
        }
      });
    }

    const problems = [];
    for (const [itemPath, letter] of letters.win32) {
      if (!letters.linux.has(itemPath)) continue;
      if (letters.linux.get(itemPath) !== letter) {
        problems.push(`${itemPath}: win32 ${letter} vs linux ${letters.linux.get(itemPath)}`);
      }
    }
    assert.deepEqual(problems, []);
  });

  it("declares the same context menu on every platform", function () {
    const serialized = PLATFORMS.map((platform) => JSON.stringify(menus[platform]["context-menu"]));
    assert.equal(serialized[1], serialized[0]);
    assert.equal(serialized[2], serialized[0]);
  });

  it("uses only valid context-menu selectors", function () {
    for (const selector of Object.keys(menus.win32["context-menu"])) {
      assert.doesNotThrow(() => document.querySelector(selector));
    }
  });

  it("names a registered command in every menu item", function () {
    const registered = new Set([
      ...Object.keys(lumine.commands.selectorBasedListenersByCommandName),
      ...Object.keys(lumine.commands.inlineListenersByCommandName),
    ]);
    const source = sourceText();

    const commands = new Set();
    const collect = (items) => {
      for (const item of items) {
        if (item.command) commands.add(item.command);
        if (item.submenu) collect(item.submenu);
      }
    };
    // Only the running platform's file: the darwin-only commands are registered
    // behind a `process.platform` check and would read as missing elsewhere.
    collect(menus[process.platform].menu);
    for (const definition of Object.values(menus[process.platform]["context-menu"])) {
      collect(Array.isArray(definition) ? definition : definition.items);
    }

    const unregistered = [...commands].filter(
      (command) =>
        !registered.has(command) &&
        !source.includes(`"${command}"`) &&
        !EXTERNALLY_PROVIDED.some((pattern) => pattern.test(command)),
    );
    assert.deepEqual(unregistered, []);
  });
});
