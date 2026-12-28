"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  hostCpuPercent,
  readStartupSnapshot,
  summarizeStartup,
  summarizePackages,
  summarizePackageLimit,
  linkDevelopmentPackages,
} = require("./drive");

test("host utilization weights all CPU time deltas and preserves idle and saturated runs", () => {
  const before = [
    { user: 100, sys: 50, idle: 20 },
    { user: 10, sys: 20, idle: 100 },
  ];
  assert.equal(
    hostCpuPercent(before, [
      { user: 120, sys: 60, idle: 40 },
      { user: 20, sys: 30, idle: 230 },
    ]),
    25,
  );
  assert.equal(hostCpuPercent([{ idle: 1 }], [{ idle: 5 }]), 0);
  assert.equal(hostCpuPercent([{ idle: 1, user: 2 }], [{ idle: 1, user: 3 }]), 100);
});

test("missing, reset or incompatible CPU counters leave the startup sample unclassified", () => {
  const ticks = [{ idle: 10, user: 3 }];
  for (const after of [
    null,
    [],
    ticks,
    [...ticks, ...ticks],
    [{ idle: 9, user: 6 }],
    [{ idle: 12 }],
  ]) {
    assert.equal(hostCpuPercent(ticks, after), null);
  }
  assert.equal(hostCpuPercent(null, ticks), null);
});

test("the benchmark mirrors development links individually without touching their targets", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "startup-links-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source");
  const home = path.join(dir, "profile");
  const checkout = path.join(dir, "checkout");
  for (const p of [home, source, checkout]) fs.mkdirSync(p);
  fs.writeFileSync(path.join(source, "ignored.txt"), "");
  fs.mkdirSync(path.join(source, ".hidden"));
  fs.mkdirSync(path.join(source, "ordinary"));
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(checkout, path.join(source, "alias"), linkType);
  linkDevelopmentPackages(home, source);
  const target = path.join(home, "packages-dev");
  assert.ok(fs.lstatSync(target).isDirectory());
  assert.deepEqual(fs.readdirSync(target).sort(), ["alias", "ordinary"]);
  // On Windows TEMP can use an 8.3 name while the junction stores the long path.
  for (const [name, expected] of [
    ["alias", checkout],
    ["ordinary", path.join(source, "ordinary")],
  ]) {
    const link = path.join(target, name);
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.equal(fs.realpathSync.native(link), fs.realpathSync.native(expected));
  }
});

// Evaluate the actual CDP expression in a separate realm with by-value results.
function renderer({ window, packages, runtime }) {
  const lumine = {
    window: { whenLoaded: async () => {}, getStartupMarkers: () => [], ...window },
    packages: { getActivePackages: () => [{}], getLoadedPackages: () => [], ...packages },
    runtime,
  };
  return {
    async evaluate(expression) {
      return structuredClone(await vm.runInNewContext(expression, { window: { lumine }, lumine }));
    },
  };
}

test("the snapshot waits for initial activation and uses the same totals as Timecop", async () => {
  const timings = {
    windowLoadTime: 121,
    shellLoadTime: 30,
    packageDiscovery: 4,
    packageLoad: 26,
    coreLoad: 42,
    packageActivationSync: 7,
    packageActivation: 39,
    restore: 28,
  };
  const cache = { analysisHits: 77, analysisMisses: 0, v8Enabled: true };
  const order = [];
  const client = renderer({
    window: {
      whenLoaded: async () => order.push("loaded"),
      getStartupTimings() {
        order.push("snapshot");
        return timings;
      },
      getStartupMarkers: () => [
        { label: "window:setup-window:start", time: 12 },
        { label: "window:initialize:start", time: 46 },
      ],
    },
    packages: {
      getPendingInitialActivation: async () => {
        await Promise.resolve();
        order.push("activated");
      },
      getLoadedPackages: () => [
        {
          name: "first",
          getType: () => "lumine",
          loadTime: 2,
          mainModuleLoadTime: 3,
          initializeTime: 1,
        },
        { name: "second", getType: () => "lumine", loadTime: 1 },
        { name: "theme", getType: () => "theme", loadTime: 9 },
      ],
    },
    runtime: { getModuleCacheStats: () => cache },
  });
  const sample = await readStartupSnapshot(client);
  assert.deepEqual(order, ["loaded", "activated", "snapshot"]);
  for (const [key, value] of Object.entries(timings)) assert.equal(sample[key], value, key);
  assert.deepEqual(sample.moduleCache, cache);
  assert.deepEqual(
    sample.packages.map((pack) => pack.bootstrapTime),
    [6, 1, null],
  );
  assert.equal(sample.packageBootstrap, 7);
});

test("older builds preserve their milestones and distinguish synchronous and batch activation", async () => {
  const prefix = "window:environment:start-editor-window:";
  const markers = [
    { label: "main-process:start", time: 10 },
    { label: "window:setup-window:start", time: 20 },
    { label: "window:initialize:start", time: 44 },
    { label: prefix + "start", time: 46 },
    { label: prefix + "display-window", time: 50 },
    { label: prefix + "load-packages", time: 51 },
    { label: prefix + "load-packages:end", time: 63 },
    { label: prefix + "activate-packages", time: 64 },
    { label: prefix + "activate-packages:end", time: 70 },
    { label: prefix + "end", time: 90 },
  ];
  const window = { getLoadTime: () => 73, getStartupMarkers: () => markers };
  const sample = await readStartupSnapshot(
    renderer({ window, packages: { initialPackagesActivationTime: 34 } }),
  );
  assert.equal(sample.windowLoadTime, 73);
  assert.equal(sample.coreLoad, 24);
  assert.equal(sample.totalToWindowShow, 40);
  assert.equal(sample.totalToEditorReady, 80);
  assert.equal(sample.editorStartup, 44);
  assert.equal(sample.packageLoad, 12);
  assert.equal(sample.packageActivationSync, 6);
  assert.equal(sample.packageActivation, 34);
  assert.equal(sample.moduleCache, null);
  const missing = await readStartupSnapshot(renderer({ window }));
  assert.equal(missing.packageActivation, null);
  assert.equal(missing.packageActivationSync, 6);
});

test("startup summaries preserve zeros and omit unavailable durations from medians", () => {
  const summary = summarizeStartup([
    { packageDiscovery: null, packageActivationSync: 2, packageActivation: 10, coreLoad: 12 },
    { packageDiscovery: 0, packageActivationSync: 3, packageActivation: 20, coreLoad: 10 },
  ]);
  assert.deepEqual(summary.packageDiscovery, { min: 0, median: 0, p95: 0, max: 0 });
  assert.equal(summary.packageActivationSync.median, 2.5);
  assert.equal(summary.packageActivation.median, 15);
  assert.equal(summary.coreLoad.median, 11);
  assert.equal(summary.restore, null);
});

test("percentiles include occasional stalls and the limit is strictly greater than five", () => {
  const samples = Array.from({ length: 20 }, (_, i) => ({
    run: i + 2,
    firstEditWall: i + 1,
    packages: [
      { name: "light", activateTime: i === 4 ? 8 : i === 19 ? 12 : 5 },
      { name: "some", activateTime: i === 0 ? 0 : i === 9 ? 7 : null },
      { name: "unknown" },
    ],
  }));
  const [light, some] = summarizePackages(samples, "activateTime", 5);
  assert.deepEqual(light, {
    name: "light",
    measured: 20,
    min: 5,
    median: 5,
    p95: 8,
    max: 12,
    overThreshold: 2,
    overThresholdPercent: 10,
    breaches: [
      { run: 6, time: 8 },
      { run: 21, time: 12 },
    ],
  });
  assert.equal(some.measured, 2);
  assert.equal(some.overThresholdPercent, 50);
  assert.equal(some.median, 3.5);
  assert.equal(summarizeStartup(samples).firstEditWall.p95, 19);
  assert.equal(summarizePackages(samples, "activateTime", 12)[0].overThreshold, 0);
});

test("activation matches Timecop and skips themes and inactive packages", async () => {
  const active = { name: "active", getType: () => "lumine", activateTime: 7 };
  const theme = { name: "theme", getType: () => "theme", activateTime: 8 };
  const inactive = { name: "inactive", getType: () => "lumine", activateTime: 9 };
  const sample = await readStartupSnapshot(
    renderer({
      window: { getLoadTime: () => 10 },
      packages: {
        getActivePackages: () => [active, theme],
        getLoadedPackages: () => [active, theme, inactive],
      },
    }),
  );
  assert.deepEqual(
    sample.packages.map((p) => p.activateTime),
    [7, null, null],
  );
});

test("the fleet summary counts both slow phases but only one occurrence per package and run", () => {
  const summary = summarizePackageLimit(
    [
      {
        packages: [
          { name: "one", bootstrapTime: 6, activateTime: 8 },
          { name: "two", bootstrapTime: 5, activateTime: 7 },
        ],
      },
      {
        packages: [
          { name: "one", bootstrapTime: 5, activateTime: 5 },
          { name: "theme", bootstrapTime: null, activateTime: null },
        ],
      },
      { packages: [{ name: "one", bootstrapTime: 7, activateTime: 0 }] },
    ],
    5,
  );
  assert.deepEqual(summary, { runs: 3, cleanRuns: 1, loading: 2, activation: 2, packageRuns: 3 });
});
