const { it } = require("node:test");
const assert = require("node:assert/strict");
const MenuManager = require("../../../src/commands/menus/menu-manager");
const MenuHelpers = require("../../../src/commands/menus/menu-helpers");

function manager(t) {
  const subscribe = () => ({ dispose() {} });
  const menu = new MenuManager({
    keymapManager: { onDidLoadBundledKeymaps: subscribe },
    packageManager: {
      onDidActivateInitialPackages: subscribe,
      onDidActivatePackage: subscribe,
    },
  });
  t.after(() => menu.destroy());
  return menu;
}

it("keeps menu data independent between registration, change events and template reads", (t) => {
  const menu = manager(t);
  const checked = () => true;
  const target = () => null;
  const detail = {
    settings: [{ mode: "diff", target }],
    ["__proto__"]: { flag: true },
  };
  const entry = {
    label: "Inspect",
    command: "fixture:inspect",
    commandDetail: detail,
    checked,
    keyBindingTarget: target,
  };
  const received = [];
  menu.onDidChange((items) => received.push(items[0].submenu[0]));
  menu.add([{ label: "Tools", submenu: [entry] }]);
  detail.settings[0].mode = "caller";
  assert.equal(received[0].commandDetail.settings[0].mode, "diff");
  received[0].commandDetail.settings[0].mode = "observer";
  const first = menu.getTemplate()[0].submenu[0];
  assert.equal(first.commandDetail.settings[0].mode, "diff");
  first.commandDetail.settings[0].mode = "reader";
  menu.update();
  assert.equal(received[1].commandDetail.settings[0].mode, "diff");
  assert.notEqual(received[0].commandDetail, received[1].commandDetail);
  assert.equal(received[1].checked, checked);
  assert.equal(received[1].keyBindingTarget, target);
  assert.equal(received[1].commandDetail.settings[0].target, target);
  assert.equal(Object.hasOwn(received[1].commandDetail, "__proto__"), true);
  assert.equal(Object.getPrototypeOf(received[1].commandDetail), Object.prototype);
});

it("retains custom template fields and reads current layout metadata on every snapshot", (t) => {
  const menu = manager(t);
  const metadata = { config: [{ state: "original" }] };
  menu.template = [{ label: "Modes", metadata, submenu: [{ label: "Z" }, { label: "A" }] }];
  const first = menu.getTemplate();
  first[0].metadata.config[0].state = "changed";
  assert.equal(metadata.config[0].state, "original");
  assert.equal(first[0].submenu[0].label, "Z");
  menu.template[0].sortBy = "label";
  metadata.config[0].state = "updated";
  const next = menu.getTemplate();
  assert.equal(next[0].submenu[0].label, "A");
  assert.equal(next[0].metadata.config[0].state, "updated");
  assert.equal(first[0].metadata.config[0].state, "changed");
});

it("removes exactly the original contribution after caller edits and later merges", (t) => {
  const menu = manager(t);
  const item = { label: "Tools", submenu: [{ label: "First", command: "fixture:first" }] };
  const registration = menu.add([item]);
  menu.add([{ label: "Tools", submenu: [{ label: "Second", command: "fixture:second" }] }]);
  item.submenu[0].label = "Second";
  registration.dispose();
  assert.deepEqual(
    menu.getTemplate()[0].submenu.map((row) => row.command),
    ["fixture:second"],
  );
});

it("merges a wide batch just like individual entries, including submenus, duplicates and separators", () => {
  const group = (submenu) => ({ label: "Tools", submenu });
  const entries = Array.from({ length: 60 }, (_, i) => ({
    label: "Item " + i,
    command: "fixture:" + i,
  }));
  entries.push(
    { type: "separator" },
    { type: "separator" },
    { label: "Item 15", command: "fixture:later" },
    { label: "Item 15", submenu: [{ label: "Nested" }] },
    { label: "Item 15", submenu: [{ label: "Another" }] },
    { label: "Existing", command: "fixture:override" },
  );
  for (const specificity of [0, 5, false]) {
    const single = [],
      batch = [];
    for (const menu of [single, batch]) {
      MenuHelpers.merge(menu, group([]), 0);
      MenuHelpers.merge(menu, group([{ label: "Existing", command: "fixture:original" }]), 4);
    }
    for (const entry of entries) MenuHelpers.merge(single, group([entry]), specificity);
    MenuHelpers.merge(batch, group(entries), specificity);
    assert.deepEqual(batch, single);
    MenuHelpers.unmerge(batch, group(entries));
    assert.deepEqual(batch, []);
  }
});
