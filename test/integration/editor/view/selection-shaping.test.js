"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  queueShapingForRootClassChange,
} = require("../../../../src/editor/view/rendering/update-cycle");

// Keep this document independent of the test runner's theme and package rules.
function fixture(t) {
  const frame = document.createElement("iframe");
  globalThis.attachToDOM(frame);
  t.after(() => frame.remove());
  const doc = frame.contentDocument;
  const style = doc.head.appendChild(doc.createElement("style"));
  const element = doc.body.appendChild(doc.createElement("lumine-text-editor"));
  element.className = "editor is-focused";
  const view = {
    element,
    shapingClassName: element.className,
    renderedScreenLines: [{ tags: new Array(40000) }],
    shapingUpdates: new Set(),
    queueMountedShapingUpdates: t.mock.fn(),
  };
  const toggle = (name = "has-selection") => {
    element.classList.toggle(name);
    queueShapingForRootClassChange(view);
    return view.queueMountedShapingUpdates.mock.callCount();
  };
  return { view, doc, style, toggle };
}

test("a dense viewport skips whole-editor shaping for an unused selection class", (t) => {
  const { view, style, toggle } = fixture(t);
  style.textContent = 'span[class], [class*="icon-"] { color: red }';
  assert.equal(toggle(), 0);
  assert.equal(toggle(), 0);
  view.element.classList.add("user-style");
  assert.equal(toggle(), 1);
  view.renderedScreenLines = [];
  assert.equal(toggle(), 2);
});

test("a package state can skip shaping only while no live selector uses it", (t) => {
  const { style, toggle } = fixture(t);
  style.textContent = ".hover-active-parameter { color: red }";
  assert.equal(toggle("hover-active"), 0);
  assert.equal(toggle("hover-active"), 0);
  style.sheet.cssRules[0].selectorText = ".hover-active span";
  assert.equal(toggle("hover-active"), 1);
  style.textContent = '[CLASS$="ACTIVE" i] span { color: green }';
  assert.equal(toggle("hover-active"), 2);
  style.textContent = "lumine-text-editor { &.autocomplete-active span { color: blue } }";
  assert.equal(toggle("autocomplete-active"), 3);
  style.textContent = "";
  assert.equal(toggle("autocomplete-active"), 3);
  assert.equal(toggle("is-focused"), 4);
  assert.equal(toggle("mini"), 5);
  assert.equal(toggle("custom.state"), 6);
});

test("unrelated scopes allow reuse while both scope bounds and nested rules stay live", (t) => {
  const { doc, toggle } = fixture(t);
  const sheet = new doc.defaultView.CSSStyleSheet();
  doc.adoptedStyleSheets = [sheet];
  sheet.replaceSync("@scope (.pdf-view) { .page { color: green } }");
  assert.equal(toggle(), 0);
  sheet.replaceSync("@scope (.pdf-view) to (.has-selection) { .page { color: green } }");
  assert.equal(toggle(), 1);
  sheet.replaceSync("@scope { @media all { .has-selection span { color: red } } }");
  assert.equal(toggle(), 2);
  sheet.replaceSync("@scope (.editor) to ([class$=selection]) { span { color: blue } }");
  assert.equal(toggle(), 3);
});

test("selection-dependent styles are checked again after CSSOM changes", (t) => {
  const { doc, style, toggle } = fixture(t);
  assert.equal(toggle(), 0);
  style.sheet.insertRule("@media all { .has-selection .line span { color: red } }");
  assert.equal(toggle(), 1);
  style.sheet.deleteRule(0);
  style.sheet.insertRule('[class="editor is-focused"] .line { color: red }');
  assert.equal(toggle(), 2);
  style.sheet.deleteRule(0);
  style.sheet.insertRule('[class$="selection"] { --color: red }');
  assert.equal(toggle(), 3);
  style.sheet.deleteRule(0);
  assert.equal(toggle(), 3);
  const sheet = new doc.defaultView.CSSStyleSheet();
  sheet.replaceSync("lumine-text-editor { &.has-selection span { -webkit-text-fill-color: red } }");
  doc.adoptedStyleSheets = [sheet];
  assert.equal(toggle(), 4);
});

test("a slotted editor keeps color checks for selectors inside a shadow root", (t) => {
  const { doc, view, toggle } = fixture(t);
  const host = doc.body.appendChild(doc.createElement("div"));
  host.append(view.element);
  const shadow = host.attachShadow({ mode: "open" });
  const style = shadow.appendChild(doc.createElement("style"));
  style.textContent = "::slotted(.has-selection) { color: rgb(200, 1, 2) }";
  shadow.appendChild(doc.createElement("slot"));
  const checks = toggle();
  assert.equal(doc.defaultView.getComputedStyle(view.element).color, "rgb(200, 1, 2)");
  assert.equal(checks, 1);
});

test("a selection-dependent scope or inaccessible sheet keeps the full shaping check", (t) => {
  const { doc, style, toggle } = fixture(t);
  style.textContent = "@scope (.has-selection) { .line { color: red } }";
  assert.equal(toggle(), 1);
  Object.defineProperty(style.sheet, "cssRules", {
    get() {
      throw new doc.defaultView.DOMException("Denied", "SecurityError");
    },
  });
  assert.equal(toggle(), 2);
});
