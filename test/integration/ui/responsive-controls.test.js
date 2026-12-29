const { it } = require("node:test");
const assert = require("node:assert/strict");

it("fits and centers the base overlay in a narrow or wide host", () => {
  const host = document.createElement("div");
  host.style.position = "relative";
  const overlay = document.createElement("div");
  overlay.className = "overlay";
  host.append(overlay);
  window.attachToDOM(host);
  for (const width of [720, 500, 377, 601]) {
    host.style.width = `${width}px`;
    const bounds = host.getBoundingClientRect();
    const box = overlay.getBoundingClientRect();
    assert.equal(box.width, Math.min(500, width));
    assert.equal(box.left + box.right, bounds.left + bounds.right);
  }
});

it("lays out forms and justified tabs independently in adjacent panes", () => {
  const host = document.createElement("div");
  host.innerHTML = `
    <div class="form-inline"><div class="form-group">Field</div></div>
    <div class="form-horizontal"><div class="form-group-lg"><label class="control-label">Name</label></div></div>
    <ul class="nav nav-tabs nav-justified"><li><a>One</a></li><li><a>Two</a></li></ul>`;
  const other = host.cloneNode(true);
  window.attachToDOM(host);
  window.attachToDOM(other);
  function check(container, wide) {
    const style = (selector) => getComputedStyle(container.querySelector(selector));
    assert.equal(style(".form-group").display, wide ? "inline-block" : "block");
    assert.equal(style(".control-label").paddingTop, wide ? "11px" : "0px");
    assert.equal(style(".nav li").display, wide ? "table-cell" : "block");
    assert.equal(style(".nav a").marginBottom, wide ? "0px" : "5px");
    assert.equal(style(".nav a").borderBottomLeftRadius, wide ? "0px" : "4px");
  }
  for (const wide of [true, false]) {
    host.style.width = wide ? "768px" : "767px";
    other.style.width = wide ? "767px" : "768px";
    check(host, wide);
    check(other, !wide);
  }
});
