const fs = require("node:fs");
const path = require("node:path");

function resolvedLocation(location) {
  const tail = [];
  let ancestor = path.resolve(location);
  while (!fs.existsSync(ancestor)) {
    tail.unshift(path.basename(ancestor));
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw new Error(`Path has no existing root: ${location}`);
    ancestor = parent;
  }
  return path.join(fs.realpathSync.native(ancestor), ...tail);
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function resolveCaptureDirectory(directory, sourceRoots) {
  const target = resolvedLocation(directory);
  if (sourceRoots.some((root) => isInside(resolvedLocation(root), target))) {
    throw new Error("Capture output must be outside the source checkouts.");
  }
  return target;
}

const normalize = (value) => String(value).replace(/\\+/g, "/").toLowerCase();
function assertPublicText(text, privateRoots) {
  const normalized = normalize(text);
  for (const root of privateRoots) {
    if (root && normalized.includes(normalize(root).replace(/\/$/, ""))) {
      throw new Error(
        "Demo exposes a local workspace, user profile or tool installation path. Fix the scene before capturing.",
      );
    }
  }
}

module.exports = { resolveCaptureDirectory, assertPublicText };
