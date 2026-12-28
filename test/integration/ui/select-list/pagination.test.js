const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const etch = require("@lumine-code/etch");
const useSelectList = require("../../../helpers/select-list-fixture");

const fixture = useSelectList();
describe("show more", () => {
  function bigListView(count = 250, props = {}) {
    return fixture.textItems({
      items: Array.from({ length: count }, (_, i) => `item-${String(i).padStart(3, "0")}`),
      ...props,
    });
  }

  it("caps the list at 99 by default and ends it with the Show more row", () => {
    bigListView();
    const rows = fixture.listElement().querySelectorAll("li");
    assert.equal(rows.length, 100);
    assert.equal(rows[99].textContent, "Show more…");
    assert.equal(rows[99].classList.contains("show-more-item"), true);
  });

  it("keeps raw rows and Show more to one line when reserving an active marker", () => {
    bigListView(250, { itemsClassList: ["mark-active"] });
    fixture.addHost().show();

    const item = fixture.find("li:not(.show-more-item)");
    const showMore = fixture.find("li.show-more-item");
    assert.equal(showMore.offsetHeight, item.offsetHeight);
  });

  it("keeps descriptor rows to one line when reserving an active marker", async () => {
    const view = bigListView(250, {
      itemsClassList: ["mark-active"],
      renderItem: (item) => ({
        className: item === "item-000" ? "active" : null,
        primary: item,
      }),
    });
    fixture.addHost().show();

    const activeItem = fixture.find("li.active");
    const inactiveItem = fixture.find("li:not(.active, .show-more-item)");
    const showMore = fixture.find("li.show-more-item");
    assert.equal(activeItem.querySelector(".primary-line").textContent, "item-000");
    assert.equal(activeItem.offsetHeight, showMore.offsetHeight);
    assert.equal(inactiveItem.offsetHeight, showMore.offsetHeight);

    await view.selectIndex(1);
    const rerenderedShowMore = fixture.find("li.show-more-item");
    assert.equal(
      fixture.find("li.active:not(.selected)").offsetHeight,
      rerenderedShowMore.offsetHeight,
    );
    assert.equal(
      fixture.find("li.selected:not(.active)").offsetHeight,
      rerenderedShowMore.offsetHeight,
    );
  });

  it("renders no Show more row when everything fits", () => {
    bigListView(99);
    const rows = fixture.listElement().querySelectorAll("li");
    assert.equal(rows.length, 99);
    assert.equal(fixture.find(".show-more-item"), null);
  });

  it("reveals successive pages rather than dropping the remaining matches", async () => {
    const view = bigListView(250);
    assert.equal(fixture.listElement().querySelectorAll("li").length, 100);

    await view.showMore();
    assert.equal(fixture.listElement().querySelectorAll("li").length, 199);

    await view.showMore();
    const rows = fixture.listElement().querySelectorAll("li");
    assert.equal(rows.length, 250);
    assert.equal(fixture.find(".show-more-item"), null);
  });

  it("keeps displayed records through navigation and renews them only on a page change", async () => {
    const view = bigListView(250);
    const records = view.displayedRecords;
    assert.equal(fixture.find("ol.list-group").hasAttribute("data-scroll-wheel"), true);
    await view.selectIndex(17);
    await view.selectItemById("item-020");
    assert.equal(view.displayedRecords, records);
    assert.equal(view.getSelectedIndex(), 20);
    await view.selectItemById("item-170");
    assert.notEqual(view.displayedRecords, records);
    assert.equal(view.getSelectedIndex(), 170);
    assert.equal(fixture.find("li.selected").getAttribute("aria-selected"), "true");
  });

  it("bounds mounted rows across deep selections, jumps, mixed heights and a source reset", async (t) => {
    const destroyed = t.mock.fn();
    const view = bigListView(10000, {
      renderItem: (item, { index }) => {
        const element = document.createElement("li");
        element.style.height = (index % 2 ? 18 : 28) + "px";
        element.textContent = item;
        return { element, destroy: destroyed };
      },
    });
    globalThis.attachToDOM(fixture.listElement());
    await view.selectItemById("item-8500");
    const port = fixture.find("ol.list-group");
    port.style.cssText = "height:200px;overflow:auto;position:relative";
    view.scrollToSelectedItem();
    const active = () => view.getQueryEditor().getElement().getAttribute("aria-activedescendant");
    assert.equal(fixture.find("li.selected").id, active());
    assert.equal(fixture.find("li.selected").textContent, "item-8500");
    assert.equal(fixture.find("li.selected").getAttribute("aria-posinset"), "8501");
    assert.ok(port.querySelectorAll("li").length < 160);
    for (const top of [0, 50000, 140000, 500, 0]) {
      view.setScrollTop(top);
      assert.equal(document.getElementById(active()), fixture.find("li.selected"));
      const options = Array.from(port.querySelectorAll("li[role=option]"));
      for (const y of [port.scrollTop + 1, port.scrollTop + port.clientHeight - 1])
        assert.equal(
          options.some((row) => row.offsetTop <= y && row.offsetTop + row.offsetHeight >= y),
          true,
        );
    }
    await view.selectIndex(8501);
    assert.equal(fixture.find("li.selected").textContent, "item-8501");
    assert.notEqual(destroyed.mock.callCount(), 0);
    await view.setItems(["small"]);
    assert.equal(fixture.find("li").textContent, "small");
    assert.equal(port.isConnected, false);
  });

  for (const height of [24, 48]) {
    it(`keeps the first retained row stable when preloading mixed ${height}px and 36px rows`, async () => {
      const view = bigListView(1000, {
        renderItem(item, { index }) {
          const element = document.createElement("li");
          element.style.height = (index % 2 ? height : 36) + "px";
          element.textContent = item;
          return element;
        },
      });
      globalThis.attachToDOM(fixture.listElement());
      await view.selectItemById("item-900");
      const port = view.itemViewport;
      port.style.height = "200px";
      view.setScrollTop(16000);
      const list = view.component.refs.windowedList;
      const first = list.visible.get(list.start).rows[0].component.element;
      // Refill begins half a viewport before the first mounted row appears.
      view.setScrollTop(first.offsetTop + port.clientHeight / 2 + 5);
      const before = first.getBoundingClientRect().top;
      view.setScrollTop(port.scrollTop - 15);
      assert.ok(first.previousElementSibling.matches('[role="option"]'));
      assert.ok(Math.abs(first.getBoundingClientRect().top - before - 15) <= 1);
      assert.equal(view.getSelectedItem(), "item-900");
    });

    it(`keeps ${height}px rows moving continuously when scrolling back into an estimated gap`, async () => {
      const view = bigListView(1000, {
        renderItem(item) {
          const element = document.createElement("li");
          element.style.height = height + "px";
          element.textContent = item;
          return element;
        },
      });
      globalThis.attachToDOM(fixture.listElement());
      for (let i = 0; i < 5; i++) await view.showMore();
      const port = view.itemViewport;
      view.setScrollTop(Math.round(port.scrollHeight * 0.68));
      const window = view.component.refs.windowedList;
      const first = window.visible.get(window.start).rows[0].component.element;
      const boundary = first.offsetTop;
      view.setScrollTop(boundary + 5);
      const before = first.getBoundingClientRect().top;
      view.setScrollTop(port.scrollTop - 15);
      assert.ok(first.isConnected);
      assert.ok(Math.abs(first.getBoundingClientRect().top - before - 15) <= 1);
      assert.ok(first.previousElementSibling.matches('[role="option"]'));
    });
  }

  it("keeps the previous page in place when Show More first enables windowing", async () => {
    const view = bigListView(1000);
    globalThis.attachToDOM(fixture.listElement());
    for (let i = 0; i < 4; i++) await view.showMore();
    const port = fixture.find("ol.list-group");
    port.scrollTop = port.scrollHeight;
    const top = port.scrollTop;
    assert.ok(top > 0);
    await view.showMore();
    assert.ok(Math.abs(view.getScrollTop() - top) <= 1);
    assert.equal(fixture.find("li.selected").textContent, "item-495");
    assert.ok(fixture.find("ol.list-group").querySelectorAll("li").length < 160);
  });

  it("moves an off-page selection into view when results are collapsed", async () => {
    const view = bigListView(200);
    await view.selectItemById("item-150");
    assert.equal(view.getSelectedItem(), "item-150");

    await view.resetDisplayedItemLimit();

    assert.equal(view.getDisplayedItems().length, 99);
    assert.equal(view.getSelectedItem(), "item-000");
    assert.equal(view.getSelectedIndex(), 0);
    assert.notEqual(view.getQueryEditor().getElement().getAttribute("aria-activedescendant"), null);
  });

  it("expands on confirm and selects the first newly revealed item", async () => {
    const confirmed = [];
    const view = bigListView(101);
    view.onDidConfirmSelection(({ item }) => confirmed.push(item));
    // selectIndex is the raw path a mouse click takes — no auto-expand.
    await view.selectIndex(99);
    assert.equal(view.getSelectedItem(), null);

    view.confirmSelection();
    await etch.getScheduler().getNextUpdatePromise();

    assert.deepEqual(confirmed, []);
    assert.equal(view.getSelectedItem(), "item-099");
  });

  it("reports null selection while the Show more row is highlighted", async () => {
    const selections = [];
    const view = bigListView(200);
    view.onDidChangeSelection(({ item }) => selections.push(item));
    await view.selectIndex(view.getDisplayedItems().length);
    assert.equal(selections[selections.length - 1], null);
  });

  it("auto-expands when keyboard navigation touches the row", async () => {
    const confirmed = [];
    const view = bigListView(101);
    view.onDidConfirmSelection(({ item }) => confirmed.push(item));
    await view.selectIndex(98);

    await view.selectNext();

    assert.deepEqual(confirmed, []);
    assert.equal(fixture.listElement().querySelectorAll("li").length, 101);
    assert.equal(view.getSelectedItem(), "item-099");
  });

  it("expands a selected Show more row before entering an allowed empty state", async () => {
    const view = bigListView(101, {
      selection: { allowEmpty: true, initial: { mode: "first" } },
    });
    await view.selectIndex(99);
    assert.equal(view.getSelectedItem(), null);

    await view.selectNext();

    assert.equal(view.getSelectedItem(), "item-099");
    assert.equal(view.hasMoreItems(), false);
  });

  it("auto-expands on the wrap-around and on select-last, one batch at a time", async () => {
    const view = bigListView(250);

    // Wrapping upward from the first item lands on the row: expand instead.
    await view.selectPrevious();
    assert.equal(view.getSelectedItem(), "item-099");
    assert.equal(fixture.listElement().querySelectorAll("li").length, 199);

    // Select-last touches the new row: one more batch, no chain.
    await view.selectLast();
    assert.equal(view.getSelectedItem(), "item-198");
    assert.equal(fixture.listElement().querySelectorAll("li").length, 250);
    assert.equal(fixture.find(".show-more-item"), null);
  });

  it("expands the rest of the matches before it empties the selection", async () => {
    const view = bigListView(101, {
      selection: { allowEmpty: true, initial: { mode: "none" } },
    });
    await view.selectIndex(98);

    // The bottom of the list is the Show more row, not the end of the
    // matches, so stepping down reveals them rather than leaving the list.
    await view.selectNext();
    assert.equal(view.getSelectedItem(), "item-099");

    await view.selectLast();
    assert.equal(view.getSelectedItem(), "item-100");
    await view.selectNext();
    assert.equal(view.getSelectedItem(), null);
  });

  it("starts from the base cap again when the query changes", async () => {
    const view = bigListView();
    await view.showMore();
    assert.equal(fixture.listElement().querySelectorAll("li").length, 199);

    view.getQueryEditor().setText("item-0");
    await fixture.nextUpdate();

    // 100 matches (item-000 … item-099) cap back to 99 plus the row.
    assert.equal(fixture.listElement().querySelectorAll("li").length, 100);
    assert.notEqual(fixture.find(".show-more-item"), null);
  });

  it("keeps the scroll position when the row is clicked", async () => {
    const view = bigListView();
    fixture.addHost().show();
    const scroller = fixture.find("ol.list-group");
    scroller.style.maxHeight = "100px";
    scroller.style.overflowY = "auto";
    scroller.scrollTop = scroller.scrollHeight;
    const before = scroller.scrollTop;
    assert.ok(before > 0);

    view.didClickItem(view.getDisplayedItems().length);
    await etch.getScheduler().getNextUpdatePromise();

    assert.equal(fixture.find("ol.list-group"), scroller);
    assert.equal(scroller.scrollTop, before);
  });

  it("scrolls the viewport to the selection when keyboard navigation expands from afar", async () => {
    const view = bigListView();
    fixture.addHost().show();
    const scroller = fixture.find("ol.list-group");
    scroller.style.maxHeight = "100px";
    scroller.style.overflowY = "auto";
    scroller.scrollTop = 0;
    await view.selectIndex(0);

    await view.selectLast();

    assert.equal(view.getSelectedItem(), "item-099");
    assert.ok(scroller.scrollTop > 0);
    const selected = fixture.find("li.selected");
    const selRect = selected.getBoundingClientRect();
    const scrRect = scroller.getBoundingClientRect();
    assert.ok(selRect.top >= scrRect.top - 1);
    assert.ok(selRect.bottom <= scrRect.bottom + 1);
  });

  it("never hands the sentinel to the consumer's renderer or filter key", () => {
    const rendered = [];
    const keyed = [];
    fixture.create({
      items: Array.from({ length: 150 }, (_, i) => ({ id: i, name: `n${i}` })),
      search: {
        getFilterText: (item) => {
          keyed.push(item);
          return item.name;
        },
      },
      renderItem: (item) => {
        rendered.push(item);
        const li = document.createElement("li");
        li.textContent = item.name;
        return li;
      },
    });

    assert.equal(
      rendered.some((item) => item.showMoreSentinel),
      false,
    );
    assert.equal(
      keyed.some((item) => item.showMoreSentinel),
      false,
    );
    assert.notEqual(fixture.find(".show-more-item"), null);
  });
});
