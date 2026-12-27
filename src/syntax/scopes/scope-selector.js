module.exports = { selectorMatchesAnyScope, matcherForSelector };

/**
 * Parse a selector into parts.
 *          If already parsed, returns the selector unmodified.
 *
 * @param selector - a {String|Array<String>} specifying what to match
 * @returns {Array<String>} The selector parts.
 * @private
 */
function parse(selector) {
  return typeof selector === "string" ? selector.replace(/^\./, "").split(".") : selector;
}

const always = (_scope) => true;

/**
 * @private
 *
 * Build a reusable test for a scope selector.
 *
 * Parsing the selector once and testing many scopes with the result is what
 * makes this worth having over `selectorMatchesAnyScope` in a loop.
 *
 * @param selector - A `String` selector such as `"source.js"`, or an `Array` of the parts it is made of. An empty selector matches everything.
 * @returns {Function} taking a scope `String` and returning a `Boolean`, true when the scope matches the selector.
 */
function matcherForSelector(selector) {
  const parts = parse(selector);
  if (typeof parts === "function") return parts;
  if (!selector) return always;
  return (scope) => {
    const classes = parse(scope);
    for (const part of parts) {
      if (!classes?.includes(part)) return false;
    }
    return true;
  };
}

/**
 * @private
 *
 * Whether any of the given scopes matches a selector.
 *
 * @param selector - A `String` selector. An empty selector matches everything.
 * @param scopes - An `Array` of scope `Strings` to test.
 * @returns {Boolean}
 */
function selectorMatchesAnyScope(selector, scopes) {
  return !selector || scopes.some(matcherForSelector(selector));
}
