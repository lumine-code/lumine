const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("base custom control focus", () => {
  it("provides a keyboard ring for non-text controls without a UI theme", () => {
    const host = document.createElement("div");
    host.style.cssText = "--use-custom-controls: true; --accent-indicator-color: rgb(20,80,180);";
    const text = document.createElement("input");
    host.appendChild(text);
    globalThis.attachToDOM(host);
    try {
      text.focus();
      for (const type of ["radio", "toggle", "range", "select", "color"]) {
        const control = document.createElement(type === "select" ? "select" : "input");
        if (type !== "select") control.type = type === "toggle" ? "checkbox" : type;
        control.className = `input-${type}`;
        host.appendChild(control);
        control.focus();
        assert.equal(control.matches(":focus-visible"), true, type);
        assert.equal(getComputedStyle(control).boxShadow, "rgb(20, 80, 180) 0px 0px 0px 2px", type);
      }
    } finally {
      host.remove();
    }
  });

  it("keeps a keyboard focus indicator without requiring a UI theme", () => {
    const host = document.createElement("div");
    host.style.cssText = "--use-custom-controls: true; --accent-indicator-color: rgb(20,80,180);";
    const text = document.createElement("input");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "input-checkbox";
    host.append(text, checkbox);
    globalThis.attachToDOM(host);
    try {
      // Programmatic focus preserves the previous control's visible focus state.
      text.focus();
      checkbox.focus();
      assert.equal(checkbox.matches(":focus-visible"), true);
      const style = getComputedStyle(checkbox);
      assert.equal(style.outlineStyle, "none");
      assert.equal(style.boxShadow, "rgb(20, 80, 180) 0px 0px 0px 2px");
    } finally {
      host.remove();
    }
  });
});
