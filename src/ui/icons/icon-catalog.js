// The built-in names share a namespace. A file icon or symbol-kind lookup
// needs neither catalog, and a font-only window need not parse any SVG paths.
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
      return [...fontNames(), ...svgIcons().keys()].sort();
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

function has(name) {
  return fontNames().has(name) || svgIcons().has(name);
}

function outlineFor(name) {
  return fontNames().has(name) ? undefined : svgIcons().get(name);
}

function getData(name) {
  if (!fontNames().has(name)) {
    const data = svgIcons().get(name);
    if (data) return data;
    if (typeof name !== "string") throw new TypeError("Expected a built-in icon name.");
    throw new TypeError(`Unknown built-in icon name "${name}".`);
  }
  let data = glyphs.get(name);
  if (!data) {
    const attributes = Object.freeze({ class: `icon icon-${name}`, "aria-hidden": "true" });
    data = Object.freeze({ tag: "span", attributes, d: null });
    glyphs.set(name, data);
  }
  return data;
}

module.exports = { getNames, has, getData, outlineFor };
