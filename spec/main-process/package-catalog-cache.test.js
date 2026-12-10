const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const PackageCatalogCache = require("../../src/package-catalog-cache");

const CATALOG = "https://catalog.example/index.json";
const REMOVED = "https://removed.example/index.json";
const ADDED = "https://added.example/index.json";
const CACHE_FILE = "package-catalog-v2.json";

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lumine-package-catalog-cache-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const options = {
    cachePath: path.join(directory, "package-catalog", CACHE_FILE),
    legacyCachePath: path.join(directory, "settings-view", CACHE_FILE),
    now: () => 100,
  };
  return { cache: new PackageCatalogCache(options), options };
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
  const snapshot = await cache.dispatch(owner, { type: "read" });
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
  assert.deepEqual(await fs.readdir(path.dirname(options.cachePath)), []);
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

test("catalog and detail writes share a durable v2 cache and retain legacy entries", async (t) => {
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
  assert.deepEqual(JSON.parse(await fs.readFile(options.legacyCachePath, "utf8")), legacy);
  assert.deepEqual(JSON.parse(await fs.readFile(options.cachePath, "utf8")), snapshot);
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
      const previous = JSON.parse(await fs.readFile(options.cachePath, "utf8"));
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
        const writeFile = fs.writeFile;
        const stageWrite = t.mock.method(fs, "writeFile", async (...args) => {
          await writeFile(...args);
          isLive = false;
        });
        await Promise.all([
          cache.dispatch(owner, requests[type], () => isLive),
          cache.dispatch(nextOwner, currentRequest),
        ]);
        stageWrite.mock.restore();
        assert.equal(stageWrite.mock.callCount(), 2);
      }

      assert.deepEqual(JSON.parse(await fs.readFile(options.cachePath, "utf8")), {
        ...previous,
        readmes: { ...previous.readmes, [currentKey]: { ...currentEntry, accessedAt: 100 } },
      });
      assert.deepEqual(await fs.readdir(path.dirname(options.cachePath)), [CACHE_FILE]);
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
  const afterRefresh = JSON.parse(await fs.readFile(options.cachePath, "utf8"));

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
  assert.deepEqual(JSON.parse(await fs.readFile(options.cachePath, "utf8")), afterRefresh);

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
        if (++attempts === 1) return Promise.reject(denied);
        return writeFile(...args);
      });
    }

    await cache.dispatch(owner, { type: "read" });
    assert.equal(attempts, 1);
    await cache.dispatch(owner, { type: "begin", id: "fresh", sources: [CATALOG] });
    const fresh = await cache.dispatch(owner, commit("fresh", [packageRecord("fresh")]));
    assert.equal(fresh.published, true);
    assert.deepEqual(await packageNames(cache, owner), ["fresh"]);
    assert.deepEqual(await fs.readdir(path.dirname(options.cachePath)), [CACHE_FILE]);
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

test("document recency stays in memory until a durable cache mutation", async (t) => {
  const { options } = await fixture(t);
  let now = 100;
  const cache = new PackageCatalogCache({ ...options, now: () => now });
  const owner = {};
  const key = "github.com/owner/sample@a";
  const asset = { type: "asset", section: "readmes", key };
  await cache.dispatch(owner, { ...asset, entry: { body: "README" } });

  now += 10;
  assert.equal((await cache.dispatch(owner, { ...asset, touch: true })).accessedAt, now);
  const before = JSON.parse(await fs.readFile(options.cachePath, "utf8"));
  assert.equal(before.readmes[key].accessedAt, 100);

  await cache.dispatch(owner, { type: "manifest", key, value: { name: "sample" } });
  const after = JSON.parse(await fs.readFile(options.cachePath, "utf8"));
  assert.equal(after.readmes[key].accessedAt, now);
});
