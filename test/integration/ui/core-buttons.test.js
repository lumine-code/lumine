const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

describe("core button focus styles", () => {
  let fixture;
  let root;

  beforeEach(() => {
    fixture = document.createElement("div");
    attachToDOM(fixture);
    root = fixture.attachShadow({ mode: "open" });
    const stylesheet = document.createElement("style");
    stylesheet.textContent =
      ":host { --accent-indicator-color: rgb(10, 20, 30); --accent-background-color: rgb(40, 100, 180); --accent-foreground-color: rgb(255, 255, 255); --ui-control-height: 24px; --ui-spacing: 8px; --ui-border-radius: 4px; }\n" +
      "status-bar-tile { display: inline-block; height: 18px; padding: 0 5px; border-radius: 0; }\n" +
      fs.readFileSync(
        path.join(__dirname, "../../../spec", "../static/lumine-ui/styles/buttons.css"),
        "utf8",
      );
    root.appendChild(stylesheet);
  });

  afterEach(() => {
    fixture.remove();
  });

  function focusStyle(className) {
    const button = document.createElement("button");
    button.className = className;
    button.textContent = "Action";
    root.appendChild(button);
    const input = document.createElement("input");
    root.appendChild(input);
    input.focus();
    button.focus();
    input.remove();
    assert.equal(root.activeElement, button, className);
    assert.equal(button.matches(":focus-visible"), true, className);
    return getComputedStyle(button);
  }

  it("provides a visible default keyboard ring for focused and active buttons", () => {
    for (const className of ["btn", "btn active", "btn focus", "btn active focus"]) {
      const style = focusStyle(className);
      assert.equal(style.outlineStyle, "auto", className);
      assert.equal(style.outlineWidth, "2px", className);
      assert.equal(style.outlineOffset, "-2px", className);
      assert.equal(style.outlineColor, "rgb(10, 20, 30)", className);
    }
  });

  it("lets a theme replace the default ring with its own focus indicator", () => {
    const theme = document.createElement("style");
    theme.textContent = `
      .btn {
        &:focus-visible {
          outline: none;
          box-shadow: 0 0 0 2px rgb(40, 50, 60);
        }
      }
    `;
    root.appendChild(theme);

    for (const className of ["btn", "btn active", "btn focus", "btn active focus"]) {
      const style = focusStyle(className);
      assert.equal(style.outlineStyle, "none", className);
      assert.equal(style.boxShadow, "rgb(40, 50, 60) 0px 0px 0px 2px", className);
    }
  });

  it("shares primary action paint with accent controls while preserving their shape", () => {
    const button = document.createElement("button");
    button.className = "btn btn-primary";
    button.textContent = "Primary";
    const tile = document.createElement("status-bar-tile");
    tile.className = "accent-control";
    tile.textContent = "115%";
    tile.tabIndex = 0;
    root.append(button, tile);

    const paint = (element) => {
      const style = getComputedStyle(element);
      return {
        color: style.color,
        backgroundColor: style.backgroundColor,
        backgroundImage: style.backgroundImage,
        boxShadow: style.boxShadow,
        outline: style.outline,
        outlineOffset: style.outlineOffset,
      };
    };
    for (const active of [false, true]) {
      button.classList.toggle("active", active);
      tile.classList.toggle("active", active);
      assert.deepEqual(paint(tile), paint(button), `active: ${active}`);
    }

    const input = document.createElement("input");
    root.appendChild(input);
    input.focus();
    button.focus();
    assert.equal(button.matches(":focus-visible"), true);
    const focused = paint(button);
    tile.focus();
    assert.equal(tile.matches(":focus-visible"), true);
    assert.deepEqual(paint(tile), focused);

    const tileStyle = getComputedStyle(tile);
    const buttonStyle = getComputedStyle(button);
    assert.equal(tileStyle.height, "18px");
    assert.equal(tileStyle.paddingLeft, "5px");
    assert.equal(tileStyle.borderRadius, "0px");
    assert.equal(buttonStyle.height, "26px");
    assert.equal(buttonStyle.paddingLeft, "8px");
    assert.equal(buttonStyle.borderRadius, "4px");
  });
});
