const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { Item, usePanes } = require("../../../helpers/pane-fixture");

const { createPane, createContainer } = usePanes();
describe("construction", () => {
  it("sets the active item to the first item", () => {
    const pane = createPane({ items: [new Item("A"), new Item("B")] });
    assert.equal(pane.getActiveItem(), pane.itemAtIndex(0));
  });

  it("compacts the items array", () => {
    const pane = createPane({ items: [undefined, new Item("A"), null, new Item("B")] });
    assert.equal(pane.getItems().length, 2);
    assert.equal(pane.getActiveItem(), pane.itemAtIndex(0));
  });
});

describe("::onDidChangeActive() before container assignment", () => {
  it("observes activation after the pane receives its container", () => {
    const pane = createPane();
    const container = createContainer();
    const observed = [];
    const subscription = pane.onDidChangeActive((active) => observed.push(active));

    try {
      container.setRoot(pane);
      pane.activate();
      pane.splitRight();

      assert.deepEqual(observed, [true, false]);
    } finally {
      subscription.dispose();
      container.destroy();
    }
  });

  it("allows disposal before the pane receives its container", (t) => {
    const pane = createPane();
    const container = createContainer();
    const callback = t.mock.fn();
    const subscription = pane.onDidChangeActive(callback);
    subscription.dispose();

    try {
      container.setRoot(pane);
      pane.activate();

      assert.equal(callback.mock.callCount(), 0);
    } finally {
      container.destroy();
    }
  });
});

describe("::activate()", () => {
  let container, pane1, pane2;

  beforeEach(() => {
    container = createContainer({
      location: "center",
      config: lumine.config,
      applicationDelegate: lumine.applicationDelegate,
    });
    container.getActivePane().splitRight();
    [pane1, pane2] = container.getPanes();
  });

  it("changes the active pane on the container", () => {
    assert.equal(container.getActivePane(), pane2);
    pane1.activate();
    assert.equal(container.getActivePane(), pane1);
    pane2.activate();
    assert.equal(container.getActivePane(), pane2);
  });

  it("invokes ::onDidChangeActivePane observers on the container", () => {
    const observed = [];
    container.onDidChangeActivePane((activePane) => observed.push(activePane));

    pane1.activate();
    pane1.activate();
    pane2.activate();
    pane1.activate();
    assert.deepEqual(observed, [pane1, pane2, pane1]);
  });

  it("invokes ::onDidChangeActive observers on the relevant panes", () => {
    const observed = [];
    pane1.onDidChangeActive((active) => observed.push(active));
    pane1.activate();
    pane2.activate();
    assert.deepEqual(observed, [true, false]);
  });

  it("invokes ::onDidActivate() observers", () => {
    let eventCount = 0;
    pane1.onDidActivate(() => eventCount++);
    pane1.activate();
    pane1.activate();
    pane2.activate();
    assert.equal(eventCount, 2);
  });

  it("leaves only the activated pane claiming focus", () => {
    // These panes have no attached element, so nothing here ever sees a DOM
    // blur -- the same state the real ones are in whenever the window is not
    // the focused one. `focused` has to be cleared by the activation itself,
    // or every pane the container has ever activated keeps claiming focus
    // and steals it back the next time its element is reparented.
    pane1.activate();
    assert.equal(pane1.isFocused(), true);
    assert.equal(pane2.isFocused(), false);

    pane2.activate();
    assert.equal(pane1.isFocused(), false);
    assert.equal(pane2.isFocused(), true);
  });
});

describe("::addItem(item, index)", () => {
  it("adds the item at the given index", () => {
    const pane = createPane({ items: [new Item("A"), new Item("B")] });
    const [item1, item2] = pane.getItems();
    const item3 = new Item("C");
    pane.addItem(item3, { index: 1 });
    assert.deepEqual(pane.getItems(), [item1, item3, item2]);
  });

  it("adds the item after the active item if no index is provided", () => {
    const pane = createPane({ items: [new Item("A"), new Item("B"), new Item("C")] });
    const [item1, item2, item3] = pane.getItems();
    pane.activateItem(item2);
    const item4 = new Item("D");
    pane.addItem(item4);
    assert.deepEqual(pane.getItems(), [item1, item2, item4, item3]);
  });

  it("sets the active item after adding the first item", () => {
    const pane = createPane();
    const item = new Item("A");
    pane.addItem(item);
    assert.equal(pane.getActiveItem(), item);
  });

  it("invokes ::onDidAddItem() observers", () => {
    const pane = createPane({ items: [new Item("A"), new Item("B")] });
    const events = [];
    pane.onDidAddItem((event) => events.push(event));

    const item = new Item("C");
    pane.addItem(item, { index: 1 });
    assert.deepEqual(events, [{ item, index: 1, moved: false }]);
  });

  it("throws an exception if the item is already present on a pane", () => {
    const item = new Item("A");
    const container = createContainer({
      config: lumine.config,
      applicationDelegate: lumine.applicationDelegate,
    });
    const pane1 = container.getActivePane();
    pane1.addItem(item);
    const pane2 = pane1.splitRight();
    assert.throws(() => pane2.addItem(item));
  });

  // The container's registry is what raises that exception, and a move takes
  // the item out of the container without emitting a destroy event. Leaving
  // it registered made the container refuse an item it no longer held, which
  // is what any package moving its own dock item ran into.
  it("takes an item that was moved out of the container, however it comes back", () => {
    const item = new Item("A");
    const container = createContainer({
      config: lumine.config,
      applicationDelegate: lumine.applicationDelegate,
    });
    const pane1 = container.getActivePane();
    pane1.addItem(item);
    const pane2 = pane1.splitRight();

    pane1.removeItem(item, true);
    assert.doesNotThrow(() => pane2.addItem(item));
    assert.deepEqual(pane2.getItems(), [item]);

    // And it is registered again where it landed.
    pane2.removeItem(item, false);
    pane2.addItem(item);
    assert.throws(() => pane1.addItem(item));
  });

  it("throws an exception if the item isn't an object", () => {
    const pane = createPane({ items: [] });
    assert.throws(() => pane.addItem(null));
    assert.throws(() => pane.addItem("foo"));
    assert.throws(() => pane.addItem(1));
  });

  it("destroys any existing pending item", () => {
    const pane = createPane({ items: [] });
    const itemA = new Item("A");
    const itemB = new Item("B");
    const itemC = new Item("C");
    pane.addItem(itemA, { pending: false });
    pane.addItem(itemB, { pending: true });
    pane.addItem(itemC, { pending: false });
    assert.equal(itemB.isDestroyed(), true);
  });

  it("keeps the existing pending item unselected when adding a permanent tab in the background", (t) => {
    const active = new Item("active");
    const preview = new Item("preview");
    const background = new Item("background");
    const pane = createPane({ items: [active] });
    pane.addItem(preview, { pending: true });
    const terminated = t.mock.fn();
    const activeChanged = t.mock.fn();
    pane.onItemDidTerminatePendingState(terminated);
    pane.onDidChangeActiveItem(activeChanged);

    pane.addItem(background, { preservePending: true });

    assert.deepEqual(pane.getItems(), [active, background, preview]);
    assert.equal(pane.getActiveItem(), active);
    assert.equal(pane.getPendingItem(), preview);
    assert.equal(preview.isDestroyed(), false);
    assert.equal(terminated.mock.callCount(), 0);
    assert.equal(activeChanged.mock.callCount(), 0);

    const foreground = new Item("foreground");
    pane.activateItem(foreground, { preservePending: true });
    assert.equal(pane.getActiveItem(), foreground);
    assert.equal(pane.getPendingItem(), preview);
    pane.activateItem(preview, { preservePending: true });
    assert.equal(pane.getActiveItem(), preview);
    assert.equal(pane.getPendingItem(), preview);
  });

  it("still replaces the preview when the incoming item is pending", () => {
    const pane = createPane({ items: [] });
    const previous = new Item("old preview");
    const next = new Item("new preview");
    pane.addItem(previous, { pending: true });

    pane.addItem(next, { pending: true, preservePending: true });

    assert.deepEqual(pane.getItems(), [next]);
    assert.equal(pane.getPendingItem(), next);
    assert.equal(previous.isDestroyed(), true);
  });

  it("adds the new item before destroying any existing pending item", () => {
    const eventOrder = [];

    const pane = createPane({ items: [] });
    const itemA = new Item("A");
    const itemB = new Item("B");
    pane.addItem(itemA, { pending: true });

    pane.onDidAddItem(function ({ item }) {
      if (item === itemB) eventOrder.push("add");
    });

    pane.onDidRemoveItem(function ({ item }) {
      if (item === itemA) eventOrder.push("remove");
    });

    pane.addItem(itemB);

    assert.deepEqual(eventOrder, ["add", "remove"]);
  });

  it("subscribes to be notified when item terminates its pending state", (t) => {
    const fakeDisposable = { dispose: () => {} };
    const spy = t.mock.fn(() => fakeDisposable);

    const pane = createPane({ items: [] });
    const item = { canCopy: () => false, getTitle: () => "", onDidTerminatePendingState: spy };
    pane.addItem(item);

    assert.notEqual(spy.mock.callCount(), 0);
  });

  it("subscribes to be notified when item is destroyed", (t) => {
    const fakeDisposable = { dispose: () => {} };
    const spy = t.mock.fn(() => fakeDisposable);

    const pane = createPane({ items: [] });
    const item = { canCopy: () => false, getTitle: () => "", onDidDestroy: spy };
    pane.addItem(item);

    assert.notEqual(spy.mock.callCount(), 0);
  });
});

describe("::itemForURI(uri)", () => {
  it("returns the item for which a call to .getURI() returns the given uri", () => {
    const pane = createPane({
      items: [new Item("A"), new Item("B"), new Item("C"), new Item("D")],
    });
    const [item1, item2] = pane.getItems();
    item1.uri = "a";
    item2.uri = "b";
    assert.equal(pane.itemForURI("a"), item1);
    assert.equal(pane.itemForURI("b"), item2);
    assert.equal(pane.itemForURI("bogus"), undefined);
  });
});
