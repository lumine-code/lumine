const fs = require("node:fs");
const path = require("node:path");
const FindParentDir = require("../../src/platform/find-parent-dir");
const { resolveBundledPackageDir } = require("../../src/packages/bundled-packages");

function readManifest(directory) {
  try {
    return JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
  } catch {
    return null;
  }
}

function isPackage(directory, name) {
  const manifest = directory && readManifest(directory);
  return manifest?.name === name && typeof manifest.engines?.lumine === "string";
}

// A checkout linked beside the editor can also be tested from its real path.
// Only use the editor's siblings when its link points to this exact checkout.
function linkedWorkspace(packagePath, name, resourcePath) {
  if (!packagePath || !resourcePath || !/^[a-z0-9][a-z0-9-]*$/.test(name ?? "")) return;
  const workspace = path.dirname(resourcePath);
  if (workspace === path.dirname(packagePath)) return;
  const link = path.join(workspace, name);
  try {
    if (
      fs.lstatSync(link).isSymbolicLink() &&
      fs.realpathSync(link) === fs.realpathSync(packagePath)
    )
      return workspace;
  } catch {
    // Absent and dangling links do not contribute any peer directories.
  }
}

module.exports = function resolveSpecPackagePaths({
  testPaths,
  userHome,
  resourcePath,
  peerDirectory,
  extraNames = [],
}) {
  const packagePath = FindParentDir.sync(testPaths[0], "package.json");
  const manifest = packagePath && readManifest(packagePath);
  const declaredNames = manifest?.specPackages ?? [];
  if (!Array.isArray(declaredNames))
    throw new TypeError("specPackages must be an array of package names");
  const names = new Set([...declaredNames, ...extraNames]);
  const peers = peerDirectory ?? (packagePath && path.dirname(packagePath));
  const linked =
    peerDirectory == null && linkedWorkspace(packagePath, manifest?.name, resourcePath);
  const packages = new Map();
  for (const name of names) {
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(name))
      throw new TypeError(`Invalid spec package name: ${String(name)}`);
    const candidates = [
      ...(manifest?.name === name ? [packagePath] : []),
      path.join(userHome, "packages", name),
      ...(peers ? [path.join(peers, name)] : []),
      ...(linked ? [path.join(linked, name)] : []),
      resolveBundledPackageDir(resourcePath, name),
    ];
    const directory = candidates.find((candidate) => isPackage(candidate, name));
    if (!directory)
      throw new Error(
        `Unable to resolve spec package '${name}' declared by ${manifest?.name ?? packagePath}`,
      );
    packages.set(name, directory);
  }
  return { packagePath, packageName: manifest?.name, packages };
};
