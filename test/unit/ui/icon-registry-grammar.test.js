"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Emitter } = require("@lumine-code/event-kit");
const IconRegistry = require("../../../src/ui/icons/icon-registry");
const { Icon } = require("../../../src/ui/icons/icon-descriptor");

test("dropping a grammar refreshes path icons without invalidating unrelated icons", (t) => {
  const events = new Emitter();
  const registry = new IconRegistry({
    grammarRegistry: {
      onDidAddGrammar: (fn) => events.on("add", fn),
      onDidUpdateGrammar: (fn) => events.on("update", fn),
      onDidRemoveGrammar: (fn) => events.on("remove", fn),
    },
  });
  t.after(() => {
    registry.destroy();
    events.dispose();
  });
  let name = "language-data";
  const provider = t.mock.fn((target) => Icon.classes([target.path ? name : "project"]));
  registry.addProvider({ iconFor: provider });
  const file = { path: "/project/file.data" };
  const project = { name: "project" };
  assert.deepEqual(registry.iconFor(file).classes, ["language-data"]);
  const icon = registry.iconFor(project);
  name = "plain";
  events.emit("remove");
  assert.deepEqual(registry.iconFor(file).classes, ["plain"]);
  assert.equal(registry.iconFor(project), icon);
  assert.equal(provider.mock.callCount(), 3);
  registry.destroy();
  assert.equal(events.listenerCountForEventName("remove"), 0);
});
