"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { checkArchitecture } = require("./check-architecture");

function check(files) {
  return checkArchitecture(new Map(Object.entries(files)));
}

test("the source root contains only the two startup entries", () => {
  assert.deepEqual(check({ "main.js": "", "start.js": "", "app/cli/options.js": "" }), []);
  assert.match(check({ "options.js": "" }).join("\n"), /subsystem/);
});

test("nested consumers must enter the model through the shared constructors", () => {
  const sources = {
    "text/model/text-model.js": 'exports.TextChangeMap = require("./change-map");',
    "text/model/change-map.js": "",
    "editor/operations/indent.js":
      'const { TextChangeMap } = require("../../text/model/text-model");',
  };
  assert.deepEqual(check(sources), []);
  for (const request of [
    'require("../../text/model/change-map.js")',
    'require.resolve("../../text/model/change-map")',
    'import { map } from "../../text/model/change-map"',
    'import("../../text/model/change-map")',
  ]) {
    sources["editor/operations/indent.js"] = request;
    assert.match(check(sources).join("\n"), /through text\/model\/text-model/);
  }
});

test("data structures, syntax and platform code cannot load an editor view", () => {
  for (const dir of ["base", "text", "syntax", "buffer", "platform"]) {
    const errors = check({
      [dir + "/example.js"]: 'require("../editor/view/lines")',
      "editor/view/lines.js": "",
    });
    assert.match(errors.join("\n"), /cannot depend on editor\/view/);
  }
  assert.match(
    check({ "text/point.js": 'require("electron")' }).join("\n"),
    /unexpected text dependency/,
  );
});

test("follow worker dependencies without treating the bootstrap path as an import", () => {
  const files = {
    "syntax/worker/bootstrap.js": 'require("./host")',
    "syntax/worker/host.js": 'require("./client")',
    "syntax/worker/client.js": 'require.resolve("./bootstrap")',
  };
  assert.deepEqual(check(files), []);
  files["syntax/worker/host.js"] = 'require("electron")';
  assert.match(check(files).join("\n"), /bootstrap.js loads electron/);
  files["syntax/worker/client.js"] = 'require.resolve("./missing")';
  assert.match(check(files).join("\n"), /unresolved module/);
});

test("reject new dependency cycles, including deferred ones, and ignore comments", () => {
  const files = {
    "ui/a.js": 'require("./b")',
    "ui/b.js": '// require("./a")',
  };
  assert.deepEqual(check(files), []);
  files["ui/b.js"] = 'function load() { return require("./a"); }';
  assert.match(check(files).join("\n"), /ui\/a.js -> ui\/b.js -> ui\/a.js/);
});

test("editor models and operations cannot reach the renderer through lazy imports", () => {
  for (const [file, request] of [
    ["editor/text-editor.js", "./view/text-editor-component"],
    ["editor/operations/paste.js", "../view/text-editor-component"],
  ]) {
    const errors = check({
      [file]: 'function view() { return require("' + request + '"); }',
      "editor/view/text-editor-component.js": "",
    });
    assert.match(errors.join("\n"), /cannot import editor\/view/);
  }
});
