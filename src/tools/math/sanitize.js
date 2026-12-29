"use strict";

const SVG = "http://www.w3.org/2000/svg";
const XLINK = "http://www.w3.org/1999/xlink";
const elements = new Set("svg g path line rect ellipse polygon text title".split(" "));
const geometry = new Set(
  "width height x y x1 x2 y1 y2 rx ry cx cy font-size stroke-width".split(" "),
);
const metadata = new Set([
  "data-mml-node",
  "data-c",
  "data-mjx-error",
  "data-lineleading",
  "data-mjx-lineno",
  "data-background",
  "data-line",
  "data-frame",
  "data-table",
  "data-labels",
]);
const length = /^-?[\d.]+(?:px|ex|em|%)?$/;
const paint = /^(?:[a-z]+|#[\da-f]{3,8}|rgba?\([\d.,% /]+\))$/i;
const font = /^(?:serif|sans-serif|monospace|cursive|fantasy)$/;

// Keep only the measurements and fonts emitted by the SVG jax. In particular
// a color supplied by TeX must never turn into a CSS paint server or URL.
function cleanStyle(node, value) {
  const styles = [];
  for (const raw of value.split(";")) {
    const declaration = raw.trim();
    if (
      /^(?:vertical-align|margin-left|margin-right|min-width|stroke-width|letter-spacing):\s*-?[\d.]+(?:px|ex|em)?$/.test(
        declaration,
      ) ||
      (declaration.startsWith("font-family:") && font.test(declaration.slice(12).trim()))
    ) {
      styles.push(declaration);
    }
  }
  if (styles.length) node.setAttribute("style", styles.join("; "));
  else node.removeAttribute("style");
}

function allowed(node, name, value) {
  if (metadata.has(name)) return true;
  if (geometry.has(name)) return length.test(value);
  switch (name) {
    case "xmlns":
      return value === SVG;
    case "xmlns:xlink":
      return value === XLINK;
    case "viewBox":
    case "points":
    case "stroke-dasharray":
      return /^[\d., -]+$/.test(value);
    case "stroke-linecap":
      return /^(round|square|butt)$/.test(value);
    case "stroke-linejoin":
      return /^(round|bevel|miter)$/.test(value);
    case "preserveAspectRatio":
      return /^x(Min|Mid|Max)YMid( slice)?$/.test(value);
    case "transform":
      return /^(?:(?:matrix|scale|translate|rotate)\([\d., -]+\) *)+$/.test(value);
    case "d":
      return node.localName === "path" && /^[MmLlHhVvCcSsQqTtAaZzEe\d., +-]*$/.test(value);
    case "fill":
    case "stroke":
      return paint.test(value);
    case "font-family":
      return font.test(value);
    case "font-style":
      return value === "italic";
    case "font-weight":
      return value === "bold";
    case "role":
      return value === "img";
    case "focusable":
      return value === "false";
    default:
      return false;
  }
}

// Reproduce the container styles that would otherwise be absent from
// exported fragments. Nested SVGs used to clip stretched glyphs must stay clipped.
function format(node, root, lineStyle) {
  if (
    node.localName === "svg" &&
    (node.parentNode === root ||
      node.hasAttribute("data-table") ||
      node.hasAttribute("data-labels"))
  ) {
    node.style.overflow = "visible";
    node.style.minHeight = "1px";
    if (!node.style.minWidth) node.style.minWidth = "1px";
  } else if (node.parentElement?.getAttribute("data-mml-node") === "merror") {
    if (node.hasAttribute("data-background")) {
      node.setAttribute("fill", "#fff3bf");
      node.setAttribute("stroke", "none");
    } else if (node.localName === "g") {
      node.setAttribute("fill", "#a61e1e");
      node.setAttribute("stroke", "#a61e1e");
    }
  } else if (node.hasAttribute("data-line") || node.hasAttribute("data-frame")) {
    node.setAttribute("fill", "none");
    if (!node.hasAttribute("stroke-width")) node.setAttribute("stroke-width", "70");
    if (lineStyle === "mjx-dashed") node.setAttribute("stroke-dasharray", "140");
    if (lineStyle === "mjx-dotted") {
      node.setAttribute("stroke-linecap", "round");
      node.setAttribute("stroke-dasharray", "0,140");
    }
  }
}

// Parse only generated fragments, in an inert template. Never widen the
// document sanitizer to permit <use> or custom elements in authored Markdown.
function sanitizeMath(svg, { inlineBreaks = false } = {}) {
  const template = document.createElement("template");
  template.innerHTML = svg;
  const root = template.content;
  const ids = new Set();
  const references = [];

  function clean(parent) {
    let next;
    for (let node = parent.firstChild; node; node = next) {
      next = node.nextSibling;
      const tag = node.localName;
      if (
        node.nodeType === Node.TEXT_NODE &&
        (parent.localName === "text" || parent.localName === "title")
      )
        continue;
      if (node.nodeType !== Node.ELEMENT_NODE || node.hasAttribute("is")) {
        node.remove();
        continue;
      }
      if (
        inlineBreaks &&
        parent === root &&
        tag === "mjx-break" &&
        node.namespaceURI === "http://www.w3.org/1999/xhtml"
      ) {
        for (const { name, value } of Array.from(node.attributes)) {
          if (name === "style") cleanStyle(node, value);
          else if (
            !(name === "size" && /^[0-5]$/.test(value)) &&
            !((name === "newline" || name === "prebreak") && value === "true")
          )
            node.removeAttribute(name);
        }
        node.textContent = " ";
        continue;
      }
      if (node.namespaceURI !== SVG || (parent === root && tag !== "svg")) {
        node.remove();
        continue;
      }
      if (tag === "a") {
        // Equation references can wrap a rendered label. Keep its glyphs.
        clean(node);
        while (node.firstChild) parent.insertBefore(node.firstChild, node);
        node.remove();
        continue;
      }
      if (!elements.has(tag) && !(inlineBreaks && (tag === "defs" || tag === "use"))) {
        node.remove();
        continue;
      }
      const lineStyle = node.getAttribute("class");
      const href =
        tag === "use" ? (node.getAttribute("href") ?? node.getAttributeNS(XLINK, "href")) : null;
      for (let i = node.attributes.length - 1; i >= 0; i--) {
        const attr = node.attributes[i];
        const { name, value } = attr;
        if (name === "style") cleanStyle(node, value);
        else if (
          name === "id" &&
          inlineBreaks &&
          tag === "path" &&
          parent.localName === "defs" &&
          /^MJX-[\w.-]+$/.test(value) &&
          !ids.has(value)
        )
          ids.add(value);
        else if (!allowed(node, name, value)) node.removeAttributeNode(attr);
      }
      if (tag === "use") references.push([node, href]);
      format(node, root, lineStyle);
      if (tag === "use" || tag === "path") {
        if (node.firstChild) node.replaceChildren();
      } else if (node.firstChild) clean(node);
    }
  }
  clean(root);
  // Line breaks can split one formula into sibling SVGs sharing definitions
  // on the first one. Resolve only literal references to this formula's paths.
  for (const [node, href] of references) {
    if (href?.startsWith("#") && ids.has(href.slice(1)))
      node.setAttributeNS(XLINK, "xlink:href", href);
    else node.remove();
  }
  return template.innerHTML;
}

module.exports = { sanitizeMath };
