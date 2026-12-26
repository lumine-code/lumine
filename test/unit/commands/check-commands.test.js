const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const temporaryDirectory = require("../../helpers/temp-directory");
const { inventory } = require("../../../script/check-commands");

describe("check-commands", () => {
  it("reports both distinct descriptions even if a command has more than two handlers", (t) => {
    const root = temporaryDirectory(t, "lumine-check-commands-");
    fs.mkdirSync(path.join(root, "lib"));
    fs.writeFileSync(
      path.join(root, "lib", "main.js"),
      `lumine.commands.add(".first", { "fixture:save": { description: "Save this document.", didDispatch() {} } });
lumine.commands.add(".second", { "fixture:save": { description: "Save this folder.", didDispatch() {} } });
lumine.commands.add(".third", { "fixture:save": { description: "Save this document.", didDispatch() {} } });`,
    );
    const entry = inventory("fixture", root).get("fixture:save");
    assert.equal(entry.description, "Save this document.");
    assert.equal(entry.conflict, "Save this folder.");
  });

  it("reads command metadata from an imported literal used by a registration loop", (t) => {
    const root = temporaryDirectory(t, "lumine-check-commands-");
    fs.mkdirSync(path.join(root, "lib"));
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "fixture",
      }),
    );
    fs.writeFileSync(
      path.join(root, "lib", "actions.js"),
      `const ACTIONS = [
  { action: "first", detail: "Run the first fixture action." },
  { action: "second", detail: "Run the second fixture action." },
];
module.exports = { ACTIONS };
`,
    );
    fs.writeFileSync(
      path.join(root, "lib", "main.js"),
      `const { ACTIONS } = require("./actions");
module.exports = {
  activate() {
    const commands = {};
    for (const item of ACTIONS) {
      commands[\`fixture:\${item.action}\`] = {
        description: item.detail,
        didDispatch() {},
      };
    }
    lumine.commands.add("lumine-workspace", commands);
  },
};
`,
    );

    const commands = inventory("fixture", root);
    assert.equal(commands.get("fixture:first").description, "Run the first fixture action.");
    assert.equal(commands.get("fixture:second").description, "Run the second fixture action.");
  });

  it("keeps handler and language-adapter labels outside command descriptors", (t) => {
    const root = temporaryDirectory(t, "lumine-check-commands-");
    fs.mkdirSync(path.join(root, "lib"));
    fs.writeFileSync(
      path.join(root, "lib", "main.js"),
      `lumine.commands.add("lumine-workspace", {
  "fixture:first": {
    description: "Run the first fixture action.",
    didDispatch() { notify({ displayName: "Notification title" }); },
  },
  "fixture:second": { didDispatch() {} },
});
const adapter = { displayName: "Fixture Language Server" };
`,
    );

    const commands = inventory("fixture", root);
    assert.equal(commands.get("fixture:first").displayName, null);
    assert.equal(commands.get("fixture:second").displayName, null);
    assert.equal(commands.get("fixture:first").description, "Run the first fixture action.");
  });

  it("preserves explicit labels on map, three-argument and JSX descriptors", (t) => {
    const root = temporaryDirectory(t, "lumine-check-commands-");
    fs.mkdirSync(path.join(root, "lib"));
    fs.writeFileSync(
      path.join(root, "lib", "main.jsx"),
      `lumine.commands.add("lumine-workspace", {
  "fixture:first": { displayName: "Fixture: First", didDispatch() {} },
});
lumine.commands.add("lumine-workspace", "fixture:second", {
  displayName: "An invalid rename must remain visible to the check",
  didDispatch() {},
});
const view = <Command command="fixture:third" displayName="Fixture: Third" callback={() => {}} />;
`,
    );

    const commands = inventory("fixture", root);
    assert.equal(commands.get("fixture:first").displayName, "Fixture: First");
    assert.equal(
      commands.get("fixture:second").displayName,
      "An invalid rename must remain visible to the check",
    );
    assert.equal(commands.get("fixture:third").displayName, "Fixture: Third");
  });
});
