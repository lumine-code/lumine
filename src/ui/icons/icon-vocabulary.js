const { Icon } = require("./icon-descriptor");
const { outlineFor } = require("./icon-catalog");

// The two core icon vocabularies: semantic names and kinds.
//
// A *name* is what a pane item returns from `getIconName()` and what
// `lumine.notifications.add*({icon})` takes. All built-in sets share one namespace.
//
// A *kind* is an LSP SymbolKind or something like one. Its table is the one
// that used to be duplicated between the symbol and symbol-tree-sitter packages;
// a kind with no entry falls back to a single-letter badge so an unrecognized
// symbol still reads as something.

function resolveName(name, overrides) {
  const override = overrides.get(name);
  if (override !== undefined) return override === null ? Icon.none() : Icon.classes(override);
  const outline = outlineFor(name);
  if (outline) {
    // Keep the presentation on the path. The provider SVG wrapper supplies
    // currentColor as a default fill for other providers' artwork.
    const { attributes, d } = outline;
    return Icon.svg(
      `<path d="${d}" fill="${attributes.fill}" stroke="${attributes.stroke}" stroke-width="${attributes["stroke-width"]}" stroke-linecap="${attributes["stroke-linecap"]}" stroke-linejoin="${attributes["stroke-linejoin"]}"/>`,
      { viewBox: attributes.viewBox },
    );
  }
  // Preserve CSS-defined icons supplied outside the built-in sets.
  return Icon.classes([`icon-${name}`]);
}

// A `null` value means "this kind deliberately has no icon" — distinct from a
// kind that is simply absent, which gets the letter badge.
const DEFAULT_KINDS = new Map([
  // LSP SymbolKind, per the exhaustive list in the specification.
  ["file", "icon-file"],
  ["module", "icon-database"],
  ["namespace", "icon-tag"],
  ["package", "icon-package"],
  ["class", "icon-puzzle"],
  ["method", "icon-gear"],
  ["property", "icon-primitive-dot"],
  ["field", "icon-primitive-dot"],
  ["constructor", "icon-tools"],
  ["enum", "icon-list-unordered"],
  ["interface", "icon-key"],
  ["function", "icon-gear"],
  ["variable", "icon-code"],
  ["constant", "icon-primitive-square"],
  ["string", "icon-quote"],
  ["number", "icon-plus"],
  ["boolean", "icon-question"],
  ["array", "icon-list-ordered"],
  ["object", "icon-file-code"],
  ["key", "icon-key"],
  ["null", null],
  ["enum-member", "icon-primitive-dot"],
  ["struct", "icon-book"],
  ["event", "icon-calendar"],
  ["operator", "icon-plus"],
  ["type-parameter", null],
  // Kinds that are not LSP symbol kinds but that a list of code entities can
  // still be asked about. Autocomplete keeps its own small table: there the
  // type string doubles as the colour token, so the class has to stay whatever
  // the syntax theme keys on.
  ["snippet", "icon-move-right"],
  ["import", "icon-package"],
  ["require", "icon-package"],
  ["tag", "icon-code"],
  ["attribute", "icon-tag"],
]);

function resolveKind(kind, overrides) {
  const override = overrides.get(kind);
  if (override !== undefined) return override === null ? Icon.none() : Icon.classes(override);

  const known = DEFAULT_KINDS.get(kind);
  if (known === null) return Icon.none();
  if (known !== undefined) return Icon.classes(known);

  return Icon.letter(kind);
}

function createNameProvider(overrides) {
  return {
    id: "core-name",
    handles: ["name"],
    usesContext: false,
    iconFor(target) {
      if (typeof target.name !== "string" || target.name.length === 0) return null;
      return resolveName(target.name, overrides);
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
