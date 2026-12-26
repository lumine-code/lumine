const { describe, it } = require("node:test");
const runBenchmark = require("./multicursor-input-benchmark");

describe("Multicursor input worker performance", () => {
  it(
    "checks atomic output and history while measuring publication separately from settlement",
    { timeout: 1800000 },
    runBenchmark,
  );
});
