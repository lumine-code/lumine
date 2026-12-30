const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { promises: fs, utimesSync, writeFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const RipgrepDirectorySearcher = require("../../../src/project/search/ripgrep-directory-searcher");
const { fingerprint, plans } = require("../../../src/project/search/project-search-replacements");
const replace = require("../../../src/project/search/replace-handler");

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

async function runReplace(plan) {
  const emit = global.emit;
  const events = [];
  global.emit = (...event) => events.push(event);
  try {
    await new Promise((resolve) => replace.call({ async: () => resolve }, [plan], "<$1>", []));
    return events;
  } finally {
    global.emit = emit;
  }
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
      assert.equal(result.previewUniformReplacement("draft"), "draft");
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
    for (const text of ["", "literal", "ż🦉\r\nnew line"]) {
      assert.equal(result.previewUniformReplacement(text), result.previewReplacement(0, text));
    }
    for (const text of ["$1", "$&", "$$", "$<name>", "$'", "$`"]) {
      assert.equal(result.previewUniformReplacement(text), undefined);
    }
  }
  const { result, offered } = results[0];
  const [[event, error]] = await runReplace(offered);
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
  assert.equal(published.previewUniformReplacement("draft"), "");
  assert.equal(published.previewReplacement(0, "draft"), "");
  const [[event, error]] = await runReplace(plan);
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
  assert.equal(results[0].previewUniformReplacement("draft"), "");
});

test("small files need one bounded read and still verify the whole revision", async (t) => {
  const { filePath, original } = await fixture(t);
  const open = fs.open;
  const bytes = Buffer.from(original);
  let read;
  t.mock.method(fs, "open", async (...args) => {
    const handle = await open(...args);
    read = t.mock.method(handle, "read");
    t.mock.method(handle, "createReadStream", () => assert.fail("Unexpected stream"));
    return handle;
  });
  const snapshot = await fingerprint(
    filePath,
    [{ offset: 5, bytes: Buffer.from("word") }],
    bytes.length,
  );
  assert.equal(read.mock.callCount(), 1);
  assert.equal(read.mock.calls[0].arguments[0].length, bytes.length);
  assert.equal(snapshot.digest, createHash("sha256").update(bytes).digest("hex"));
  await assert.rejects(
    fingerprint(filePath, [{ offset: 5, bytes: Buffer.from("nope") }], bytes.length),
    { code: "ERR_PROJECT_REPLACE_STALE" },
  );
});

test("cancelling during a small read rejects the snapshot and releases the handle", async (t) => {
  const { filePath, original } = await fixture(t);
  const controller = new AbortController();
  const open = fs.open;
  let file;
  t.mock.method(fs, "open", async (...args) => {
    file = await open(...args);
    const read = file.read.bind(file);
    t.mock.method(file, "read", async (...args) => {
      const result = await read(...args);
      controller.abort();
      return result;
    });
    return file;
  });
  await assert.rejects(fingerprint(filePath, [], Buffer.byteLength(original), controller.signal), {
    name: "AbortError",
  });
  assert.equal(file.fd, -1);
});

test("a short first read restarts at zero and a split UTF-8 BOM counts only toward the digest", async (t) => {
  const { filePath } = await fixture(t);
  const bytes = Buffer.from("\ufeff🦉 first word\r\n");
  await fs.writeFile(filePath, bytes);
  const open = fs.open;
  let streamed = false;
  t.mock.method(fs, "open", async (...args) => {
    const handle = await open(...args);
    const read = handle.read.bind(handle);
    t.mock.method(handle, "read", (bytes) => read(bytes, 0, 1, 0), { times: 1 });
    const stream = handle.createReadStream.bind(handle);
    handle.createReadStream = (options) => {
      streamed = true;
      return stream({ ...options, highWaterMark: 1 });
    };
    return handle;
  });
  const snapshot = await fingerprint(
    filePath,
    [{ offset: 0, bytes: bytes.subarray(3) }],
    bytes.length - 3,
  );
  assert.ok(streamed);
  assert.equal(snapshot.digest, createHash("sha256").update(bytes).digest("hex"));
});

test("a match across the first stream boundary keeps its offsets in a larger file", async (t) => {
  const { filePath } = await fixture(t);
  const offset = 64 * 1024 - 2;
  const match = Buffer.from("🦉 word");
  const bytes = Buffer.concat([Buffer.alloc(offset, 97), match]);
  await fs.writeFile(filePath, bytes);
  const snapshot = await fingerprint(filePath, [{ offset, bytes: match }], bytes.length);
  assert.equal(snapshot.digest, createHash("sha256").update(bytes).digest("hex"));
});

test("a Windows metadata-only timestamp change between search and re-read still verifies the digest", async (t) => {
  const { filePath, plan, original } = await fixture(t);
  const open = fs.open;
  const stat = fs.stat;
  const advance = (value) => {
    value.ctimeNs += 1000000n;
    return value;
  };
  t.mock.method(fs, "open", async (name, flags, mode) => {
    const handle = await open(name, flags, mode);
    if (flags !== "wx") {
      const readStat = handle.stat.bind(handle);
      handle.stat = async (options) => advance(await readStat(options));
    }
    return handle;
  });
  t.mock.method(fs, "stat", async (...args) => advance(await stat(...args)));
  const bad = { ...plan, snapshot: { ...plan.snapshot, digest: "different" } };
  const [[, error]] = await runReplace(bad);
  assert.equal(error.code, "ERR_PROJECT_REPLACE_STALE");
  assert.equal(await fs.readFile(filePath, "utf8"), original);
  const [[event, result]] = await runReplace(plan);
  if (process.platform === "win32") {
    assert.equal(event, "replace:path-replaced");
    assert.equal(result.replacements, 1);
    assert.equal(await fs.readFile(filePath, "utf8"), original.replace("word", "<word>"));
  } else {
    assert.equal(event, "replace:file-error");
    assert.equal(result.code, "ERR_PROJECT_REPLACE_STALE");
  }
});

test("a metadata change after the replacement read cancels publication", async (t) => {
  const { filePath, plan, original } = await fixture(t);
  const stat = fs.stat;
  t.mock.method(fs, "stat", async (...args) => {
    const current = await stat(...args);
    current.ctimeNs += 1000000n;
    return current;
  });
  const [[event, error]] = await runReplace(plan);
  assert.equal(event, "replace:file-error");
  assert.equal(error.code, "ERR_PROJECT_REPLACE_STALE");
  assert.equal(await fs.readFile(filePath, "utf8"), original);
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
  assert.deepEqual(await runReplace(plan), [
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
  assert.deepEqual(await runReplace(plan), [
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
  const [[event, error]] = await runReplace(plan);
  assert.equal(event, "replace:file-error");
  assert.equal(error.code, "ERR_PROJECT_REPLACE_STALE");
  assert.equal(error.path, filePath);
  assert.equal(await fs.readFile(filePath, "utf8"), external);
  assert.deepEqual(await fs.readdir(directory), ["source.txt"]);
});
