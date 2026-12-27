"use strict";

// Main selects a window and the renderer opens the file. Both receive the
// original URI, including repeated query parameters represented as arrays.
module.exports = function parseCoreFileURI({ pathname, query }) {
  if (pathname !== "/open/file") return null;
  const { filename, line, column } = query;
  if (typeof filename !== "string" || !filename.trim() || filename.includes("\0")) return null;
  return { filename, initialLine: coordinate(line), initialColumn: coordinate(column) };
};

function coordinate(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number - 1 : 0;
}
