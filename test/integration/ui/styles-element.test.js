const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { createStylesElement } = require("../../../src/ui/themes/styles-element");

describe("StylesElement", function () {
  let [element, addedStyleElements, removedStyleElements, updatedStyleElements] = [];

  beforeEach(function () {
    element = createStylesElement();
    element.initialize(lumine.styles);
    document.querySelector("#test-content").appendChild(element);
    addedStyleElements = [];
    removedStyleElements = [];
    updatedStyleElements = [];
    element.onDidAddStyleElement((element) => addedStyleElements.push(element));
    element.onDidRemoveStyleElement((element) => removedStyleElements.push(element));
    element.onDidUpdateStyleElement((element) => updatedStyleElements.push(element));
  });

  it("renders a style tag for all currently active stylesheets in the style manager", function () {
    const initialChildCount = element.children.length;

    const disposable1 = lumine.styles.addStyleSheet("a {color: red;}");
    assert.equal(element.children.length, initialChildCount + 1);
    assert.equal(element.children[initialChildCount].textContent, "a {color: red;}");
    assert.deepEqual(addedStyleElements, [element.children[initialChildCount]]);

    lumine.styles.addStyleSheet("a {color: blue;}");
    assert.equal(element.children.length, initialChildCount + 2);
    assert.equal(element.children[initialChildCount + 1].textContent, "a {color: blue;}");
    assert.deepEqual(addedStyleElements, [
      element.children[initialChildCount],
      element.children[initialChildCount + 1],
    ]);

    disposable1.dispose();
    assert.equal(element.children.length, initialChildCount + 1);
    assert.equal(element.children[initialChildCount].textContent, "a {color: blue;}");
    assert.deepEqual(removedStyleElements, [addedStyleElements[0]]);
  });

  it("orders style elements by priority", function () {
    const initialChildCount = element.children.length;

    lumine.styles.addStyleSheet("a {color: red}", { priority: 1 });
    lumine.styles.addStyleSheet("a {color: blue}", { priority: 0 });
    lumine.styles.addStyleSheet("a {color: green}", { priority: 2 });
    lumine.styles.addStyleSheet("a {color: yellow}", { priority: 1 });

    assert.equal(element.children[initialChildCount].textContent, "a {color: blue}");
    assert.equal(element.children[initialChildCount + 1].textContent, "a {color: red}");
    assert.equal(element.children[initialChildCount + 2].textContent, "a {color: yellow}");
    assert.equal(element.children[initialChildCount + 3].textContent, "a {color: green}");
  });

  it("updates existing style nodes when style elements are updated", function () {
    const initialChildCount = element.children.length;

    lumine.styles.addStyleSheet("a {color: red;}", { sourcePath: "/foo/bar" });
    lumine.styles.addStyleSheet("a {color: blue;}", { sourcePath: "/foo/bar" });

    assert.equal(element.children.length, initialChildCount + 1);
    assert.equal(element.children[initialChildCount].textContent, "a {color: blue;}");
    assert.deepEqual(updatedStyleElements, [element.children[initialChildCount]]);
  });

  it("only includes style elements matching the 'context' attribute", function () {
    const initialChildCount = element.children.length;

    lumine.styles.addStyleSheet("a {color: red;}", { context: "test-context" });
    lumine.styles.addStyleSheet("a {color: green;}");

    assert.equal(element.children.length, initialChildCount + 2);
    assert.equal(element.children[initialChildCount].textContent, "a {color: red;}");
    assert.equal(element.children[initialChildCount + 1].textContent, "a {color: green;}");

    element.setAttribute("context", "test-context");

    assert.equal(element.children.length, 1);
    assert.equal(element.children[0].textContent, "a {color: red;}");

    lumine.styles.addStyleSheet("a {color: blue;}", { context: "test-context" });
    lumine.styles.addStyleSheet("a {color: yellow;}");

    assert.equal(element.children.length, 2);
    assert.equal(element.children[0].textContent, "a {color: red;}");
    assert.equal(element.children[1].textContent, "a {color: blue;}");
  });
});
