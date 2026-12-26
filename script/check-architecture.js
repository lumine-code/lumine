"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { isBuiltin } = require("node:module");
const { parse } = require("@babel/parser");

// These three constructors can create each other on demand. A prepared edit
// can also build a private TextEditor. None may close a cycle during startup.
const lazyBackEdges = new Map([
  [
    "editor/text-editor.js",
    ["editor/view/text-editor-component.js", "editor/view/text-editor-element.js"],
  ],
  ["editor/view/text-editor-component.js", ["editor/view/text-editor-element.js"]],
  ["editor/operations/prepared-indent.js", ["editor/text-editor.js"]],
]);

function imports(source) {
  const edges = [];
  function visit(node, lazy = false) {
    if (!node || typeof node !== "object") return;
    if (node.type === "CallExpression") {
      const { callee, arguments: args } = node;
      const resolve =
        callee.type === "MemberExpression" &&
        callee.object.name === "require" &&
        callee.property.name === "resolve";
      if ((resolve || callee.name === "require") && args[0]?.type === "StringLiteral")
        edges.push({ request: args[0].value, resolve, lazy });
    } else if (
      node.type === "ImportDeclaration" ||
      node.type === "ImportExpression" ||
      node.type?.startsWith("Export")
    ) {
      if (node.source?.type === "StringLiteral") edges.push({ request: node.source.value, lazy });
    }
    const deferred = lazy || /Function|Method/.test(node.type);
    for (const [key, child] of Object.entries(node)) {
      if (key === "loc" || key === "extra" || key.endsWith("Comments")) continue;
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) visit(item, deferred);
      } else if (child?.type) visit(child, deferred);
    }
  }
  visit(parse(source, { sourceType: "unambiguous", plugins: ["jsx"] }).program);
  return edges;
}

function checkArchitecture(files) {
  const graph = new Map();
  const problems = [];
  const workers = new Set();
  for (const [file, source] of files) {
    const edges = new Set();
    graph.set(file, edges);
    const domain = file.split("/")[0];
    const fail = (message) => problems.push(`${file}: ${message}`);
    if (
      /\bworker(?:-bootstrap)?\.js$/.test(file) ||
      file === "git/host/bootstrap.js" ||
      file === "syntax/worker/bootstrap.js"
    )
      workers.add(file);

    for (const { request, resolve, lazy } of imports(source)) {
      // The Web Worker uses an in-memory table of matcher sources.
      if (file === "tools/fuzzy-search-worker.js" && request === "./main") continue;
      if (!request.startsWith(".")) {
        if (request === "lumine")
          fail("import the owning module directly instead of loading the package API");
        if (domain === "base" && !isBuiltin(request)) fail("base cannot import " + request);
        if (
          domain === "text" &&
          !(file === "text/model/piece-tree.js" && request === "node:buffer")
        )
          fail("unexpected text dependency " + request);
        if (request === "electron" || request === "@lumine-code/etch") edges.add(request);
        continue;
      }
      const relative = path.posix.join(path.posix.dirname(file), request);
      const target = relative.endsWith(".js") ? relative : relative + ".js";
      if (relative.startsWith("../")) {
        if (
          !(relative === "../package.json" && domain !== "base" && domain !== "text") &&
          !(file === "packages/package-manager.js" && relative === "../exports/lumine")
        )
          fail("dependency outside src: " + request);
        continue;
      }
      if (!files.has(target)) {
        fail("unresolved module " + request);
        continue;
      }
      const to = target.split("/")[0];
      if (domain === "base" && to !== "base") fail("base cannot depend on " + target);
      if (domain === "text" && to !== "text" && to !== "base")
        fail("text cannot depend on " + target);
      if (
        target.startsWith("text/model/") &&
        !file.startsWith("text/model/") &&
        target !== "text/model/text-model.js"
      )
        fail("access " + target + " through text/model/text-model.js");
      if (["buffer", "syntax"].includes(domain) && ["editor", "workspace", "app"].includes(to))
        fail(domain + " cannot depend on " + target);
      if (domain === "platform" && !["platform", "base"].includes(to))
        fail("platform cannot depend on " + target);
      // Resolving a worker's filename does not execute its bootstrap in the caller.
      if (!resolve && !(lazy && lazyBackEdges.get(file)?.includes(target))) edges.add(target);
    }
  }

  const visited = new Set();
  const active = new Set();
  function visit(file) {
    if (active.has(file)) {
      const stack = [...active];
      problems.push(
        "Dependency cycle: " + [...stack.slice(stack.indexOf(file)), file].join(" -> "),
      );
      return;
    }
    if (visited.has(file)) return;
    visited.add(file);
    active.add(file);
    for (const next of graph.get(file) || []) visit(next);
    active.delete(file);
  }
  for (const file of graph.keys()) visit(file);

  for (const entry of workers) {
    const reachable = new Set([entry]);
    for (const file of reachable) {
      if (
        /^(?:app\/renderer|editor\/view|workspace)\//.test(file) ||
        file === "electron" ||
        file === "@lumine-code/etch"
      )
        problems.push(entry + " loads " + file);
      for (const next of graph.get(file) || []) reachable.add(next);
    }
  }
  return problems;
}

function readSources(directory) {
  return new Map(
    fs
      .globSync("**/*.js", { cwd: directory })
      .sort()
      .map((file) => [
        file.split(path.sep).join("/"),
        fs.readFileSync(path.join(directory, file), "utf8"),
      ]),
  );
}

if (require.main === module) {
  const files = readSources(path.resolve(__dirname, "../src"));
  const problems = checkArchitecture(files);
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  } else console.log(`Checked the architecture of ${files.size} core modules.`);
}

module.exports = { checkArchitecture, readSources };
