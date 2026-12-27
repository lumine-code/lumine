"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { compareStartup } = require("./startup-regression");

function report(warm = [100, 100, 100]) {
  return {
    scenario: {
      platform: process.platform,
      arch: process.arch,
      devMode: true,
      packaged: false,
      fresh: false,
      paths: [path.resolve("project")],
      packagesDev: null,
      linked: [],
    },
    samples: [900, ...warm].map((time, index) => ({
      kind: index ? "warm" : "cold",
      run: index + 1,
      windowLoadTime: time,
      coreLoad: 0,
      packageLoad: 250,
      packageActivation: 80,
      totalToWindowShow: 300,
      totalToEditorReady: 500,
      packages: [{ name: "one" }, { name: "two" }],
    })),
  };
}

test("recomputes warm medians and applies the larger allowance, including at the boundary", () => {
  const baseline = report([100, 102, 98, 1]);
  baseline.summary = { windowLoadTime: { median: 500 } };
  const candidate = report([180, 119, 90]);
  for (const sample of candidate.samples) {
    sample.coreLoad = 21;
    sample.packageLoad = 275;
    sample.packageActivation = 70;
    sample.totalToEditorReady = 551;
  }
  candidate.samples[1].packages.reverse();
  const rows = compareStartup(baseline, candidate);
  assert.deepEqual(rows[0], {
    metric: "windowLoadTime",
    baseline: 99,
    current: 119,
    delta: 20,
    limit: 119,
    regressed: false,
  });
  assert.deepEqual(
    rows.map(({ metric, limit, regressed }) => [metric, limit, regressed]),
    [
      ["windowLoadTime", 119, false],
      ["coreLoad", 20, true],
      ["packageLoad", 275, false],
      ["packageActivation", 100, false],
      ["totalToWindowShow", 330, false],
      ["totalToEditorReady", 550, true],
    ],
  );
  assert.equal(rows[3].delta, -10);
  assert.equal(candidate.samples[1].packages[0].name, "two");
});

test("zero tolerances are valid, invalid or unbounded thresholds fail", () => {
  const candidate = report([101, 101, 101]);
  assert.equal(
    compareStartup(report(), candidate, { percent: 0, milliseconds: 0 })[0].regressed,
    true,
  );
  for (const key of ["percent", "milliseconds"]) {
    for (const value of [-1, null, "10", NaN, Infinity]) {
      assert.throws(() => compareStartup(report(), candidate, { [key]: value }), /thresholds/);
    }
  }
});

test("generated workloads compare verified edits and reject different disabled packages", () => {
  const reference = report();
  Object.assign(reference.scenario, { fixture: "project", paths: [], disabledPackages: ["extra"] });
  for (const sample of reference.samples.slice(1))
    Object.assign(sample, { firstEditWall: 610, firstEditLatency: 15 });
  const candidate = structuredClone(reference);
  for (const sample of candidate.samples.slice(1)) sample.firstEditWall = 800;
  assert.equal(
    compareStartup(reference, candidate).find((r) => r.metric === "firstEditWall").regressed,
    true,
  );
  candidate.samples[2].firstEditLatency = null;
  assert.throws(() => compareStartup(reference, candidate), /firstEditLatency/);
  candidate.scenario.disabledPackages = [];
  assert.throws(() => compareStartup(reference, candidate), /scenarios differ/);
});

test("requires complete matching scenarios and a stable loaded package set", () => {
  for (const scenario of [undefined, {}, { ...report().scenario, paths: ["relative"] }]) {
    assert.throws(() => compareStartup({ ...report(), scenario }, report()), /scenario/);
  }
  for (const change of [
    { fresh: true },
    { linked: [path.resolve("extra")] },
    { packagesDev: path.resolve("dev") },
  ]) {
    const candidate = report();
    Object.assign(candidate.scenario, change);
    assert.throws(() => compareStartup(report(), candidate), /scenarios differ/);
  }
  const candidate = report();
  for (const sample of candidate.samples) sample.packages.pop();
  assert.throws(() => compareStartup(report(), candidate), /packages differ/);
  candidate.samples[2].packages.push({ name: "other" });
  assert.throws(() => compareStartup(report(), candidate), /different packages/);
  candidate.samples[2].packages[1].name = "one";
  assert.throws(() => compareStartup(report(), candidate), /duplicate/);
});

test("rejects incomplete runs and never substitutes synchronous activation for a missing batch", () => {
  assert.throws(() => compareStartup(report([1, 2]), report()), /three warm/);
  const candidate = report();
  candidate.samples[0].kind = "warm";
  assert.throws(() => compareStartup(report(), candidate), /must be cold/);
  candidate.samples[0].kind = "cold";
  candidate.samples[1].packageActivationSync = 20;
  for (const value of [undefined, null, "2", -1, NaN, Infinity]) {
    candidate.samples[1].packageActivation = value;
    assert.throws(() => compareStartup(report(), candidate), /sample 2.*packageActivation/);
  }
});
