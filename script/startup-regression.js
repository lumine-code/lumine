"use strict";

const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");

const startupMetrics = [
  "windowLoadTime",
  "coreLoad",
  "packageLoad",
  "packageActivation",
  "totalToWindowShow",
  "totalToEditorReady",
];

const nonnegative = (value) => Number.isFinite(value) && value >= 0;
const named = (value) => typeof value === "string" && value.trim().length > 0;

function validateScenario(scenario, label) {
  const paths = scenario?.platform === "win32" ? path.win32 : path.posix;
  const absolute = (value) => named(value) && paths.isAbsolute(value);
  if (
    !named(scenario?.platform) ||
    !named(scenario.arch) ||
    !["devMode", "packaged", "fresh"].every((key) => typeof scenario[key] === "boolean") ||
    !["paths", "linked"].every(
      (key) => Array.isArray(scenario[key]) && scenario[key].every(absolute),
    ) ||
    (scenario.fixture !== undefined &&
      (!["empty", "file", "project"].includes(scenario.fixture) ||
        scenario.paths.length > 0 ||
        (scenario.fixture === "project" && scenario.fresh) ||
        !Array.isArray(scenario.disabledPackages) ||
        !scenario.disabledPackages.every(named))) ||
    !(scenario.packagesDev === null || absolute(scenario.packagesDev))
  ) {
    throw new Error(`${label} is missing a valid startup scenario`);
  }
}

function validateSamples(samples, label, metrics) {
  if (!Array.isArray(samples) || samples.length < 4) {
    throw new Error(`${label} needs one cold and at least three warm startup samples`);
  }
  let packages;
  for (const [index, sample] of samples.entries()) {
    const run = `${label} sample ${index + 1}`;
    const kind = index === 0 ? "cold" : "warm";
    if (sample?.kind !== kind) throw new Error(`${run} must be ${kind}`);
    for (const metric of index ? metrics : startupMetrics) {
      if (!nonnegative(sample[metric])) throw new Error(`${run} has no valid ${metric}`);
    }
    if (!Array.isArray(sample.packages) || !sample.packages.length) {
      throw new Error(`${run} has no loaded packages`);
    }
    const names = sample.packages.map((pack) => pack?.name).sort();
    if (!names.every(named) || new Set(names).size !== names.length) {
      throw new Error(`${run} has invalid or duplicate package names`);
    }
    packages ??= names;
    if (!isDeepStrictEqual(names, packages)) throw new Error(`${run} loaded different packages`);
  }
  return packages;
}

// The first run populates the profile. Recompute from the remaining samples
// so an old or edited summary cannot hide a missing measurement.
function warmMedian(samples, metric) {
  const values = samples
    .slice(1)
    .map((sample) => sample[metric])
    .sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  if (values.length % 2) return values[middle];
  return values[middle - 1] + (values[middle] - values[middle - 1]) / 2;
}

function compareStartup(baseline, candidate, { percent = 10, milliseconds = 20 } = {}) {
  if (!nonnegative(percent) || !nonnegative(milliseconds)) {
    throw new Error("Startup thresholds must be finite nonnegative numbers");
  }
  validateScenario(baseline?.scenario, "Baseline");
  validateScenario(candidate?.scenario, "Candidate");
  if (!isDeepStrictEqual(baseline.scenario, candidate.scenario)) {
    throw new Error("Startup scenarios differ between baseline and candidate");
  }
  const metrics = ["file", "project"].includes(candidate.scenario.fixture)
    ? [...startupMetrics, "firstEditWall", "firstEditLatency"]
    : startupMetrics;
  const before = validateSamples(baseline.samples, "Baseline", metrics);
  const after = validateSamples(candidate.samples, "Candidate", metrics);
  if (!isDeepStrictEqual(before, after)) {
    throw new Error("Loaded packages differ between baseline and candidate");
  }
  return metrics.map((metric) => {
    const previous = warmMedian(baseline.samples, metric);
    const current = warmMedian(candidate.samples, metric);
    const limit = previous + Math.max(milliseconds, previous * (percent / 100));
    if (!Number.isFinite(limit)) throw new Error(`Invalid startup limit for ${metric}`);
    return {
      metric,
      baseline: previous,
      current,
      delta: current - previous,
      limit,
      regressed: current > limit,
    };
  });
}

module.exports = { compareStartup };
