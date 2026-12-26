const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { constant } = require("@lumine-code/underscore-plus");
const specClock = require("../../spec/helpers/test-clock")();
const { extend } = require("@lumine-code/underscore-plus");
const { Emitter } = require("@lumine-code/event-kit");
const fs = require("fs");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();
const Pane = require("../../src/pane");
const PaneContainer = require("../../src/pane-container");
const { conditionPromise, timeoutPromise } = require("../../spec/helpers/async-spec-helpers");

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Pane", () => {
  let confirm, showSaveDialog, deserializerDisposable;

  class Item {
    static deserialize({ name, uri }) {
      return new Item(name, uri);
    }

    constructor(name, uri) {
      this.name = name;
      this.uri = uri;
      this.emitter = new Emitter();
      this.destroyed = false;
    }

    getURI() {
      return this.uri;
    }
    getPath() {
      return this.path;
    }
    isEqual(other) {
      return this.name === (other && other.name);
    }
    isPermanentDockItem() {
      return false;
    }
    isDestroyed() {
      return this.destroyed;
    }

    serialize() {
      return { deserializer: "Item", name: this.name, uri: this.uri };
    }

    copy() {
      return new Item(this.name, this.uri);
    }

    destroy() {
      this.destroyed = true;
      return this.emitter.emit("did-destroy");
    }

    onDidDestroy(fn) {
      return this.emitter.on("did-destroy", fn);
    }

    onDidTerminatePendingState(callback) {
      return this.emitter.on("terminate-pending-state", callback);
    }

    terminatePendingState() {
      return this.emitter.emit("terminate-pending-state");
    }

    onDidChange(callback) {
      return this.emitter.on("did-change", callback);
    }

    change() {
      return this.emitter.emit("did-change");
    }
  }

  beforeEach((t) => {
    confirm = t.mock.method(lumine.applicationDelegate, "confirm", () => {});
    showSaveDialog = t.mock.method(lumine.applicationDelegate, "showSaveDialog", () => {});
    deserializerDisposable = lumine.deserializers.add(Item);
  });

  afterEach(() => {
    deserializerDisposable.dispose();
  });

  function paneParams(params) {
    return extend(
      {
        applicationDelegate: lumine.applicationDelegate,
        config: lumine.config,
        deserializerManager: lumine.deserializers,
        notificationManager: lumine.notifications,
      },
      params,
    );
  }

  describe("construction", () => {
    it("sets the active item to the first item", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      assert.equal(pane.getActiveItem(), pane.itemAtIndex(0));
    });

    it("compacts the items array", () => {
      const pane = new Pane(paneParams({ items: [undefined, new Item("A"), null, new Item("B")] }));
      assert.equal(pane.getItems().length, 2);
      assert.equal(pane.getActiveItem(), pane.itemAtIndex(0));
    });
  });

  describe("::onDidChangeActive() before container assignment", () => {
    it("observes activation after the pane receives its container", () => {
      const pane = new Pane(paneParams());
      const container = new PaneContainer(paneParams());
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
      const pane = new Pane(paneParams());
      const container = new PaneContainer(paneParams());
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
      container = new PaneContainer({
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
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const [item1, item2] = pane.getItems();
      const item3 = new Item("C");
      pane.addItem(item3, { index: 1 });
      assert.deepEqual(pane.getItems(), [item1, item3, item2]);
    });

    it("adds the item after the active item if no index is provided", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
      const [item1, item2, item3] = pane.getItems();
      pane.activateItem(item2);
      const item4 = new Item("D");
      pane.addItem(item4);
      assert.deepEqual(pane.getItems(), [item1, item2, item4, item3]);
    });

    it("sets the active item after adding the first item", () => {
      const pane = new Pane(paneParams());
      const item = new Item("A");
      pane.addItem(item);
      assert.equal(pane.getActiveItem(), item);
    });

    it("invokes ::onDidAddItem() observers", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const events = [];
      pane.onDidAddItem((event) => events.push(event));

      const item = new Item("C");
      pane.addItem(item, { index: 1 });
      assert.deepEqual(events, [{ item, index: 1, moved: false }]);
    });

    it("throws an exception if the item is already present on a pane", () => {
      const item = new Item("A");
      const container = new PaneContainer({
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
      const container = new PaneContainer({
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
      const pane = new Pane(paneParams({ items: [] }));
      assert.throws(() => pane.addItem(null));
      assert.throws(() => pane.addItem("foo"));
      assert.throws(() => pane.addItem(1));
    });

    it("destroys any existing pending item", () => {
      const pane = new Pane(paneParams({ items: [] }));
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
      const pane = new Pane(paneParams({ items: [active] }));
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
      const pane = new Pane(paneParams({ items: [] }));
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

      const pane = new Pane(paneParams({ items: [] }));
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

      const pane = new Pane(paneParams({ items: [] }));
      const item = { canCopy: () => false, getTitle: () => "", onDidTerminatePendingState: spy };
      pane.addItem(item);

      assert.notEqual(spy.mock.callCount(), 0);
    });

    it("subscribes to be notified when item is destroyed", (t) => {
      const fakeDisposable = { dispose: () => {} };
      const spy = t.mock.fn(() => fakeDisposable);

      const pane = new Pane(paneParams({ items: [] }));
      const item = { canCopy: () => false, getTitle: () => "", onDidDestroy: spy };
      pane.addItem(item);

      assert.notEqual(spy.mock.callCount(), 0);
    });
  });

  describe("::activateItem(item)", () => {
    let pane = null;

    beforeEach(() => {
      pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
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
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const [itemA] = pane.getItems();
      pane.activateItem(itemA);
      assert.equal(pane.getPendingItem(), null);
      pane.togglePendingItem();
      assert.equal(pane.getPendingItem(), itemA);
    });

    it("clears the pending item when the active item is already pending", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const [itemA] = pane.getItems();
      pane.activateItem(itemA);
      pane.setPendingItem(itemA);
      pane.togglePendingItem();
      assert.equal(pane.getPendingItem(), null);
    });

    it("clears the pending item once a re-pended item changes", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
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
      const pane = new Pane(paneParams({ items: [new Item("A")] }));
      const [itemA] = pane.getItems();
      const becamePending = [];
      pane.onItemDidBecomePendingState((item) => becamePending.push(item));
      pane.setPendingItem(itemA);
      assert.deepEqual(becamePending, [itemA]);
    });

    it("is not called when the pending item is cleared", (t) => {
      const pane = new Pane(paneParams({ items: [new Item("A")] }));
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
      const pane = new Pane(
        paneParams({
          items: [new Item("A"), new Item("B"), new Item("C"), new Item("D"), new Item("E")],
        }),
      );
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
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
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
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
      const [item1, , item3] = pane.getItems();

      assert.equal(pane.getActiveItem(), item1);
      pane.activateLastItem();
      assert.equal(pane.getActiveItem(), item3);
    });
  });

  describe("::moveItemRight() and ::moveItemLeft()", () => {
    it("moves the active item to the right and left, without looping around at either end", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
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
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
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

  describe("::destroyItem(item)", () => {
    let pane, item1, item2, item3;

    beforeEach(() => {
      pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
      [item1, item2, item3] = pane.getItems();
    });

    it("removes the item from the items list and destroys it", () => {
      assert.equal(pane.getActiveItem(), item1);
      pane.destroyItem(item2);
      assert.equal(pane.getItems().includes(item2), false);
      assert.equal(item2.isDestroyed(), true);
      assert.equal(pane.getActiveItem(), item1);

      pane.destroyItem(item1);
      assert.equal(pane.getItems().includes(item1), false);
      assert.equal(item1.isDestroyed(), true);
    });

    it("removes the item from the itemStack", () => {
      pane.itemStack = [item2, item3, item1];

      pane.activateItem(item1);
      assert.equal(pane.getActiveItem(), item1);
      pane.destroyItem(item3);
      assert.deepEqual(pane.itemStack, [item2, item1]);
      assert.equal(pane.getActiveItem(), item1);

      pane.destroyItem(item1);
      assert.deepEqual(pane.itemStack, [item2]);
      assert.equal(pane.getActiveItem(), item2);

      pane.destroyItem(item2);
      assert.deepEqual(pane.itemStack, []);
      assert.equal(pane.getActiveItem(), undefined);
    });

    it("does nothing if prevented", () => {
      const container = new PaneContainer({
        config: lumine.config,
        deserializerManager: lumine.deserializers,
        applicationDelegate: lumine.applicationDelegate,
      });

      pane.setContainer(container);
      container.onWillDestroyPaneItem((e) => e.prevent());
      pane.itemStack = [item2, item3, item1];

      pane.activateItem(item1);
      assert.equal(pane.getActiveItem(), item1);
      pane.destroyItem(item3);
      assert.deepEqual(pane.itemStack, [item2, item3, item1]);
      assert.equal(pane.getActiveItem(), item1);

      pane.destroyItem(item1);
      assert.deepEqual(pane.itemStack, [item2, item3, item1]);
      assert.equal(pane.getActiveItem(), item1);

      pane.destroyItem(item2);
      assert.deepEqual(pane.itemStack, [item2, item3, item1]);
      assert.equal(pane.getActiveItem(), item1);
    });

    it("invokes ::onWillDestroyItem() and PaneContainer::onWillDestroyPaneItem observers before destroying the item", async () => {
      specClock.useRealClock();
      pane.container = new PaneContainer({ config: lumine.config, confirm });
      const events = [];

      pane.onWillDestroyItem(async (event) => {
        assert.equal(item2.isDestroyed(), false);
        await timeoutPromise(50);
        assert.equal(item2.isDestroyed(), false);
        events.push(["will-destroy-item", event]);
      });

      pane.container.onWillDestroyPaneItem(async (event) => {
        assert.equal(item2.isDestroyed(), false);
        await timeoutPromise(50);
        assert.equal(item2.isDestroyed(), false);
        events.push(["will-destroy-pane-item", event]);
      });

      await pane.destroyItem(item2);
      assert.equal(item2.isDestroyed(), true);

      assert.deepEqual(events[0][0], "will-destroy-item");
      assert.deepEqual(events[0][1].item, item2);
      assert.deepEqual(events[0][1].index, 1);

      assert.deepEqual(events[1][0], "will-destroy-pane-item");
      assert.deepEqual(events[1][1].item, item2);
      assert.deepEqual(events[1][1].index, 1);
      assert.deepEqual(typeof events[1][1].prevent, "function");
      assert.deepEqual(events[1][1].pane, pane);
    });

    for (const waitFor of ["listener", "save prompt"]) {
      it(`does not destroy an item moved to another pane during an asynchronous ${waitFor}`, async (t) => {
        let resumeDestroy;
        const pending = new Promise((resolve) => {
          resumeDestroy = resolve;
        });
        const subscription = waitFor === "listener" ? pane.onWillDestroyItem(() => pending) : null;
        if (waitFor === "save prompt") {
          t.mock.method(pane, "shouldPromptToSaveItem", () => true);
          t.mock.method(pane, "promptToSaveItem", () => pending);
        }
        const destination = new Pane(paneParams());
        const closing = pane.destroyItem(item2);
        pane.moveItemToPane(item2, destination, 0);
        resumeDestroy(true);

        assert.equal(await closing, false);
        assert.equal(item2.isDestroyed(), false);
        assert.deepEqual(pane.getItems(), [item1, item3]);
        assert.deepEqual(destination.getItems(), [item2]);
        subscription?.dispose();
        destination.destroy();
      });
    }

    it("does not destroy an item again after it was destroyed while a close listener awaited", async (t) => {
      let resumeDestroy;
      const subscription = pane.onWillDestroyItem(
        () =>
          new Promise((resolve) => {
            resumeDestroy = resolve;
          }),
      );
      const destroy = t.mock.method(item2, "destroy");
      const closing = pane.destroyItem(item2);
      item2.destroy();
      resumeDestroy();

      assert.equal(await closing, false);
      assert.equal(destroy.mock.callCount(), 1);
      assert.deepEqual(pane.getItems(), [item1, item3]);
      subscription.dispose();
    });

    it("invokes ::onWillRemoveItem() observers", () => {
      const events = [];
      pane.onWillRemoveItem((event) => events.push(event));
      pane.destroyItem(item2);
      assert.deepEqual(events, [{ item: item2, index: 1, moved: false, destroyed: true }]);
    });

    it("invokes ::onDidRemoveItem() observers", () => {
      const events = [];
      pane.onDidRemoveItem((event) => events.push(event));
      pane.destroyItem(item2);
      assert.deepEqual(events, [{ item: item2, index: 1, moved: false, destroyed: true }]);
    });

    describe("when the destroyed item is the active item and is the first item", () => {
      it("activates the next item", () => {
        assert.equal(pane.getActiveItem(), item1);
        pane.destroyItem(item1);
        assert.equal(pane.getActiveItem(), item2);
      });
    });

    describe("when the destroyed item is the active item and is not the first item", () => {
      beforeEach(() => {
        return pane.activateItem(item2);
      });

      it("activates the previous item", () => {
        assert.equal(pane.getActiveItem(), item2);
        pane.destroyItem(item2);
        assert.equal(pane.getActiveItem(), item1);
      });
    });

    describe("if the item is modified", () => {
      let itemURI = null;

      beforeEach((t) => {
        item1.shouldPromptToSave = () => true;
        item1.save = t.mock.fn();
        item1.saveAs = t.mock.fn();
        item1.getURI = () => itemURI;
      });

      describe("if the [Save] option is selected", () => {
        describe("when the item has a uri", () => {
          it("saves the item before destroying it", async () => {
            itemURI = "test";
            confirm.mock.mockImplementation(constant(Promise.resolve(0)));

            const success = await pane.destroyItem(item1);
            assert.notEqual(item1.save.mock.callCount(), 0);
            assert.equal(pane.getItems().includes(item1), false);
            assert.equal(item1.isDestroyed(), true);
            assert.equal(success, true);
          });
        });

        describe("when the item has no uri", () => {
          it("presents a save-as dialog, then saves the item with the given uri before removing and destroying it", async () => {
            specClock.useRealClock();

            itemURI = null;

            showSaveDialog.mock.mockImplementation(
              constant(Promise.resolve({ canceled: false, filePath: "/selected/path" })),
            );
            confirm.mock.mockImplementation(constant(Promise.resolve(0)));

            const success = await pane.destroyItem(item1);
            assert.deepEqual(showSaveDialog.mock.calls.at(-1).arguments[0], {});

            await conditionPromise(() => item1.saveAs.mock.callCount() === 1);
            assert.ok(
              item1.saveAs.mock.calls.some((call) =>
                isDeepStrictEqual(call.arguments, ["/selected/path"]),
              ),
            );
            assert.equal(pane.getItems().includes(item1), false);
            assert.equal(item1.isDestroyed(), true);
            assert.equal(success, true);
          });
        });
      });

      describe("if the [Don't Save] option is selected", () => {
        it("removes and destroys the item without saving it", async () => {
          confirm.mock.mockImplementation(constant(Promise.resolve(2)));

          const success = await pane.destroyItem(item1);
          assert.equal(item1.save.mock.callCount(), 0);
          assert.equal(pane.getItems().includes(item1), false);
          assert.equal(item1.isDestroyed(), true);
          assert.equal(success, true);
        });
      });

      describe("if the [Cancel] option is selected", () => {
        it("does not save, remove, or destroy the item", async () => {
          confirm.mock.mockImplementation(constant(Promise.resolve(1)));

          const success = await pane.destroyItem(item1);
          assert.equal(item1.save.mock.callCount(), 0);
          assert.equal(pane.getItems().includes(item1), true);
          assert.equal(item1.isDestroyed(), false);
          assert.equal(success, false);
        });
      });

      describe("when force=true", () => {
        it("destroys the item immediately", async () => {
          const success = await pane.destroyItem(item1, true);
          assert.equal(item1.save.mock.callCount(), 0);
          assert.equal(pane.getItems().includes(item1), false);
          assert.equal(item1.isDestroyed(), true);
          assert.equal(success, true);
        });
      });
    });

    it("prompts for a generic saveable item with a dirty file state", async (t) => {
      item1.getFileState = () => "modified";
      item1.getURI = () => "test";
      item1.save = t.mock.fn();
      confirm.mock.mockImplementation(constant(Promise.resolve(2)));

      assert.equal(await pane.destroyItem(item1), true);
      assert.notEqual(confirm.mock.callCount(), 0);
      assert.equal(item1.save.mock.callCount(), 0);
    });

    it("keeps a text editor open if it changes while saving before close", async (t) => {
      specClock.useRealClock();
      const file = path.join(temp.mkdirSync("lumine-close-during-save-"), "file.txt");
      fs.writeFileSync(file, "original");
      const editor = await lumine.workspace.open(file);
      editor.shouldPromptToSave.mock.restore();
      const destination = lumine.workspace.paneForItem(editor);
      t.mock.method(destination.getContainer().getWindow(), "confirm", async () => 0);
      editor.setText("snapshot");

      const store = editor.getBuffer().buffer;
      const save = store.save.bind(store);
      const written = Promise.withResolvers();
      const finish = Promise.withResolvers();
      t.mock.method(store, "save", async (...args) => {
        const result = await save(...args);
        written.resolve();
        await finish.promise;
        return result;
      });

      const closing = destination.destroyItem(editor);
      try {
        await written.promise;
        assert.equal(fs.readFileSync(file, "utf8"), "snapshot");
        editor.setText("newer edit");
      } finally {
        finish.resolve();
      }

      assert.equal(await closing, false);
      assert.ok(destination.getItems().includes(editor));
      if (editor.isDestroyed()) return;
      assert.equal(editor.getFileState(), "modified");
      assert.equal(editor.getText(), "newer edit");

      assert.equal(await destination.destroyItem(editor), true);
      assert.equal(fs.readFileSync(file, "utf8"), "newer edit");
    });

    it("keeps a tab open when its deferred save is cancelled in the conflict dialog", async (t) => {
      lumine.config.set("core.promptOnSaveConflictedFile", true);
      const reportError = t.mock.method(pane, "handleSaveError", () => {});
      const started = Promise.withResolvers();
      const pendingEdit = Promise.withResolvers();
      let fileState = "unmodified";
      const write = t.mock.fn();
      item1.getURI = () => "test";
      item1.shouldPromptToSave = () => true;
      item1.getFileState = () => fileState;
      item1.save = t.mock.fn();
      item1.saveWithPreflight = async (beforeSave) => {
        started.resolve();
        await pendingEdit.promise;
        await beforeSave();
        write();
      };
      confirm.mock.mockImplementation(
        (
          (values) => () =>
            values.shift()
        )([Promise.resolve(0), Promise.resolve(1)]),
      );

      const closing = pane.destroyItem(item1);
      await started.promise;
      assert.equal(confirm.mock.callCount(), 1);
      fileState = "conflicted";
      pendingEdit.resolve();
      assert.equal(await closing, false);
      assert.equal(confirm.mock.callCount(), 2);
      assert.ok(pane.getItems().includes(item1));
      assert.equal(write.mock.callCount(), 0);
      assert.equal(reportError.mock.callCount(), 0);
    });

    it("reports a deferred save write failure and keeps the tab open", async (t) => {
      const addWarning = t.mock.method(lumine.notifications, "addWarning", () => {});
      const error = new Error("Unable to write the image");
      item1.getURI = () => "test";
      item1.shouldPromptToSave = () => true;
      item1.save = t.mock.fn();
      item1.saveWithPreflight = t.mock.fn(async () => {
        throw error;
      });
      confirm.mock.mockImplementation(async () => 0);

      assert.equal(await pane.destroyItem(item1), false);
      assert.equal(confirm.mock.callCount(), 1);
      assert.equal(showSaveDialog.mock.callCount(), 0);
      assert.deepEqual(
        addWarning.mock.calls.map((call) => call.arguments),
        [
          [
            "Unable to save file",
            {
              detail: error.message,
            },
          ],
        ],
      );
      assert.ok(pane.getItems().includes(item1));
    });

    it("keeps an opted-in untitled tab open when Save As returns false", async (t) => {
      item1.getURI = () => null;
      item1.shouldPromptToSave = () => true;
      item1.saveWithPreflight = t.mock.fn();
      item1.saveAs = t.mock.fn(async () => false);
      confirm.mock.mockImplementation(async () => 0);
      showSaveDialog.mock.mockImplementation(async () => ({ filePath: "selected.png" }));

      assert.equal(await pane.destroyItem(item1), false);
      assert.equal(item1.saveWithPreflight.mock.callCount(), 0);
      assert.deepEqual(
        item1.saveAs.mock.calls.map((call) => call.arguments),
        [["selected.png"]],
      );
      assert.ok(pane.getItems().includes(item1));
    });

    it("does not prompt for a read-only item in the removed state", async () => {
      item1.getFileState = () => "removed";

      assert.equal(await pane.destroyItem(item1), true);
      assert.equal(confirm.mock.callCount(), 0);
    });

    it("does not prompt for a dirty generic item when prompting is disabled", async (t) => {
      lumine.config.set("core.promptOnCloseDirtyBuffer", false);
      item1.getFileState = () => "conflicted";
      item1.getURI = () => "test";
      item1.save = t.mock.fn();

      assert.equal(await pane.destroyItem(item1), true);
      assert.equal(confirm.mock.callCount(), 0);
      assert.equal(item1.save.mock.callCount(), 0);
    });

    describe("when the last item is destroyed", () => {
      describe("when the 'core.destroyEmptyPanes' config option is false (the default)", () => {
        it("does not destroy the pane, but leaves it in place with empty items", () => {
          assert.equal(lumine.config.get("core.destroyEmptyPanes"), false);
          for (let item of pane.getItems()) {
            pane.destroyItem(item);
          }
          assert.equal(pane.isDestroyed(), false);
          assert.equal(pane.getActiveItem(), undefined);
          assert.doesNotThrow(() => pane.saveActiveItem());
          assert.doesNotThrow(() => pane.saveActiveItemAs());
        });
      });

      describe("when the 'core.destroyEmptyPanes' config option is true", () => {
        it("destroys the pane", () => {
          lumine.config.set("core.destroyEmptyPanes", true);
          for (let item of pane.getItems()) {
            pane.destroyItem(item);
          }
          assert.equal(pane.isDestroyed(), true);
        });
      });
    });

    describe("when passed a permanent dock item", () => {
      it("doesn't destroy the item", async (t) => {
        t.mock.method(item1, "isPermanentDockItem", () => true);
        const success = await pane.destroyItem(item1);
        assert.equal(pane.getItems().includes(item1), true);
        assert.equal(item1.isDestroyed(), false);
        assert.equal(success, false);
      });

      it("destroy the item if force=true", async (t) => {
        t.mock.method(item1, "isPermanentDockItem", () => true);
        const success = await pane.destroyItem(item1, true);
        assert.equal(pane.getItems().includes(item1), false);
        assert.equal(item1.isDestroyed(), true);
        assert.equal(success, true);
      });
    });
  });

  describe("::destroyActiveItem()", () => {
    it("destroys the active item", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const activeItem = pane.getActiveItem();
      pane.destroyActiveItem();
      assert.equal(activeItem.isDestroyed(), true);
      assert.equal(pane.getItems().includes(activeItem), false);
    });

    it("does not throw an exception if there are no more items", () => {
      const pane = new Pane(paneParams());
      pane.destroyActiveItem();
    });
  });

  describe("::destroyItems()", () => {
    it("destroys all items", async () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
      const [item1, item2, item3] = pane.getItems();

      await pane.destroyItems();
      assert.equal(item1.isDestroyed(), true);
      assert.equal(item2.isDestroyed(), true);
      assert.equal(item3.isDestroyed(), true);
      assert.deepEqual(pane.getItems(), []);
    });
  });

  describe("::observeItems()", () => {
    it("invokes the observer with all current and future items", () => {
      const pane = new Pane(paneParams({ items: [new Item(), new Item()] }));
      const [item1, item2] = pane.getItems();

      const observed = [];
      pane.observeItems((item) => observed.push(item));

      const item3 = new Item();
      pane.addItem(item3);

      assert.deepEqual(observed, [item1, item2, item3]);
    });
  });

  describe("when an item emits a destroyed event", () => {
    it("removes it from the list of items", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
      const [item1, , item3] = pane.getItems();
      pane.itemAtIndex(1).destroy();
      assert.deepEqual(pane.getItems(), [item1, item3]);
    });
  });

  describe("::destroyInactiveItems()", () => {
    it("destroys all items but the active item", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
      const [, item2] = pane.getItems();
      pane.activateItem(item2);
      pane.destroyInactiveItems();
      assert.deepEqual(pane.getItems(), [item2]);
    });
  });

  describe("::saveActiveItem()", () => {
    let pane;

    beforeEach(() => {
      pane = new Pane(paneParams({ items: [new Item("A")] }));
      showSaveDialog.mock.mockImplementation(
        constant(Promise.resolve({ canceled: false, filePath: "/selected/path" })),
      );
    });

    for (const method of ["saveItem", "saveItemAs"]) {
      it(`does not repeat a throwing ${method} continuation as a write failure`, async (t) => {
        const item = pane.getActiveItem();
        item.uri = "test://continuation";
        item.save = item.saveAs = () => true;
        const continuation = t.mock.fn(() => {
          throw new Error("continuation failed");
        });
        await assert.rejects(pane[method](item, continuation), { message: "continuation failed" });
        assert.deepEqual(
          continuation.mock.calls.map((call) => call.arguments),
          [[]],
        );
      });
    }

    describe("when the active item has a uri", () => {
      beforeEach(() => {
        pane.getActiveItem().uri = "test";
      });

      describe("when the active item has a save method", () => {
        it("saves the current item", (t) => {
          pane.getActiveItem().save = t.mock.fn();
          pane.saveActiveItem();
          assert.notEqual(pane.getActiveItem().save.mock.callCount(), 0);
        });
      });

      describe("when the current item has no save method", () => {
        it("does nothing", () => {
          assert.equal(pane.getActiveItem().save, undefined);
          pane.saveActiveItem();
        });
      });
    });

    describe("when the current item has no uri", () => {
      describe("when the current item has a saveAs method", () => {
        it("opens a save dialog and saves the current item as the selected path", async (t) => {
          pane.getActiveItem().saveAs = t.mock.fn();
          await pane.saveActiveItem();
          assert.deepEqual(showSaveDialog.mock.calls.at(-1).arguments[0], {});
          assert.ok(
            pane
              .getActiveItem()
              .saveAs.mock.calls.some((call) =>
                isDeepStrictEqual(call.arguments, ["/selected/path"]),
              ),
          );
        });
      });

      describe("when the current item has no saveAs method", () => {
        it("does nothing", async () => {
          assert.equal(pane.getActiveItem().saveAs, undefined);
          await pane.saveActiveItem();
          assert.equal(showSaveDialog.mock.callCount(), 0);
        });
      });

      it("does nothing if the user cancels choosing a path", async (t) => {
        pane.getActiveItem().saveAs = t.mock.fn();
        showSaveDialog.mock.mockImplementation(constant(Promise.resolve({ canceled: true })));
        await pane.saveActiveItem();
        assert.equal(pane.getActiveItem().saveAs.mock.callCount(), 0);
      });
    });

    describe("when the item's saveAs rejects with a well-known IO error", () => {
      it("creates a notification", async () => {
        pane.getActiveItem().saveAs = () => {
          const error = new Error("EACCES, permission denied '/foo'");
          error.path = "/foo";
          error.code = "EACCES";
          return Promise.reject(error);
        };

        const { promise, resolve } = Promise.withResolvers();
        const subscription = lumine.notifications.onDidAddNotification(resolve);
        try {
          pane.saveActiveItem();
          const notification = await promise;
          assert.equal(notification.getType(), "warning");
          assert.equal(notification.getMessage(), "Unable to save file");
          assert.equal(notification.getDetail(), "Path: /foo\nEACCES, permission denied '/foo'");
        } finally {
          subscription.dispose();
        }
      });
    });

    describe("when the item's saveAs throws a well-known IO error", () => {
      it("creates a notification", async () => {
        pane.getActiveItem().saveAs = () => {
          const error = new Error("EACCES, permission denied '/foo'");
          error.path = "/foo";
          error.code = "EACCES";
          throw error;
        };

        const { promise, resolve } = Promise.withResolvers();
        const subscription = lumine.notifications.onDidAddNotification(resolve);
        try {
          pane.saveActiveItem();
          const notification = await promise;
          assert.equal(notification.getType(), "warning");
          assert.equal(notification.getMessage(), "Unable to save file");
          assert.equal(notification.getDetail(), "Path: /foo\nEACCES, permission denied '/foo'");
        } finally {
          subscription.dispose();
        }
      });
    });
  });

  describe("::saveActiveItemAs()", () => {
    let pane = null;

    beforeEach(() => {
      pane = new Pane(paneParams({ items: [new Item("A")] }));
      showSaveDialog.mock.mockImplementation(
        constant(Promise.resolve({ canceled: false, filePath: "/selected/path" })),
      );
    });

    describe("when the current item has a saveAs method", () => {
      it("opens the save dialog and calls saveAs on the item with the selected path", async (t) => {
        specClock.useRealClock();

        pane.getActiveItem().path = __filename;
        pane.getActiveItem().saveAs = t.mock.fn();
        pane.saveActiveItemAs();
        assert.deepEqual(showSaveDialog.mock.calls.at(-1).arguments[0], {
          defaultPath: __filename,
        });

        await conditionPromise(() => pane.getActiveItem().saveAs.mock.callCount() === 1);
        assert.ok(
          pane
            .getActiveItem()
            .saveAs.mock.calls.some((call) =>
              isDeepStrictEqual(call.arguments, ["/selected/path"]),
            ),
        );
      });
    });

    for (const changed of ["path", "revision"]) {
      it(`cancels an opted-in Save As if the item ${changed} changes during the dialog`, async (t) => {
        const item = pane.getActiveItem();
        const dialog = Promise.withResolvers();
        const nextAction = t.mock.fn();
        let revision = 0;
        item.path = "original.png";
        item.getPaneItemRevision = () => revision;
        item.saveWithPreflight = t.mock.fn();
        item.saveAs = t.mock.fn();
        showSaveDialog.mock.mockImplementation(() => dialog.promise);

        const saving = pane.saveActiveItemAs(nextAction);
        assert.deepEqual(
          showSaveDialog.mock.calls.map((call) => call.arguments),
          [[{ defaultPath: "original.png" }]],
        );
        if (changed === "path") item.path = "other.png";
        else revision++;
        dialog.resolve({ filePath: "chosen.png" });
        await saving;

        assert.equal(item.saveAs.mock.callCount(), 0);
        assert.equal(nextAction.mock.callCount(), 1);
        assert.ok(nextAction.mock.calls.at(-1).arguments[0] instanceof Pane.SaveCancelledError);
      });
    }

    describe("when the current item does not have a saveAs method", () => {
      it("does nothing", () => {
        assert.equal(pane.getActiveItem().saveAs, undefined);
        pane.saveActiveItemAs();
        assert.equal(showSaveDialog.mock.callCount(), 0);
      });
    });

    describe("when the item's saveAs method throws a well-known IO error", () => {
      it("creates a notification", async () => {
        pane.getActiveItem().saveAs = () => {
          const error = new Error("EACCES, permission denied '/foo'");
          error.path = "/foo";
          error.code = "EACCES";
          return Promise.reject(error);
        };

        const { promise, resolve } = Promise.withResolvers();
        const subscription = lumine.notifications.onDidAddNotification(resolve);
        try {
          pane.saveActiveItemAs();
          const notification = await promise;
          assert.equal(notification.getType(), "warning");
          assert.equal(notification.getMessage(), "Unable to save file");
          assert.equal(notification.getDetail(), "Path: /foo\nEACCES, permission denied '/foo'");
        } finally {
          subscription.dispose();
        }
      });
    });
  });

  describe("::itemForURI(uri)", () => {
    it("returns the item for which a call to .getURI() returns the given uri", () => {
      const pane = new Pane(
        paneParams({
          items: [new Item("A"), new Item("B"), new Item("C"), new Item("D")],
        }),
      );
      const [item1, item2] = pane.getItems();
      item1.uri = "a";
      item2.uri = "b";
      assert.equal(pane.itemForURI("a"), item1);
      assert.equal(pane.itemForURI("b"), item2);
      assert.equal(pane.itemForURI("bogus"), undefined);
    });
  });

  describe("::moveItem(item, index)", () => {
    let pane, item1, item2, item3, item4;

    beforeEach(() => {
      pane = new Pane(
        paneParams({
          items: [new Item("A"), new Item("B"), new Item("C"), new Item("D")],
        }),
      );
      [item1, item2, item3, item4] = pane.getItems();
    });

    it("moves the item to the given index and invokes ::onDidMoveItem observers", () => {
      pane.moveItem(item1, 2);
      assert.deepEqual(pane.getItems(), [item2, item3, item1, item4]);

      pane.moveItem(item2, 3);
      assert.deepEqual(pane.getItems(), [item3, item1, item4, item2]);

      pane.moveItem(item2, 1);
      assert.deepEqual(pane.getItems(), [item3, item2, item1, item4]);
    });

    it("invokes ::onDidMoveItem() observers", () => {
      const events = [];
      pane.onDidMoveItem((event) => events.push(event));

      pane.moveItem(item1, 2);
      pane.moveItem(item2, 3);
      assert.deepEqual(events, [
        { item: item1, oldIndex: 0, newIndex: 2 },
        { item: item2, oldIndex: 0, newIndex: 3 },
      ]);
    });
  });

  describe("::moveItemToPane(item, pane, index)", () => {
    let container, pane1, pane2;
    let item1, item2, item3, item4, item5;

    beforeEach(() => {
      container = new PaneContainer({ config: lumine.config, confirm });
      pane1 = container.getActivePane();
      pane1.addItems([new Item("A"), new Item("B"), new Item("C")]);
      pane2 = pane1.splitRight({ items: [new Item("D"), new Item("E")] });
      [item1, item2, item3] = pane1.getItems();
      [item4, item5] = pane2.getItems();
    });

    it("moves the item to the given pane at the given index", () => {
      pane1.moveItemToPane(item2, pane2, 1);
      assert.deepEqual(pane1.getItems(), [item1, item3]);
      assert.deepEqual(pane2.getItems(), [item4, item2, item5]);
    });

    it("invokes ::onWillRemoveItem() observers", () => {
      const events = [];
      pane1.onWillRemoveItem((event) => events.push(event));
      pane1.moveItemToPane(item2, pane2, 1);

      assert.deepEqual(events, [{ item: item2, index: 1, moved: true, destroyed: false }]);
    });

    it("invokes ::onDidRemoveItem() observers", () => {
      const events = [];
      pane1.onDidRemoveItem((event) => events.push(event));
      pane1.moveItemToPane(item2, pane2, 1);

      assert.deepEqual(events, [{ item: item2, index: 1, moved: true, destroyed: false }]);
    });

    it("does not invoke ::onDidAddPaneItem observers on the container", () => {
      const addedItems = [];
      container.onDidAddPaneItem((item) => addedItems.push(item));
      pane1.moveItemToPane(item2, pane2, 1);
      assert.deepEqual(addedItems, []);
    });

    describe("when the moved item the last item in the source pane", () => {
      beforeEach(() => {
        return item5.destroy();
      });

      describe("when the 'core.destroyEmptyPanes' config option is false (the default)", () => {
        it("does not destroy the pane or the item", () => {
          pane2.moveItemToPane(item4, pane1, 0);
          assert.equal(pane2.isDestroyed(), false);
          assert.equal(item4.isDestroyed(), false);
        });
      });

      describe("when the 'core.destroyEmptyPanes' config option is true", () => {
        it("destroys the pane, but not the item", () => {
          lumine.config.set("core.destroyEmptyPanes", true);
          pane2.moveItemToPane(item4, pane1, 0);
          assert.equal(pane2.isDestroyed(), true);
          assert.equal(item4.isDestroyed(), false);
        });
      });
    });

    describe("when the item being moved is pending", () => {
      it("is made permanent in the new pane", () => {
        const item6 = new Item("F");
        pane1.addItem(item6, { pending: true });
        assert.deepEqual(pane1.getPendingItem(), item6);
        pane1.moveItemToPane(item6, pane2, 0);
        assert.notDeepEqual(pane2.getPendingItem(), item6);
      });
    });

    describe("when the target pane has a pending item", () => {
      it("does not destroy the pending item", () => {
        const item6 = new Item("F");
        pane1.addItem(item6, { pending: true });
        assert.deepEqual(pane1.getPendingItem(), item6);
        pane2.moveItemToPane(item5, pane1, 0);
        assert.deepEqual(pane1.getPendingItem(), item6);
      });
    });
  });

  describe("split methods", () => {
    let pane1, item1, container;

    beforeEach(() => {
      container = new PaneContainer({
        config: lumine.config,
        confirm,
        deserializerManager: lumine.deserializers,
      });
      pane1 = container.getActivePane();
      item1 = new Item("A");
      pane1.addItem(item1);
    });

    describe("::splitLeft(params)", () => {
      describe("when the parent is the container root", () => {
        it("replaces itself with a row and inserts a new pane to the left of itself", () => {
          const pane2 = pane1.splitLeft({ items: [new Item("B")] });
          const pane3 = pane1.splitLeft({ items: [new Item("C")] });
          assert.equal(container.root.orientation, "horizontal");
          assert.deepEqual(container.root.children, [pane2, pane3, pane1]);
        });
      });

      describe("when the parent is a column", () => {
        it("replaces itself with a row and inserts a new pane to the left of itself", () => {
          pane1.splitDown();
          const pane2 = pane1.splitLeft({ items: [new Item("B")] });
          const pane3 = pane1.splitLeft({ items: [new Item("C")] });
          const row = container.root.children[0];
          assert.equal(row.orientation, "horizontal");
          assert.deepEqual(row.children, [pane2, pane3, pane1]);
        });
      });
    });

    describe("::splitRight(params)", () => {
      describe("when the parent is the container root", () => {
        it("replaces itself with a row and inserts a new pane to the right of itself", () => {
          const pane2 = pane1.splitRight({ items: [new Item("B")] });
          const pane3 = pane1.splitRight({ items: [new Item("C")] });
          assert.equal(container.root.orientation, "horizontal");
          assert.deepEqual(container.root.children, [pane1, pane3, pane2]);
        });
      });

      describe("when `activate: false` is passed in the params", () => {
        it("creates the new pane without activating it", () => {
          pane1.activate();
          const pane2 = pane1.splitRight({ activate: false });
          assert.ok(container.root.children.includes(pane2));
          assert.equal(container.getActivePane(), pane1);
        });
      });

      describe("when the parent is a column", () => {
        it("replaces itself with a row and inserts a new pane to the right of itself", () => {
          pane1.splitDown();
          const pane2 = pane1.splitRight({ items: [new Item("B")] });
          const pane3 = pane1.splitRight({ items: [new Item("C")] });
          const row = container.root.children[0];
          assert.equal(row.orientation, "horizontal");
          assert.deepEqual(row.children, [pane1, pane3, pane2]);
        });
      });
    });

    describe("::splitUp(params)", () => {
      describe("when the parent is the container root", () => {
        it("replaces itself with a column and inserts a new pane above itself", () => {
          const pane2 = pane1.splitUp({ items: [new Item("B")] });
          const pane3 = pane1.splitUp({ items: [new Item("C")] });
          assert.equal(container.root.orientation, "vertical");
          assert.deepEqual(container.root.children, [pane2, pane3, pane1]);
        });
      });

      describe("when the parent is a row", () => {
        it("replaces itself with a column and inserts a new pane above itself", () => {
          pane1.splitRight();
          const pane2 = pane1.splitUp({ items: [new Item("B")] });
          const pane3 = pane1.splitUp({ items: [new Item("C")] });
          const column = container.root.children[0];
          assert.equal(column.orientation, "vertical");
          assert.deepEqual(column.children, [pane2, pane3, pane1]);
        });
      });
    });

    describe("::splitDown(params)", () => {
      describe("when the parent is the container root", () => {
        it("replaces itself with a column and inserts a new pane below itself", () => {
          const pane2 = pane1.splitDown({ items: [new Item("B")] });
          const pane3 = pane1.splitDown({ items: [new Item("C")] });
          assert.equal(container.root.orientation, "vertical");
          assert.deepEqual(container.root.children, [pane1, pane3, pane2]);
        });
      });

      describe("when the parent is a row", () => {
        it("replaces itself with a column and inserts a new pane below itself", () => {
          pane1.splitRight();
          const pane2 = pane1.splitDown({ items: [new Item("B")] });
          const pane3 = pane1.splitDown({ items: [new Item("C")] });
          const column = container.root.children[0];
          assert.equal(column.orientation, "vertical");
          assert.deepEqual(column.children, [pane1, pane3, pane2]);
        });
      });
    });

    it("activates the new pane", () => {
      assert.equal(pane1.isActive(), true);
      const pane2 = pane1.splitRight();
      assert.equal(pane1.isActive(), false);
      assert.equal(pane2.isActive(), true);
    });
  });

  describe("::close()", () => {
    it("cancels the whole close when an earlier discard is superseded by an edit", async () => {
      const first = new Item("A");
      const second = new Item("B");
      const pane = new Pane(paneParams({ items: [first, second] }));
      let revision = 1;
      first.getPaneItemRevision = () => revision;
      first.shouldPromptToSave = second.shouldPromptToSave = () => true;
      confirm.mock.mockImplementationOnce(async () => 2);
      confirm.mock.mockImplementationOnce(async () => {
        revision++;
        return 2;
      }, 1);
      await pane.close();
      assert.equal(confirm.mock.callCount(), 2);
      assert.deepEqual(pane.getItems(), [first, second]);
      assert.equal(pane.isAlive(), true);
    });

    it("asks once per shared document in the last pane and runs its vetoes once", async (t) => {
      const container = new PaneContainer(paneParams());
      const pane = container.getRoot();
      const shared = {};
      const first = new Item("A");
      const second = new Item("B");
      first.getPaneItemDocument = second.getPaneItemDocument = () => shared;
      first.shouldPromptToSave = second.shouldPromptToSave = () => true;
      const willClose = t.mock.fn();
      const sub = pane.onWillDestroyItem(willClose);
      pane.addItems([first, second]);
      confirm.mock.mockImplementation(async () => 2);
      try {
        await pane.close();
        assert.equal(willClose.mock.callCount(), 2);
        assert.equal(confirm.mock.callCount(), 1);
        assert.equal(pane.isAlive(), true);
        assert.deepEqual(pane.getItems(), []);
      } finally {
        sub.dispose();
        container.destroy();
      }
    });

    it("preserves tabs on a dismissed prompt or a save without a destination method", async () => {
      const item = new Item("A");
      const pane = new Pane(paneParams({ items: [item] }));
      item.shouldPromptToSave = () => true;
      confirm.mock.mockImplementation(
        (
          (values) => () =>
            values.shift()
        )([Promise.resolve(undefined), Promise.resolve(0)]),
      );
      assert.equal(await pane.destroyItem(item), false);
      assert.equal(await pane.destroyItem(item), false);
      assert.equal(pane.hasItem(item), true);
    });

    it("prevents a reentrant close from destroying the same tab twice", async (t) => {
      const item = new Item("A");
      const pane = new Pane(paneParams({ items: [item] }));
      const destroy = t.mock.method(item, "destroy");
      const listener = pane.onWillDestroyItem(async () => {
        assert.equal(await pane.destroyItem(item, true), false);
      });
      const removing = pane.onWillRemoveItem(() => pane.destroyItem(item, true));
      try {
        assert.equal(await pane.destroyItem(item), true);
        assert.equal(destroy.mock.callCount(), 1);
      } finally {
        listener.dispose();
        removing.dispose();
      }
    });

    it("does not save from the previous pane after a tab moves during confirmation", async (t) => {
      const item = new Item("A", "test://moved");
      item.shouldPromptToSave = () => true;
      item.save = t.mock.fn();
      const pane = new Pane(paneParams({ items: [item] }));
      const other = new Pane(paneParams());
      const dialog = Promise.withResolvers();
      confirm.mock.mockImplementation(() => dialog.promise);
      const closing = pane.destroyItem(item);
      pane.moveItemToPane(item, other, 0);
      dialog.resolve(0);
      assert.equal(await closing, false);
      assert.equal(item.save.mock.callCount(), 0);
      assert.equal(other.hasItem(item), true);
      other.destroy();
    });

    it("rechecks ownership after a final save predicate moves the item", async () => {
      const item = new Item("A");
      const pane = new Pane(paneParams({ items: [item] }));
      const other = new Pane(paneParams());
      const listener = pane.onWillDestroyItem(async () => {});
      const prepared = await pane.prepareToDestroyItem(item);
      item.shouldPromptToSave = () => {
        pane.moveItemToPane(item, other, 0);
        return false;
      };
      assert.equal(prepared.destroy(), false);
      assert.equal(item.isDestroyed(), false);
      assert.equal(other.hasItem(item), true);
      listener.dispose();
      other.destroy();
    });

    it("treats a declined overwrite as cancellation without asking for a different file", async (t) => {
      const item = new Item("A", "test://conflict");
      const pane = new Pane(paneParams({ items: [item] }));
      item.shouldPromptToSave = () => true;
      item.getFileState = () => "conflicted";
      item.save = t.mock.fn();
      lumine.config.set("core.promptOnSaveConflictedFile", true);
      confirm.mock.mockImplementation(
        (
          (values) => () =>
            values.shift()
        )([Promise.resolve(0), Promise.resolve(1)]),
      );
      assert.equal(await pane.destroyItem(item), false);
      assert.equal(confirm.mock.callCount(), 2);
      assert.equal(showSaveDialog.mock.callCount(), 0);
      assert.equal(item.save.mock.callCount(), 0);
      assert.equal(pane.hasItem(item), true);
    });

    it("prompts to save unsaved items before destroying the pane", async (t) => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const [item1] = pane.getItems();

      item1.shouldPromptToSave = () => true;
      item1.getURI = () => "/test/path";
      item1.save = t.mock.fn();

      confirm.mock.mockImplementation(constant(Promise.resolve(0)));
      await pane.close();
      assert.notEqual(confirm.mock.callCount(), 0);
      assert.notEqual(item1.save.mock.callCount(), 0);
      assert.equal(pane.isDestroyed(), true);
    });

    it("does not destroy the pane if the user clicks cancel", async (t) => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const [item1] = pane.getItems();

      item1.shouldPromptToSave = () => true;
      item1.getURI = () => "/test/path";
      item1.save = t.mock.fn();

      confirm.mock.mockImplementation(constant(Promise.resolve(1)));

      await pane.close();
      assert.notEqual(confirm.mock.callCount(), 0);
      assert.equal(item1.save.mock.callCount(), 0);
      assert.equal(pane.isDestroyed(), false);
    });

    it("does not destroy the pane if the user starts to save but then does not choose a path", async (t) => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const [item1] = pane.getItems();

      item1.shouldPromptToSave = () => true;
      item1.saveAs = t.mock.fn();

      confirm.mock.mockImplementation(constant(Promise.resolve(0)));
      showSaveDialog.mock.mockImplementation(constant(Promise.resolve({ canceled: true })));

      await pane.close();
      assert.notEqual(lumine.applicationDelegate.confirm.mock.callCount(), 0);
      assert.equal(confirm.mock.callCount(), 1);
      assert.equal(item1.saveAs.mock.callCount(), 0);
      assert.equal(pane.isDestroyed(), false);
    });

    describe("when item fails to save", () => {
      let pane, item1;

      beforeEach((t) => {
        pane = new Pane({
          items: [new Item("A"), new Item("B")],
          applicationDelegate: lumine.applicationDelegate,
          config: lumine.config,
        });
        [item1] = pane.getItems();

        item1.shouldPromptToSave = () => true;
        item1.getURI = () => "/test/path";

        item1.save = t.mock.fn(() => {
          const error = new Error("EACCES, permission denied '/test/path'");
          error.path = "/test/path";
          error.code = "EACCES";
          throw error;
        });
      });

      it("does not destroy the pane if save fails and user clicks cancel", async () => {
        let confirmations = 0;
        confirm.mock.mockImplementation(() => {
          confirmations++;
          if (confirmations === 1) {
            return Promise.resolve(0); // click save
          } else {
            return Promise.resolve(1);
          }
        }); // click cancel

        await pane.close();
        assert.notEqual(lumine.applicationDelegate.confirm.mock.callCount(), 0);
        assert.equal(confirmations, 2);
        assert.notEqual(item1.save.mock.callCount(), 0);
        assert.equal(pane.isDestroyed(), false);
      });

      it("does destroy the pane if the user saves the file under a new name", async (t) => {
        item1.saveAs = t.mock.fn(() => true);

        let confirmations = 0;
        confirm.mock.mockImplementation(() => {
          confirmations++;
          return Promise.resolve(0);
        }); // save and then save as

        showSaveDialog.mock.mockImplementation(
          constant(Promise.resolve({ canceled: false, filePath: "new/path" })),
        );

        await pane.close();
        assert.notEqual(lumine.applicationDelegate.confirm.mock.callCount(), 0);
        assert.equal(confirmations, 2);
        assert.deepEqual(
          lumine.applicationDelegate.showSaveDialog.mock.calls.at(-1).arguments[0],
          {},
        );
        assert.notEqual(item1.save.mock.callCount(), 0);
        assert.notEqual(item1.saveAs.mock.callCount(), 0);
        assert.equal(pane.isDestroyed(), true);
      });

      it("asks again if the saveAs also fails", async (t) => {
        item1.saveAs = t.mock.fn(() => {
          const error = new Error("EACCES, permission denied '/test/path'");
          error.path = "/test/path";
          error.code = "EACCES";
          throw error;
        });

        let confirmations = 0;
        confirm.mock.mockImplementation(() => {
          confirmations++;
          if (confirmations < 3) {
            return Promise.resolve(0); // save, save as, save as
          } else {
            return Promise.resolve(2); // don't save
          }
        });

        showSaveDialog.mock.mockImplementation(
          constant(Promise.resolve({ canceled: false, filePath: "new/path" })),
        );

        await pane.close();
        assert.notEqual(lumine.applicationDelegate.confirm.mock.callCount(), 0);
        assert.equal(confirmations, 3);
        assert.deepEqual(
          lumine.applicationDelegate.showSaveDialog.mock.calls.at(-1).arguments[0],
          {},
        );
        assert.notEqual(item1.save.mock.callCount(), 0);
        assert.notEqual(item1.saveAs.mock.callCount(), 0);
        assert.equal(pane.isDestroyed(), true);
      });
    });
  });

  describe("::destroy()", () => {
    let container, pane1, pane2;

    beforeEach(() => {
      container = new PaneContainer({ config: lumine.config, confirm });
      pane1 = container.root;
      pane1.addItems([new Item("A"), new Item("B")]);
      pane2 = pane1.splitRight();
    });

    it("invokes ::onWillDestroy observers before destroying items", () => {
      let itemsDestroyed = null;
      pane1.onWillDestroy(() => {
        itemsDestroyed = pane1.getItems().map((item) => item.isDestroyed());
      });
      pane1.destroy();
      assert.deepEqual(itemsDestroyed, [false, false]);
    });

    it("destroys the pane's destroyable items", () => {
      const [item1, item2] = pane1.getItems();
      pane1.destroy();
      assert.equal(item1.isDestroyed(), true);
      assert.equal(item2.isDestroyed(), true);
    });

    describe("if the pane is active", () => {
      it("makes the previously active pane active", () => {
        assert.equal(pane2.isActive(), true);
        pane2.destroy();
        assert.equal(pane1.isActive(), true);
      });
    });

    describe("if the pane's parent has more than two children", () => {
      it("removes the pane from its parent", () => {
        const pane3 = pane2.splitRight();

        assert.deepEqual(container.root.children, [pane1, pane2, pane3]);
        pane2.destroy();
        assert.deepEqual(container.root.children, [pane1, pane3]);
      });
    });

    describe("if the pane's parent has two children", () => {
      it("replaces the parent with its last remaining child", () => {
        const pane3 = pane2.splitDown();

        assert.equal(container.root.children[0], pane1);
        assert.deepEqual(container.root.children[1].children, [pane2, pane3]);
        pane3.destroy();
        assert.deepEqual(container.root.children, [pane1, pane2]);
        pane2.destroy();
        assert.equal(container.root, pane1);
      });
    });
  });

  describe("pending state", () => {
    let editor1, pane, eventCount;

    beforeEach(async () => {
      editor1 = await lumine.workspace.open("sample.txt", { pending: true });
      pane = lumine.workspace.getActivePane();
      eventCount = 0;
      editor1.onDidTerminatePendingState(() => eventCount++);
    });

    it("does not open file in pending state by default", async () => {
      await lumine.workspace.open("sample.js");
      assert.equal(pane.getPendingItem(), null);
    });

    it("opens file in pending state if 'pending' option is true", () => {
      assert.deepEqual(pane.getPendingItem(), editor1);
    });

    it("terminates pending state if ::terminatePendingState is invoked", () => {
      editor1.terminatePendingState();

      assert.equal(pane.getPendingItem(), null);
      assert.equal(eventCount, 1);
    });

    it("terminates pending state when buffer is changed", () => {
      editor1.insertText("I'll be back!");
      specClock.tick(editor1.getBuffer().stoppedChangingDelay);

      assert.equal(pane.getPendingItem(), null);
      assert.equal(eventCount, 1);
    });

    it("only calls terminate handler once when text is modified twice", async () => {
      const originalText = editor1.getText();
      editor1.insertText("Some text");
      specClock.tick(editor1.getBuffer().stoppedChangingDelay);

      await editor1.save();

      editor1.insertText("More text");
      specClock.tick(editor1.getBuffer().stoppedChangingDelay);

      assert.equal(pane.getPendingItem(), null);
      assert.equal(eventCount, 1);

      // Reset fixture back to original state
      editor1.setText(originalText);
      await editor1.save();
    });

    it("only calls clearPendingItem if there is a pending item to clear", (t) => {
      t.mock.method(pane, "clearPendingItem");

      editor1.terminatePendingState();
      editor1.terminatePendingState();

      assert.equal(pane.getPendingItem(), null);
      assert.equal(pane.clearPendingItem.mock.callCount(), 1);
    });
  });

  describe("serialization", () => {
    let pane = null;
    const itemState = (item) => item.serialize();

    beforeEach(() => {
      pane = new Pane(
        paneParams({
          items: [new Item("A", "a"), new Item("B", "b"), new Item("C", "c")],
          flexScale: 2,
        }),
      );
    });

    it("can serialize and deserialize the pane and all its items", () => {
      const newPane = Pane.deserialize(pane.serialize(), lumine);
      assert.deepEqual(newPane.getItems().map(itemState), pane.getItems().map(itemState));
    });

    it("restores the active item on deserialization", () => {
      pane.activateItemAtIndex(1);
      const newPane = Pane.deserialize(pane.serialize(), lumine);
      assert.deepEqual(newPane.getActiveItem(), newPane.itemAtIndex(1));
    });

    it("keeps the active tab and history order when an earlier saved item is unavailable", (t) => {
      const deserialize = lumine.deserializers.deserialize.bind(lumine.deserializers);
      t.mock.method(lumine.deserializers, "deserialize", (state) =>
        state.name === "A" ? undefined : deserialize(state),
      );
      pane.activateItemAtIndex(1);
      const [first, second, third] = pane.getItems();
      pane.itemStack = [third, first, second];

      const restored = Pane.deserialize(pane.serialize(), lumine);
      assert.deepEqual(
        restored.getItems().map((item) => item.name),
        ["B", "C"],
      );
      assert.equal(restored.getActiveItem().name, "B");
      assert.deepEqual(
        restored.itemStack.map((item) => item.name),
        ["C", "B"],
      );
    });

    it("only indexes tabs whose serializers return state", (t) => {
      const [first, second, third] = pane.getItems();
      const omitted = new Item("Omitted", "omitted");
      pane.addItem(omitted, { index: 1 });
      pane.activateItem(second);
      pane.itemStack = [third, first, omitted, second];
      t.mock.method(first, "serialize", () => null);
      t.mock.method(omitted, "serialize", () => undefined);
      t.mock.method(second, "serialize");

      const state = pane.serialize();

      assert.equal(second.serialize.mock.callCount(), 1);
      assert.deepEqual(
        state.items.map((item) => item.name),
        ["B", "C"],
      );
      assert.equal(state.activeItemIndex, 0);
      assert.deepEqual(state.itemStackIndices, [1, 0]);
      const restored = Pane.deserialize(state, lumine);
      assert.equal(restored.getActiveItem().name, "B");
      assert.deepEqual(
        restored.itemStack.map((item) => item.name),
        ["C", "B"],
      );
    });

    it("restores the active item when it doesn't implement getURI()", () => {
      pane.items[1].getURI = null;
      pane.activateItemAtIndex(1);
      const newPane = Pane.deserialize(pane.serialize(), lumine);
      assert.deepEqual(newPane.getActiveItem(), newPane.itemAtIndex(1));
    });

    it("restores the correct item when it doesn't implement getURI() and some items weren't deserialized", () => {
      const unserializable = { canCopy: () => false };
      pane.addItem(unserializable, { index: 0 });
      pane.items[2].getURI = null;
      pane.activateItemAtIndex(2);
      const newPane = Pane.deserialize(pane.serialize(), lumine);
      assert.deepEqual(newPane.getActiveItem(), newPane.itemAtIndex(1));
    });

    it("does not include items that cannot be deserialized", (t) => {
      t.mock.method(console, "warn", () => {});
      const unserializable = { canCopy: () => false };
      pane.activateItem(unserializable);

      const newPane = Pane.deserialize(pane.serialize(), lumine);
      assert.ok(newPane.getActiveItem().isEqual(pane.itemAtIndex(0)));
      assert.equal(newPane.getItems().length, pane.getItems().length - 1);
    });

    it("includes the pane's focus state in the serialized state", () => {
      pane.focus();
      const newPane = Pane.deserialize(pane.serialize(), lumine);
      assert.equal(newPane.focused, true);
    });

    it("can serialize and deserialize the order of the items in the itemStack", () => {
      const [item1, item2, item3] = pane.getItems();
      pane.itemStack = [item3, item1, item2];
      const newPane = Pane.deserialize(pane.serialize(), lumine);
      assert.deepEqual(newPane.itemStack.map(itemState), pane.itemStack.map(itemState));
      assert.ok(newPane.itemStack[2].isEqual(item2));
    });

    it("builds the itemStack if the itemStack is not serialized", () => {
      const newPane = Pane.deserialize(pane.serialize(), lumine);
      assert.deepEqual(newPane.getItems(), newPane.itemStack);
    });

    it("rebuilds the itemStack if items.length does not match itemStack.length", () => {
      const [, item2, item3] = pane.getItems();
      pane.itemStack = [item2, item3];
      const newPane = Pane.deserialize(pane.serialize(), lumine);
      assert.deepEqual(newPane.getItems(), newPane.itemStack);
    });

    it("does not serialize the reference to the items in the itemStack for pane items that will not be serialized", () => {
      const [item1, item2, item3] = pane.getItems();
      pane.itemStack = [item2, item1, item3];
      const unserializable = { canCopy: () => false };
      pane.activateItem(unserializable);

      const newPane = Pane.deserialize(pane.serialize(), lumine);
      assert.deepEqual(newPane.itemStack.map(itemState), [item2, item1, item3].map(itemState));
    });
  });

  describe("::saveItem", () => {
    it("keeps the generic item save arguments when a caller marks the save as automatic", async (t) => {
      const item = new Item("Custom item", "test:custom-item");
      item.save = t.mock.fn();
      const pane = lumine.workspace.getActivePane();
      pane.addItem(item);
      const nextAction = t.mock.fn();

      await pane.saveItem(item, nextAction, { autoSave: true });

      assert.deepEqual(
        item.save.mock.calls.map((call) => call.arguments),
        [[]],
      );
      assert.deepEqual(
        nextAction.mock.calls.map((call) => call.arguments),
        [[]],
      );
    });
  });

  describe("::saveItems", () => {
    let editor1, editor2, bufferSubscription, pane;

    beforeEach(async () => {
      const tempDir = temp.mkdirSync({ prefix: "lumine-test-pane-" });
      const fixturePath = path.join(
        require("node:path").resolve(__dirname, "../../spec"),
        "fixtures",
        "sample.js",
      );
      const filePath1 = path.join(tempDir, "sample1.js");
      const filePath2 = path.join(tempDir, "sample2.js");
      fs.copyFileSync(fixturePath, filePath1);
      fs.copyFileSync(fixturePath, filePath2);

      editor1 = await lumine.workspace.open(filePath1);
      editor2 = await lumine.workspace.open(filePath2);

      pane = lumine.workspace.paneForItem(editor1);
      assert.equal(lumine.workspace.paneForItem(editor2), pane);

      bufferSubscription = editor2.getBuffer().onWillSave(async () => {
        await wait(300);
      });
    });

    afterEach(() => {
      editor1?.destroy();
      editor2?.destroy();
      bufferSubscription?.dispose();
    });

    it("waits for all items to save before resolving", async () => {
      specClock.useRealClock();
      for (const editor of [editor1, editor2]) {
        editor.setCursorBufferPosition([Infinity, Infinity]);
        editor.insertText("\n");
      }

      const saveItemsPromise = pane.saveItems();
      assert.equal(saveItemsPromise instanceof Promise, true);
      assert.equal(editor2.getBuffer().getFileState(), "modified");

      await saveItemsPromise;
      assert.equal(editor2.getBuffer().getFileState(), "unmodified");
    });
  });
});
