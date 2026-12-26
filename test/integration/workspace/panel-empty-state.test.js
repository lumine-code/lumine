const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("shared panel empty states", () => {
  let panel;
  let body;

  beforeEach(() => {
    panel = document.createElement("section");
    panel.style.cssText =
      "display:flex;flex-direction:column;width:260px;height:240px;font-size:12px";
    panel.innerHTML = `
      <header style="flex:none;height:30px"><button type="button">Filter</button></header>
      <div class="panel-empty-state">
        <background-tips><ul class="centered background-message">
          <li>No results</li><li>Try another filter</li>
        </ul></background-tips>
      </div>`;
    body = panel.querySelector(".panel-empty-state");
    globalThis.attachToDOM(panel);
  });

  afterEach(() => {
    return panel.remove();
  });

  it("centers stacked messages in the body without covering the header", () => {
    const header = panel.querySelector("header").getBoundingClientRect();
    const area = body.getBoundingClientRect();
    const message = body.querySelector("background-tips");
    const [first, second] = [...body.querySelectorAll("li")].map((line) =>
      line.getBoundingClientRect(),
    );
    assert.ok(area.top >= header.bottom);
    assert.ok(message.getBoundingClientRect().top >= header.bottom);
    assert.ok(second.top >= first.bottom);
    assert.ok(Math.abs((first.top + second.bottom) / 2 - (area.top + area.bottom) / 2) < 1);
    assert.equal(getComputedStyle(message).pointerEvents, "none");
    assert.equal(getComputedStyle(body.querySelector("ul")).cursor, "default");
    body.hidden = true;
    assert.equal(body.getBoundingClientRect().height, 0);
  });

  it("uses theme typography and wraps long messages in a narrow body", () => {
    panel.style.width = "160px";
    panel.style.setProperty("--text-color-faded", "rgb(90, 100, 110)");
    const text = body.querySelector("ul");
    text.firstElementChild.textContent = "No documentation is available for this document";
    const line = text.firstElementChild;
    assert.equal(getComputedStyle(text).color, "rgb(90, 100, 110)");
    assert.equal(getComputedStyle(text).fontSize, "24px");
    assert.ok(line.getBoundingClientRect().width <= body.clientWidth);
    assert.ok(line.scrollWidth <= line.clientWidth);
  });
});
