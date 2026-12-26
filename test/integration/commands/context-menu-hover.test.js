const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");
const retainContextMenuHover = require("../../../src/commands/menus/context-menu-hover");

describe("context menu source hover", () => {
  let host;
  let row;
  let target;
  let popup;

  beforeEach(() => {
    host = document.createElement("div");
    host.innerHTML =
      '<table class="data-table"><tbody><tr class="data-table-row"><td>Source</td></tr></tbody></table>';
    row = host.querySelector("tr");
    target = row.firstElementChild;
    attachToDOM(host);
  });

  afterEach(() => {
    popup?.destroy();
    popup = null;
    host.remove();
  });

  it("retains the exact source path for the popup lifetime without selecting the row", () => {
    popup = lumine.contextMenu.show(target, [{ label: "Inspect" }]);
    assert.equal(target.hasAttribute("data-context-menu-hover"), true);
    assert.equal(row.hasAttribute("data-context-menu-hover"), true);
    assert.equal(row.classList.contains("selected"), false);
    assert.notEqual(getComputedStyle(target).backgroundColor, "rgba(0, 0, 0, 0)");
    popup.close({ cancelled: true });
    assert.equal(target.hasAttribute("data-context-menu-hover"), false);
    assert.equal(row.hasAttribute("data-context-menu-hover"), false);
    assert.equal(host.hasAttribute("data-context-menu-hover"), false);
  });

  it("transfers ownership when another context menu replaces the first", () => {
    popup = lumine.contextMenu.show(target, [{ label: "First" }]);
    const first = popup;
    const other = document.createElement("tr");
    other.className = "data-table-row";
    other.innerHTML = "<td>Other</td>";
    row.parentElement.appendChild(other);
    popup = lumine.contextMenu.show(other.firstElementChild, [{ label: "Second" }]);
    assert.equal(first.closed, true);
    assert.equal(row.hasAttribute("data-context-menu-hover"), false);
    assert.equal(other.hasAttribute("data-context-menu-hover"), true);
    assert.equal(host.hasAttribute("data-context-menu-hover"), true);
    popup.destroy();
    assert.equal(host.hasAttribute("data-context-menu-hover"), false);
  });

  it("restores previous attributes and handles overlapping owners on detached rows", () => {
    row.setAttribute("data-context-menu-hover", "existing");
    const first = retainContextMenuHover(target);
    const second = retainContextMenuHover(target);
    row.remove();
    first.dispose();
    assert.equal(row.hasAttribute("data-context-menu-hover"), true);
    second.dispose();
    second.dispose();
    assert.equal(row.getAttribute("data-context-menu-hover"), "existing");
    assert.equal(target.hasAttribute("data-context-menu-hover"), false);
  });

  it("cleans the source state before dispatching a chosen action", async (t) => {
    const action = t.mock.fn();
    const command = lumine.commands.add(row, "test:inspect-context-source", action);
    try {
      popup = lumine.contextMenu.show(target, [
        { label: "Inspect", command: "test:inspect-context-source" },
      ]);
      popup.rootList.items[0].element.click();
      await Promise.resolve();
      assert.equal(action.mock.callCount(), 1);
      assert.equal(row.hasAttribute("data-context-menu-hover"), false);
    } finally {
      command.dispose();
    }
  });

  it("releases the source if popup creation fails", (t) => {
    t.mock.method(
      lumine.contextMenu.menuManager,
      "showPopup",
      mockResults.throws("Cannot open popup"),
    );
    assert.throws(() => lumine.contextMenu.show(target, []), { message: "Cannot open popup" });
    assert.equal(row.hasAttribute("data-context-menu-hover"), false);
    assert.equal(host.hasAttribute("data-context-menu-hover"), false);
  });
});
