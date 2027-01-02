const { Icon } = require("./icon-descriptor");
const { lookup, pathMarkup, fontClass } = require("./icon-catalog");

// The two core icon vocabularies: semantic names and kinds.
//
// A *name* is what a pane item returns from `getIconName()` and what
// `lumine.notifications.add*({icon})` takes. Unqualified names prefer existing glyphs.
//
// A *kind* is an LSP SymbolKind or something like one. Its table is the one
// that used to be duplicated between the symbol and symbol-tree-sitter packages;
// a kind with no entry falls back to a single-letter badge so an unrecognized
// symbol still reads as something.

function resolveName(name, overrides, set) {
  const override = set === undefined ? overrides.get(name) : undefined;
  if (override !== undefined) return override === null ? Icon.none() : Icon.classes(override);
  const data = lookup(name, set);
  if (!data && set !== undefined) return Icon.none();
  if (data?.tag === "svg") {
    // Keep the presentation on the path. The provider SVG wrapper supplies
    // currentColor as a default fill for other providers' artwork.
    return Icon.svg(pathMarkup(data), { viewBox: data.attributes.viewBox });
  }
  // Preserve CSS-defined icons supplied outside the built-in sets.
  return Icon.classes([fontClass(name)]);
}

// A `null` value means "this kind deliberately has no icon" — distinct from a
// kind that is simply absent, which gets the letter badge.
const DEFAULT_KINDS = new Map([
  // LSP SymbolKind, per the exhaustive list in the specification.
  ["file", "file"],
  ["module", "database"],
  ["namespace", "tag"],
  ["package", "package"],
  ["class", "puzzle"],
  ["method", "gear"],
  ["property", "primitive-dot"],
  ["field", "primitive-dot"],
  ["constructor", "tools"],
  ["enum", "list-unordered"],
  ["interface", "key"],
  ["function", "gear"],
  ["variable", "code"],
  ["constant", "primitive-square"],
  ["string", "quote"],
  ["number", "plus"],
  ["boolean", "question"],
  ["array", "list-ordered"],
  ["object", "file-code"],
  ["key", "key"],
  ["null", null],
  ["enum-member", "primitive-dot"],
  ["struct", "book"],
  ["event", "calendar"],
  ["operator", "plus"],
  ["type-parameter", null],
  // Kinds that are not LSP symbol kinds but that a list of code entities can
  // still be asked about. Autocomplete keeps its own small table: there the
  // type string doubles as the colour token, so the class has to stay whatever
  // the syntax theme keys on.
  ["snippet", "move-right"],
  ["import", "package"],
  ["require", "package"],
  ["tag", "code"],
  ["attribute", "tag"],
]);

function resolveKind(kind, overrides) {
  const override = overrides.get(kind);
  if (override !== undefined) return override === null ? Icon.none() : Icon.classes(override);

  const known = DEFAULT_KINDS.get(kind);
  if (known === null) return Icon.none();
  if (known !== undefined) return Icon.classes(fontClass(known));

  return Icon.letter(kind);
}

function createNameProvider(overrides) {
  return {
    id: "core-name",
    handles: ["name"],
    usesContext: false,
    iconFor(target) {
      if (typeof target.name !== "string" || target.name.length === 0) return null;
      return resolveName(target.name, overrides, target.set);
    },
  };
}

function createKindProvider(overrides) {
  return {
    id: "core-kind",
    handles: ["kind"],
    usesContext: false,
    iconFor(target) {
      if (typeof target.kind !== "string" || target.kind.length === 0) return null;
      return resolveKind(target.kind, overrides);
    },
  };
}

module.exports = { DEFAULT_KINDS, createNameProvider, createKindProvider };
