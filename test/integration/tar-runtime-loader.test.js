const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const TarRuntimeLoader = require("../../src/tar-runtime-loader");

describe("Native archive runtime loading", () => {
  it("loads the installation service without loading tar", () => {
    const source = `
      require("./src/package-installation-service");
      console.log(JSON.stringify(Object.keys(require.cache).filter(filename =>
        filename.replaceAll("\\\\", "/").includes("/node_modules/tar/"))));
    `;
    const output = execFileSync(process.execPath, ["-e", source], {
      cwd: path.resolve(__dirname, "../.."),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true,
      encoding: "utf8",
    });
    assert.deepEqual(JSON.parse(output.trim()), []);
  });

  it("shares one native import across concurrent loads", async (t) => {
    const loader = new TarRuntimeLoader();
    t.mock.method(loader, "importArchive");
    const first = loader.load();
    assert.equal(loader.load(), first);
    const runtime = await first;
    assert.equal(typeof runtime.x, "function");
    assert.equal(typeof runtime.c, "function");
    assert.equal(loader.importArchive.mock.callCount(), 1);
  });

  it("retries a failed import and rejects an invalid extractor", async (t) => {
    const loader = new TarRuntimeLoader();
    const load = t.mock.method(loader, "importArchive");
    load.mock.mockImplementationOnce(async () => {
      throw new Error("Import unavailable");
    });
    await assert.rejects(loader.load(), { message: "Import unavailable" });
    load.mock.mockImplementationOnce(async () => ({}));
    await assert.rejects(loader.load(), { message: "Invalid archive extractor." });
    assert.equal(typeof (await loader.load()).x, "function");
    assert.equal(load.mock.callCount(), 3);
  });
});
