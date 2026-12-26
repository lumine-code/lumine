"use strict";

const { execFileSync } = require("node:child_process");
const { appendFileSync } = require("node:fs");

// Inspect the whole push, including deleted paths and both sides of renames.
// Dependency updates can change native modules inside a bundled package.
function platformPath(file) {
  return (
    /^(?:\.github\/workflows|keymaps|menus|native|resources\/mac|script|src\/(?:app|platform)|spec\/(?:main-process|runners)|test\/(?:main-process|system))\//.test(
      file,
    ) ||
    /^(?:src\/(?:start|main)\.js|package(?:-lock)?\.json|\.npmrc|\.nvmrc|lumine\.sh)$/.test(file) ||
    /(?:^|[-/.])(?:application|clipboard|darwin|dialog|electron|file-system|file-watch|filesystem|ipc|keyboard|keymap|launcher|macos|menu|native|platform|process|shell|window)(?:s)?(?:[-/.]|$)/i.test(
      file,
    ) ||
    /\.(?:cc|cpp|h|m|mm|node|plist|swift)$/.test(file)
  );
}

function needsMacOS(before, git = runGit) {
  if (!/^[a-f0-9]{40}$/.test(before) || /^0+$/.test(before)) return true;
  try {
    if (!git(["rev-list", "--max-count=2", "HEAD"]).split("\n").includes(before)) {
      git(["fetch", "--no-tags", "--depth=1", "origin", before]);
    }
    const diff = ["diff", "--no-renames", "--name-only", "-z"];
    const paths = git([...diff, before, "HEAD", "--"]).split("\0");
    if (paths.some(platformPath)) return true;
    // Platform branches also occur in otherwise portable modules.
    return Boolean(
      git([
        ...diff,
        "-Gdarwin|process\\.platform|BrowserWindow|nativeImage|child_process|fs\\.watch|require\\(['\"]electron",
        before,
        "HEAD",
        "--",
        "src",
        "spec",
        "test",
      ]),
    );
  } catch (error) {
    console.warn("Cannot compare the entire push. Including macOS.", error.message);
    return true;
  }
}

function runGit(args) {
  return execFileSync("git", args, { encoding: "utf8" });
}

if (require.main === module) {
  const macos = needsMacOS(process.env.BEFORE);
  appendFileSync(process.env.GITHUB_OUTPUT, `macos=${macos}\n`);
}

module.exports = { needsMacOS, platformPath };
