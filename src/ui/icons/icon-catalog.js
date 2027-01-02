// File and symbol-kind lookups need neither catalog. A font-only window
// need not parse any SVG paths, even when a name belongs to both sets.
let fonts, outlines;
const glyphs = new Map();

function fontNames() {
  return (fonts ??= require("./font-icons"));
}

function svgIcons() {
  return (outlines ??= require("./svg-icons"));
}

function getNames(set) {
  switch (set) {
    case undefined:
      return [...new Set([...fontNames(), ...svgIcons().keys()])].sort();
    case "svg":
      return [...svgIcons().keys()].sort();
    case "octicons":
    case "symbols":
      return [...fontNames()]
        .filter((name) => name.startsWith("type-") === (set === "symbols"))
        .sort();
    default:
      throw new TypeError("Expected the svg, octicons or symbols icon set.");
  }
}

function validateSet(set) {
  if (set !== undefined && set !== "svg" && set !== "octicons" && set !== "symbols") {
    throw new TypeError("Expected the svg, octicons or symbols icon set.");
  }
}

// Only catalog data reaches SVG markup and generated CSS. User-supplied
// names never contribute attributes, path data or selectors.
function pathMarkup({ attributes, d }) {
  return `<path d="${d}" fill="${attributes.fill}" stroke="${attributes.stroke}" stroke-width="${attributes["stroke-width"]}" stroke-linecap="${attributes["stroke-linecap"]}" stroke-linejoin="${attributes["stroke-linejoin"]}"/>`;
}

function fontClass(name) {
  return `icon-${name}`;
}

function lookup(name, set) {
  if (set === "svg") return svgIcons().get(name);
  validateSet(set);
  if (!fontNames().has(name)) {
    return set === undefined ? svgIcons().get(name) : undefined;
  }
  if (set !== undefined && name.startsWith("type-") !== (set === "symbols")) return undefined;
  let data = glyphs.get(name);
  if (!data) {
    const attributes = Object.freeze({ class: `icon ${fontClass(name)}`, "aria-hidden": "true" });
    data = Object.freeze({ tag: "span", attributes, d: null });
    glyphs.set(name, data);
  }
  return data;
}

function getData(name, set) {
  const data = lookup(name, set);
  if (data) return data;
  if (typeof name !== "string") throw new TypeError("Expected a built-in icon name.");
  throw new TypeError(`Unknown built-in icon name "${name}"${set ? " in " + set : ""}.`);
}

module.exports = { getNames, lookup, getData, validateSet, pathMarkup, fontClass };
