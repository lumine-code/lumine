"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { fileURLToPath } = require("node:url");
const { prepareWindowsNsis } = require("./windows-nsis-toolset");

test("prepares the pinned NSIS compiler for electron-builder's native entry point", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lumine-nsis-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bundle = path.join(root, "upstream bundle");
  const windows = path.join(bundle, "windows");
  const layout = path.join(root, "packaging tools");
  await fs.mkdir(windows, { recursive: true });
  await fs.mkdir(layout);
  for (const name of ["Contrib", "GenPat", "Include", "Plugins", "Stubs"]) {
    await fs.mkdir(path.join(windows, name));
  }
  await fs.writeFile(path.join(windows, "makensis.exe"), "native compiler fixture");
  await fs.writeFile(path.join(windows, "nsisconf.nsh"), "configuration fixture");
  await fs.writeFile(path.join(bundle, "makensis.cmd"), "wrapper fixture");
  await fs.writeFile(path.join(bundle, "elevate.exe"), "elevation helper fixture");

  const options = await prepareWindowsNsis(
    layout,
    async ({ releaseName, filenameWithExt, checksums }) => {
      assert.equal(releaseName, "nsis@2.0.4");
      assert.equal(filenameWithExt, "nsis-bundle-3.13.tar.gz");
      assert.match(checksums[filenameWithExt], /^[a-f0-9]{64}$/);
      return bundle;
    },
  );

  assert.equal(fileURLToPath(options.url), layout);
  assert.equal(
    await fs.readFile(path.join(layout, "Bin", "makensis.exe"), "utf8"),
    "native compiler fixture",
  );
  assert.equal(
    await fs.readFile(path.join(layout, "nsisconf.nsh"), "utf8"),
    "configuration fixture",
  );
  assert.equal(
    await fs.readFile(path.join(layout, "elevate.exe"), "utf8"),
    "elevation helper fixture",
  );
  assert.equal(
    await fs.realpath(path.join(layout, "Include")),
    await fs.realpath(path.join(windows, "Include")),
  );
  await assert.rejects(fs.stat(path.join(layout, "makensis.cmd")), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(bundle, "makensis.cmd"), "utf8"), "wrapper fixture");
});
