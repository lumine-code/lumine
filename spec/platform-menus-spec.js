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
  const srcDir = path.join(__dirname, "..", "src");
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
  JSON.parse(fs.readFileSync(path.join(__dirname, "..", "menus", `${platform}.json`), "utf8"));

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
      expect(occurrencesIndex).toBeGreaterThan(0);
      expect(selection.groupOrder.slice(occurrencesIndex - 1, occurrencesIndex + 2)).toEqual([
        "cursors",
        "occurrences",
        "units",
      ]);
      expect(selection.submenu.some((item) => item.command?.startsWith("search-panel:"))).toBe(
        false,
      );
    }
  });

  it("declares the Search groups for package contributions on every platform", function () {
    for (const platform of PLATFORMS) {
      const search = menus[platform].menu.find((item) => strip(item.label) === "Search");
      expect(search.label).toBe(platform === "darwin" ? "Search" : "Sea&rch");
      expect(search.groupOrder).toEqual(["buffer", "project", "results", "extensions", "history"]);
      expect(search.submenu).toEqual([]);
    }
  });

  it("declares the shared View sections in the same position on every platform", function () {
    for (const platform of PLATFORMS) {
      const items = menus[platform].menu.find((item) => strip(item.label) === "View").submenu;
      const index = items.findIndex((item) => item.command === "window:toggle-full-screen");
      expect(items.slice(index + 1, index + 4).map((item) => strip(item.label))).toEqual([
        "Toggle View",
        "Open or Focus View",
        "Editor",
      ]);
      for (const section of items.slice(index + 1, index + 4)) expect(section.submenu).toEqual([]);
    }
  });

  it("places the shared-session window action beside New Window", function () {
    for (const platform of PLATFORMS) {
      const app = menus[platform].menu.find((item) => strip(item.label) === "App");
      const items = app.submenu;
      expect(items.some((item) => strip(item.label) === "Windows")).toBe(false);
      expect(app.groupOrder[0]).toBe("windows");
      expect(items[0].command).toBe("application:new-window");
      const index = items.findIndex((item) => item.command === "application:new-window");
      expect(items[index + 1].command).toBe("window:new-detached-window");
      expect(strip(items[index + 1].label)).toBe("New Detached Window");
    }
  });

  it("keeps development-window actions directly in Developer", function () {
    for (const platform of PLATFORMS) {
      const developer = menus[platform].menu.find((item) => strip(item.label) === "Developer");
      const windows = developer.submenu.filter((item) => item.group === "windows");
      expect(windows.map((item) => item.command)).toEqual([
        "application:open-dev",
        "application:restart-window-in-developer-mode",
      ]);
      expect(windows.every((item) => !item.submenu)).toBe(true);
      expect(developer.submenu.some((item) => strip(item.label) === "Development Windows")).toBe(
        false,
      );
      const specs = developer.submenu.find((item) => item.command === "window:run-package-specs");
      expect(specs.group).toBe("authoring");
      expect(specs.order).toBe(20);
    }
  });

  it("places Reload All Windows beside Reload Window in Developer on every platform", function () {
    for (const platform of PLATFORMS) {
      const items = menus[platform].menu.find((item) => strip(item.label) === "Developer").submenu;
      const index = items.findIndex((item) => item.command === "window:reload");
      const item = items[index + 1];

      expect(item.command).toBe("application:reload-all-windows");
      expect(strip(item.label)).toBe("Reload All Windows");
      expect(item.group).toBe("tools");
      expect(item.order).toBe(30);
      expect(items.filter((entry) => entry.command === item.command).length).toBe(1);
    }
  });

  it("distinguishes content pickers from direct file and folder actions on every platform", function () {
    for (const platform of PLATFORMS) {
      const items = menus[platform].menu.find((item) => strip(item.label) === "File").submenu;
      const action = (command) => items.find((item) => item.command === command);
      expect(strip(action("launcher:new").label)).toBe("New Content…");
      expect(strip(action("launcher:open").label)).toBe("Open File…");
      expect(strip(action("application:open-folder").label)).toBe("Open Folder");
      expect(strip(action("application:new-file").label)).toBe("New Text File");
      expect(items.indexOf(action("application:new-file"))).toBeLessThan(
        items.indexOf(action("launcher:new")),
      );
      expect(action("application:new-file").order).toBeLessThan(action("launcher:new").order);
    }
  });

  it("puts application administration first and keeps File focused on documents and projects", function () {
    for (const platform of PLATFORMS) {
      const roots = menus[platform].menu;
      expect(strip(roots[0].label)).toBe("App");
      expect(roots.some((item) => strip(item.label) === "Lumine")).toBe(false);
      const app = flatten(roots[0].submenu);
      expect(app.get("/Settings")).toBe("application:show-settings");
      expect(app.get("/Configuration Files")).toBe("(submenu)");
      expect(app.get("/Close Window")).toBe("window:close");
      expect(app.get("/About Lumine")).toBe("application:about");
      expect(app.get("/Legal Information/License")).toBe("application:open-license");
      const file = flatten(roots.find((item) => strip(item.label) === "File").submenu);
      for (const command of [
        "application:show-settings",
        "application:new-window",
        "window:new-detached-window",
        "window:close",
        "application:quit",
      ]) {
        expect([...file.values()]).not.toContain(command);
      }
      for (const submenu of [
        "Browse",
        "Projects",
        "Recent Projects",
        "File Properties",
        "External",
      ]) {
        expect(file.get(`/${submenu}`)).toBe("(submenu)");
      }
      expect(file.get("/Projects/Add Folder to Project…")).toBe("application:add-project-folder");
      expect(file.get("/Recent Projects/Clear Project History")).toBe(
        "application:clear-project-history",
      );
      expect([...flatten(roots).keys()].some((itemPath) => itemPath.endsWith("/VERSION"))).toBe(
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
        expect({ platform, other, missing }).toEqual({ platform, other, missing: [] });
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
        expect({ prefix, platform, order: sequences[platform].get(prefix) }).toEqual({
          prefix,
          platform,
          order: sequences.win32.get(prefix),
        });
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
      expect({ platform, problems }).toEqual({ platform, problems: [] });
    }
  });

  it("writes mnemonics on win32 and linux only", function () {
    expect(JSON.stringify(menus.darwin.menu)).not.toContain("&");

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
      expect({ platform, problems }).toEqual({ platform, problems: [] });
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
    expect(problems).toEqual([]);
  });

  it("declares the same context menu on every platform", function () {
    const serialized = PLATFORMS.map((platform) => JSON.stringify(menus[platform]["context-menu"]));
    expect(serialized[1]).toBe(serialized[0]);
    expect(serialized[2]).toBe(serialized[0]);
  });

  it("uses only valid context-menu selectors", function () {
    for (const selector of Object.keys(menus.win32["context-menu"])) {
      expect(() => document.querySelector(selector)).not.toThrow();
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
    expect(unregistered).toEqual([]);
  });
});
