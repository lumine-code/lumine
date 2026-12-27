const { it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Menu } = require("electron");
const MacApplicationMenu = require("../../src/commands/menus/mac-application-menu");

function setup(t) {
  const built = [];
  t.mock.method(Menu, "buildFromTemplate", (template) => {
    built.push(template);
    return Object.assign(new EventEmitter(), { items: [] });
  });
  const install = t.mock.method(Menu, "setApplicationMenu", () => {});
  const presenter = new MacApplicationMenu("1.0");
  built.length = 0;
  install.mock.resetCalls();
  return { built, install, presenter };
}

it("isolates Electron menu data and rebuilds for changed metadata or callbacks", (t) => {
  const { built, presenter } = setup(t);
  const click = () => {};
  const create = (revision, handler = click) => [
    {
      label: "Tools",
      submenu: [{ label: "Inspect", metadata: { options: [{ revision }] }, click: handler }],
    },
  ];
  const first = create(1);
  presenter.setActiveTemplate(first);
  assert.equal(built[0][0].submenu[0].click, click);
  built[0][0].submenu[0].metadata.options[0].revision = 10;
  assert.equal(first[0].submenu[0].metadata.options[0].revision, 1);
  presenter.setActiveTemplate(create(1));
  assert.equal(built.length, 1);
  presenter.setActiveTemplate(create(2));
  assert.equal(built.length, 2);
  presenter.setActiveTemplate(create(2, () => {}));
  assert.equal(built.length, 3);
});

it("compares renderer data before generating window-specific click handlers", (t) => {
  const { built, install, presenter } = setup(t);
  const first = new EventEmitter();
  const second = new EventEmitter();
  presenter.addWindow(first);
  presenter.addWindow(second);
  const previous = global.lumineApplication;
  t.after(() => {
    global.lumineApplication = previous;
  });
  const routed = [];
  global.lumineApplication = {
    lumineWindowForBrowserWindow: (window) => window,
    sendCommandToWindow: (command, owner, detail, options) => {
      routed.push([owner, options.scope]);
    },
  };
  const create = (scope = ".first") => [
    { label: "Save", command: "core:save", keystrokes: ["ctrl-s"], scope },
  ];
  const translate = t.mock.method(presenter, "translateTemplate");
  for (let i = 0; i < 10; i++) presenter.update(first, create());
  assert.equal(translate.mock.callCount(), 1);
  assert.equal(built.length, 1);
  assert.equal(install.mock.callCount(), 1);
  assert.equal(built[0][0].accelerator, "Ctrl+S");
  built[0][0].click();

  presenter.update(second, create());
  assert.equal(built.length, 1);
  second.emit("focus");
  built[1][0].click();
  first.emit("focus");
  built[2][0].click();
  presenter.update(first, create(".changed"));
  built[3][0].click();
  assert.deepEqual(routed, [
    [first, ".first"],
    [second, ".first"],
    [first, ".first"],
    [first, ".changed"],
  ]);
});

it("drops a temporary command update reverted while the native menu is open", (t) => {
  const { built, presenter } = setup(t);
  const window = new EventEmitter();
  presenter.addWindow(window);
  const create = (enabled) => [{ label: "Save", command: "core:save", enabled }];
  presenter.update(window, create(true));
  const menu = presenter.menu;
  menu.emit("menu-will-show");
  presenter.update(window, create(false));
  presenter.update(window, create(true));
  menu.emit("menu-will-close");
  assert.equal(built.length, 1);
  assert.strictEqual(presenter.menu, menu);
  assert.equal(presenter.pendingTemplate, null);
});
