"use strict";

const path = require("node:path");

// Select the script and resource tree together. An installed build may
// enter development mode even if its configured checkout no longer exists.
module.exports = function windowEntry(resourcePath, devResourcePath) {
  if (devResourcePath) {
    try {
      const windowInitializationScript = require.resolve(
        path.join(devResourcePath, "src", "app/renderer/initialize-window"),
      );
      return { resourcePath: devResourcePath, windowInitializationScript };
    } catch {
      // Fall back to the renderer shipped with this copy of the application.
    }
  }
  return {
    resourcePath,
    windowInitializationScript: require.resolve("../renderer/initialize-window"),
  };
};
