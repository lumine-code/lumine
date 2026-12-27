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

test("the package entry resolves its eager and lazy core imports after a move", () => {
  const files = new Map([
    ["project/directories/project-path-index.js", ""],
    ["editor/view/editor-viewport.js", ""],
  ]);
  const packageApi = `
    const dependency = require("@lumine-code/event-kit");
    const Paths = require("../src/project/directories/project-path-index");
    if (process.type === "renderer") {
      exports.EditorViewport = require(path.join(__dirname, "..", "src", "editor/view/editor-viewport.js"));
    }
    throw new Error("never execute the package entry");
  `;
  assert.deepEqual(checkArchitecture(files, { packageApi }), []);
  for (const request of [
    'require("../src/project/project-path-index")',
    'require.resolve("../src/editor/view/Editor-Viewport.js")',
    'import("../src/project/old.js")',
    'require(path.join(resources, "src", "editor", "old"))',
  ]) {
    const problems = checkArchitecture(files, { packageApi: packageApi + request });
    assert.match(problems.join("\n"), /exports\/lumine\.js: unresolved module/);
  }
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

test("the main process may resolve renderer entries but cannot execute them", () => {
  const sources = {
    "app/main/start.js": 'require.resolve("../renderer/window")',
    "app/renderer/window.js": "",
  };
  assert.deepEqual(check(sources), []);
  sources["app/main/start.js"] = 'require("../renderer/window")';
  assert.match(check(sources).join("\n"), /cannot import app\/renderer/);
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

test("reject subsystem cycles even when the importing files form no cycle", () => {
  const sources = {
    "project/file.js": 'require("../buffer/document")',
    "buffer/document.js": "",
    "buffer/save.js": 'require("../tools/format")',
    "tools/format.js": "",
    "tools/lookup.js": 'require("../project/roots")',
    "project/roots.js": "",
  };
  const errors = check(sources).join("\n");
  assert.match(errors, /Subsystem cycle: project -> buffer -> tools -> project/);
  assert.match(errors, /tools\/lookup.js -> project\/roots.js/);
  assert.doesNotMatch(errors, /Dependency cycle/);
});

test("separate the worker host, command presentation and model dependencies", () => {
  const valid = {
    "commands/menus/menu.js": 'require("../../ui/list")',
    "ui/list.js": 'require("../commands/presentation/labels")',
    "commands/presentation/labels.js": "",
    "buffer/text.js": 'require("../syntax/grammar")',
    "syntax/grammar.js": 'require("./worker/client")',
    "syntax/worker/client.js": 'require.resolve("./bootstrap")',
    "syntax/worker/bootstrap.js": 'require("./host")',
    "syntax/worker/host.js": 'require("../../buffer/text"); require("./host/config")',
    "syntax/worker/host/config.js": 'require("../../../config/config")',
    "config/config.js": 'require("../syntax/scopes")',
    "syntax/scopes.js": "",
  };
  assert.deepEqual(check(valid), []);
  for (const [file, request, target] of [
    ["commands/registry.js", "../ui/list", "ui/list.js"],
    ["commands/presentation/labels.js", "../registry", "commands/registry.js"],
    ["commands/builtins.js", "../workspace/pane", "workspace/pane.js"],
    ["ui/list.js", "../commands/registry", "commands/registry.js"],
    ["project/project.js", "../git/discovery", "git/discovery.js"],
    ["session/save.js", "../workspace/item", "workspace/item.js"],
    ["syntax/mode.js", "../buffer/text", "buffer/text.js"],
    ["syntax/client.js", "./worker/host", "syntax/worker/host.js"],
  ]) {
    const errors = check({ [file]: "require(" + JSON.stringify(request) + ")", [target]: "" });
    assert.ok(
      errors.some((e) => e.includes(file) && e.includes(target)),
      file,
    );
  }
});

test("check paths built from the selected resource root and the current module", () => {
  const entries = {
    "main.js": 'require(path.join(resourcePath, "src", "start"))',
    "start.js": 'require(path.resolve(args.resourcePath, "src", "app/main/start"))',
    "app/main/start.js":
      'require.resolve(path.join(this.devResourcePath, "src", "app/renderer/init"))',
    "app/renderer/init.js": 'readFileSync(path.join(__dirname, "data.js"))',
    "app/renderer/data.js": "",
  };
  assert.deepEqual(check(entries), []);
  for (const file of Object.keys(entries).slice(1)) {
    const copy = { ...entries };
    delete copy[file];
    assert.match(check(copy).join("\n"), /unresolved module/);
  }
  assert.match(
    check({ "main.js": 'require(path.join(resourcePath, "src", name))' }).join("\n"),
    /literal path segments/,
  );
  assert.deepEqual(check({ "packages/main.js": "require(packagePath)" }), []);
});

test("follow computed local imports without executing their expressions", () => {
  for (const request of [
    'require("./" + "view/component")',
    'require(path.join(__dirname, "view", "component"))',
    "import(`./view/component`)",
  ]) {
    const errors = check({
      "editor/model.js": request,
      "editor/view/component.js": "",
    });
    assert.match(errors.join("\n"), /cannot import editor\/view/);
  }
});

test("require literal local paths while leaving external plugin paths to their loader", () => {
  for (const expression of ['require("./" + moduleName)', "import(`../${moduleName}`)"]) {
    assert.match(check({ "tools/load.js": expression }).join("\n"), /literal path segments/);
  }
  assert.deepEqual(
    check({
      "tools/load.js": 'require(`./${"parser"}`); require(plugin.path)',
      "tools/parser.js": "",
    }),
    [],
  );
});

test("check the standalone task and snapshot processes through indirect dependencies", () => {
  for (const file of [
    "platform/process/task-bootstrap.js",
    "session/snapshots/text-snapshot-writer-bootstrap.js",
  ]) {
    const sources = {
      [file]: 'require("../../base/runtime")',
      "base/runtime.js": 'require("./io")',
      "base/io.js": "",
    };
    assert.deepEqual(check(sources), []);
    sources["base/io.js"] = 'require("electron/renderer")';
    assert.ok(check(sources).includes(file + " loads electron/renderer"));
    sources["base/io.js"] = 'require("../ui/browser")';
    sources["ui/browser.js"] = "";
    assert.ok(check(sources).includes(file + " loads ui/browser.js"));
  }
});
