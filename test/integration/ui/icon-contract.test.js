const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
// The icon geometry contract (static/lumine-ui/styles/icons.css): every icon is
// a fixed square of --ui-icon-size whose line-height equals its height,
// pinned with vertical-align: text-bottom. Core owns the box, icon sets own
// ink, themes own row metrics only. These specs pin the box in the base sheet
// and prove a bundled theme no longer contests it per surface.

function probe(classNames, { context } = {}) {
  const element = document.createElement("span");
  element.className = classNames;
  let root = element;
  if (context) {
    root = document.createElement("div");
    let parent = root;
    for (const contextClasses of context) {
      const child = document.createElement(contextClasses.tag || "div");
      child.className = contextClasses.classes;
      parent.appendChild(child);
      parent = child;
    }
    parent.appendChild(element);
  }
  attachToDOM(root);
  return element;
}

function beforeStyle(element) {
  return getComputedStyle(element, "::before");
}

function expectContractBox(style, size = "16px") {
  assert.equal(style.display, "inline-block");
  assert.equal(style.width, size);
  assert.equal(style.height, size);
  assert.equal(style.lineHeight, size);
  assert.equal(style.fontSize, size);
  assert.equal(style.textAlign, "center");
  assert.equal(style.verticalAlign, "text-bottom");
}

describe("icon geometry contract", () => {
  it("keeps icon fonts out of Chromium's slow-network fallback intervention", () => {
    const fontFaces = [...document.styleSheets]
      .flatMap((styleSheet) => [...styleSheet.cssRules])
      .filter(
        (rule) =>
          rule.type === CSSRule.FONT_FACE_RULE &&
          rule.style.getPropertyValue("font-family").includes("Octicons Regular"),
      );

    assert.equal(fontFaces.length, 3);
    for (const fontFace of fontFaces) {
      assert.equal(fontFace.style.getPropertyValue("font-display"), "block");
    }
  });

  it("declares the contract version token on the root element", () => {
    const token = getComputedStyle(document.documentElement)
      .getPropertyValue("--icon-contract")
      .trim();
    assert.equal(token, "box");
  });

  it("gives a bare icon the full contract box", () => {
    const style = beforeStyle(probe("icon icon-file-text"));
    expectContractBox(style);
    assert.equal(style.marginRight, "5px");
    // The old baseline-era nudge is gone.
    assert.equal(style.top, "auto");
  });

  it("wins the source-order tie against the octicon glyph rules", () => {
    // octicons.css keeps self-contained geometry for icon-* classes used
    // without .icon; the contract, later in the base sheet at the same
    // specificity, must take every shared property when .icon is present.
    const style = beforeStyle(probe("icon icon-file-directory"));
    expectContractBox(style);
    assert.ok(style.fontFamily.includes("Octicons Regular"));
  });

  it("preserves standalone glyph sizing and resolves overlapping names in sheet order", () => {
    const symbol = beforeStyle(probe("icon-type-array"));
    const zap = beforeStyle(probe("icon-zap"));
    for (const style of [symbol, zap]) {
      assert.ok(style.fontFamily.includes("Octicons Regular"));
      assert.equal(style.display, "inline-block");
      assert.equal(style.fontSize, "16px");
      assert.equal(style.width, "16px");
      assert.equal(style.height, "16px");
      assert.notEqual(style.content, "none");
    }
    assert.notEqual(symbol.content, zap.content);
    assert.equal(beforeStyle(probe("icon-zap icon-type-array")).content, zap.content);
    assert.equal(beforeStyle(probe("icon-zap-extra")).content, "none");
  });

  it("keeps the same box inside a list row", () => {
    const style = beforeStyle(
      probe("name icon icon-file-text", {
        context: [
          { classes: "list-tree has-collapsable-children", tag: "ol" },
          { classes: "list-item", tag: "li" },
        ],
      }),
    );
    expectContractBox(style);
  });

  it("sizes the disclosure arrow as a 12px glyph on the 16px carrier", () => {
    const item = probe("list-item", {
      context: [{ classes: "list-tree has-collapsable-children", tag: "ol" }],
    });
    const li = document.createElement("li");
    li.className = "list-nested-item";
    item.parentElement.insertBefore(li, item);
    li.appendChild(item);
    const style = beforeStyle(item);
    assert.equal(style.fontSize, "12px");
    assert.equal(style.width, "12px");
    assert.equal(style.height, "16px");
    assert.equal(style.lineHeight, "16px");
    assert.equal(style.verticalAlign, "text-bottom");
    assert.equal(style.top, "auto");
  });

  it("centers the image variant with the same alignment", () => {
    const element = probe("icon icon-image");
    element.style.setProperty("--icon-image", "none");
    const style = beforeStyle(element);
    assert.equal(style.verticalAlign, "text-bottom");
    assert.equal(style.width, "16px");
    assert.equal(style.height, "16px");
  });

  describe("with a bundled UI theme active", () => {
    beforeEach(async (t) => {
      t.mock.method(lumine.window, "isSpecMode", () => false);
      lumine.packages.loadPackage("one-theme");
      lumine.themes.systemThemeQuery = { matches: true, addEventListener() {} };
      lumine.config.set("theme.light", ["one-night-ui", "one-night-syntax"]);
      lumine.config.set("theme.dark", ["one-night-ui", "one-night-syntax"]);
      await lumine.themes.activateThemes();
    });

    afterEach(async () => {
      await lumine.themes.deactivateThemes();
    });

    it("keeps the contract box in tree-view rows", () => {
      const style = beforeStyle(
        probe("name icon icon-file-text", {
          context: [
            { classes: "tool-panel tree-view" },
            { classes: "list-tree has-collapsable-children", tag: "ol" },
            { classes: "file entry list-item", tag: "li" },
          ],
        }),
      );
      expectContractBox(style);
    });

    it("keeps the contract box in tab titles", () => {
      const style = beforeStyle(
        probe("title icon icon-file-text", {
          context: [
            { classes: "tab-bar", tag: "ul" },
            { classes: "tab", tag: "li" },
          ],
        }),
      );
      expectContractBox(style);
      // The old per-surface shrink (font-size: 1.125em) must not return.
      assert.equal(style.fontSize, "16px");
    });
  });
});
