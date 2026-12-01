const fs = require("node:fs/promises");
const { createRequire } = require("node:module");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const bundleFile = "nsis-bundle-3.13.tar.gz";
const bundleChecksum = "c18e9ad9684cf4c5bbd7b768cbf1b056d40771d7bd9ae1b513346452decf89d2";

function downloadNsis(options) {
  const requireBuilder = createRequire(require.resolve("electron-builder"));
  return requireBuilder("app-builder-lib/internal").downloadBuilderToolset(options);
}

async function prepareWindowsNsis(directory, download = downloadNsis) {
  const bundle = await download({
    releaseName: "nsis@2.0.4",
    filenameWithExt: bundleFile,
    checksums: { [bundleFile]: bundleChecksum },
  });
  const windows = path.join(bundle, "windows");
  await fs.mkdir(path.join(directory, "Bin"));

  // The unified bundle's batch entry point corrupts quote-bearing NSIS -X
  // arguments with cross-spawn 7.1.2. electron-builder's custom directory
  // layout allows invoking the same compiler directly with its original argv.
  await fs.copyFile(
    path.join(windows, "makensis.exe"),
    path.join(directory, "Bin", "makensis.exe"),
  );
  await fs.copyFile(path.join(windows, "nsisconf.nsh"), path.join(directory, "nsisconf.nsh"));
  await fs.copyFile(path.join(bundle, "elevate.exe"), path.join(directory, "elevate.exe"));
  await fs.symlink(windows, path.join(directory, "windows"), "junction");
  for (const name of ["Contrib", "GenPat", "Include", "Plugins", "Stubs"]) {
    await fs.symlink(path.join(windows, name), path.join(directory, name), "junction");
  }
  return { url: pathToFileURL(directory).href };
}

module.exports = { prepareWindowsNsis };
("use strict");
