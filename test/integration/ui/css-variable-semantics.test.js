const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("shared CSS variable semantics", () => {
  let fixture;
  let stylesheet;

  beforeEach(() => {
    fixture = document.createElement("div");
    attachToDOM(fixture);
    stylesheet = lumine.styles.addStyleSheet(
      `:root {
        --text-color: rgb(10, 20, 30);
        --text-color-highlight: rgb(20, 30, 40);
        --text-color-selected: rgb(30, 40, 50);
        --background-color-selected: rgb(200, 210, 220);
        --background-color-highlight: rgb(230, 235, 240);
        --choice-control-background-color: rgb(250, 250, 250);
        --choice-control-selected-background-color: rgb(25, 65, 120);
        --choice-control-mark-color: rgb(255, 255, 255);
        --badge-background-color: rgb(210, 220, 230);
        --text-color-error: rgb(40, 50, 60);
        --background-color-error: rgb(220, 230, 240);
        --text-color-on-info: rgb(50, 60, 70);
        --text-color-on-success: rgb(60, 70, 80);
        --text-color-on-warning: rgb(70, 80, 90);
        --text-color-on-error: rgb(80, 90, 100);
        --ui-row-height: 37px;
        --ui-control-height: 19px;
      }`,
      { priority: 2 },
    );
  });

  afterEach(() => {
    fixture.remove();
    stylesheet.dispose();
  });

  it("uses the badge surface token and paired diagnostic foregrounds", () => {
    fixture.innerHTML = '<span class="badge">Count</span>';
    const badge = getComputedStyle(fixture.firstElementChild);
    assert.equal(badge.backgroundColor, "rgb(210, 220, 230)");
    assert.equal(badge.color, "rgb(20, 30, 40)");
    for (const [kind, foreground] of [
      ["info", "rgb(50, 60, 70)"],
      ["success", "rgb(60, 70, 80)"],
      ["warning", "rgb(70, 80, 90)"],
      ["error", "rgb(80, 90, 100)"],
    ]) {
      for (const className of [`badge badge-${kind}`, `highlight-${kind}`]) {
        const item = document.createElement("span");
        item.className = className;
        item.textContent = kind;
        fixture.appendChild(item);
        assert.equal(getComputedStyle(item).color, foreground, className);
      }
    }
  });

  it("keeps selection foregrounds paired and marks dropdown values independently of navigation", () => {
    fixture.innerHTML =
      '<ul class="nav nav-pills"><li class="active"><a href="#">Navigation</a></li></ul>' +
      '<ul class="list-tree"><li class="selected">Tree</li></ul>' +
      '<div class="select-list"><ol class="list-group"><li class="selected two-lines"><span class="primary-line">Primary</span><span class="secondary-line">Secondary</span></li></ol></div>' +
      '<div class="context-view-surface select-box-list" role="listbox"><div class="select-box-option" role="option" aria-selected="true"><span class="choice-control choice-control-radio select-box-option-indicator" aria-hidden="true" data-checked="true"></span><span class="select-box-option-label">Current value</span></div><div class="select-box-option active" role="option" aria-selected="false"><span class="choice-control choice-control-radio select-box-option-indicator" aria-hidden="true" data-checked="false"></span><span class="select-box-option-label">Navigated option</span></div></div>';
    for (const item of fixture.querySelectorAll(
      ".nav-pills a, .list-tree .selected, .select-list .primary-line",
    )) {
      assert.equal(getComputedStyle(item).color, "rgb(30, 40, 50)");
    }
    // Only the modeled active row supplies navigation feedback in this fixture.
    fixture.querySelector(".select-box-list").style.pointerEvents = "none";
    const current = fixture.querySelector('.select-box-option[aria-selected="true"]');
    const navigated = fixture.querySelector(".select-box-option.active");
    const currentIndicator = current.querySelector(".choice-control");
    const navigatedIndicator = navigated.querySelector(".choice-control");
    assert.equal(getComputedStyle(current).color, "rgb(10, 20, 30)");
    assert.equal(getComputedStyle(navigated).color, "rgb(10, 20, 30)");
    assert.equal(getComputedStyle(current).backgroundColor, "rgba(0, 0, 0, 0)");
    assert.equal(getComputedStyle(navigated).backgroundColor, "rgb(230, 235, 240)");
    assert.equal(getComputedStyle(currentIndicator).backgroundColor, "rgb(25, 65, 120)");
    assert.equal(
      getComputedStyle(currentIndicator, "::before").backgroundColor,
      "rgb(255, 255, 255)",
    );
    assert.equal(getComputedStyle(currentIndicator, "::before").opacity, "1");
    assert.equal(getComputedStyle(navigatedIndicator).backgroundColor, "rgb(250, 250, 250)");
    assert.equal(getComputedStyle(navigatedIndicator, "::before").opacity, "0");
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d");
    context.fillStyle = getComputedStyle(fixture.querySelector(".secondary-line")).color;
    context.fillRect(0, 0, 1, 1);
    const channels = Array.from(context.getImageData(0, 0, 1, 1).data);
    for (const [index, expected] of [30, 40, 50, 128].entries()) {
      assert.ok(Math.round(Math.abs(channels[index] - expected) * 10) <= 5);
    }
    const link = fixture.querySelector("a");
    link.focus();
    assert.equal(getComputedStyle(link).color, "rgb(30, 40, 50)");
    assert.equal(getComputedStyle(link).backgroundColor, "rgb(200, 210, 220)");
  });

  it("uses row geometry independently of button control height", () => {
    fixture.innerHTML =
      '<ul class="list-tree"><li class="selected">Tree</li></ul>' +
      '<ul class="list-group"><li>List</li></ul><button class="btn">Control</button>';
    for (const row of fixture.querySelectorAll("li")) {
      assert.equal(getComputedStyle(row).lineHeight, "37px");
    }
    assert.equal(getComputedStyle(fixture.querySelector(".selected"), "::before").height, "37px");
    assert.equal(getComputedStyle(fixture.querySelector("button")).lineHeight, "19px");
  });

  it("uses the diagnostic foreground for invalid input strokes", () => {
    fixture.innerHTML =
      '<input class="input-text" required><input class="input-search" type="search" required>' +
      '<input class="input-number" type="number" required><textarea class="input-textarea" required></textarea>';
    for (const input of fixture.children) {
      assert.equal(input.matches(":invalid"), true);
      assert.equal(getComputedStyle(input).borderTopColor, "rgb(40, 50, 60)");
    }
  });

  it("keeps the detached editor font fallback local and accepts workspace typography", () => {
    const editor = document.createElement("lumine-text-editor");
    fixture.appendChild(editor);
    assert.equal(
      getComputedStyle(document.documentElement).getPropertyValue("--editor-font-family").trim(),
      "",
    );
    assert.ok(getComputedStyle(editor).fontFamily.includes("Consolas"));
    const workspace = lumine.views.getView(lumine.workspace);
    attachToDOM(workspace);
    const original = workspace.style.getPropertyValue("--editor-font-family");
    try {
      workspace.style.setProperty("--editor-font-family", "serif");
      workspace.appendChild(editor);
      assert.equal(getComputedStyle(editor).fontFamily, "serif");
    } finally {
      editor.remove();
      if (original) workspace.style.setProperty("--editor-font-family", original);
      else workspace.style.removeProperty("--editor-font-family");
    }
  });
});
