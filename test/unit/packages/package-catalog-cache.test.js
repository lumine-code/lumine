const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fileSystem = require("node:fs");
const { promises: fs } = fileSystem;
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const PackageCatalogCache = require("../../../src/packages/install/catalog-cache");

const CATALOG = "https://catalog.example/index.json";
const REMOVED = "https://removed.example/index.json";
const ADDED = "https://added.example/index.json";
const CACHE_FILE = "index-v2.json";
const PREVIOUS_CACHE_FILE = "package-catalog-v2.json";

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lumine-package-catalog-cache-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const options = {
    cachePath: path.join(directory, "package-catalog", CACHE_FILE),
    previousCachePath: path.join(directory, "package-catalog", PREVIOUS_CACHE_FILE),
    legacyCachePath: path.join(directory, "settings-view", PREVIOUS_CACHE_FILE),
    now: () => 100,
  };
  return { cache: new PackageCatalogCache(options), options };
}

function documentDirectory(options) {
  return path.join(path.dirname(options.cachePath), "documents");
}

function documentIndexPath(options) {
  return path.join(documentDirectory(options), "index-v1.json");
}

function documentBodyPath(options, entry) {
  return path.join(documentDirectory(options), `${entry.bodyId}.body.json`);
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, "utf8"));
}

function packageRecord(name, catalogSource = CATALOG) {
  return {
    name,
    originKey: `github.com/owner/${name}`,
    installSource: `owner/${name}`,
    resolvedSha: "a".repeat(40),
    catalogSources: [catalogSource],
    catalogSelectors: [{ catalogSource, selector: { type: "latest", value: null } }],
  };
}

function commit(id, packs, fields = {}) {
  return {
    type: "commit",
    id,
    cancelled: false,
    packages: Object.fromEntries(packs.map((pack) => [pack.originKey, pack])),
    catalogErrors: [],
    manifests: {},
    lastFetch: 100,
    ...fields,
  };
}

async function packageNames(cache, owner) {
  const snapshot = await cache.dispatch(owner, { type: "read", catalogOnly: true });
  return Object.values(snapshot.packages)
    .map((pack) => pack.name)
    .sort();
}

test("the newest full catalog publication wins across renderer owners", async (t) => {
  const { cache } = await fixture(t);
  const old = {};
  const recent = {};
  const lease = { type: "begin", id: "refresh", sources: [CATALOG] };
  // The renderer-local IDs can repeat because the service owns the ordering.
  assert.equal(await cache.dispatch(old, lease), true);
  assert.equal(await cache.dispatch(recent, lease), true);

  const winner = await cache.dispatch(recent, commit(lease.id, [packageRecord("recent")]));
  const loser = await cache.dispatch(old, commit(lease.id, [packageRecord("old")]));

  assert.equal(winner.published, true);
  assert.equal(loser.published, false);
  assert.equal(loser.superseded, true);
  assert.deepEqual(loser.cache, winner.cache);
  assert.deepEqual(await packageNames(cache, old), ["recent"]);
});

test("abandoning a refresh and ending a renderer retire only their own operations", async (t) => {
  const { cache, options } = await fixture(t);
  const appWindow = {};
  const closedWindow = {};
  const lease = { type: "begin", id: "refresh", sources: [CATALOG] };
  await cache.dispatch(appWindow, lease);
  await cache.dispatch(closedWindow, lease);
  await cache.dispatch(appWindow, { ...lease, id: "kept" });

  assert.equal(await cache.dispatch(appWindow, { type: "abandon", id: lease.id }), true);
  assert.equal(await cache.dispatch({}, { type: "abandon", id: "kept" }), false);
  const writeFile = fs.writeFile;
  const stageWrite = t.mock.method(fs, "writeFile", async (...args) => {
    await writeFile(...args);
    cache.endOwner(closedWindow);
  });
  const closingCommit = await cache.dispatch(
    closedWindow,
    commit(lease.id, [packageRecord("closed")]),
  );
  stageWrite.mock.restore();

  assert.equal(stageWrite.mock.callCount(), 1);
  assert.equal(closingCommit.published, false);
  await assert.rejects(fs.access(options.cachePath), { code: "ENOENT" });
  assert.ok(
    !(await fs.readdir(path.dirname(options.cachePath), { recursive: true })).some((entry) =>
      entry.endsWith(".next"),
    ),
  );
  assert.equal(
    (await cache.dispatch(appWindow, commit(lease.id, [packageRecord("abandoned")]))).published,
    false,
  );
  assert.equal(
    (await cache.dispatch(appWindow, commit("kept", [packageRecord("kept")]))).published,
    true,
  );
  assert.deepEqual(await packageNames(cache, appWindow), ["kept"]);
});

test("a cancelled refresh retains configured records and leaves another full refresh eligible", async (t) => {
  const { cache } = await fixture(t);
  const first = {};
  const second = {};
  const newSources = [CATALOG, ADDED];
  await cache.dispatch(first, { type: "begin", id: "seed", sources: [CATALOG, REMOVED] });
  await cache.dispatch(
    first,
    commit("seed", [packageRecord("retained"), packageRecord("removed", REMOVED)], {
      lastFetch: 45,
    }),
  );
  await cache.dispatch(first, { type: "begin", id: "complete", sources: newSources });
  await cache.dispatch(second, { type: "begin", id: "cancelled", sources: newSources });
  assert.equal(await cache.dispatch(second, { type: "cancel", id: "cancelled" }), true);

  const refused = await cache.dispatch(second, commit("cancelled", [packageRecord("refused")]));
  const partial = await cache.dispatch(
    second,
    commit("cancelled", [packageRecord("added", ADDED)], { cancelled: true }),
  );

  assert.equal(refused.published, false);
  assert.equal(partial.published, true);
  assert.equal(partial.cache.cancelled, true);
  assert.equal(partial.cache.lastFetch, 45);
  assert.deepEqual(partial.cache.catalogSources, [CATALOG]);
  assert.deepEqual(await packageNames(cache, first), ["added", "retained"]);

  const full = await cache.dispatch(first, commit("complete", [packageRecord("completed")]));
  assert.equal(full.published, true);
  assert.equal(full.cache.lastFetch, 100);
  assert.equal(full.cache.cancelled, undefined);
  assert.deepEqual(await packageNames(cache, second), ["completed"]);
});

test("catalog and detail writes remain durable alongside migrated legacy entries", async (t) => {
  const { cache, options } = await fixture(t);
  const catalogOwner = {};
  const detailOwner = {};
  const pack = packageRecord("catalog-entry");
  const key = `${pack.originKey}@${pack.resolvedSha}`;
  const legacyReadme = { body: "Legacy README", accessedAt: 45 };
  const readme = { body: "Concurrent README", source: "https://example.test/README.md" };
  const manifest = { name: pack.name, version: "1.0.0" };
  const legacy = {
    schemaVersion: 2,
    lastFetch: 45,
    catalogSources: [CATALOG],
    manifests: {},
    readmes: { "legacy-readme": legacyReadme },
    packages: {},
  };
  await fs.mkdir(path.dirname(options.legacyCachePath), { recursive: true });
  await fs.writeFile(options.legacyCachePath, JSON.stringify(legacy));
  assert.deepEqual((await cache.dispatch(catalogOwner, { type: "read" })).readmes, legacy.readmes);

  await cache.dispatch(catalogOwner, { type: "begin", id: "catalog", sources: [CATALOG] });
  await Promise.all([
    cache.dispatch(detailOwner, { type: "asset", section: "readmes", key, entry: readme }),
    cache.dispatch(catalogOwner, commit("catalog", [pack])),
    cache.dispatch(detailOwner, { type: "manifest", key, value: manifest }),
  ]);

  const reloaded = new PackageCatalogCache(options);
  const snapshot = await reloaded.dispatch(catalogOwner, { type: "read" });
  assert.equal(snapshot.schemaVersion, 2);
  assert.deepEqual(snapshot.packages, { [pack.originKey]: pack });
  assert.deepEqual(snapshot.manifests[key], manifest);
  assert.deepEqual(snapshot.readmes["legacy-readme"], legacyReadme);
  assert.deepEqual(snapshot.readmes[key], { ...readme, accessedAt: 100 });
  assert.deepEqual(await readJson(options.legacyCachePath), legacy);
  const catalog = await readJson(options.cachePath);
  assert.equal(catalog.readmes, undefined);
  assert.deepEqual(catalog.packages, snapshot.packages);
  assert.deepEqual(catalog.manifests, snapshot.manifests);
  const documents = await readJson(documentIndexPath(options));
  assert.equal(documents.readmes[key].body, undefined);
  assert.equal(await readJson(documentBodyPath(options, documents.readmes[key])), readme.body);
});

async function selectionExpectation(cache, owner, pack) {
  const { revision } = await cache.dispatch(owner, {
    type: "read",
    section: "packages",
    key: pack.originKey,
    withRevision: true,
  });
  return {
    originKey: pack.originKey,
    resolvedSha: pack.resolvedSha,
    installSource: pack.installSource,
    revision,
  };
}

for (const type of ["asset", "manifest", "package", "installed-updates"]) {
  for (const timing of ["while queued", "after staging the write"]) {
    test(`revoking a renderer ${timing} drops its ${type} mutation`, async (t) => {
      const { cache, options } = await fixture(t);
      const owner = {};
      const nextOwner = {};
      const pack = packageRecord("catalog-entry");
      const key = `${pack.originKey}@${pack.resolvedSha}`;
      const entry = { body: "This renderer has navigated away" };
      const currentKey = `${pack.originKey}@${"d".repeat(40)}`;
      const currentEntry = { body: "Current renderer" };
      const currentRequest = {
        type: "asset",
        section: "readmes",
        key: currentKey,
        entry: currentEntry,
      };
      const manifest = { name: pack.name, version: "1.0.0" };
      await cache.dispatch(owner, { type: "begin", id: "seed", sources: [CATALOG] });
      await cache.dispatch(owner, commit("seed", [pack]));
      const previous = await readJson(options.cachePath);
      const expected = await selectionExpectation(cache, owner, pack);
      const requests = {
        asset: { type, section: "readmes", key, entry },
        manifest: { type, key, value: manifest },
        package: { type, pack: { ...pack, resolvedSha: "b".repeat(40) }, manifest, expected },
        "installed-updates": {
          type,
          patches: [{ originKey: pack.originKey, latestVersion: "2.0.0" }],
        },
      };

      if (timing === "while queued") {
        const pending = cache.dispatch(owner, requests[type]);
        cache.endOwner(owner);
        await Promise.all([pending, cache.dispatch(nextOwner, currentRequest)]);
      } else {
        let isLive = true;
        const indexPath = type === "asset" ? documentIndexPath(options) : options.cachePath;
        const writeFile = fs.writeFile;
        const stageWrite = t.mock.method(fs, "writeFile", async (file, data, ...args) => {
          await writeFile(file, data, ...args);
          if (!String(file).startsWith(`${indexPath}.`) || !String(file).endsWith(".next")) return;
          if (type !== "asset" || Object.hasOwn(JSON.parse(data).readmes, key)) isLive = false;
        });
        await Promise.all([
          cache.dispatch(owner, requests[type], () => isLive),
          cache.dispatch(nextOwner, currentRequest),
        ]);
        stageWrite.mock.restore();
        assert.equal(isLive, false);
        assert.ok(stageWrite.mock.callCount() >= 2);
      }

      assert.deepEqual(await readJson(options.cachePath), previous);
      const documents = await readJson(documentIndexPath(options));
      assert.deepEqual(Object.keys(documents.readmes), [currentKey]);
      const current = documents.readmes[currentKey];
      assert.equal(current.accessedAt, 100);
      assert.equal(await readJson(documentBodyPath(options, current)), currentEntry.body);
      assert.deepEqual((await fs.readdir(documentDirectory(options))).sort(), [
        `${current.bodyId}.body.json`,
        "index-v1.json",
      ]);
    });
  }
}

test("a late ref selection cannot overwrite a refreshed catalog or restore a removed origin", async (t) => {
  const { cache, options } = await fixture(t);
  const catalogOwner = {};
  const selectionOwner = {};
  const retained = packageRecord("same-sha");
  const changed = packageRecord("new-sha");
  const removed = packageRecord("removed");
  const records = [retained, changed, removed];
  await cache.dispatch(catalogOwner, { type: "begin", id: "seed", sources: [CATALOG] });
  await cache.dispatch(catalogOwner, commit("seed", records));
  const expectations = await Promise.all(
    records.map((pack) => selectionExpectation(cache, selectionOwner, pack)),
  );

  await cache.dispatch(catalogOwner, { type: "begin", id: "update", sources: [CATALOG] });
  await cache.dispatch(
    catalogOwner,
    commit("update", [
      { ...retained, description: "Updated metadata on the same ref" },
      { ...changed, resolvedSha: "b".repeat(40) },
    ]),
  );
  const afterRefresh = await readJson(options.cachePath);

  for (const [index, pack] of records.entries()) {
    assert.equal(
      await cache.dispatch(selectionOwner, {
        type: "package",
        pack: { ...pack, resolvedSha: "c".repeat(40) },
        manifest: { name: pack.name, version: "1.0.0" },
        expected: expectations[index],
      }),
      false,
    );
  }
  assert.deepEqual(await readJson(options.cachePath), afterRefresh);

  const current = afterRefresh.packages[retained.originKey];
  const selected = { ...current, resolvedSha: "d".repeat(40) };
  const expected = await selectionExpectation(cache, selectionOwner, current);
  assert.equal(
    await cache.dispatch(selectionOwner, { type: "package", pack: selected, expected }),
    true,
  );
  assert.deepEqual(
    await cache.dispatch(selectionOwner, {
      type: "read",
      section: "packages",
      key: retained.originKey,
    }),
    selected,
  );
});

for (const stage of ["reading the legacy file", "copying it to the shared cache"]) {
  test(`a failure ${stage} leaves a fresh publication possible`, async (t) => {
    const { cache, options } = await fixture(t);
    const owner = {};
    const legacy = { schemaVersion: 2, catalogSources: [CATALOG], packages: {} };
    await fs.mkdir(path.dirname(options.legacyCachePath), { recursive: true });
    await fs.writeFile(options.legacyCachePath, JSON.stringify(legacy));
    const denied = Object.assign(new Error("Access denied"), { code: "EACCES" });
    let attempts = 0;
    if (stage === "reading the legacy file") {
      const readFile = fs.readFile;
      t.mock.method(fs, "readFile", (file, ...args) => {
        if (file === options.legacyCachePath) {
          attempts++;
          return Promise.reject(denied);
        }
        return readFile(file, ...args);
      });
    } else {
      const writeFile = fs.writeFile;
      t.mock.method(fs, "writeFile", (...args) => {
        if (String(args[0]).startsWith(`${options.cachePath}.`) && ++attempts === 1) {
          return Promise.reject(denied);
        }
        return writeFile(...args);
      });
    }

    await cache.dispatch(owner, { type: "read", catalogOnly: true });
    assert.equal(attempts, 1);
    await cache.dispatch(owner, { type: "begin", id: "fresh", sources: [CATALOG] });
    const fresh = await cache.dispatch(owner, commit("fresh", [packageRecord("fresh")]));
    assert.equal(fresh.published, true);
    assert.deepEqual(await packageNames(cache, owner), ["fresh"]);
    assert.ok(
      !(await fs.readdir(path.dirname(options.cachePath), { recursive: true })).some((entry) =>
        entry.endsWith(".next"),
      ),
    );
  });
}

for (const [sources, normalized] of [
  [CATALOG, []],
  [[CATALOG, 0, "", null], [CATALOG]],
]) {
  test(`legacy catalog sources normalize to ${normalized.length} valid entries`, async (t) => {
    const { cache, options } = await fixture(t);
    const malformed = { ...packageRecord("malformed"), catalogSources: CATALOG };
    const mixed = { ...packageRecord("mixed"), catalogSources: [CATALOG, 0, "", null] };
    const legacy = {
      schemaVersion: 2,
      catalogSources: sources,
      packages: { [malformed.originKey]: malformed, [mixed.originKey]: mixed },
    };
    await fs.mkdir(path.dirname(options.legacyCachePath), { recursive: true });
    await fs.writeFile(options.legacyCachePath, JSON.stringify(legacy));

    const snapshot = await cache.dispatch({}, { type: "read" });
    assert.deepEqual(snapshot.catalogSources, normalized);
    assert.deepEqual(snapshot.packages[malformed.originKey].catalogSources, []);
    assert.deepEqual(snapshot.packages[mixed.originKey].catalogSources, [CATALOG]);
  });
}

test("a partial catalog keeps prior records first and caps the merged cache", async (t) => {
  const { cache } = await fixture(t);
  const owner = {};
  const retained = Array.from({ length: 1998 }, (_, index) => packageRecord(`existing-${index}`));
  await cache.dispatch(owner, { type: "begin", id: "seed", sources: [CATALOG] });
  await cache.dispatch(owner, commit("seed", retained));
  await cache.dispatch(owner, { type: "begin", id: "partial", sources: [CATALOG] });
  await cache.dispatch(owner, { type: "cancel", id: "partial" });

  const arrived = [packageRecord("first"), packageRecord("second"), packageRecord("excess")];
  const updated = { ...retained[0], description: "Updated during the partial refresh" };
  const result = await cache.dispatch(
    owner,
    commit("partial", [...arrived, updated], { cancelled: true }),
  );

  assert.equal(result.published, true);
  assert.equal(Object.keys(result.cache.packages).length, 2000);
  assert.deepEqual(result.cache.packages[updated.originKey], updated);
  for (const pack of [...retained.slice(1), ...arrived.slice(0, 2)]) {
    assert.deepEqual(result.cache.packages[pack.originKey], pack);
  }
  assert.equal(result.cache.packages[arrived[2].originKey], undefined);
});

test("document recency stays in memory until a durable document mutation", async (t) => {
  const { options } = await fixture(t);
  let now = 100;
  const cache = new PackageCatalogCache({ ...options, now: () => now });
  const owner = {};
  const key = "github.com/owner/sample@a";
  const asset = { type: "asset", section: "readmes", key };
  await cache.dispatch(owner, { ...asset, entry: { body: "README" } });

  now += 10;
  assert.equal((await cache.dispatch(owner, { ...asset, touch: true })).accessedAt, now);
  const before = await readJson(documentIndexPath(options));
  assert.equal(before.readmes[key].accessedAt, 100);

  await cache.dispatch(owner, { type: "manifest", key, value: { name: "sample" } });
  assert.deepEqual(await readJson(documentIndexPath(options)), before);
  await cache.dispatch(owner, { ...asset, key: "another", entry: { body: "Another README" } });
  const after = await readJson(documentIndexPath(options));
  assert.equal(after.readmes[key].accessedAt, now);
});

test("a failed document index replacement preserves the previous body and permits retry", async (t) => {
  const { cache, options } = await fixture(t);
  const owner = {};
  const pack = packageRecord("sample");
  const key = `${pack.originKey}@${pack.resolvedSha}`;
  const asset = { type: "asset", section: "readmes", key };
  await cache.dispatch(owner, { type: "begin", id: "seed", sources: [CATALOG] });
  await cache.dispatch(owner, commit("seed", [pack]));
  await cache.dispatch(owner, { ...asset, entry: { body: "Recorded before failure" } });

  const documentIndex = documentIndexPath(options);
  const previous = await readJson(documentIndex);
  const priorBody = documentBodyPath(options, previous.readmes[key]);
  const originalRename = fileSystem.renameSync;
  const failure = Object.assign(new Error("Cannot replace the document index"), { code: "EACCES" });
  const rename = t.mock.method(fileSystem, "renameSync", (from, to) => {
    if (to === documentIndex) throw failure;
    return originalRename(from, to);
  });
  await assert.rejects(
    cache.dispatch(owner, { ...asset, entry: { body: "Interrupted replacement" } }),
    (error) => error === failure,
  );
  assert.ok(rename.mock.calls.some((call) => call.arguments[1] === documentIndex));
  rename.mock.restore();

  assert.deepEqual(await readJson(documentIndex), previous);
  assert.equal(await readJson(priorBody), "Recorded before failure");
  assert.deepEqual((await fs.readdir(documentDirectory(options))).sort(), [
    path.basename(priorBody),
    path.basename(documentIndex),
  ]);
  const restarted = new PackageCatalogCache(options);
  const read = { type: "read", section: "readmes", key };
  assert.equal((await restarted.dispatch(owner, read)).body, "Recorded before failure");
  assert.deepEqual(await packageNames(restarted, owner), ["sample"]);

  await cache.dispatch(owner, { ...asset, entry: { body: "Successful retry" } });
  const reloaded = new PackageCatalogCache(options);
  assert.equal((await reloaded.dispatch(owner, read)).body, "Successful retry");
  assert.deepEqual(await packageNames(reloaded, owner), ["sample"]);
});

test("migrated documents use per-section recency without falling back after eviction", async (t) => {
  const { options } = await fixture(t);
  const owner = {};
  const key = (index) => `github.com/owner/sample@${index.toString(16).padStart(40, "0")}`;
  const license = { body: "Own license", accessedAt: 1, filename: "LICENSE" };
  const previous = {
    schemaVersion: 2,
    catalogSources: [CATALOG],
    packages: {},
    readmes: Object.fromEntries(
      Array.from({ length: 50 }, (_, index) => [
        key(index),
        { body: `Readme ${index}`, accessedAt: index + 1 },
      ]),
    ),
    licenses: { [key(1)]: license },
  };
  const legacy = { ...previous, readmes: { [key(0)]: { body: "Older file", accessedAt: 1 } } };
  await fs.mkdir(path.dirname(options.previousCachePath), { recursive: true });
  await fs.mkdir(path.dirname(options.legacyCachePath), { recursive: true });
  await fs.writeFile(options.previousCachePath, JSON.stringify(previous));
  await fs.writeFile(options.legacyCachePath, JSON.stringify(legacy));
  let now = 100;
  const cache = new PackageCatalogCache({ ...options, now: () => now });
  const readme = { section: "readmes", key: key(0) };
  assert.equal((await cache.dispatch(owner, { type: "read", ...readme })).body, "Readme 0");
  assert.equal(
    (await cache.dispatch(owner, { type: "asset", ...readme, touch: true })).accessedAt,
    now,
  );
  now++;
  await cache.dispatch(owner, {
    type: "asset",
    section: "readmes",
    key: key(50),
    entry: { body: "New README" },
  });

  const reloaded = new PackageCatalogCache(options);
  assert.equal((await reloaded.dispatch(owner, { type: "read", ...readme })).accessedAt, 100);
  assert.equal(
    await reloaded.dispatch(owner, { type: "read", section: "readmes", key: key(1) }),
    null,
  );
  assert.deepEqual(
    await reloaded.dispatch(owner, { type: "read", section: "licenses", key: key(1) }),
    license,
  );
  assert.equal(Object.keys((await readJson(documentIndexPath(options))).readmes).length, 50);
  assert.deepEqual(await readJson(options.previousCachePath), previous);
  assert.deepEqual(await readJson(options.legacyCachePath), legacy);
});

test("a corrupt document body leaves the catalog and other documents readable", async (t) => {
  const { cache, options } = await fixture(t);
  const owner = {};
  const pack = packageRecord("sample");
  const key = `${pack.originKey}@${pack.resolvedSha}`;
  const readme = { section: "readmes", key };
  const license = { section: "licenses", key };
  await cache.dispatch(owner, { type: "begin", id: "seed", sources: [CATALOG] });
  await cache.dispatch(owner, commit("seed", [pack]));
  await cache.dispatch(owner, { type: "asset", ...readme, entry: { body: "Original README" } });
  await cache.dispatch(owner, { type: "asset", ...license, entry: { body: "Own license" } });

  const documentIndex = await readJson(documentIndexPath(options));
  const brokenBody = documentBodyPath(options, documentIndex.readmes[key]);
  await fs.writeFile(brokenBody, "{");
  const reloaded = new PackageCatalogCache(options);
  assert.deepEqual(await packageNames(reloaded, owner), ["sample"]);
  assert.equal((await reloaded.dispatch(owner, { type: "read", ...license })).body, "Own license");
  assert.equal(await reloaded.dispatch(owner, { type: "read", ...readme }), null);
  assert.equal(await fs.readFile(brokenBody, "utf8"), "{");

  await reloaded.dispatch(owner, { type: "asset", ...readme, entry: { body: "Repaired README" } });
  const repaired = new PackageCatalogCache(options);
  assert.equal(
    (await repaired.dispatch(owner, { type: "read", ...readme })).body,
    "Repaired README",
  );
  assert.equal((await repaired.dispatch(owner, { type: "read", ...license })).body, "Own license");
});

test("startup discards staged files that are absent from the committed document index", async (t) => {
  const { cache, options } = await fixture(t);
  const owner = {};
  const readme = { section: "readmes", key: "sample" };
  const body = "A newline\nand an unpaired surrogate: \uD800";
  await cache.dispatch(owner, { type: "asset", ...readme, entry: { body } });
  const index = documentIndexPath(options);
  const committed = await readJson(index);
  const currentBody = documentBodyPath(options, committed.readmes.sample);
  const uncommitted = { bodyId: randomUUID(), accessedAt: 200 };
  const orphan = documentBodyPath(options, uncommitted);
  const staging = `${index}.${randomUUID()}.next`;
  const unrelated = path.join(documentDirectory(options), "unrelated.txt");

  await fs.writeFile(orphan, JSON.stringify("uncommitted"));
  await fs.writeFile(staging, JSON.stringify({ ...committed, readmes: { sample: uncommitted } }));
  await fs.writeFile(unrelated, "retain this file");

  const restarted = new PackageCatalogCache(options);
  assert.equal((await restarted.dispatch(owner, { type: "read", ...readme })).body, body);
  assert.deepEqual(await readJson(index), committed);
  assert.equal(await readJson(currentBody), body);
  await assert.rejects(fs.stat(orphan), { code: "ENOENT" });
  await assert.rejects(fs.stat(staging), { code: "ENOENT" });
  assert.equal(await fs.readFile(unrelated, "utf8"), "retain this file");
});

test("the first catalog read and refresh leave legacy documents to the document path", async (t) => {
  const { cache, options } = await fixture(t);
  const owner = {};
  const previous = packageRecord("previous");
  const readme = { body: "Previously cached README", accessedAt: 30 };
  const license = { body: "Previously cached license", accessedAt: 40 };
  await fs.mkdir(path.dirname(options.previousCachePath), { recursive: true });
  await fs.writeFile(
    options.previousCachePath,
    JSON.stringify({
      schemaVersion: 2,
      catalogSources: [CATALOG],
      packages: { [previous.originKey]: previous },
      readmes: { sample: readme },
      licenses: { sample: license },
    }),
  );
  const directory = documentDirectory(options);
  const documentOperations = [];
  const bodyStaged = Promise.withResolvers();
  const releaseBody = Promise.withResolvers();
  let holdBodyWrite = false;
  for (const method of ["mkdir", "readdir", "readFile", "writeFile"]) {
    const original = fs[method];
    t.mock.method(fs, method, async (file, ...args) => {
      const location = String(file);
      const isDocumentPath =
        location === directory || location.startsWith(`${directory}${path.sep}`);
      if (isDocumentPath) documentOperations.push(method);
      const result = await original(file, ...args);
      if (
        holdBodyWrite &&
        isDocumentPath &&
        method === "writeFile" &&
        location.endsWith(".body.json")
      ) {
        bodyStaged.resolve();
        await releaseBody.promise;
      }
      return result;
    });
  }

  assert.deepEqual(await packageNames(cache, owner), ["previous"]);
  assert.deepEqual(documentOperations, []);
  assert.equal(
    await cache.dispatch(owner, { type: "begin", id: "fresh", sources: [CATALOG] }),
    true,
  );
  assert.deepEqual(documentOperations, []);
  const result = await cache.dispatch(owner, commit("fresh", [packageRecord("fresh")]));
  assert.equal(result.published, true);
  assert.deepEqual(documentOperations, []);
  await assert.rejects(fs.stat(directory), { code: "ENOENT" });

  holdBodyWrite = true;
  const reading = cache.dispatch(owner, { type: "read", section: "readmes", key: "sample" });
  let timer;
  let catalogWhileImporting;
  try {
    await Promise.race([
      bodyStaged.promise,
      reading.then(() => assert.fail("Document migration finished before staging a body")),
    ]);
    catalogWhileImporting = (async () => {
      assert.deepEqual(await packageNames(cache, owner), ["fresh"]);
      assert.equal(
        await cache.dispatch(owner, { type: "begin", id: "concurrent", sources: [CATALOG] }),
        true,
      );
      const concurrent = await cache.dispatch(
        owner,
        commit("concurrent", [packageRecord("concurrent")]),
      );
      assert.equal(concurrent.published, true);
    })();
    await Promise.race([
      catalogWhileImporting,
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Catalog blocked behind a document body write")),
          5000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    releaseBody.resolve();
    await Promise.all([reading.catch(() => {}), catalogWhileImporting?.catch(() => {})]);
  }
  assert.deepEqual(await reading, readme);
  assert.deepEqual(
    await cache.dispatch(owner, { type: "read", section: "licenses", key: "sample" }),
    license,
  );
  const documents = await readJson(documentIndexPath(options));
  assert.equal(await readJson(documentBodyPath(options, documents.readmes.sample)), readme.body);
  assert.equal(await readJson(documentBodyPath(options, documents.licenses.sample)), license.body);
  assert.deepEqual(await packageNames(cache, owner), ["concurrent"]);
});

test("startup preserves raw body references until a durable document index drops them", async (t) => {
  const { cache, options } = await fixture(t);
  const owner = {};
  const current = Object.fromEntries(
    Array.from({ length: 50 }, (_, index) => [
      `readme-${index}`,
      { bodyId: randomUUID(), accessedAt: index + 10 },
    ]),
  );
  const overflow = { bodyId: randomUUID(), accessedAt: 1 };
  const malformed = { bodyId: randomUUID(), accessedAt: 2, body: "Unexpected inline body" };
  const rawIndex = {
    schemaVersion: 1,
    readmes: { ...current, overflow },
    licenses: { malformed },
  };
  const index = documentIndexPath(options);
  const overflowBody = documentBodyPath(options, overflow);
  const malformedBody = documentBodyPath(options, malformed);
  await fs.mkdir(documentDirectory(options), { recursive: true });
  await Promise.all([
    ...Object.entries(current).map(([key, entry]) =>
      fs.writeFile(documentBodyPath(options, entry), JSON.stringify(key)),
    ),
    fs.writeFile(overflowBody, JSON.stringify("Referenced overflow body")),
    fs.writeFile(malformedBody, JSON.stringify("Referenced malformed body")),
    fs.writeFile(index, JSON.stringify(rawIndex)),
  ]);
  const read = { type: "read", section: "readmes", key: "readme-49" };

  assert.equal((await cache.dispatch(owner, read)).body, "readme-49");
  assert.deepEqual(await readJson(index), rawIndex);
  assert.equal(await readJson(overflowBody), "Referenced overflow body");
  assert.equal(await readJson(malformedBody), "Referenced malformed body");

  await cache.dispatch(owner, {
    type: "asset",
    section: "readmes",
    key: "fresh",
    entry: { body: "New document" },
  });
  const published = await readJson(index);
  assert.equal(Object.keys(published.readmes).length, 50);
  assert.equal(published.readmes.overflow, undefined);
  assert.equal(published.licenses?.malformed, undefined);
  await assert.rejects(fs.stat(overflowBody), { code: "ENOENT" });
  await assert.rejects(fs.stat(malformedBody), { code: "ENOENT" });
  assert.equal(await readJson(documentBodyPath(options, current["readme-49"])), "readme-49");
});

test("keyed document reads and writes work when the current catalog index is unreadable", async (t) => {
  const { cache, options } = await fixture(t);
  const owner = {};
  const readme = { section: "readmes", key: "sample" };
  const license = { section: "licenses", key: "sample" };
  await cache.dispatch(owner, { type: "begin", id: "seed", sources: [CATALOG] });
  await cache.dispatch(owner, commit("seed", [packageRecord("catalog-entry")]));
  await cache.dispatch(owner, { type: "asset", ...readme, entry: { body: "Existing README" } });
  const originalCatalog = await readJson(options.cachePath);
  const originalRead = fs.readFile;
  const denied = Object.assign(new Error("Catalog index is unreadable"), { code: "EACCES" });
  const readFile = t.mock.method(fs, "readFile", (file, ...args) =>
    file === options.cachePath ? Promise.reject(denied) : originalRead(file, ...args),
  );

  const reloaded = new PackageCatalogCache(options);
  assert.equal(
    (await reloaded.dispatch(owner, { type: "read", ...readme })).body,
    "Existing README",
  );
  await reloaded.dispatch(owner, { type: "asset", ...license, entry: { body: "New license" } });
  const restarted = new PackageCatalogCache(options);
  assert.equal((await restarted.dispatch(owner, { type: "read", ...license })).body, "New license");
  assert.equal(
    (await restarted.dispatch(owner, { type: "read", ...readme })).body,
    "Existing README",
  );
  assert.ok(readFile.mock.calls.every((call) => call.arguments[0] !== options.cachePath));
  readFile.mock.restore();
  assert.deepEqual(await readJson(options.cachePath), originalCatalog);
});

test("a malformed document index is repaired by a new write without reimporting legacy documents", async (t) => {
  const { cache, options } = await fixture(t);
  const owner = {};
  const index = documentIndexPath(options);
  const knownBody = documentBodyPath(options, { bodyId: randomUUID() });
  const legacy = {
    schemaVersion: 2,
    catalogSources: [CATALOG],
    packages: {},
    readmes: { legacy: { body: "Do not import again", accessedAt: 10 } },
  };
  await fs.mkdir(documentDirectory(options), { recursive: true });
  await Promise.all([
    fs.writeFile(options.previousCachePath, JSON.stringify(legacy)),
    fs.writeFile(index, "{"),
    fs.writeFile(knownBody, JSON.stringify("Previously referenced body")),
  ]);
  const readLegacy = { type: "read", section: "readmes", key: "legacy" };
  assert.equal(await cache.dispatch(owner, readLegacy), null);
  assert.equal(await fs.readFile(index, "utf8"), "{");
  assert.equal(await readJson(knownBody), "Previously referenced body");

  const fresh = { section: "readmes", key: "fresh" };
  await cache.dispatch(owner, { type: "asset", ...fresh, entry: { body: "New README" } });
  const repaired = await readJson(index);
  assert.equal(repaired.schemaVersion, 1);
  assert.deepEqual(Object.keys(repaired.readmes), ["fresh"]);
  const restarted = new PackageCatalogCache(options);
  assert.equal((await restarted.dispatch(owner, { type: "read", ...fresh })).body, "New README");
  assert.equal(await restarted.dispatch(owner, readLegacy), null);
  assert.deepEqual(await readJson(options.previousCachePath), legacy);
});

test("a failed document import leaves catalog writes available and retains documents for retry", async (t) => {
  const { cache, options } = await fixture(t);
  const owner = {};
  const pack = packageRecord("sample");
  const legacy = {
    schemaVersion: 2,
    catalogSources: [CATALOG],
    packages: { [pack.originKey]: pack },
    readmes: { sample: { body: "Previously cached", accessedAt: 10 } },
  };
  await fs.mkdir(path.dirname(options.previousCachePath), { recursive: true });
  await fs.writeFile(options.previousCachePath, JSON.stringify(legacy));
  const rename = fileSystem.renameSync;
  const replacement = t.mock.method(fileSystem, "renameSync", (from, to) => {
    if (to === documentIndexPath(options)) throw new Error("Document storage unavailable");
    return rename(from, to);
  });

  const read = { type: "read", section: "readmes", key: "sample" };
  assert.equal((await cache.dispatch(owner, read)).body, "Previously cached");
  assert.deepEqual(await fs.readdir(documentDirectory(options)), []);
  const value = { name: "fresh-manifest" };
  await cache.dispatch(owner, { type: "manifest", key: "manifest", value });
  assert.deepEqual((await readJson(options.cachePath)).manifests, { manifest: value });
  assert.deepEqual(await readJson(options.previousCachePath), legacy);

  replacement.mock.restore();
  const reads = t.mock.method(fs, "readFile");
  assert.equal((await cache.dispatch(owner, read)).body, "Previously cached");
  assert.equal(
    reads.mock.calls.filter((call) => call.arguments[0] === options.previousCachePath).length,
    1,
  );
  await assert.rejects(fs.stat(documentIndexPath(options)), { code: "ENOENT" });
  await cache.dispatch(owner, {
    type: "asset",
    section: "licenses",
    key: "license",
    entry: { body: "New license" },
  });
  const restarted = new PackageCatalogCache(options);
  assert.equal((await restarted.dispatch(owner, read)).body, "Previously cached");
  assert.equal(
    (await restarted.dispatch(owner, { type: "read", section: "licenses", key: "license" })).body,
    "New license",
  );
});
