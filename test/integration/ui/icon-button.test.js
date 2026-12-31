const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Core icon buttons", () => {
  let button, glyph;

  beforeEach(() => {
    button = document.createElement("button");
    button.type = "button";
    button.className = "icon-button";
    button.setAttribute("aria-label", "Show details");
    glyph = document.createElement("span");
    glyph.className = "icon-button-glyph icon icon-info";
    glyph.setAttribute("aria-hidden", "true");
    button.appendChild(glyph);
    attachToDOM(button);
  });

  it("gives a plain icon control a centered glyph and honors native hidden and disabled states", (t) => {
    assert.equal(getComputedStyle(button).display, "inline-grid");
    assert.equal(getComputedStyle(glyph, "::before").marginRight, "0px");

    const click = t.mock.fn();
    button.addEventListener("click", click);
    button.disabled = true;
    button.click();
    assert.equal(click.mock.callCount(), 0);
    assert.equal(getComputedStyle(button).cursor, "not-allowed");

    button.hidden = true;
    assert.equal(getComputedStyle(button).display, "none");
  });

  it("underlines the glyph in its own color only for a collapsed disclosure", () => {
    glyph.style.color = "rgb(11, 22, 33)";
    button.setAttribute("aria-expanded", "false");
    assert.equal(getComputedStyle(glyph, "::after").content, "none");

    button.classList.add("icon-button-disclosure");
    assert.equal(getComputedStyle(glyph, "::after").content, '""');
    assert.equal(getComputedStyle(glyph, "::after").backgroundColor, "rgb(11, 22, 33)");

    button.setAttribute("aria-expanded", "true");
    assert.equal(getComputedStyle(glyph, "::after").content, "none");
  });

  it("scales only the dismiss glyph when a theme changes its visibility", (t) => {
    const style = document.createElement("style");
    style.textContent = `
      #dismiss-probe::before { --_close-icon-visible: 0; transition: none; }
      #dismiss-probe.shown::before { --_close-icon-visible: 1; }
    `;
    document.head.append(style);
    t.after(() => style.remove());
    button.id = "dismiss-probe";
    button.className = "close-icon icon icon-x";
    button.replaceChildren();
    const bounds = button.getBoundingClientRect().toJSON();
    const scale = () => new DOMMatrix(getComputedStyle(button, "::before").transform).a;
    assert.equal(scale(), 0);
    button.classList.add("shown");
    assert.equal(scale(), 1);
    assert.deepEqual(button.getBoundingClientRect().toJSON(), bounds);
    button.classList.remove("close-icon", "shown");
    assert.equal(getComputedStyle(button, "::before").transform, "none");
  });

  it("scales the concealed action without changing a toolbar button that shows only a glyph", () => {
    const toolbarButton = document.createElement("button");
    toolbarButton.className = "btn icon icon-info";
    toolbarButton.setAttribute("aria-label", "Details");
    attachToDOM(toolbarButton);

    toolbarButton.focus();
    assert.equal(toolbarButton.matches(":focus-visible"), true);
    assert.notEqual(getComputedStyle(toolbarButton).outlineStyle, "none");
    assert.equal(getComputedStyle(toolbarButton, "::before").scale, "none");

    glyph.style.transition = "none";
    button.focus();
    assert.equal(button.matches(":focus-visible"), true);
    assert.equal(getComputedStyle(glyph).scale, "1.08");
  });

  it("uses the icon itself for focus feedback on images and disclosures", () => {
    const forcedColors = window.matchMedia("(forced-colors: active)").matches;
    const image = document.createElement("img");
    image.alt = "";
    button.focus();
    assert.equal(button.matches(":focus-visible"), true);
    for (const icon of [image, glyph]) {
      button.classList.toggle("icon-button-disclosure", icon === glyph);
      button.replaceChildren(icon);
      icon.style.transition = "none";
      assert.equal(getComputedStyle(icon).scale, "1.08");
      assert.equal(getComputedStyle(button).outlineStyle, forcedColors ? "solid" : "none");
    }
  });

  it("animates enlargement for both glyphs and images when reduced motion is off", () => {
    const image = document.createElement("img");
    image.alt = "";
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    for (const icon of [glyph, image]) {
      button.replaceChildren(icon);
      const style = getComputedStyle(icon);
      assert.equal(style.transitionDuration, reducedMotion ? "0s" : "0.15s");
      if (!reducedMotion) {
        assert.equal(style.transitionProperty, "scale");
        assert.equal(style.transitionTimingFunction, "ease");
      }
    }
  });
});
