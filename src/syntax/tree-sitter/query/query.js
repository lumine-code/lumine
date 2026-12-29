const { Query } = require("web-tree-sitter");
const matchPattern = require("../../scopes/scope-regex-match");
const { textRangeReader } = require("../node-text");
const Parser = require("../parser");
const runtime = require("../runtime");

const MATCH = new Set(["match?", "not-match?", "any-match?", "any-not-match?"]);
const EQUAL = new Set(["eq?", "not-eq?", "any-eq?", "any-not-eq?"]);
const TEXT = new Set([...MATCH, ...EQUAL, "any-of?", "not-any-of?"]);
const ALIASES = new Set([...MATCH, ...EQUAL].map((name) => name.toUpperCase()));

// Read only directive names, leaving Tree-sitter itself to decode captures,
// strings and escapes. Strings and comments can contain arbitrary query text.
function operators(source) {
  const result = [];
  let previous = "";
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (/\s/.test(char)) continue;
    if (char === ";") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (char === '"') {
      while (++i < source.length) {
        if (source[i] === "\\") i++;
        else if (source[i] === '"') break;
      }
    } else if (char === "#" && previous === "(") {
      const start = i + 1;
      while (i + 1 < source.length && !/[\s()]/.test(source[i + 1])) i++;
      const name = source.slice(start, i + 1);
      // Leave capture-to-capture comparisons and unusual syntax with the binding.
      const literal = EQUAL.has(name) && /^\s+@[\w.-]+\s+"/.test(source.slice(i + 1));
      result.push({ name, start, end: i + 1, rewrite: MATCH.has(name) || literal });
    }
    previous = char;
  }
  return result;
}

function textPredicate(operator, operands) {
  if (operands.length !== 2 || operands[0].type !== "capture" || operands[1].type !== "string")
    return null;
  const capture = operands[0].name,
    value = operands[1].value;
  const literal = EQUAL.has(operator);
  const regex = literal ? null : new RegExp(value);
  const positive = !operator.includes("not-");
  const all = !operator.startsWith("any-");
  return (captures) => {
    let found = false;
    for (const item of captures) {
      if (item.name !== capture) continue;
      found = true;
      const node = item.node;
      let matched;
      if (literal) {
        // A snapshot reader returns exactly the node's UTF-16 span.
        // Foreign callbacks may return a different string or throw.
        matched =
          (!node.tree?.textCallback?.[textRangeReader] ||
            node.endIndex - node.startIndex === value.length) &&
          node.text === value;
      } else {
        const source = Parser.sourceForTree(node.tree);
        matched =
          source && node.endIndex - node.startIndex > 4096
            ? Boolean(matchPattern(node, regex, () => source))
            : regex.test(node.text);
      }
      const passes = positive ? matched : !matched;
      if (all && !passes) return false;
      if (!all && passes) return true;
    }
    return found || literal ? all : !positive;
  };
}

module.exports = function createQuery(language, source) {
  const ops = operators(source);
  if (!ops.some(({ rewrite }) => rewrite) || ops.some(({ name }) => ALIASES.has(name)))
    return new Query(language, source);
  const parts = [];
  let offset = 0;
  for (const { name, start, end, rewrite } of ops) {
    if (!rewrite) continue;
    parts.push(source.slice(offset, start), name.toUpperCase());
    offset = end;
  }
  parts.push(source.slice(offset));
  // Equal-length ASCII aliases preserve every diagnostic/pattern string index.
  // They expose operands without copying the binding's query parser.
  const query = new Query(language, parts.join(""));
  try {
    const count = query.patternCount();
    for (let index = 0; index < count; index++) {
      const custom = query.predicatesForPattern(index);
      const matches = custom.filter(({ operator }) => ALIASES.has(operator));
      if (!matches.length) continue;
      const predicates = query.textPredicates[index];
      // The binding decodes a UTF-8 prefix for each pattern boundary.
      // Only mixed predicates need source offsets to interleave the two
      // lists. Aliases alone already have their original source order.
      const directives = predicates.length
        ? operators(
            source.slice(query.startIndexForPattern(index), query.endIndexForPattern(index)),
          ).filter(({ name }) => TEXT.has(name))
        : matches.map(({ operator }) => ({ name: operator.toLowerCase(), rewrite: true }));
      if (directives.length !== matches.length + predicates.length)
        throw new Error("Unaligned predicate metadata");
      let native = 0,
        bounded = 0;
      query.textPredicates[index] = Object.freeze(
        directives.map(({ name, rewrite }) => {
          if (!rewrite) return predicates[native++];
          const predicate = textPredicate(name, matches[bounded++].operands);
          if (!predicate) throw new Error("Invalid match operands");
          return predicate;
        }),
      );
      query.predicates[index] = Object.freeze(
        custom.filter(({ operator }) => !ALIASES.has(operator)),
      );
    }
    return query;
  } catch (error) {
    if (
      error instanceof WebAssembly.RuntimeError ||
      runtime.failure ||
      error.failure?.fatal ||
      error.failure?.recycle ||
      error.code === "memory-pressure"
    )
      throw error;
    // Preserve the pinned binding's validation and errors for unsupported
    // metadata shapes rather than guessing how to execute a query.
    query.delete();
    return new Query(language, source);
  }
};
