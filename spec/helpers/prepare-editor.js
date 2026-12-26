const FindParentDir = require("../../src/platform/find-parent-dir");
const fs = require("@lumine-code/fs-plus");
const path = require("path");
const TextEditorElement = require("../../src/editor/view/text-editor-element");
const TextEditor = require("../../src/editor/text-editor");
const clipboardBridge = require("../../src/platform/os/clipboard-bridge");
const getWindowLoadSettings = require("../../src/platform/get-window-load-settings");

const { testPaths } = getWindowLoadSettings();
const { specPackages } = require("./build-environment");
const specPackagePath = specPackages.packagePath;
const specPackageName = specPackages.packageName;

// CI provisions packages that a spec activates into a private LUMINE_HOME.
// Older specs still spell those dependencies as sibling checkout paths (for
// example, `../../language-javascript`). In a single-package checkout that
// path does not exist, even though the package is available by name through
// the test home (or as one of the editor's bundled packages). Keep the
// compatibility seam in the spec helper rather than making PackageManager
// reinterpret arbitrary missing production paths.
const testPackageNames = new Set(specPackages.packages.keys());

const specDirectory = FindParentDir.sync(testPaths[0], "fixtures");
let specProjectPath;
if (specDirectory) {
  specProjectPath = path.join(specDirectory, "fixtures");
} else if (specPackagePath && fs.isDirectorySync(path.join(specPackagePath, "spec", "fixtures"))) {
  specProjectPath = path.join(specPackagePath, "spec", "fixtures");
} else {
  // A fresh, empty directory — never the shared OS tmpdir, which accumulates
  // git checkouts (npm clones git dependencies there) until repository
  // discovery hits its limit and posts a notification into unrelated specs.
  specProjectPath = path.join(require("./build-environment").lumineHome, "project");
  fs.makeTreeSync(specProjectPath);
}

module.exports = function prepareEditor(replace) {
  // Do not clobber recent project history
  replace(Object.getPrototypeOf(lumine.history), "saveState", () => Promise.resolve());

  lumine.project.setPaths([specProjectPath]);

  // The package under test is not installed into the scratch LUMINE_HOME, so
  // its name is not in the package index and `activatePackage("<name>")`
  // would fail. Substitute the checkout's path whenever its name is
  // resolved. `resolveAvailablePackage` is the seam every name passes
  // through — `loadPackage` and the public `resolvePackagePath` both call
  // it, so faking anything shallower leaves `activatePackage` unfixed.
  const resolveAvailablePackage = lumine.packages.resolveAvailablePackage.bind(lumine.packages);
  replace(lumine.packages, "resolveAvailablePackage", function (nameOrPath) {
    let resolvedNameOrPath = nameOrPath;
    if (typeof nameOrPath === "string" && !fs.isDirectorySync(nameOrPath)) {
      const packageName = path.basename(nameOrPath);
      const isProvisioned = testPackageNames.has(packageName);
      const isBundled = lumine.packages.isBundledPackage?.(packageName) === true;
      if (isProvisioned || isBundled) resolvedNameOrPath = packageName;
    }

    if (specPackageName && resolvedNameOrPath === specPackageName) {
      return resolveAvailablePackage(specPackagePath);
    }
    return resolveAvailablePackage(resolvedNameOrPath);
  });

  // Prevent specs from modifying Lumine's menus.
  replace(lumine.menu, "sendToBrowserProcess", () => {});

  // reset config before each spec
  lumine.config.set("core.destroyEmptyPanes", false);
  lumine.config.set("editor.fontFamily", "Courier");
  lumine.config.set("editor.fontSize", 16);
  lumine.config.set("editor.autoIndent", false);
  lumine.config.set("core.disabledPackages", [
    "package-that-throws-an-exception",
    "package-with-broken-package-json",
    "package-with-broken-keymap",
  ]);

  // make editor display updates synchronous
  TextEditorElement.prototype.setUpdatedSynchronously(true);

  replace(TextEditor.prototype, "shouldPromptToSave", () => false);

  // Keep a spec run off the real clipboard. The bridge is the seam rather
  // than {Clipboard} itself, so every spec still exercises the metadata and
  // line-ending logic that sits above it.
  let clipboardContent = "initial clipboard content";
  replace(clipboardBridge, "writeText", (text) => (clipboardContent = text));
  replace(clipboardBridge, "readText", () => clipboardContent);
};
