const assert = require("node:assert/strict");
const { promises: fs } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const RipgrepDirectorySearcher = require("../../src/ripgrep-directory-searcher");
const { plans } = require("../../src/project-search-replacements");
const replace = require("../../src/replace-handler");

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "project-replace-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "source.txt");
  const original = "🦉 word\r\nwordż\r\n";
  await fs.writeFile(filePath, original, { mode: 0o640 });
  const results = [];
  await new RipgrepDirectorySearcher().search([{ getPath: () => directory }], /\b(word)\b/, {
    inclusions: [],
    exclusions: [],
    prepareReplacement: true,
    didSearchPaths() {},
    didMatch: (result) => results.push(result),
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].matches.length, 1);
  assert.equal(results[0].previewReplacement(0, "<$1>"), "<word>");
  const plan = plans.get(results[0]);
  assert.ok(plan.snapshot, plan.error?.message);
  return { directory, filePath, original, plan };
}

async function runReplace(t, plan) {
  const emit = global.emit;
  const events = [];
  global.emit = (...event) => events.push(event);
  t.after(() => (global.emit = emit));
  await new Promise((resolve) => replace.call({ async: () => resolve }, [plan], "<$1>", []));
  return events;
}

test("project replacement publishes through an atomic rename and preserves mode", async (t) => {
  const { directory, filePath, original, plan } = await fixture(t);
  const updated = "🦉 <word>\r\nwordż\r\n";
  const mode = (await fs.stat(filePath)).mode & 0o777;
  const rename = fs.rename;
  const publication = t.mock.method(fs, "rename", async (temporary, destination) => {
    assert.equal(await fs.readFile(destination, "utf8"), original);
    assert.equal(await fs.readFile(temporary, "utf8"), updated);
    await rename(temporary, destination);
  });
  assert.deepEqual(await runReplace(t, plan), [
    ["replace:path-replaced", { filePath, replacements: 1 }],
  ]);
  assert.equal(publication.mock.callCount(), 1);
  assert.equal(await fs.readFile(filePath, "utf8"), updated);
  assert.equal((await fs.stat(filePath)).mode & 0o777, mode);
  assert.deepEqual(await fs.readdir(directory), ["source.txt"]);
});

test("project replacement removes the staged file when publication fails", async (t) => {
  const { directory, filePath, original, plan } = await fixture(t);
  const rename = t.mock.method(fs, "rename", async (temporary, destination) => {
    assert.equal(path.dirname(temporary), path.dirname(destination));
    assert.equal(await fs.readFile(temporary, "utf8"), "🦉 <word>\r\nwordż\r\n");
    throw Object.assign(new Error("Publication failed"), { code: "EIO" });
  });
  assert.deepEqual(await runReplace(t, plan), [
    ["replace:file-error", { code: "EIO", path: filePath, message: "Publication failed" }],
  ]);
  assert.equal(rename.mock.callCount(), 1);
  assert.equal(await fs.readFile(filePath, "utf8"), original);
  assert.deepEqual(await fs.readdir(directory), ["source.txt"]);
});

test("project replacement preserves an external edit made during staging", async (t) => {
  const { directory, filePath, original, plan } = await fixture(t);
  const external = original.replace("wordż", "other");
  const open = fs.open;
  t.mock.method(fs, "open", async (name, flags, mode) => {
    const handle = await open(name, flags, mode);
    if (flags === "wx") await fs.writeFile(filePath, external);
    return handle;
  });
  const [[event, error]] = await runReplace(t, plan);
  assert.equal(event, "replace:file-error");
  assert.equal(error.code, "ERR_PROJECT_REPLACE_STALE");
  assert.equal(error.path, filePath);
  assert.equal(await fs.readFile(filePath, "utf8"), external);
  assert.deepEqual(await fs.readdir(directory), ["source.txt"]);
});
