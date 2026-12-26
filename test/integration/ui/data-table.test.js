const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("shared interface data tables", () => {
  let host;
  let table;

  beforeEach(() => {
    host = document.createElement("div");
    host.className = "data-table-container";
    host.tabIndex = -1;
    host.innerHTML = `
      <table class="data-table">
        <thead><tr>
          <th scope="col" aria-sort="none"><button type="button" class="data-table-sort native-key-bindings">Name</button></th>
          <th scope="col">Actions</th>
        </tr></thead>
        <tbody><tr class="data-table-row current focused" tabindex="0"><td>Alpha</td><td>Ready</td></tr></tbody>
      </table>`;
    table = host.querySelector("table");
    attachToDOM(host);
  });

  afterEach(() => host.remove());

  it("uses theme geometry, typography and horizontal separators in natural and grid layouts", () => {
    table.style.cssText = `
      --ui-font-family: monospace;
      --ui-font-size: 14px;
      --ui-spacing: 10px;
      --data-grid-header-height: 40px;
      --data-grid-row-height: 36px;
      --data-grid-border-color: rgb(12, 34, 56);
      --data-grid-header-color: rgb(32, 42, 52);
    `;
    const header = table.querySelector("thead");
    const cell = table.querySelector("td");
    const row = cell.parentElement;
    const check = () => {
      assert.equal(getComputedStyle(table).fontFamily, "monospace");
      assert.equal(getComputedStyle(cell).fontSize, "14px");
      assert.equal(Math.round(header.getBoundingClientRect().height), 40);
      assert.equal(Math.round(row.getBoundingClientRect().height), 36);
      assert.equal(getComputedStyle(header).backgroundColor, "rgb(32, 42, 52)");
      assert.equal(getComputedStyle(cell).borderBottomColor, "rgb(12, 34, 56)");
      assert.equal(getComputedStyle(cell).borderBottomWidth, "1px");
      assert.equal(getComputedStyle(cell).borderInlineStartWidth, "0px");
      assert.equal(getComputedStyle(cell).borderInlineEndWidth, "0px");
    };
    check();

    table.style.display = "flex";
    table.style.flexDirection = "column";
    for (const section of [header, table.querySelector("tbody")]) section.style.display = "block";
    for (const tableRow of table.querySelectorAll("tr")) {
      tableRow.style.display = "grid";
      tableRow.style.gridTemplateColumns = "1fr 1fr";
    }
    check();

    table.style.setProperty("--data-grid-row-height", "42px");
    assert.equal(Math.round(row.getBoundingClientRect().height), 42);
  });

  it("derives the direction indicator and selected header surface from aria-sort", () => {
    table.style.setProperty("--text-color-highlight", "rgb(60, 70, 80)");
    const column = table.querySelector("th");
    const button = column.querySelector("button");
    assert.equal(getComputedStyle(button).transitionDuration, "0s");
    assert.equal(getComputedStyle(button, "::after").content, '""');
    column.setAttribute("aria-sort", "ascending");
    assert.equal(getComputedStyle(button, "::after").content, '"↑"');
    assert.equal(getComputedStyle(button).color, "rgb(60, 70, 80)");
    assert.equal(getComputedStyle(button, "::after").color, "rgb(60, 70, 80)");
    assert.equal(getComputedStyle(button).appearance, "none");
    column.setAttribute("aria-sort", "descending");
    assert.equal(getComputedStyle(button, "::after").content, '"↓"');
    column.setAttribute("aria-sort", "none");
    assert.equal(getComputedStyle(button, "::after").content, '""');
    assert.equal(table.querySelectorAll(".data-table-sort").length, 1);
  });

  it("paints row states on the cells and follows the focus-owning container", () => {
    const row = table.querySelector("tbody tr");
    const cell = row.firstElementChild;
    row.style.setProperty("--data-table-row-tint", "rgb(200, 100, 0)");
    assert.equal(getComputedStyle(cell).transitionDuration, "0s");
    const swatch = document.createElement("div");
    swatch.style.backgroundColor = "color-mix(in srgb, rgb(200, 100, 0) 25%, transparent)";
    host.appendChild(swatch);
    assert.equal(getComputedStyle(cell).backgroundColor, getComputedStyle(swatch).backgroundColor);
    table.style.setProperty("--data-grid-accent-color", "rgb(23, 45, 67)");
    host.focus();
    assert.equal(getComputedStyle(row).outlineStyle, "dotted");
    assert.equal(getComputedStyle(row).outlineColor, "rgb(23, 45, 67)");
    host.blur();
    assert.equal(getComputedStyle(row).outlineStyle, "none");
  });

  it("grows with interface typography when the theme minimum is smaller than the content", () => {
    table.style.cssText = `
      --ui-font-size: 20px;
      --ui-spacing: 10px;
      --data-grid-header-height: 24px;
      --data-grid-row-height: 24px;
    `;
    const row = table.querySelector("tbody tr");
    assert.ok(row.getBoundingClientRect().height >= 35);
    assert.ok(table.querySelector("thead").getBoundingClientRect().height >= 35);
    table.style.display = "flex";
    table.style.flexDirection = "column";
    for (const section of table.children) section.style.display = "block";
    row.style.display = "grid";
    row.style.gridTemplateColumns = "1fr 1fr";
    assert.ok(row.getBoundingClientRect().height >= 35);
    assert.ok(row.firstElementChild.scrollHeight <= row.firstElementChild.clientHeight);
  });

  it("shares a full-height header action without tinting it or losing the sort indicator", () => {
    table.style.setProperty("--ui-font-size", "12px");
    table.style.setProperty("--data-grid-header-height", "32px");
    table.style.width = "400px";
    const column = table.querySelector("th");
    const sort = column.querySelector("button");
    const controls = document.createElement("div");
    controls.className = "data-table-header-controls";
    const action = document.createElement("button");
    action.className = "data-table-header-action icon icon-x";
    action.type = "button";
    action.setAttribute("aria-label", "Clear all");
    column.appendChild(controls);
    controls.append(sort, action);
    column.setAttribute("aria-sort", "ascending");

    const rect = column.getBoundingClientRect();
    const actionRect = action.getBoundingClientRect();
    assert.equal(actionRect.width, 24);
    assert.ok(Math.abs(actionRect.right - rect.right) < 1);
    assert.ok(Math.abs(actionRect.top - rect.top) < 1);
    assert.ok(actionRect.height >= 31);
    assert.equal(getComputedStyle(action).borderInlineStartWidth, "1px");
    assert.equal(getComputedStyle(action).borderRadius, "0px");
    assert.equal(getComputedStyle(action).backgroundColor, "rgba(0, 0, 0, 0)");
    assert.equal(getComputedStyle(action).cursor, "default");
    assert.equal(getComputedStyle(action).transitionDuration, "0s");
    assert.equal(getComputedStyle(sort, "::after").content, '"↑"');
  });

  it("uses the application cursor for rows and actions while preserving navigation and disabled cursors", () => {
    const cell = table.querySelector("td");
    cell.innerHTML = `<span>Row text</span>
      <button type="button" class="btn-link data-table-action">Inspect</button>
      <a href="https://lumine-code.github.io">Documentation</a>
      <button type="button" class="btn" disabled>Unavailable</button>`;
    assert.equal(getComputedStyle(cell).cursor, "default");
    assert.equal(getComputedStyle(cell.querySelector("span")).cursor, "default");
    assert.equal(getComputedStyle(table.querySelector(".data-table-sort")).cursor, "default");
    assert.equal(getComputedStyle(cell.querySelector(".data-table-action")).cursor, "default");
    assert.equal(getComputedStyle(cell.querySelector("a")).cursor, "pointer");
    assert.equal(getComputedStyle(cell.querySelector(":disabled")).cursor, "not-allowed");
  });
});
