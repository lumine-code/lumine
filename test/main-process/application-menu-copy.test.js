const { it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Menu } = require("electron");
const MacApplicationMenu = require("../../src/commands/menus/mac-application-menu");

it("isolates Electron menu data and rebuilds for changed metadata or callbacks", (t) => {
  const built = [];
  t.mock.method(Menu, "buildFromTemplate", (template) => {
    built.push(template);
    return new EventEmitter();
  });
  t.mock.method(Menu, "setApplicationMenu", () => {});
  const presenter = new MacApplicationMenu("1.0");
  built.length = 0;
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
