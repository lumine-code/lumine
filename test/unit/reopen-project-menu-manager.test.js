const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { constant } = require("@lumine-code/underscore-plus");
const { Disposable } = require("@lumine-code/event-kit");

const ReopenProjectMenuManager = require("../../src/commands/menus/reopen-project-menu-manager");
const MenuHelpers = require("../../src/commands/menus/menu-helpers");
const menuLayout = require("../../src/commands/menus/menu-layout");

function numberRange(low, high) {
  const size = high - low;
  const result = new Array(size);
  for (var i = 0; i < size; i++) result[i] = low + i;
  return result;
}

describe("ReopenProjectMenuManager", () => {
  let menuManager, commandRegistry, config, historyManager, reopenProjects;
  let commandDisposable, configDisposable, historyDisposable;
  let openFunction;

  const reopenProjectCommand = () =>
    commandRegistry.add.mock.calls[0].arguments[1]["application:reopen-project"].didDispatch;

  beforeEach((t) => {
    menuManager = { add: t.mock.fn() };
    menuManager.add.mock.mockImplementation(constant(new Disposable()));

    commandRegistry = { add: t.mock.fn() };
    commandDisposable = { dispose: t.mock.fn() };
    commandRegistry.add.mock.mockImplementation(() => commandDisposable);

    config = { onDidChange: t.mock.fn(), get: t.mock.fn() };
    config.get.mock.mockImplementation(() => 10);
    configDisposable = { dispose: t.mock.fn() };
    config.didChangeListener = {};
    config.onDidChange.mock.mockImplementation((key, fn) => {
      config.didChangeListener[key] = fn;
      return configDisposable;
    });

    historyManager = { getProjects: t.mock.fn(), onDidChangeProjects: t.mock.fn() };
    historyManager.getProjects.mock.mockImplementation(constant([]));
    historyDisposable = { dispose: t.mock.fn() };
    historyManager.onDidChangeProjects.mock.mockImplementation((fn) => {
      historyManager.changeProjectsListener = fn;
      return historyDisposable;
    });

    openFunction = t.mock.fn();
    reopenProjects = new ReopenProjectMenuManager({
      menu: menuManager,
      commands: commandRegistry,
      history: historyManager,
      config,
      open: openFunction,
    });
  });

  describe("constructor", () => {
    it("registers the 'reopen-project' command hidden from the command palette", () => {
      assert.notEqual(commandRegistry.add.mock.callCount(), 0);
      const cmdCall = commandRegistry.add.mock.calls[0].arguments;
      assert.equal(cmdCall.length, 2);
      assert.equal(cmdCall[0], "lumine-workspace");
      const listener = cmdCall[1]["application:reopen-project"];
      assert.equal(typeof listener.didDispatch, "function");
      assert.equal(listener.hiddenInCommandPalette, true);
    });
  });

  describe("dispose", () => {
    it("disposes of the history, command and config disposables", () => {
      reopenProjects.dispose();
      assert.notEqual(historyDisposable.dispose.mock.callCount(), 0);
      assert.notEqual(configDisposable.dispose.mock.callCount(), 0);
      assert.notEqual(commandDisposable.dispose.mock.callCount(), 0);
    });

    it("disposes of the menu disposable once used", (t) => {
      const menuDisposable = { dispose: t.mock.fn() };
      menuManager.add.mock.mockImplementation(() => menuDisposable);
      reopenProjects.update();
      assert.equal(menuDisposable.dispose.mock.callCount(), 0);
      reopenProjects.dispose();
      assert.notEqual(menuDisposable.dispose.mock.callCount(), 0);
    });
  });

  describe("the command", () => {
    it("calls open with the paths of the project specified by the detail index", () => {
      historyManager.getProjects.mock.mockImplementation(
        constant([{ paths: ["/a"] }, { paths: ["/b", "c:\\"] }]),
      );
      reopenProjects.update();

      reopenProjectCommand()({ detail: { index: 1 } });

      assert.notEqual(openFunction.mock.callCount(), 0);
      assert.deepEqual(openFunction.mock.calls[0].arguments[0], ["/b", "c:\\"]);
    });

    it("calls open with the detail paths when no matching index is supplied", () => {
      reopenProjectCommand()({ detail: { paths: ["/x", "/y"] } });

      assert.notEqual(openFunction.mock.callCount(), 0);
      assert.deepEqual(openFunction.mock.calls[0].arguments[0], ["/x", "/y"]);
    });

    it("prefers stable detail paths over a stale detail index", () => {
      historyManager.getProjects.mock.mockImplementation(
        constant([{ paths: ["/a"] }, { paths: ["/b"] }]),
      );
      reopenProjects.update();

      reopenProjectCommand()({ detail: { index: 0, paths: ["/b"] } });

      assert.ok(
        openFunction.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [["/b"]])),
      );
    });

    it("does not call open when no command detail is supplied", () => {
      reopenProjectCommand()({});

      assert.equal(openFunction.mock.callCount(), 0);
    });

    it("does not call open when no command detail index is supplied", () => {
      reopenProjectCommand()({ detail: { anything: "here" } });

      assert.equal(openFunction.mock.callCount(), 0);
    });

    it("does not call open when the detail index is out of range", () => {
      historyManager.getProjects.mock.mockImplementation(constant([{ paths: ["/a"] }]));
      reopenProjects.update();

      reopenProjectCommand()({ detail: { index: 5 } });

      assert.equal(openFunction.mock.callCount(), 0);
    });
  });

  describe("update", () => {
    it("adds menu items to MenuManager based on projects from HistoryManager", () => {
      historyManager.getProjects.mock.mockImplementation(
        constant([{ paths: ["/a"] }, { paths: ["/b", "c:\\"] }]),
      );
      reopenProjects.update();
      assert.notEqual(historyManager.getProjects.mock.callCount(), 0);
      assert.notEqual(menuManager.add.mock.callCount(), 0);
      const menuArg = menuManager.add.mock.calls[0].arguments[0];
      assert.equal(menuArg.length, 1);
      assert.equal(menuArg[0].label, "File");
      assert.equal(menuArg[0].submenu.length, 1);
      const projectsMenu = menuArg[0].submenu[0];
      assert.equal(projectsMenu.label, "Recent Projects");
      assert.equal(projectsMenu.submenu.length, 2);

      const first = projectsMenu.submenu[0];
      assert.equal(first.label, "/a");
      assert.equal(first.command, "application:reopen-project");
      assert.deepEqual(first.commandDetail, { index: 0, paths: ["/a"] });

      const second = projectsMenu.submenu[1];
      assert.equal(second.label, "b, c:\\");
      assert.equal(second.command, "application:reopen-project");
      assert.deepEqual(second.commandDetail, { index: 1, paths: ["/b", "c:\\"] });
    });

    it("adds only the number of menu items specified in the 'core.reopenProjectMenuCount' config", () => {
      historyManager.getProjects.mock.mockImplementation(
        constant(numberRange(1, 100).map((i) => ({ paths: ["/test/" + i] }))),
      );
      reopenProjects.update();
      assert.notEqual(menuManager.add.mock.callCount(), 0);
      const menu = menuManager.add.mock.calls[0].arguments[0][0];
      assert.equal(menu.label, "File");
      assert.equal(menu.submenu.length, 1);
      assert.equal(menu.submenu[0].label, "Recent Projects");
      assert.equal(menu.submenu[0].submenu.length, 10);
    });

    it("disposes the previously menu built", (t) => {
      const menuDisposable = { dispose: t.mock.fn() };
      menuManager.add.mock.mockImplementation(() => menuDisposable);
      reopenProjects.update();
      assert.equal(menuDisposable.dispose.mock.callCount(), 0);
      reopenProjects.update();
      assert.notEqual(menuDisposable.dispose.mock.callCount(), 0);
    });

    it("is called when the Config changes for 'core.reopenProjectMenuCount'", () => {
      historyManager.getProjects.mock.mockImplementation(
        constant(numberRange(1, 100).map((i) => ({ paths: ["/test/" + i] }))),
      );
      reopenProjects.update();
      config.get.mock.mockImplementation(() => 25);
      config.didChangeListener["core.reopenProjectMenuCount"]({
        oldValue: 10,
        newValue: 25,
      });

      const finalArgs = menuManager.add.mock.calls[1].arguments[0];
      const projectsMenu = finalArgs[0].submenu[0].submenu;

      assert.equal(projectsMenu.length, 25);
    });

    it("is called when the HistoryManager's projects change", () => {
      reopenProjects.update();
      historyManager.getProjects.mock.mockImplementation(
        constant([{ paths: ["/a"] }, { paths: ["/b", "c:\\"] }]),
      );
      historyManager.changeProjectsListener();
      assert.equal(menuManager.add.mock.callCount(), 2);

      const finalArgs = menuManager.add.mock.calls[1].arguments[0];
      const projectsMenu = finalArgs[0].submenu[0];

      const first = projectsMenu.submenu[0];
      assert.equal(first.label, "/a");
      assert.equal(first.command, "application:reopen-project");
      assert.deepEqual(first.commandDetail, { index: 0, paths: ["/a"] });

      const second = projectsMenu.submenu[1];
      assert.equal(second.label, "b, c:\\");
      assert.equal(second.command, "application:reopen-project");
      assert.deepEqual(second.commandDetail, { index: 1, paths: ["/b", "c:\\"] });
    });
  });

  describe("updateProjects", () => {
    it("keeps recent projects in history order above the picker and history action", () => {
      const template = [];
      const core = require(`../../menus/${process.platform}.json`);
      for (const item of core.menu) MenuHelpers.merge(template, item);
      MenuHelpers.merge(
        template,
        ReopenProjectMenuManager.createProjectsMenu([
          { paths: ["/z-latest"] },
          { paths: ["/a-earlier"] },
        ]),
      );
      MenuHelpers.merge(template, {
        label: "File",
        submenu: [
          {
            label: "Recent Projects",
            submenu: [
              {
                label: "Browse All Recent Projects…",
                command: "recent-list:toggle",
                group: "picker",
                order: 10,
              },
            ],
          },
        ],
      });
      const fileMenu = menuLayout(template).find((item) => item.id === "File");
      const recent = fileMenu.submenu.find((item) => item.id === "Recent Projects").submenu;
      assert.deepEqual(
        recent.map((item) => item.label ?? item.type),
        [
          "/z-latest",
          "/a-earlier",
          "separator",
          "Browse All Recent Projects…",
          "separator",
          "Clear Project History",
        ],
      );
      assert.deepEqual(recent[0].commandDetail.paths, ["/z-latest"]);
      assert.deepEqual(recent[1].commandDetail.paths, ["/a-earlier"]);
    });

    it("creates correct menu items commands for recent projects", () => {
      const projects = [{ paths: ["/users/neila"] }, { paths: ["/users/buzza", "users/michaelc"] }];

      const menu = ReopenProjectMenuManager.createProjectsMenu(projects);
      assert.equal(menu.label, "File");
      assert.equal(menu.submenu.length, 1);

      const recentMenu = menu.submenu[0];
      assert.equal(recentMenu.label, "Recent Projects");
      assert.equal(recentMenu.submenu.length, 2);

      const first = recentMenu.submenu[0];
      assert.equal(first.label, "/users/neila");
      assert.equal(first.command, "application:reopen-project");
      assert.deepEqual(first.commandDetail, {
        index: 0,
        paths: ["/users/neila"],
      });

      const second = recentMenu.submenu[1];
      assert.equal(second.label, "buzza, michaelc");
      assert.equal(second.command, "application:reopen-project");
      assert.deepEqual(second.commandDetail, {
        index: 1,
        paths: ["/users/buzza", "users/michaelc"],
      });
    });
  });

  describe("createLabel", () => {
    it("returns the Unix path unchanged if there is only one", () => {
      const label = ReopenProjectMenuManager.createLabel({
        paths: ["/a/b/c/d/e/f"],
      });
      assert.equal(label, "/a/b/c/d/e/f");
    });

    it("returns the Windows path unchanged if there is only one", () => {
      const label = ReopenProjectMenuManager.createLabel({
        paths: ["c:\\missions\\apollo11"],
      });
      assert.equal(label, "c:\\missions\\apollo11");
    });

    it("returns the URL unchanged if there is only one", () => {
      const label = ReopenProjectMenuManager.createLabel({
        paths: ["https://launch.pad/apollo/11"],
      });
      assert.equal(label, "https://launch.pad/apollo/11");
    });

    it("returns a comma-separated list of base names if there are multiple", () => {
      const project = {
        paths: ["/var/one", "/usr/bin/two", "/etc/mission/control/three"],
      };
      const label = ReopenProjectMenuManager.createLabel(project);
      assert.equal(label, "one, two, three");
    });

    describe("betterBaseName", () => {
      it("returns the standard base name for an absolute Unix path", () => {
        const name = ReopenProjectMenuManager.betterBaseName("/one/to/three");
        assert.equal(name, "three");
      });

      if (process.platform === "win32") {
        it("returns the standard base name for a relative Windows path", () => {
          const name = ReopenProjectMenuManager.betterBaseName(".\\one\\two");
          assert.equal(name, "two");
        });

        it("returns the standard base name for an absolute Windows path", () => {
          const name = ReopenProjectMenuManager.betterBaseName("c:\\missions\\apollo\\11");
          assert.equal(name, "11");
        });
      }

      it("returns the drive root for a Windows drive name", () => {
        const name = ReopenProjectMenuManager.betterBaseName("d:");
        assert.equal(name, "d:\\");
      });

      it("returns the drive root for a Windows drive root", () => {
        const name = ReopenProjectMenuManager.betterBaseName("e:\\");
        assert.equal(name, "e:\\");
      });

      it("returns the final path for a URI", () => {
        const name = ReopenProjectMenuManager.betterBaseName("https://something/else");
        assert.equal(name, "else");
      });
    });
  });
});
