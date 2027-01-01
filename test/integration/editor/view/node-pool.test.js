const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const NodePool = require("../../../../src/editor/view/rendering/node-pool");

describe("NodePool styles", () => {
  it("removes stale labels, tooltips and input attributes when a row is recycled", () => {
    const pool = new NodePool();
    const old = pool.getElement("SPAN", "old");
    old.title = "Old symbol";
    old.id = "old-location";
    old.tabIndex = 0;
    old.setAttribute("aria-label", "first line");
    old.dataset.screenRow = 4;
    old.setAttribute("contenteditable", "true");
    pool.release(old);
    const next = pool.getElement("SPAN", "next");
    assert.ok(old === next, "fixture must exercise the reuse path");
    assert.deepEqual(next.getAttributeNames(), ["class"]);
    assert.equal(next.className, "next");
  });

  it("resets arbitrary inline styles and custom properties before reusing a node", () => {
    const pool = new NodePool();
    const node = pool.getElement("DIV", "old", { width: "40px", "--token-color": "red" });
    node.style.setProperty("color", "blue", "important");
    node.style.marginTop = "3px";
    node.dataset.bufferRow = "12";
    node.appendChild(document.createTextNode("old"));
    pool.release(node);
    const reused = pool.getElement("DIV", "new", {
      width: "40px",
      marginTop: "5px",
      "--token-color": "green",
    });
    assert.equal(reused, node);
    assert.equal(reused.className, "new");
    assert.equal(reused.style.width, "40px");
    assert.equal(reused.style.marginTop, "5px");
    assert.equal(reused.style.getPropertyValue("--token-color"), "green");
    assert.equal(reused.style.color, "");
    assert.equal(reused.style.getPropertyPriority("color"), "");
    assert.equal(reused.dataset.bufferRow, undefined);
    assert.equal(reused.childNodes.length, 0);
  });

  it("clears styles for unstyled reuse without changing inherited stylesheet rules", () => {
    const pool = new NodePool();
    const style = lumine.styles.addStyleSheet(".pooled-style-test { color: rgb(1, 2, 3); }");
    const node = pool.getElement("DIV", "pooled-style-test", { color: "red", "--extra": "1" });
    pool.release(node);
    const reused = pool.getElement("DIV", "pooled-style-test", null);
    globalThis.attachToDOM(reused);
    try {
      assert.equal(reused.style.length, 0);
      assert.equal(reused.hasAttribute("style"), false);
      assert.equal(getComputedStyle(reused).color, "rgb(1, 2, 3)");
    } finally {
      reused.remove();
      style.dispose();
    }
  });

  it("returns an unstyled scope even after the last declaration was already removed", () => {
    const pool = new NodePool();
    const span = pool.getElement("SPAN", "decorated", { color: "red" });
    span.style.removeProperty("color");
    assert.ok(span.hasAttribute("style"));
    pool.release(span);
    const scope = pool.getElement("SPAN", "syntax--source", null);
    assert.ok(scope === span, "reuses the released span");
    assert.equal(scope.hasAttribute("style"), false);
  });
});
