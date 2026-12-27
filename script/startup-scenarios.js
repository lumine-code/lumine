"use strict";

const fs = require("node:fs");
const path = require("node:path");

const documents = {
  "notes.txt": "Notes for the project. This is a sample document.\n",
  "overview.md": "# Sample project\n\nDocument revision and item counts.\n",
  "sample.json": '{"name":"Sample","items":[1,2,3]}\n',
  "calculator.js": "export function add(first, second) {\n  return first + second;\n}\n",
};

function validateFixture(name, paths, fresh, runs) {
  if (!["empty", "file", "project"].includes(name))
    throw new Error("--scenario must be empty, file or project");
  if (paths.length) throw new Error("--scenario cannot be combined with launch paths");
  if (name === "project" && (fresh || runs < 2))
    throw new Error("--scenario project needs at least two runs without --fresh");
}

// Only generated documents in a new, isolated benchmark home can be edited.
// The first project launch seeds the session. Subsequent launches receive
// only its folder, so an incomplete restore cannot pass as a fast sample.
function prepareFixture(home, name, disabledPackages = []) {
  const project = name === "project";
  const root = fs.realpathSync.native(home);
  const directory = project ? path.join(root, "sample-project") : root;
  if (project) fs.mkdirSync(directory);
  const names = name === "empty" ? [] : project ? Object.keys(documents) : ["notes.txt"];
  const files = names.map((file) => {
    const target = path.join(directory, file);
    fs.writeFileSync(target, documents[file], { flag: "wx" });
    return target;
  });
  const config = {
    core: { disabledPackages },
    "lumine-updater": { checkForUpdatesOnLaunch: false },
    about: { showOnStartup: false },
    welcome: { showOnStartup: false },
  };
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ "*": config }), { flag: "wx" });
  return { name, files, paths: project ? [directory] : files, text: documents[names.at(-1)] };
}

// Serialized into the isolated renderer. A command-line file can arrive
// after window-loaded. Never open missing tabs during a measured restore.
async function prepareEditor({ name, paths, files, text }, seed) {
  await lumine.window.whenLoaded();
  const workspace = lumine.workspace;
  if (name === "project") {
    if (!lumine.project.getPaths().includes(paths[0])) throw new Error("Missing benchmark project");
    if (seed) {
      for (const file of files) await workspace.open(file, { pending: false });
    }
  }
  if (name === "file") {
    const deadline = performance.now() + 15000;
    while (workspace.getActiveTextEditor()?.getPath() !== files[0]) {
      if (performance.now() > deadline) throw new Error("Benchmark file did not open");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  const editors = workspace.getTextEditors();
  if (
    editors.length !== files.length ||
    !files.every((file) => editors.some((e) => e.getPath() === file))
  )
    throw new Error("Unexpected startup documents");
  if (!files.length || seed) return false;
  const editor = workspace.getActiveTextEditor();
  if (
    editor?.getPath() !== files.at(-1) ||
    editor.getFileState() !== "unmodified" ||
    editor.getText() !== text
  )
    throw new Error("Unexpected active benchmark document");
  editor.setCursorBufferPosition([0, 0]);
  const view = editor.getElement();
  view.focus();
  if (!view.contains(view.ownerDocument.activeElement))
    throw new Error("Benchmark editor did not take focus");
  // Measure the renderer separately from browser dispatch and the CDP
  // confirmation round trip. Some input paths do not emit beforeinput.
  const document = view.ownerDocument;
  performance.clearMeasures("lumine-benchmark-first-edit");
  let input;
  const recordInput = () => {
    input = performance.now();
  };
  document.addEventListener("beforeinput", recordInput, { capture: true, once: true });
  const change = editor.getBuffer().onDidChangeText(() => {
    if (input != null) performance.measure("lumine-benchmark-first-edit", { start: input });
    document.removeEventListener("beforeinput", recordInput, true);
    change.dispose();
  });
  return true;
}

async function probeFirstEdit(client, fixture, seed, started) {
  const ready = await client.evaluate(`(${prepareEditor})(${JSON.stringify(fixture)}, ${seed})`);
  if (!ready) return { firstEditWall: null, firstEditLatency: null, firstEditBuffer: null };
  const start = performance.now();
  await client.send("Input.insertText", { text: "q" });
  const editor = "lumine.workspace.getActiveTextEditor()";
  const file = JSON.stringify(fixture.files.at(-1));
  const text = JSON.stringify(fixture.text);
  if (
    !(await client.evaluate(
      `${editor}?.getPath() === ${file} && ${editor}.getText() === "q" + ${text}`,
    ))
  )
    throw new Error("Benchmark editor did not accept the first edit");
  const accepted = performance.now();
  const result = await client.evaluate(`(() => {
    const active = ${editor};
    if (active?.getPath() !== ${file} || active.getText() !== "q" + ${text}) return null;
    const duration = performance.getEntriesByName("lumine-benchmark-first-edit","measure").at(-1)?.duration;
    active.undo();
    if (active.getFileState() !== "unmodified" || active.getText() !== ${text}) return null;
    return {duration: duration ?? null};
  })()`);
  if (!result) throw new Error("Could not undo the benchmark edit");
  return {
    firstEditWall: accepted - started,
    firstEditLatency: accepted - start,
    firstEditBuffer: result.duration,
  };
}

module.exports = { prepareFixture, validateFixture, probeFirstEdit };
