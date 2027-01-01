// The editor's own utilities, handed to packages as `lumine.tools` so that a
// package needing to render Markdown, match a query against a list of
// candidates, or fold diacritics does not vendor a second implementation of
// something the editor already carries.
// Completion matching shares the buffer's JS scoring kernel; fuzzyMatcher is
// the JavaScript matcher used by path and general-purpose search tools.
//
// Each is documented where it is defined: the Markdown functions and
// `removeDiacritics` under Functions in the API reference, and `fuzzyMatcher`
// in `fuzzy-matcher.js`.
const { highlightText } = require("./highlight-text");
const fuzzyMatcher = require("./fuzzy-matcher");
const { removeDiacritics } = require("./diacritics");
const { createQuery } = require("./completion-matcher");

// A renderer can tear down and recreate its environment without unloading
// these modules. Stateful tools belong to that environment's catalogue.
const mathOwners = new WeakMap();

function createTools() {
  let markdown;
  const tools = {
    get markdown() {
      return (markdown ??= require("./markdown"));
    },
    get math() {
      if (!mathOwners.has(tools)) mathOwners.set(tools, require("./math").createMath());
      return mathOwners.get(tools).api;
    },
    highlightText,
    fuzzyMatcher,
    completionMatcher: { createQuery },
    removeDiacritics,
  };
  return tools;
}

function resetTools(tools) {
  const owner = mathOwners.get(tools);
  mathOwners.delete(tools);
  owner?.dispose();
}

module.exports = { createTools, resetTools };
