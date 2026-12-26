const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { runBenchmark } = require("./large-document-benchmark");

describe("Large document benchmark", () => {
  it("runs the configured smoke or explicitly requested input", { timeout: 600000 }, async () => {
    const workspace = lumine.views.getView(lumine.workspace);
    workspace.style.width = "1100px";
    workspace.style.height = "750px";
    globalThis.attachToDOM(workspace);
    const options = JSON.parse(process.env.LUMINE_LARGE_DOCUMENT_BENCHMARK_CONFIG || "{}");
    const report = await runBenchmark(options);
    console.log(`LARGE_DOCUMENT_BENCHMARK=${JSON.stringify(report)}`);
    assert.equal(report.status, "complete");
  });
});
