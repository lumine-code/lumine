const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { Item, usePanes } = require("../../../helpers/pane-fixture");

const { createPane } = usePanes();
describe("::activateItem(item)", () => {
  let pane = null;

  beforeEach(() => {
    pane = createPane({ items: [new Item("A"), new Item("B")] });
  });

  it("changes the active item to the current item", () => {
    assert.equal(pane.getActiveItem(), pane.itemAtIndex(0));
    pane.activateItem(pane.itemAtIndex(1));
    assert.equal(pane.getActiveItem(), pane.itemAtIndex(1));
  });

  it("adds the given item if it isn't present in ::items", () => {
    const item = new Item("C");
    pane.activateItem(item);
    assert.equal(pane.getItems().includes(item), true);
    assert.equal(pane.getActiveItem(), item);
  });

  it("skips insertion lookups for existing tabs and still validates their lifetime", (t) => {
    const [first, second] = pane.getItems();
    const lookup = t.mock.method(pane, "getActiveItemIndex");
    pane.activateItem(second);
    pane.activateItem(first);
    assert.equal(lookup.mock.callCount(), 0);
    t.mock.method(second, "isDestroyed", () => true);
    assert.throws(() => pane.activateItem(second), /already been destroyed/);
    assert.ok(pane.getActiveItem() === first);
  });

  it("invokes ::onDidChangeActiveItem() observers", () => {
    const observed = [];
    pane.onDidChangeActiveItem((item) => observed.push(item));
    pane.activateItem(pane.itemAtIndex(1));
    assert.deepEqual(observed, [pane.itemAtIndex(1)]);
  });

  describe("when the item being activated is pending", () => {
    let itemC = null;
    let itemD = null;

    beforeEach(() => {
      itemC = new Item("C");
      itemD = new Item("D");
    });

    it("replaces the active item if it is pending", () => {
      pane.activateItem(itemC, { pending: true });
      assert.deepEqual(
        pane.getItems().map((item) => item.name),
        ["A", "C", "B"],
      );
      pane.activateItem(itemD, { pending: true });
      assert.deepEqual(
        pane.getItems().map((item) => item.name),
        ["A", "D", "B"],
      );
    });

    it("adds the item after the active item if it is not pending", () => {
      pane.activateItem(itemC, { pending: true });
      pane.activateItemAtIndex(2);
      pane.activateItem(itemD, { pending: true });
      assert.deepEqual(
        pane.getItems().map((item) => item.name),
        ["A", "B", "D"],
      );
    });
  });
});

describe("::setPendingItem", () => {
  let pane = null;

  beforeEach(() => {
    pane = lumine.workspace.getActivePane();
  });

  it("changes the pending item", () => {
    assert.equal(pane.getPendingItem(), null);
    pane.setPendingItem("fake item");
    assert.deepEqual(pane.getPendingItem(), "fake item");
  });
});

describe("::togglePendingItem", () => {
  it("marks the active item as pending when it is not pending", () => {
    const pane = createPane({ items: [new Item("A"), new Item("B")] });
    const [itemA] = pane.getItems();
    pane.activateItem(itemA);
    assert.equal(pane.getPendingItem(), null);
    pane.togglePendingItem();
    assert.equal(pane.getPendingItem(), itemA);
  });

  it("clears the pending item when the active item is already pending", () => {
    const pane = createPane({ items: [new Item("A"), new Item("B")] });
    const [itemA] = pane.getItems();
    pane.activateItem(itemA);
    pane.setPendingItem(itemA);
    pane.togglePendingItem();
    assert.equal(pane.getPendingItem(), null);
  });

  it("clears the pending item once a re-pended item changes", () => {
    const pane = createPane({ items: [new Item("A"), new Item("B")] });
    const [itemA] = pane.getItems();
    pane.activateItem(itemA);

    // Terminate once so the item's own one-shot flag would no longer fire.
    pane.togglePendingItem();
    itemA.terminatePendingState();
    assert.equal(pane.getPendingItem(), null);

    // Re-pend and confirm a subsequent change still clears the pending state.
    pane.togglePendingItem();
    assert.equal(pane.getPendingItem(), itemA);
    itemA.change();
    assert.equal(pane.getPendingItem(), null);
  });
});

describe("::onItemDidBecomePendingState callback", () => {
  it("is called with the item that became pending", () => {
    const pane = createPane({ items: [new Item("A")] });
    const [itemA] = pane.getItems();
    const becamePending = [];
    pane.onItemDidBecomePendingState((item) => becamePending.push(item));
    pane.setPendingItem(itemA);
    assert.deepEqual(becamePending, [itemA]);
  });

  it("is not called when the pending item is cleared", (t) => {
    const pane = createPane({ items: [new Item("A")] });
    const [itemA] = pane.getItems();
    pane.setPendingItem(itemA);
    const spy = t.mock.fn();
    pane.onItemDidBecomePendingState(spy);
    pane.clearPendingItem();
    assert.equal(spy.mock.callCount(), 0);
  });
});

describe("::onItemDidTerminatePendingState callback", () => {
  let pane = null;
  let callbackCalled = false;

  beforeEach(() => {
    pane = lumine.workspace.getActivePane();
    callbackCalled = false;
  });

  it("is called when the pending item changes", () => {
    pane.setPendingItem("fake item one");
    pane.onItemDidTerminatePendingState(function (item) {
      callbackCalled = true;
      assert.deepEqual(item, "fake item one");
    });
    pane.setPendingItem("fake item two");
    assert.ok(callbackCalled);
  });

  it("has access to the new pending item via ::getPendingItem", () => {
    pane.setPendingItem("fake item one");
    pane.onItemDidTerminatePendingState(function (_item) {
      callbackCalled = true;
      assert.deepEqual(pane.getPendingItem(), "fake item two");
    });
    pane.setPendingItem("fake item two");
    assert.ok(callbackCalled);
  });

  it("isn't called when a pending item is replaced with a new one", async (t) => {
    pane = null;
    const pendingSpy = t.mock.fn();
    const destroySpy = t.mock.fn();

    await lumine.workspace.open("sample.txt", { pending: true });
    pane = lumine.workspace.getActivePane();

    pane.onItemDidTerminatePendingState(pendingSpy);
    pane.onWillDestroyItem(destroySpy);

    await lumine.workspace.open("sample.js", { pending: true });

    assert.notEqual(destroySpy.mock.callCount(), 0);
    assert.equal(pendingSpy.mock.callCount(), 0);
  });
});

describe("::activateNextRecentlyUsedItem() and ::activatePreviousRecentlyUsedItem()", () => {
  it("sets the active item to the next/previous item in the itemStack, looping around at either end", () => {
    const pane = createPane({
      items: [new Item("A"), new Item("B"), new Item("C"), new Item("D"), new Item("E")],
    });
    const [item1, item2, item3, item4, item5] = pane.getItems();
    pane.itemStack = [item3, item1, item2, item5, item4];

    pane.activateItem(item4);
    assert.equal(pane.getActiveItem(), item4);
    pane.activateNextRecentlyUsedItem();
    assert.equal(pane.getActiveItem(), item5);
    pane.activateNextRecentlyUsedItem();
    assert.equal(pane.getActiveItem(), item2);
    pane.activatePreviousRecentlyUsedItem();
    assert.equal(pane.getActiveItem(), item5);
    pane.activatePreviousRecentlyUsedItem();
    assert.equal(pane.getActiveItem(), item4);
    pane.activatePreviousRecentlyUsedItem();
    assert.equal(pane.getActiveItem(), item3);
    pane.activatePreviousRecentlyUsedItem();
    assert.equal(pane.getActiveItem(), item1);
    pane.activateNextRecentlyUsedItem();
    assert.equal(pane.getActiveItem(), item3);
    pane.activateNextRecentlyUsedItem();
    assert.equal(pane.getActiveItem(), item4);
    pane.activateNextRecentlyUsedItem();
    pane.moveActiveItemToTopOfStack();
    assert.equal(pane.getActiveItem(), item5);
    assert.equal(pane.itemStack[4], item5);
  });
});

describe("::activateNextItem() and ::activatePreviousItem()", () => {
  it("sets the active item to the next/previous item, looping around at either end", () => {
    const pane = createPane({ items: [new Item("A"), new Item("B"), new Item("C")] });
    const [item1, item2, item3] = pane.getItems();

    assert.equal(pane.getActiveItem(), item1);
    pane.activatePreviousItem();
    assert.equal(pane.getActiveItem(), item3);
    pane.activatePreviousItem();
    assert.equal(pane.getActiveItem(), item2);
    pane.activateNextItem();
    assert.equal(pane.getActiveItem(), item3);
    pane.activateNextItem();
    assert.equal(pane.getActiveItem(), item1);
  });
});

describe("::activateLastItem()", () => {
  it("sets the active item to the last item", () => {
    const pane = createPane({ items: [new Item("A"), new Item("B"), new Item("C")] });
    const [item1, , item3] = pane.getItems();

    assert.equal(pane.getActiveItem(), item1);
    pane.activateLastItem();
    assert.equal(pane.getActiveItem(), item3);
  });
});

describe("::moveItemRight() and ::moveItemLeft()", () => {
  it("moves the active item to the right and left, without looping around at either end", () => {
    const pane = createPane({ items: [new Item("A"), new Item("B"), new Item("C")] });
    const [item1, item2, item3] = pane.getItems();

    pane.activateItemAtIndex(0);
    assert.equal(pane.getActiveItem(), item1);
    pane.moveItemLeft();
    assert.deepEqual(pane.getItems(), [item1, item2, item3]);
    pane.moveItemRight();
    assert.deepEqual(pane.getItems(), [item2, item1, item3]);
    pane.moveItemLeft();
    assert.deepEqual(pane.getItems(), [item1, item2, item3]);
    pane.activateItemAtIndex(2);
    assert.equal(pane.getActiveItem(), item3);
    pane.moveItemRight();
    assert.deepEqual(pane.getItems(), [item1, item2, item3]);
  });
});

describe("::activateItemAtIndex(index)", () => {
  it("activates the item at the given index", () => {
    const pane = createPane({ items: [new Item("A"), new Item("B"), new Item("C")] });
    const [item1, item2, item3] = pane.getItems();
    pane.activateItemAtIndex(2);
    assert.equal(pane.getActiveItem(), item3);
    pane.activateItemAtIndex(1);
    assert.equal(pane.getActiveItem(), item2);
    pane.activateItemAtIndex(0);
    assert.equal(pane.getActiveItem(), item1);

    // Doesn't fail with out-of-bounds indices
    pane.activateItemAtIndex(100);
    assert.equal(pane.getActiveItem(), item1);
    pane.activateItemAtIndex(-1);
    assert.equal(pane.getActiveItem(), item1);
  });
});
