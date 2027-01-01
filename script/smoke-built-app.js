"use strict";

// Run the electron-builder app as a normal user would, with CDP enabled only
// for this run. Usage: node script/smoke-built-app.js <dist|app.asar> [scratch root]
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { addAbortListener } = require("node:events");
const { createRequire } = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { executableForArchive, findArchives, platformForArchive } = require("./check-built-app");
const { connect, prepareIsolatedHome } = require("./drive");

const SCROLL_ROW = 250;
const SEARCH_TEXT = "LumineReleaseSmokeMarker";

// CDP can list the page before its main world exists. Only the read-only
// startup probe can be repeated, under the application's original deadline.
async function editorReady(evaluate) {
  try {
    return await evaluate("Boolean(window.lumine?.window && lumine.workspace)");
  } catch (error) {
    if (
      error.cause?.code === -32000 &&
      error.cause.message === "Cannot find default execution context"
    )
      return false;
    throw error;
  }
}

async function checkEditor({ archive, home, document, row }) {
  const assert = require("node:assert/strict");
  const path = require("node:path");
  const { window, workspace } = lumine;
  await window.whenLoaded();
  assert.equal(window.isDevMode(), false, "expected normal mode");
  assert.equal(globalThis.location.href, "lumine-app://editor/static/index.html");
  assert.equal(globalThis.crossOriginIsolated, true, "editor document is not isolated");
  for (const asset of ["lumine.png", "lumine-raw.png", "lumine-raw.svg"]) {
    const icon = new globalThis.Image();
    icon.src = "../resources/app-icons/" + asset;
    await icon.decode();
    assert.ok(icon.naturalWidth > 0, "missing packaged application icon " + asset);
  }
  assert.equal(
    path.relative(path.dirname(archive), process.resourcesPath),
    "",
    "unexpected resources",
  );
  assert.equal(path.relative(home, lumine.getConfigDirPath()), "", "unexpected Lumine profile");

  // Grammar-only packages can activate even if the packaged JavaScript loader is broken.
  await lumine.packages.getPendingInitialActivation();
  const entryPoints = Object.entries(lumine.packages.packagesCache)
    .filter(([, metadata]) => metadata.main)
    .map(([name]) => name);
  assert.ok(entryPoints.length > 0, "missing bundled entry points");
  const inactive = entryPoints.filter((name) => !lumine.packages.isPackageActive(name));
  assert.equal(inactive.length, 0, `bundled packages failed to activate: ${inactive.join(", ")}`);

  const editor = await workspace.open(document);
  assert.equal(path.relative(document, editor.getPath()), "", "unexpected open editor");
  assert.equal(editor.getGrammar().scopeName, "source.json");
  assert.ok(await editor.whenGrammarSettled(), "JSON grammar did not settle");
  const [scope] = (await editor.getScopeDescriptorsForBufferPositions([[row, 12]])) ?? [];
  assert.ok(
    scope?.getScopesArray().includes("constant.numeric.json"),
    "JSON number was not parsed",
  );

  // Verify a real viewport change, including the target line becoming visible.
  editor.scrollToBufferPosition([0, 0]);
  const [initialFirst, initialLast] = await waitForViewport(editor, 0, (first) => first === 0);
  assert.ok(initialLast < row, "scroll target is already visible");
  editor.scrollToBufferPosition([row, 0], { mode: "center" });
  const [first, last] = await waitForViewport(editor, row, (first) => first > initialFirst);
  return { first, last, activePackages: entryPoints.length };

  async function waitForViewport(editor, target, acceptFirst) {
    for (let frame = 0; frame < 60; frame++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const [first, last] = editor.getVisibleRowRange();
      if (acceptFirst(first) && first <= target && target <= last) return [first, last];
    }
    throw new Error(`Editor did not scroll to row ${target}: ${editor.getVisibleRowRange()}`);
  }
}

async function checkSearch({ file, marker }) {
  const assert = require("node:assert/strict");
  const path = require("node:path");
  // The default workspace searcher invokes the packaged ripgrep. This file
  // only exists on disk, so the open editor cannot supply a matching buffer.
  async function search() {
    const hits = [];
    const errors = [];
    await lumine.workspace.scan(new RegExp(marker), (result, error) => {
      if (error) errors.push(error);
      if (!result) return;
      for (const match of result.matches) {
        hits.push([path.relative(file, result.filePath), match.matchText]);
      }
    });
    assert.deepEqual(errors, [], "project search reported errors");
    assert.deepEqual(hits, [["", marker]], "unexpected project search matches");
  }
  // Overlap two scans to exercise the worker path in the packaged Windows
  // renderer. File discovery has its own entry point in the archive.
  await Promise.all([search(), search(), lumine.project.refreshFilePaths()]);
  assert.ok(
    lumine.project.getFilePaths().some((name) => path.relative(file, name) === ""),
    "the packaged index missed the search fixture",
  );
}

// The bootstrap runs in a Node-enabled Chromium worker on Windows. The
// packaged application must resolve its actual archive path and use a
// separate connection to the same database as the renderer.
async function checkSnapshots({ archive, home }) {
  const assert = require("node:assert/strict");
  const path = require("node:path");
  const PieceTree = require(path.join(archive, "src/text/model/piece-tree.js"));
  const StateStore = require(path.join(archive, "src/session/storage/state-store.js"));
  const PackageStorage = require(path.join(archive, "src/packages/package-storage.js"));
  const store = new StateStore("SmokeTest", 1);
  const index = new StateStore("SmokeIndex", 1);
  const packages = new PackageStorage();
  const options = { configDirPath: path.join(home, "smoke-test") };
  store.initialize(options);
  index.initialize(options);
  try {
    const text = new PieceTree("item\r\n\u0000\ud800\u03bb".repeat(90000));
    await store.save("document", { text });
    const record = await store.load("document");
    assert.ok(record.text.equals(text), "packaged session text changed");
    const changed = text.replace(105, 117, "żółć\r\n\ud800");
    const writes = store.sql.db.prepare("SELECT total_changes() AS n");
    const before = writes.get().n;
    await store.saveWithIndex("edited", { text: changed }, index, "project", { background: true });
    if (process.platform === "win32") {
      assert.equal(writes.get().n, before, "the periodic worker owns the small text update");
    }
    assert.equal(await index.load("project"), "edited");
    assert.ok(
      (await store.load("edited")).text.equals(changed),
      "packaged incremental update changed",
    );
    await store.saveWithIndex("document", { revision: 2 }, index, "project", { background: true });
    assert.equal(await index.load("project"), "document");
    assert.equal(store.loadSync("document").revision, 2);
    await packages.initialize(options);
    await packages
      .forPackage("fixture")
      .globalState.update("value", { type: "Buffer", data: [1, 2] });
    if (process.platform === "win32") {
      assert.ok(store.sql.writer?.client?.thread, "the periodic record worker did not run");
      assert.ok(
        packages.stateStore.sql.writer?.client?.thread,
        "the package record worker did not run",
      );
    }
    await packages.reset();
    assert.deepEqual(packages.forPackage("fixture").globalState.get("value").data, [1, 2]);
  } finally {
    store.close();
    index.close();
    await packages.close();
  }
}

async function waitForPort(profile, signal) {
  const portFile = path.join(profile, "DevToolsActivePort");
  for (;;) {
    try {
      const port = Number(fs.readFileSync(portFile, "utf8").split("\n", 1)[0]);
      if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await delay(100, undefined, { signal });
  }
}

function killApplication(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    const result = spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 5000,
    });
    if (result.status !== 0) child.kill("SIGKILL");
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
}

function printLogTail(logFile) {
  if (!fs.existsSync(logFile)) return;
  const fd = fs.openSync(logFile, "r");
  try {
    const { size } = fs.fstatSync(fd);
    const tail = Buffer.alloc(Math.min(size, 16 * 1024));
    fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    if (tail.length) console.error(tail.toString("utf8").trimEnd());
  } finally {
    fs.closeSync(fd);
  }
}

async function smokeBuiltApp(archive, scratchRoot) {
  const platform = platformForArchive(archive);
  const executable = executableForArchive(archive, platform);
  assert.ok(fs.existsSync(executable), `Missing packaged executable: ${executable}`);
  // Read the packaged binary with the same fuse library used by the builder.
  const builder = createRequire(require.resolve("electron-builder"));
  const packager = createRequire(builder.resolve("app-builder-lib"));
  const { getCurrentFuseWire, FuseV1Options, FuseState } = packager("@electron/fuses");
  const wire = await getCurrentFuseWire(executable);
  assert.equal(wire[FuseV1Options.GrantFileProtocolExtraPrivileges], FuseState.DISABLE);

  const scratch = fs.mkdtempSync(path.join(scratchRoot, "lumine-release-smoke-"));
  const logFile = path.join(scratch, "electron.log");
  try {
    const project = path.join(scratch, "project");
    const home = path.join(scratch, "home");
    const profile = path.join(home, "electronUserData");
    prepareIsolatedHome(home);
    fs.mkdirSync(project);
    const document = path.join(project, "fixture.json");
    const searchFile = path.join(project, "search.txt");
    const rows = Array.from({ length: 400 }, (_, index) => `  {"value": ${index}}`);
    fs.writeFileSync(document, `[\n${rows.join(",\n")}\n]\n`);
    fs.writeFileSync(searchFile, `${SEARCH_TEXT}\n`);

    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (
        /^(?:LUMINE_|ELECTRON_)/i.test(key) ||
        /^(?:NODE_OPTIONS|NODE_PATH|RIPGREP_CONFIG_PATH|npm_config_arch)$/i.test(key) ||
        (key.toUpperCase() === "CI" && env.GITHUB_ACTIONS !== "true")
      ) {
        delete env[key];
      }
    }
    env.LUMINE_HOME = home;
    env.LUMINE_DISABLE_URI_HANDLER_REGISTRATION = "1";
    env.LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT = "true";
    const args = [
      "--enable-logging",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      // The unpacked Linux build has not installed its setuid sandbox helper.
      ...(platform === "linux" ? ["--no-sandbox"] : []),
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      project,
    ];
    const log = fs.openSync(logFile, "w");
    let child;
    try {
      child = spawn(executable, args, {
        cwd: project,
        detached: process.platform !== "win32",
        stdio: ["ignore", log, log],
        env,
      });
    } finally {
      fs.closeSync(log);
    }

    let stage = "starting the packaged application";
    let quitting = false;
    const run = new AbortController();
    const timer = setTimeout(() => run.abort(new Error("Timed out after 50 seconds")), 50000);
    const exit = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve(signal ?? code));
      child.once("error", resolve);
    });
    exit.then((result) => {
      if (!quitting) run.abort(new Error(`Application exited unexpectedly (${result})`));
    });

    try {
      const port = await waitForPort(profile, run.signal);
      const client = await connect({
        port,
        signal: run.signal,
        timeout: 50000,
        requireLoadedPage: true,
      });
      let abortEvaluation;
      // Closing a WebSocket can wait for the renderer. Release the test's wait
      // independently so that timeout cleanup can terminate a stuck process.
      const aborted = new Promise((_, reject) => {
        abortEvaluation = addAbortListener(run.signal, () => reject(run.signal.reason));
      });
      const evaluate = (expression) => Promise.race([client.evaluate(expression), aborted]);
      try {
        while (!(await editorReady(evaluate))) {
          await delay(100, undefined, { signal: run.signal });
        }
        stage = "checking package activation and opening, parsing and scrolling the JSON fixture";
        const viewport = await evaluate(
          `(${checkEditor})(${JSON.stringify({ archive, home, document, row: SCROLL_ROW })})`,
        );
        console.log(`  Activated ${viewport.activePackages} bundled packages with entry points`);
        console.log(`  JSON parsed and viewport moved to rows ${viewport.first}–${viewport.last}`);

        stage = "loading the math worker and a dynamic SVG font";
        const equation = await evaluate(String.raw`
          (async () => {
            const {svg} = await lumine.tools.math.render("\\mathbb{R} + x^2");
            return svg.includes('data-c="211D"') && !svg.includes("data-mjx-error");
          })()
        `);
        assert.ok(equation, "The packaged math worker must render a double-struck R");
        console.log("  MathJax loaded the double-struck SVG font");

        stage = "searching the project with ripgrep";
        await evaluate(
          `(${checkSearch})(${JSON.stringify({ file: searchFile, marker: SEARCH_TEXT })})`,
        );
        console.log("  Project search found the expected match on disk");

        if (process.platform === "win32") {
          stage = "saving and restoring text, indexed state and package records";
          await evaluate(`(${checkSnapshots})(${JSON.stringify({ archive, home })})`);
          console.log(
            "  Session storage restored a large text snapshot, indexed state and package records",
          );
        }

        stage = "requesting application quit";
        quitting = true;
        // Let CDP return its acknowledgment before the app tears down the window.
        await evaluate(`
          setTimeout(() => lumine.commands.dispatch(
            lumine.views.getView(lumine.workspace), "application:quit"
          ), 50);
          true;
        `);
      } finally {
        abortEvaluation[Symbol.dispose]();
        client.close();
      }

      clearTimeout(timer);
      stage = "waiting for application exit";
      const result = await Promise.race([exit, delay(15000, "timeout", { ref: false })]);
      assert.equal(result, 0, `Application did not exit cleanly (${result})`);
      console.log("  Exited cleanly with code 0");
    } catch (error) {
      throw new Error(`${stage}: ${run.signal.reason?.message ?? error.message}`, { cause: error });
    } finally {
      clearTimeout(timer);
      killApplication(child);
      await Promise.race([exit, delay(5000, undefined, { ref: false })]);
    }
  } catch (error) {
    printLogTail(logFile);
    throw error;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function main() {
  const [input = "dist", scratchRoot = os.tmpdir()] = process.argv.slice(2);
  const archives = findArchives(input).filter(
    (file) => platformForArchive(file) === process.platform,
  );
  assert.ok(archives.length > 0, `No ${process.platform} packaged application found in ${input}`);
  for (const archive of archives) {
    console.log(`Packaged application smoke test: ${archive}`);
    await smokeBuiltApp(fs.realpathSync(archive), fs.realpathSync(scratchRoot));
  }
}

if (require.main === module)
  main().catch((error) => {
    console.error(`Packaged application smoke test failed: ${error.message}`);
    process.exitCode = 1;
  });

module.exports = { editorReady };
