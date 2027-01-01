"use strict";

// DOMTokenList accepts individual tokens. Only ASCII whitespace separates
// classes in HTML, so a non-breaking space can belong to a class name.
module.exports = function classTokens(value) {
  return String(value ?? "").match(/[^\t\n\f\r ]+/g) ?? [];
};
