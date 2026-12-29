"use strict";

const { isAbsolute } = require("node:path");
const { pathToFileURL } = require("node:url");

function mediaURL(filePath) {
  if (!isAbsolute(filePath) || filePath.includes("\0"))
    throw new TypeError("Expected an absolute local media path");
  return pathToFileURL(filePath).href;
}

module.exports = { mediaURL };
