"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { isBuiltin } = require("node:module");
const imports = require("./core-imports");

// The syntax worker composes its own buffer and configuration. Its client
// and protocol can be used without loading that composition root.
function subsystem(file) {
  if (
    file === "syntax/worker/bootstrap.js" ||
    file === "syntax/worker/host.js" ||
    file.startsWith("syntax/worker/host/")
  )
    return "syntax/worker/host";
  if (file.startsWith("commands/presentation/")) return "commands/presentation";
  return file.split("/")[0];
}

function findCycles(graph, report) {
  const visited = new Set();
  const active = new Set();
  function visit(file) {
    if (active.has(file)) {
      const stack = [...active];
      report([...stack.slice(stack.indexOf(file)), file]);
      return;
    }
    if (visited.has(file)) return;
    visited.add(file);
    active.add(file);
    for (const next of graph.get(file)?.keys() ?? []) visit(next);
    active.delete(file);
  }
  for (const file of graph.keys()) visit(file);
}

function checkSubsystems(graph, problems) {
  const links = new Map();
  for (const [file, dependencies] of graph) {
    const from = subsystem(file);
    for (const target of dependencies) {
      if (!graph.has(target)) continue;
      const to = subsystem(target);
      if (from === to) continue;
      if (!links.has(from)) links.set(from, new Map());
      const edges = links.get(from);
      if (!edges.has(to)) edges.set(to, file + " -> " + target);
    }
  }
  findCycles(links, (cycle) => {
    const examples = cycle.slice(1).map((to, i) => links.get(cycle[i]).get(to));
    problems.push("Subsystem cycle: " + cycle.join(" -> ") + "\n  " + examples.join("\n  "));
  });
}

function modulePath(relative) {
  return relative.endsWith(".js") ? relative : relative + ".js";
}

// The package entry sits outside src and also declares renderer-only and
// platform-specific exports. Check those paths without running the entry.
function checkPackageApi(files, source, problems) {
  for (const { request, fromRoot, dynamic } of imports(source)) {
    if (dynamic) {
      problems.push("exports/lumine.js: use literal path segments for a core entry point");
      continue;
    }
    if (!request.startsWith(".")) continue;
    const relative = path.posix.join(fromRoot ? "src" : "exports", request);
    if (relative === "package.json") continue;
    if (!relative.startsWith("src/") || !files.has(modulePath(relative.slice(4))))
      problems.push("exports/lumine.js: unresolved module " + request);
  }
}

function checkArchitecture(files, { packageApi } = {}) {
  const graph = new Map();
  const problems = [];
  if (packageApi !== undefined) checkPackageApi(files, packageApi, problems);
  const workers = new Set();
  for (const [file, source] of files) {
    const edges = new Set();
    graph.set(file, edges);
    const domain = file.split("/")[0];
    const layer = subsystem(file);
    const fail = (message) => problems.push(`${file}: ${message}`);
    if (!file.includes("/") && file !== "main.js" && file !== "start.js")
      fail("keep implementation modules in the subsystem that owns them");
    if (
      /\bworker(?:-bootstrap)?\.js$/.test(file) ||
      file === "git/host/bootstrap.js" ||
      file === "platform/process/task-bootstrap.js" ||
      file === "session/snapshots/text-snapshot-writer-bootstrap.js" ||
      file === "syntax/worker/bootstrap.js"
    )
      workers.add(file);

    for (const { request, resolve, fromRoot, dynamic } of imports(source)) {
      if (dynamic) {
        fail("use literal path segments for a core entry point");
        continue;
      }
      if (!request.startsWith(".")) {
        if (request === "lumine")
          fail("import the owning module directly instead of loading the package API");
        if (domain === "base" && !isBuiltin(request)) fail("base cannot import " + request);
        if (
          domain === "text" &&
          !(file === "text/model/piece-tree.js" && request === "node:buffer")
        )
          fail("unexpected text dependency " + request);
        if (
          !resolve &&
          (request === "electron" ||
            request.startsWith("electron/") ||
            request === "@lumine-code/etch")
        )
          edges.add(request);
        continue;
      }
      const relative = path.posix.join(fromRoot ? "." : path.posix.dirname(file), request);
      const target = modulePath(relative);
      if (relative === ".." || relative.startsWith("../")) {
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
      const targetLayer = subsystem(target);
      if (!resolve && file.startsWith("app/main/") && target.startsWith("app/renderer/"))
        fail("main process cannot import " + target);
      if (layer === "commands/presentation" && targetLayer !== layer && to !== "base")
        fail("command presentation cannot depend on " + target);
      if (domain === "ui" && to === "commands" && targetLayer !== "commands/presentation")
        fail("UI controls may only import command presentation helpers: " + target);
      if (domain === "commands" && to === "ui" && !file.startsWith("commands/menus/"))
        fail("command handling cannot import " + target);
      if (
        (domain === "project" && to === "git") ||
        (["session", "commands"].includes(domain) && to === "workspace") ||
        (layer === "syntax" && ["config", "buffer", "ui"].includes(to))
      )
        fail(layer + " cannot depend on " + target);
      if (!resolve && targetLayer === "syntax/worker/host" && layer !== targetLayer)
        fail("load the syntax worker through its client: " + target);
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
      if (
        domain === "editor" &&
        !file.startsWith("editor/view/") &&
        target.startsWith("editor/view/")
      )
        fail("editor models and operations cannot import " + target);
      if (domain === "platform" && !["platform", "base"].includes(to))
        fail("platform cannot depend on " + target);
      // Resolving a worker's filename does not execute its bootstrap in the caller.
      if (!resolve) edges.add(target);
    }
  }

  findCycles(graph, (cycle) => problems.push("Dependency cycle: " + cycle.join(" -> ")));
  checkSubsystems(graph, problems);

  for (const entry of workers) {
    const reachable = new Set([entry]);
    for (const file of reachable) {
      if (
        /^(?:app\/renderer|editor\/view|workspace|ui|electron)\//.test(file) ||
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
  const packageApi = fs.readFileSync(path.resolve(__dirname, "../exports/lumine.js"), "utf8");
  const problems = checkArchitecture(files, { packageApi });
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  } else console.log(`Checked the package API and the architecture of ${files.size} core modules.`);
}

module.exports = { checkArchitecture, readSources };
