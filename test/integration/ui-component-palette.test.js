const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("shared HTML component palettes", () => {
  it("uses theme roles for fields, help, navigation, alerts and table rows", () => {
    const host = document.createElement("div");
    host.style.cssText =
      "--text-color: rgb(200,210,220); --text-color-highlight: rgb(230,240,250); --text-color-subtle: rgb(130,140,150); --base-background-color: rgb(20,30,40); --app-background-color: rgb(20,30,40); --input-background-color: rgb(30,40,50); --input-border-color: rgb(60,70,80); --base-border-color: rgb(70,80,90); --accent-indicator-color: rgb(80,120,200); --text-color-warning: hsl(40,60%,50%);";
    host.innerHTML =
      '<fieldset><legend>Legend</legend><input class="form-control"><p class="help-block">Help</p></fieldset><ul class="nav nav-tabs"><li class="active"><a href="#">Tab</a></li></ul><div class="alert alert-warning">Warning <a class="alert-link" href="#">Details</a></div><table class="table table-striped"><tbody><tr><td>Value</td></tr></tbody></table>';
    globalThis.attachToDOM(host);
    try {
      const input = host.querySelector("input");
      assert.equal(getComputedStyle(input).color, "rgb(200, 210, 220)");
      assert.equal(getComputedStyle(input).backgroundColor, "rgb(30, 40, 50)");
      assert.equal(getComputedStyle(input).borderTopColor, "rgb(60, 70, 80)");
      assert.equal(getComputedStyle(host.querySelector("legend")).color, "rgb(230, 240, 250)");
      assert.equal(getComputedStyle(host.querySelector(".help-block")).color, "rgb(130, 140, 150)");
      assert.equal(getComputedStyle(host.querySelector(".nav-tabs a")).color, "rgb(230, 240, 250)");
      const reference = document.createElement("span");
      reference.style.color = "hsl(from hsl(40,60%,50%) h s 10%)";
      host.appendChild(reference);
      const severityText = getComputedStyle(reference).color;
      assert.equal(getComputedStyle(host.querySelector(".alert")).color, severityText);
      assert.equal(getComputedStyle(host.querySelector(".alert-link")).color, severityText);
      const row = host.querySelector("tr");
      const background = getComputedStyle(row).backgroundColor;
      host.style.setProperty("--base-background-color", "rgb(50,60,70)");
      assert.notEqual(getComputedStyle(row).backgroundColor, background);
      input.focus();
      for (const animation of input.getAnimations()) animation.finish();
      assert.equal(getComputedStyle(input).borderTopColor, "rgb(80, 120, 200)");
    } finally {
      host.remove();
    }
  });
});
