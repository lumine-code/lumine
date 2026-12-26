// Shared by renderer requests, the Git host and its comparison worker.
const MAX_SOURCE_LENGTH = 32 * 1024 * 1024;
const AUTO_FALLBACK = "patience";
const ALGORITHMS = ["myers", "minimal", "patience", "histogram"];

function configuredDiffAlgorithm() {
  return globalThis.lumine?.config?.get("git.diffAlgorithm") ?? "auto";
}

function lineDiffBudgetError() {
  return Object.assign(new Error("The line diff exceeded its comparison budget"), {
    code: "ERR_GIT_LINE_DIFF_TOO_LARGE",
  });
}

module.exports = {
  MAX_SOURCE_LENGTH,
  AUTO_FALLBACK,
  ALGORITHMS,
  configuredDiffAlgorithm,
  lineDiffBudgetError,
};
