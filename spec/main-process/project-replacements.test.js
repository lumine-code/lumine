const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { promises: fs, utimesSync, writeFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const RipgrepDirectorySearcher = require("../../src/ripgrep-directory-searcher");
const { plans } = require("../../src/project-search-replacements");
const replace = require("../../src/replace-handler");

const replacementSearchOptions = {
  inclusions: [],
  exclusions: [],
  prepareReplacement: true,
  didSearchPaths() {},
};

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "project-replace-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "source.txt");
  const original = "🦉 word\r\nwordż\r\n";
  await fs.writeFile(filePath, original, { mode: 0o640 });
  const results = [];
  await new RipgrepDirectorySearcher().search([{ getPath: () => directory }], /\b(word)\b/, {
    ...replacementSearchOptions,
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

test("multi-root search publishes captures before the replacement digests are ready", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "project-replace-preview-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const content = "🦉 needle:word\r\n";
  const digest = createHash("sha256").update(content).digest("hex");
  const directories = [];
  for (const name of ["first", "second"]) {
    const directory = path.join(root, name);
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, "source.txt"), content);
    directories.push({ getPath: () => directory });
  }
  const results = [];

  await new RipgrepDirectorySearcher().search(directories, /needle:(word)/g, {
    ...replacementSearchOptions,
    didMatch(result) {
      const offered = plans.get(result);
      assert.equal(offered.snapshot, undefined);
      assert.equal(offered.error.code, "ERR_PROJECT_REPLACE_NOT_READY");
      assert.equal(result.previewReplacement(0, "<$1>"), "<word>");
      results.push({ result, offered });
    },
  });

  assert.equal(results.length, 2);
  for (const { result, offered } of results) {
    const verified = plans.get(result);
    assert.notEqual(verified, offered);
    assert.equal(verified.snapshot.digest, digest);
    assert.equal(verified.error, undefined);
    assert.equal(result.previewReplacement(0, "<$1>"), "<word>");
  }
  const { result, offered } = results[0];
  const [[event, error]] = await runReplace(t, offered);
  assert.equal(event, "replace:file-error");
  assert.equal(error.code, "ERR_PROJECT_REPLACE_NOT_READY");
  assert.equal(await fs.readFile(result.filePath, "utf8"), content);
});

test("replacement rejects a same-size edit after the search result becomes visible", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "project-replace-visible-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "source.txt");
  const original = "needle here\nold ending\n";
  const edited = original.replace("old", "new");
  await fs.writeFile(filePath, original);
  let published;

  await new RipgrepDirectorySearcher().search([{ getPath: () => directory }], /needle/g, {
    ...replacementSearchOptions,
    didMatch(result) {
      assert.equal(plans.get(result).error.code, "ERR_PROJECT_REPLACE_NOT_READY");
      published = result;
      writeFileSync(filePath, edited);
      const changed = new Date("2020-01-01T00:00:00Z");
      utimesSync(filePath, changed, changed);
    },
  });

  const plan = plans.get(published);
  assert.equal(plan.snapshot, undefined);
  assert.equal(plan.error.code, "ERR_PROJECT_REPLACE_STALE");
  const [[event, error]] = await runReplace(t, plan);
  assert.equal(event, "replace:file-error");
  assert.equal(error.code, "ERR_PROJECT_REPLACE_STALE");
  assert.equal(await fs.readFile(filePath, "utf8"), edited);
});

test("cancelling the first visible result stops publication and leaves no usable snapshot", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "project-replace-cancel-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  for (const file of ["first.txt", "second.txt"]) {
    await fs.writeFile(path.join(directory, file), "needle\n");
  }
  const results = [];
  const scan = new RipgrepDirectorySearcher().search([{ getPath: () => directory }], /needle/g, {
    ...replacementSearchOptions,
    didMatch(result) {
      results.push(result);
      scan.cancel();
    },
  });

  await scan;
  assert.equal(results.length, 1);
  assert.equal(plans.get(results[0]).snapshot, undefined);
  assert.ok(plans.get(results[0]).error);
});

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
