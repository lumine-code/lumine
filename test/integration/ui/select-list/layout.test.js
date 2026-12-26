const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const useSelectList = require("../../../helpers/select-list-fixture");

const fixture = useSelectList();
describe("overflow sections", () => {
  const naturalItems = ["Auto", "one", "two", "three"];
  const overflowSections = [
    { id: "current", items: ["Auto", "three"] },
    { id: "available", items: ["one", "two"] },
  ];

  async function openList(maxHeight) {
    fixture.create({
      items: naturalItems,
      overflowSections,
      selection: { initial: { id: "three" } },
      renderItem: (item) => {
        const row = document.createElement("li");
        row.textContent = item;
        row.style.cssText =
          "height: 30px; line-height: 30px; padding: 0; margin: 0; border: 0; box-sizing: border-box";
        return row;
      },
    });
    const scroller = fixture.find("ol.list-group");
    scroller.style.maxHeight = `${maxHeight}px`;
    fixture.addHost().show();
    await fixture.view.update({});
    return scroller;
  }

  it("preserves the natural order without a separator when the viewport fits", async () => {
    const scroller = await openList(1000);

    assert.equal(scroller.scrollHeight, scroller.clientHeight);
    assert.deepEqual(fixture.view.getDisplayedItems(), naturalItems);
    assert.equal(fixture.find(".select-list-separator"), null);
    assert.equal(fixture.view.getSelectedItemId(), "three");
    assert.equal(fixture.listElement().querySelectorAll("li.selected").length, 1);
  });

  it("hoists only an overflowing list and restores its order after resizing", async (t) => {
    const scroller = await openList(80);
    assert.ok(scroller.scrollHeight > scroller.clientHeight);
    assert.deepEqual(fixture.view.getDisplayedItems(), ["Auto", "three", "one", "two"]);
    assert.equal(
      fixture.find(".select-list-separator").previousElementSibling.textContent,
      "three",
    );
    await fixture.view.selectItemById("two");
    const selectionChanged = t.mock.fn();
    fixture.view.onDidChangeSelection(selectionChanged);

    scroller.style.maxHeight = "1000px";
    await conditionPromise(() => fixture.view.getDisplayedItems()[1] === "one");

    assert.deepEqual(fixture.view.getDisplayedItems(), naturalItems);
    assert.equal(fixture.find(".select-list-separator"), null);
    assert.equal(fixture.view.getSelectedItemId(), "two");
    assert.equal(selectionChanged.mock.callCount(), 0);
    assert.equal(fixture.listElement().querySelectorAll("li.selected").length, 1);
  });

  it("does not let its own separator create or perpetuate overflow", async () => {
    const scroller = await openList(1000);
    const naturalHeight = scroller.getBoundingClientRect().height;
    scroller.style.maxHeight = `${naturalHeight}px`;
    await fixture.view.update({});
    assert.equal(scroller.scrollHeight, scroller.clientHeight);
    assert.equal(fixture.find(".select-list-separator"), null);

    scroller.style.maxHeight = `${naturalHeight - 1}px`;
    await fixture.view.update({});
    assert.notEqual(fixture.find(".select-list-separator"), null);
    scroller.style.maxHeight = `${naturalHeight}px`;
    await fixture.view.update({});

    assert.deepEqual(fixture.view.getDisplayedItems(), naturalItems);
    assert.equal(fixture.find(".select-list-separator"), null);
    assert.equal(scroller.scrollHeight, scroller.clientHeight);
  });

  it("filters the natural source and restores overflow sections after clearing the query", async () => {
    await openList(80);
    fixture.view.getQueryEditor().setText("t");
    await fixture.nextUpdate();

    assert.deepEqual(fixture.view.getDisplayedItems(), ["two", "three", "Auto"]);
    assert.equal(fixture.find(".select-list-separator"), null);
    fixture.view.getQueryEditor().setText("");
    await fixture.view.update({});

    assert.deepEqual(fixture.view.getDisplayedItems(), ["Auto", "three", "one", "two"]);
    assert.notEqual(fixture.find(".select-list-separator"), null);
  });

  it("removes the alternative explicitly while retaining the flat source and selection", async () => {
    await openList(80);
    await fixture.view.update({ overflowSections: null });

    assert.deepEqual(fixture.view.getDisplayedItems(), naturalItems);
    assert.equal(fixture.view.getSelectedItemId(), "three");
    assert.equal(fixture.find(".select-list-separator"), null);
  });

  it("rejects alternatives that replace or omit source items without changing the list", async () => {
    await openList(1000);
    assert.throws(
      () =>
        fixture.view.update({ overflowSections: [{ id: "current", items: ["Auto", "other"] }] }),
      { message: "overflowSections must contain exactly the same items as items." },
    );
    assert.deepEqual(fixture.view.getDisplayedItems(), naturalItems);
    assert.equal(fixture.view.getSelectedItemId(), "three");
  });
});

describe("row geometry", () => {
  let pixelRatio;

  beforeEach((t) => {
    pixelRatio = t.mock.getter(window, "devicePixelRatio", () => 1);
  });

  function naturalRow(text) {
    const row = document.createElement("li");
    row.style.cssText =
      "display: block; line-height: 20.25px; padding: 3.2px 0; margin: 0; border: 0; min-height: 0; box-sizing: border-box";
    const label = document.createElement("div");
    label.className = "primary-line";
    label.style.whiteSpace = "pre";
    label.textContent = text;
    row.appendChild(label);
    return row;
  }

  async function showNaturalRows(items, renderItem = naturalRow) {
    fixture.create({ items, renderItem });
    const scroller = fixture.find('ol[role="listbox"]');
    scroller.style.cssText =
      "height: 103px; max-height: 103px; overflow-y: auto; padding: 0; margin: 0; border: 0";
    await fixture.addHost().show();
    await fixture.nextUpdate();
    return scroller;
  }

  it("preserves the viewport on status updates and reveals an explicitly selected item", async () => {
    const scroller = await showNaturalRows(
      Array.from({ length: 40 }, (_, index) => `row-${index}`),
    );
    await fixture.view.selectIndex(20);
    scroller.scrollTop = 0;

    await fixture.view.setStatus({ message: "Ready" });
    assert.equal(scroller.scrollTop, 0);

    assert.equal(fixture.view.scrollToItem("row-20"), true);
    await fixture.nextUpdate();
    assert.equal(fixture.view.getSelectedItem(), "row-20");
    assert.ok(scroller.scrollTop > 0);
  });

  it("reveals a retained selection after its row moves in updated results", async () => {
    const items = Array.from({ length: 40 }, (_, index) => `row-${index}`);
    const scroller = await showNaturalRows(items);
    assert.equal(fixture.view.getSelectedItem(), "row-0");

    await fixture.view.setItems(items.toReversed());

    assert.equal(fixture.view.getSelectedItem(), "row-0");
    assert.ok(scroller.scrollTop > 0);
  });

  it("keeps the viewport independent of selection on a passive source refresh", async () => {
    const items = Array.from({ length: 40 }, (_, index) => `row-${index}`);
    const scroller = await showNaturalRows(items);
    scroller.scrollTop = 360;
    const top = scroller.scrollTop;
    await fixture.view.setItems(items.slice(1), { preserveViewport: true });
    assert.equal(fixture.view.getSelectedItem(), "row-1");
    assert.equal(scroller.scrollTop, top);
    await fixture.view.refresh({ preserveViewport: true });
    assert.equal(scroller.scrollTop, top);
    await fixture.view.selectNext();
    assert.ok(scroller.scrollTop < top);

    scroller.scrollTop = top;
    const move = fixture.view.selectNext();
    await Promise.all([move, fixture.view.refresh({ preserveViewport: true })]);
    assert.equal(fixture.view.getSelectedItem(), "row-3");
    assert.ok(scroller.scrollTop < top);
  });

  it("keeps the label at a stable position while stepping past either viewport edge", async () => {
    const scroller = await showNaturalRows(
      Array.from({ length: 40 }, (_, index) => `row-${index}`),
    );
    const downPositions = [];
    const upPositions = [];

    function selectedLabelPosition() {
      const viewport = scroller.getBoundingClientRect();
      const selected = fixture.find('li[aria-selected="true"]');
      const row = selected.getBoundingClientRect();
      assert.equal(row.height, 27);
      assert.ok(row.top >= viewport.top - 0.02);
      assert.ok(row.bottom <= viewport.bottom + 0.02);
      return selected.querySelector(".primary-line").getBoundingClientRect().top - viewport.top;
    }

    await fixture.view.selectIndex(9);
    for (let index = 10; index < 20; index++) {
      await fixture.view.selectNext();
      assert.equal(fixture.view.getSelectedItem(), `row-${index}`);
      downPositions.push(selectedLabelPosition());
    }
    assert.ok(scroller.scrollTop > 0);
    assert.ok(Math.max(...downPositions) - Math.min(...downPositions) < 0.02);

    // Bring the leading edge into view before sampling repeated upward moves.
    await fixture.view.selectIndex(16);
    for (let index = 15; index > 5; index--) {
      await fixture.view.selectPrevious();
      assert.equal(fixture.view.getSelectedItem(), `row-${index}`);
      upPositions.push(selectedLabelPosition());
    }
    assert.ok(Math.max(...upPositions) - Math.min(...upPositions) < 0.02);
  });

  it("preserves different natural heights and follows content changes without a rerender", async () => {
    await showNaturalRows(["one", "two\nlines"]);
    const rows = Array.from(fixture.listElement().querySelectorAll('li[role="option"]'));
    assert.equal(rows[0].getBoundingClientRect().height, 27);
    assert.equal(rows[1].getBoundingClientRect().height, 47);

    rows[0].querySelector(".primary-line").textContent = "one\ntwo\nthree";
    assert.equal(rows[0].getBoundingClientRect().height, 68);
    assert.equal(rows[1].getBoundingClientRect().height, 47);

    rows[0].querySelector(".primary-line").textContent = "one";
    assert.equal(rows[0].getBoundingClientRect().height, 27);
  });

  it("keeps separators thin and their vertical spacing on the pixel grid", async () => {
    const view = fixture.create({
      sections: [
        { id: "first", items: ["one", "two"] },
        { id: "second", items: ["three"] },
      ],
      renderItem: naturalRow,
    });
    view.getElement().style.setProperty("--ui-spacing", "10.4px");
    await fixture.addHost().show();
    await fixture.nextUpdate();
    const separator = fixture.find('[role="separator"]');
    const style = getComputedStyle(separator);
    assert.equal(separator.getBoundingClientRect().height, 1);
    assert.equal(parseFloat(style.marginTop), 5);
    assert.equal(parseFloat(style.marginBottom), 5);
    assert.equal(style.padding, "0px");
  });

  it("lets a consumer override the default with an explicit row height", async () => {
    const stylesheet = lumine.styles.addStyleSheet(
      ".spec-select-list-fixed-height { height: 35.5px; }",
    );
    try {
      await showNaturalRows(["fixed"], (text) => {
        const row = naturalRow(text);
        row.className = "spec-select-list-fixed-height";
        return row;
      });
      assert.equal(fixture.find('li[role="option"]').getBoundingClientRect().height, 35.5);
    } finally {
      stylesheet.dispose();
    }
  });

  it("leaves legacy select-list markup without a listbox role at its natural size", () => {
    // Autocomplete also uses these classes, but owns its row measurements.
    const container = document.createElement("div");
    container.className = "select-list";
    const scroller = document.createElement("ol");
    scroller.className = "list-group";
    const row = naturalRow("completion");
    row.setAttribute("role", "option");
    scroller.appendChild(row);
    container.appendChild(scroller);
    globalThis.attachToDOM(container);

    const height = row.getBoundingClientRect().height;
    assert.ok(height > 26);
    assert.ok(height < 27);
  });

  it("updates its pixel size on resolution changes and releases listeners while detached", async (t) => {
    const view = fixture.textItems();
    const element = view.getElement();
    const container = document.createElement("div");
    globalThis.attachToDOM(container);
    const queries = [];
    const matchMedia = window.matchMedia.bind(window);
    t.mock.method(window, "matchMedia", (queryText) => {
      const query = matchMedia(queryText);
      if (queryText.startsWith("(resolution:")) {
        t.mock.method(query, "addEventListener");
        t.mock.method(query, "removeEventListener");
        queries.push(query);
      }
      return query;
    });

    assert.equal(queries.length, 0);
    container.appendChild(element);
    assert.equal(queries.length, 1);
    assert.equal(element.style.getPropertyValue("--select-list-pixel-size"), "1px");

    pixelRatio.mock.mockImplementation(() => 2);
    queries[0].dispatchEvent(new Event("change"));
    assert.ok(
      queries[0].removeEventListener.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "change",
          queries[0].addEventListener.mock.calls.at(-1).arguments[1],
        ]),
      ),
    );
    assert.equal(queries.length, 2);
    assert.equal(element.style.getPropertyValue("--select-list-pixel-size"), "0.5px");

    element.remove();
    assert.ok(
      queries[1].removeEventListener.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "change",
          queries[1].addEventListener.mock.calls.at(-1).arguments[1],
        ]),
      ),
    );
    pixelRatio.mock.mockImplementation(() => 1.25);
    container.appendChild(element);
    assert.equal(queries.length, 3);
    assert.equal(element.style.getPropertyValue("--select-list-pixel-size"), "0.8px");

    await fixture.destroyView();
    assert.ok(
      queries[2].removeEventListener.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "change",
          queries[2].addEventListener.mock.calls.at(-1).arguments[1],
        ]),
      ),
    );
  });
});
