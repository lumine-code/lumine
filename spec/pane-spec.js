const { extend } = require("@lumine-code/underscore-plus");
const { Emitter } = require("@lumine-code/event-kit");
const fs = require("fs");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();
const Pane = require("../src/pane");
const PaneContainer = require("../src/pane-container");
const { conditionPromise, timeoutPromise } = require("./helpers/async-spec-helpers");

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

  beforeEach(() => {
    confirm = spyOn(lumine.applicationDelegate, "confirm");
    showSaveDialog = spyOn(lumine.applicationDelegate, "showSaveDialog");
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
      expect(pane.getActiveItem()).toBe(pane.itemAtIndex(0));
    });

    it("compacts the items array", () => {
      const pane = new Pane(paneParams({ items: [undefined, new Item("A"), null, new Item("B")] }));
      expect(pane.getItems().length).toBe(2);
      expect(pane.getActiveItem()).toBe(pane.itemAtIndex(0));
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

        expect(observed).toEqual([true, false]);
      } finally {
        subscription.dispose();
        container.destroy();
      }
    });

    it("allows disposal before the pane receives its container", () => {
      const pane = new Pane(paneParams());
      const container = new PaneContainer(paneParams());
      const callback = jasmine.createSpy("active changed");
      const subscription = pane.onDidChangeActive(callback);
      subscription.dispose();

      try {
        container.setRoot(pane);
        pane.activate();

        expect(callback).not.toHaveBeenCalled();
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
      expect(container.getActivePane()).toBe(pane2);
      pane1.activate();
      expect(container.getActivePane()).toBe(pane1);
      pane2.activate();
      expect(container.getActivePane()).toBe(pane2);
    });

    it("invokes ::onDidChangeActivePane observers on the container", () => {
      const observed = [];
      container.onDidChangeActivePane((activePane) => observed.push(activePane));

      pane1.activate();
      pane1.activate();
      pane2.activate();
      pane1.activate();
      expect(observed).toEqual([pane1, pane2, pane1]);
    });

    it("invokes ::onDidChangeActive observers on the relevant panes", () => {
      const observed = [];
      pane1.onDidChangeActive((active) => observed.push(active));
      pane1.activate();
      pane2.activate();
      expect(observed).toEqual([true, false]);
    });

    it("invokes ::onDidActivate() observers", () => {
      let eventCount = 0;
      pane1.onDidActivate(() => eventCount++);
      pane1.activate();
      pane1.activate();
      pane2.activate();
      expect(eventCount).toBe(2);
    });

    it("leaves only the activated pane claiming focus", () => {
      // These panes have no attached element, so nothing here ever sees a DOM
      // blur -- the same state the real ones are in whenever the window is not
      // the focused one. `focused` has to be cleared by the activation itself,
      // or every pane the container has ever activated keeps claiming focus
      // and steals it back the next time its element is reparented.
      pane1.activate();
      expect(pane1.isFocused()).toBe(true);
      expect(pane2.isFocused()).toBe(false);

      pane2.activate();
      expect(pane1.isFocused()).toBe(false);
      expect(pane2.isFocused()).toBe(true);
    });
  });

  describe("::addItem(item, index)", () => {
    it("adds the item at the given index", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const [item1, item2] = pane.getItems();
      const item3 = new Item("C");
      pane.addItem(item3, { index: 1 });
      expect(pane.getItems()).toEqual([item1, item3, item2]);
    });

    it("adds the item after the active item if no index is provided", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
      const [item1, item2, item3] = pane.getItems();
      pane.activateItem(item2);
      const item4 = new Item("D");
      pane.addItem(item4);
      expect(pane.getItems()).toEqual([item1, item2, item4, item3]);
    });

    it("sets the active item after adding the first item", () => {
      const pane = new Pane(paneParams());
      const item = new Item("A");
      pane.addItem(item);
      expect(pane.getActiveItem()).toBe(item);
    });

    it("invokes ::onDidAddItem() observers", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const events = [];
      pane.onDidAddItem((event) => events.push(event));

      const item = new Item("C");
      pane.addItem(item, { index: 1 });
      expect(events).toEqual([{ item, index: 1, moved: false }]);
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
      expect(() => pane2.addItem(item)).toThrow();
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
      expect(() => pane2.addItem(item)).not.toThrow();
      expect(pane2.getItems()).toEqual([item]);

      // And it is registered again where it landed.
      pane2.removeItem(item, false);
      pane2.addItem(item);
      expect(() => pane1.addItem(item)).toThrow();
    });

    it("throws an exception if the item isn't an object", () => {
      const pane = new Pane(paneParams({ items: [] }));
      expect(() => pane.addItem(null)).toThrow();
      expect(() => pane.addItem("foo")).toThrow();
      expect(() => pane.addItem(1)).toThrow();
    });

    it("destroys any existing pending item", () => {
      const pane = new Pane(paneParams({ items: [] }));
      const itemA = new Item("A");
      const itemB = new Item("B");
      const itemC = new Item("C");
      pane.addItem(itemA, { pending: false });
      pane.addItem(itemB, { pending: true });
      pane.addItem(itemC, { pending: false });
      expect(itemB.isDestroyed()).toBe(true);
    });

    it("keeps the existing pending item unselected when adding a permanent tab in the background", () => {
      const active = new Item("active");
      const preview = new Item("preview");
      const background = new Item("background");
      const pane = new Pane(paneParams({ items: [active] }));
      pane.addItem(preview, { pending: true });
      const terminated = jasmine.createSpy("preview terminated");
      const activeChanged = jasmine.createSpy("active item changed");
      pane.onItemDidTerminatePendingState(terminated);
      pane.onDidChangeActiveItem(activeChanged);

      pane.addItem(background, { preservePending: true });

      expect(pane.getItems()).toEqual([active, background, preview]);
      expect(pane.getActiveItem()).toBe(active);
      expect(pane.getPendingItem()).toBe(preview);
      expect(preview.isDestroyed()).toBeFalse();
      expect(terminated).not.toHaveBeenCalled();
      expect(activeChanged).not.toHaveBeenCalled();

      const foreground = new Item("foreground");
      pane.activateItem(foreground, { preservePending: true });
      expect(pane.getActiveItem()).toBe(foreground);
      expect(pane.getPendingItem()).toBe(preview);
      pane.activateItem(preview, { preservePending: true });
      expect(pane.getActiveItem()).toBe(preview);
      expect(pane.getPendingItem()).toBe(preview);
    });

    it("still replaces the preview when the incoming item is pending", () => {
      const pane = new Pane(paneParams({ items: [] }));
      const previous = new Item("old preview");
      const next = new Item("new preview");
      pane.addItem(previous, { pending: true });

      pane.addItem(next, { pending: true, preservePending: true });

      expect(pane.getItems()).toEqual([next]);
      expect(pane.getPendingItem()).toBe(next);
      expect(previous.isDestroyed()).toBeTrue();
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

      expect(eventOrder).toEqual(["add", "remove"]);
    });

    it("subscribes to be notified when item terminates its pending state", () => {
      const fakeDisposable = { dispose: () => {} };
      const spy = jasmine.createSpy("onDidTerminatePendingState").and.returnValue(fakeDisposable);

      const pane = new Pane(paneParams({ items: [] }));
      const item = { canCopy: () => false, getTitle: () => "", onDidTerminatePendingState: spy };
      pane.addItem(item);

      expect(spy).toHaveBeenCalled();
    });

    it("subscribes to be notified when item is destroyed", () => {
      const fakeDisposable = { dispose: () => {} };
      const spy = jasmine.createSpy("onDidDestroy").and.returnValue(fakeDisposable);

      const pane = new Pane(paneParams({ items: [] }));
      const item = { canCopy: () => false, getTitle: () => "", onDidDestroy: spy };
      pane.addItem(item);

      expect(spy).toHaveBeenCalled();
    });
  });

  describe("::activateItem(item)", () => {
    let pane = null;

    beforeEach(() => {
      pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
    });

    it("changes the active item to the current item", () => {
      expect(pane.getActiveItem()).toBe(pane.itemAtIndex(0));
      pane.activateItem(pane.itemAtIndex(1));
      expect(pane.getActiveItem()).toBe(pane.itemAtIndex(1));
    });

    it("adds the given item if it isn't present in ::items", () => {
      const item = new Item("C");
      pane.activateItem(item);
      expect(pane.getItems().includes(item)).toBe(true);
      expect(pane.getActiveItem()).toBe(item);
    });

    it("invokes ::onDidChangeActiveItem() observers", () => {
      const observed = [];
      pane.onDidChangeActiveItem((item) => observed.push(item));
      pane.activateItem(pane.itemAtIndex(1));
      expect(observed).toEqual([pane.itemAtIndex(1)]);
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
        expect(pane.getItems().map((item) => item.name)).toEqual(["A", "C", "B"]);
        pane.activateItem(itemD, { pending: true });
        expect(pane.getItems().map((item) => item.name)).toEqual(["A", "D", "B"]);
      });

      it("adds the item after the active item if it is not pending", () => {
        pane.activateItem(itemC, { pending: true });
        pane.activateItemAtIndex(2);
        pane.activateItem(itemD, { pending: true });
        expect(pane.getItems().map((item) => item.name)).toEqual(["A", "B", "D"]);
      });
    });
  });

  describe("::setPendingItem", () => {
    let pane = null;

    beforeEach(() => {
      pane = lumine.workspace.getActivePane();
    });

    it("changes the pending item", () => {
      expect(pane.getPendingItem()).toBeNull();
      pane.setPendingItem("fake item");
      expect(pane.getPendingItem()).toEqual("fake item");
    });
  });

  describe("::togglePendingItem", () => {
    it("marks the active item as pending when it is not pending", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const [itemA] = pane.getItems();
      pane.activateItem(itemA);
      expect(pane.getPendingItem()).toBeNull();
      pane.togglePendingItem();
      expect(pane.getPendingItem()).toBe(itemA);
    });

    it("clears the pending item when the active item is already pending", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const [itemA] = pane.getItems();
      pane.activateItem(itemA);
      pane.setPendingItem(itemA);
      pane.togglePendingItem();
      expect(pane.getPendingItem()).toBeNull();
    });

    it("clears the pending item once a re-pended item changes", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const [itemA] = pane.getItems();
      pane.activateItem(itemA);

      // Terminate once so the item's own one-shot flag would no longer fire.
      pane.togglePendingItem();
      itemA.terminatePendingState();
      expect(pane.getPendingItem()).toBeNull();

      // Re-pend and confirm a subsequent change still clears the pending state.
      pane.togglePendingItem();
      expect(pane.getPendingItem()).toBe(itemA);
      itemA.change();
      expect(pane.getPendingItem()).toBeNull();
    });
  });

  describe("::onItemDidBecomePendingState callback", () => {
    it("is called with the item that became pending", () => {
      const pane = new Pane(paneParams({ items: [new Item("A")] }));
      const [itemA] = pane.getItems();
      const becamePending = [];
      pane.onItemDidBecomePendingState((item) => becamePending.push(item));
      pane.setPendingItem(itemA);
      expect(becamePending).toEqual([itemA]);
    });

    it("is not called when the pending item is cleared", () => {
      const pane = new Pane(paneParams({ items: [new Item("A")] }));
      const [itemA] = pane.getItems();
      pane.setPendingItem(itemA);
      const spy = jasmine.createSpy("onItemDidBecomePendingState");
      pane.onItemDidBecomePendingState(spy);
      pane.clearPendingItem();
      expect(spy).not.toHaveBeenCalled();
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
        expect(item).toEqual("fake item one");
      });
      pane.setPendingItem("fake item two");
      expect(callbackCalled).toBeTruthy();
    });

    it("has access to the new pending item via ::getPendingItem", () => {
      pane.setPendingItem("fake item one");
      pane.onItemDidTerminatePendingState(function (_item) {
        callbackCalled = true;
        expect(pane.getPendingItem()).toEqual("fake item two");
      });
      pane.setPendingItem("fake item two");
      expect(callbackCalled).toBeTruthy();
    });

    it("isn't called when a pending item is replaced with a new one", async () => {
      pane = null;
      const pendingSpy = jasmine.createSpy("onItemDidTerminatePendingState");
      const destroySpy = jasmine.createSpy("onWillDestroyItem");

      await lumine.workspace.open("sample.txt", { pending: true });
      pane = lumine.workspace.getActivePane();

      pane.onItemDidTerminatePendingState(pendingSpy);
      pane.onWillDestroyItem(destroySpy);

      await lumine.workspace.open("sample.js", { pending: true });

      expect(destroySpy).toHaveBeenCalled();
      expect(pendingSpy).not.toHaveBeenCalled();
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
      expect(pane.getActiveItem()).toBe(item4);
      pane.activateNextRecentlyUsedItem();
      expect(pane.getActiveItem()).toBe(item5);
      pane.activateNextRecentlyUsedItem();
      expect(pane.getActiveItem()).toBe(item2);
      pane.activatePreviousRecentlyUsedItem();
      expect(pane.getActiveItem()).toBe(item5);
      pane.activatePreviousRecentlyUsedItem();
      expect(pane.getActiveItem()).toBe(item4);
      pane.activatePreviousRecentlyUsedItem();
      expect(pane.getActiveItem()).toBe(item3);
      pane.activatePreviousRecentlyUsedItem();
      expect(pane.getActiveItem()).toBe(item1);
      pane.activateNextRecentlyUsedItem();
      expect(pane.getActiveItem()).toBe(item3);
      pane.activateNextRecentlyUsedItem();
      expect(pane.getActiveItem()).toBe(item4);
      pane.activateNextRecentlyUsedItem();
      pane.moveActiveItemToTopOfStack();
      expect(pane.getActiveItem()).toBe(item5);
      expect(pane.itemStack[4]).toBe(item5);
    });
  });

  describe("::activateNextItem() and ::activatePreviousItem()", () => {
    it("sets the active item to the next/previous item, looping around at either end", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
      const [item1, item2, item3] = pane.getItems();

      expect(pane.getActiveItem()).toBe(item1);
      pane.activatePreviousItem();
      expect(pane.getActiveItem()).toBe(item3);
      pane.activatePreviousItem();
      expect(pane.getActiveItem()).toBe(item2);
      pane.activateNextItem();
      expect(pane.getActiveItem()).toBe(item3);
      pane.activateNextItem();
      expect(pane.getActiveItem()).toBe(item1);
    });
  });

  describe("::activateLastItem()", () => {
    it("sets the active item to the last item", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
      const [item1, , item3] = pane.getItems();

      expect(pane.getActiveItem()).toBe(item1);
      pane.activateLastItem();
      expect(pane.getActiveItem()).toBe(item3);
    });
  });

  describe("::moveItemRight() and ::moveItemLeft()", () => {
    it("moves the active item to the right and left, without looping around at either end", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
      const [item1, item2, item3] = pane.getItems();

      pane.activateItemAtIndex(0);
      expect(pane.getActiveItem()).toBe(item1);
      pane.moveItemLeft();
      expect(pane.getItems()).toEqual([item1, item2, item3]);
      pane.moveItemRight();
      expect(pane.getItems()).toEqual([item2, item1, item3]);
      pane.moveItemLeft();
      expect(pane.getItems()).toEqual([item1, item2, item3]);
      pane.activateItemAtIndex(2);
      expect(pane.getActiveItem()).toBe(item3);
      pane.moveItemRight();
      expect(pane.getItems()).toEqual([item1, item2, item3]);
    });
  });

  describe("::activateItemAtIndex(index)", () => {
    it("activates the item at the given index", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
      const [item1, item2, item3] = pane.getItems();
      pane.activateItemAtIndex(2);
      expect(pane.getActiveItem()).toBe(item3);
      pane.activateItemAtIndex(1);
      expect(pane.getActiveItem()).toBe(item2);
      pane.activateItemAtIndex(0);
      expect(pane.getActiveItem()).toBe(item1);

      // Doesn't fail with out-of-bounds indices
      pane.activateItemAtIndex(100);
      expect(pane.getActiveItem()).toBe(item1);
      pane.activateItemAtIndex(-1);
      expect(pane.getActiveItem()).toBe(item1);
    });
  });

  describe("::destroyItem(item)", () => {
    let pane, item1, item2, item3;

    beforeEach(() => {
      pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
      [item1, item2, item3] = pane.getItems();
    });

    it("removes the item from the items list and destroys it", () => {
      expect(pane.getActiveItem()).toBe(item1);
      pane.destroyItem(item2);
      expect(pane.getItems().includes(item2)).toBe(false);
      expect(item2.isDestroyed()).toBe(true);
      expect(pane.getActiveItem()).toBe(item1);

      pane.destroyItem(item1);
      expect(pane.getItems().includes(item1)).toBe(false);
      expect(item1.isDestroyed()).toBe(true);
    });

    it("removes the item from the itemStack", () => {
      pane.itemStack = [item2, item3, item1];

      pane.activateItem(item1);
      expect(pane.getActiveItem()).toBe(item1);
      pane.destroyItem(item3);
      expect(pane.itemStack).toEqual([item2, item1]);
      expect(pane.getActiveItem()).toBe(item1);

      pane.destroyItem(item1);
      expect(pane.itemStack).toEqual([item2]);
      expect(pane.getActiveItem()).toBe(item2);

      pane.destroyItem(item2);
      expect(pane.itemStack).toEqual([]);
      expect(pane.getActiveItem()).toBeUndefined();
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
      expect(pane.getActiveItem()).toBe(item1);
      pane.destroyItem(item3);
      expect(pane.itemStack).toEqual([item2, item3, item1]);
      expect(pane.getActiveItem()).toBe(item1);

      pane.destroyItem(item1);
      expect(pane.itemStack).toEqual([item2, item3, item1]);
      expect(pane.getActiveItem()).toBe(item1);

      pane.destroyItem(item2);
      expect(pane.itemStack).toEqual([item2, item3, item1]);
      expect(pane.getActiveItem()).toBe(item1);
    });

    it("invokes ::onWillDestroyItem() and PaneContainer::onWillDestroyPaneItem observers before destroying the item", async () => {
      jasmine.useRealClock();
      pane.container = new PaneContainer({ config: lumine.config, confirm });
      const events = [];

      pane.onWillDestroyItem(async (event) => {
        expect(item2.isDestroyed()).toBe(false);
        await timeoutPromise(50);
        expect(item2.isDestroyed()).toBe(false);
        events.push(["will-destroy-item", event]);
      });

      pane.container.onWillDestroyPaneItem(async (event) => {
        expect(item2.isDestroyed()).toBe(false);
        await timeoutPromise(50);
        expect(item2.isDestroyed()).toBe(false);
        events.push(["will-destroy-pane-item", event]);
      });

      await pane.destroyItem(item2);
      expect(item2.isDestroyed()).toBe(true);

      expect(events[0][0]).toEqual("will-destroy-item");
      expect(events[0][1].item).toEqual(item2);
      expect(events[0][1].index).toEqual(1);

      expect(events[1][0]).toEqual("will-destroy-pane-item");
      expect(events[1][1].item).toEqual(item2);
      expect(events[1][1].index).toEqual(1);
      expect(typeof events[1][1].prevent).toEqual("function");
      expect(events[1][1].pane).toEqual(pane);
    });

    for (const waitFor of ["listener", "save prompt"]) {
      it(`does not destroy an item moved to another pane during an asynchronous ${waitFor}`, async () => {
        let resumeDestroy;
        const pending = new Promise((resolve) => {
          resumeDestroy = resolve;
        });
        const subscription = waitFor === "listener" ? pane.onWillDestroyItem(() => pending) : null;
        if (waitFor === "save prompt") {
          spyOn(pane, "shouldPromptToSaveItem").and.returnValue(true);
          spyOn(pane, "promptToSaveItem").and.returnValue(pending);
        }
        const destination = new Pane(paneParams());
        const closing = pane.destroyItem(item2);
        pane.moveItemToPane(item2, destination, 0);
        resumeDestroy(true);

        expect(await closing).toBe(false);
        expect(item2.isDestroyed()).toBe(false);
        expect(pane.getItems()).toEqual([item1, item3]);
        expect(destination.getItems()).toEqual([item2]);
        subscription?.dispose();
        destination.destroy();
      });
    }

    it("does not destroy an item again after it was destroyed while a close listener awaited", async () => {
      let resumeDestroy;
      const subscription = pane.onWillDestroyItem(
        () =>
          new Promise((resolve) => {
            resumeDestroy = resolve;
          }),
      );
      const destroy = spyOn(item2, "destroy").and.callThrough();
      const closing = pane.destroyItem(item2);
      item2.destroy();
      resumeDestroy();

      expect(await closing).toBe(false);
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(pane.getItems()).toEqual([item1, item3]);
      subscription.dispose();
    });

    it("invokes ::onWillRemoveItem() observers", () => {
      const events = [];
      pane.onWillRemoveItem((event) => events.push(event));
      pane.destroyItem(item2);
      expect(events).toEqual([{ item: item2, index: 1, moved: false, destroyed: true }]);
    });

    it("invokes ::onDidRemoveItem() observers", () => {
      const events = [];
      pane.onDidRemoveItem((event) => events.push(event));
      pane.destroyItem(item2);
      expect(events).toEqual([{ item: item2, index: 1, moved: false, destroyed: true }]);
    });

    describe("when the destroyed item is the active item and is the first item", () => {
      it("activates the next item", () => {
        expect(pane.getActiveItem()).toBe(item1);
        pane.destroyItem(item1);
        expect(pane.getActiveItem()).toBe(item2);
      });
    });

    describe("when the destroyed item is the active item and is not the first item", () => {
      beforeEach(() => pane.activateItem(item2));

      it("activates the previous item", () => {
        expect(pane.getActiveItem()).toBe(item2);
        pane.destroyItem(item2);
        expect(pane.getActiveItem()).toBe(item1);
      });
    });

    describe("if the item is modified", () => {
      let itemURI = null;

      beforeEach(() => {
        item1.shouldPromptToSave = () => true;
        item1.save = jasmine.createSpy("save");
        item1.saveAs = jasmine.createSpy("saveAs");
        item1.getURI = () => itemURI;
      });

      describe("if the [Save] option is selected", () => {
        describe("when the item has a uri", () => {
          it("saves the item before destroying it", async () => {
            itemURI = "test";
            confirm.and.returnValue(Promise.resolve(0));

            const success = await pane.destroyItem(item1);
            expect(item1.save).toHaveBeenCalled();
            expect(pane.getItems().includes(item1)).toBe(false);
            expect(item1.isDestroyed()).toBe(true);
            expect(success).toBe(true);
          });
        });

        describe("when the item has no uri", () => {
          it("presents a save-as dialog, then saves the item with the given uri before removing and destroying it", async () => {
            jasmine.useRealClock();

            itemURI = null;

            showSaveDialog.and.returnValue(
              Promise.resolve({ canceled: false, filePath: "/selected/path" }),
            );
            confirm.and.returnValue(Promise.resolve(0));

            const success = await pane.destroyItem(item1);
            expect(showSaveDialog.calls.mostRecent().args[0]).toEqual({});

            await conditionPromise(() => item1.saveAs.calls.count() === 1);
            expect(item1.saveAs).toHaveBeenCalledWith("/selected/path");
            expect(pane.getItems().includes(item1)).toBe(false);
            expect(item1.isDestroyed()).toBe(true);
            expect(success).toBe(true);
          });
        });
      });

      describe("if the [Don't Save] option is selected", () => {
        it("removes and destroys the item without saving it", async () => {
          confirm.and.returnValue(Promise.resolve(2));

          const success = await pane.destroyItem(item1);
          expect(item1.save).not.toHaveBeenCalled();
          expect(pane.getItems().includes(item1)).toBe(false);
          expect(item1.isDestroyed()).toBe(true);
          expect(success).toBe(true);
        });
      });

      describe("if the [Cancel] option is selected", () => {
        it("does not save, remove, or destroy the item", async () => {
          confirm.and.returnValue(Promise.resolve(1));

          const success = await pane.destroyItem(item1);
          expect(item1.save).not.toHaveBeenCalled();
          expect(pane.getItems().includes(item1)).toBe(true);
          expect(item1.isDestroyed()).toBe(false);
          expect(success).toBe(false);
        });
      });

      describe("when force=true", () => {
        it("destroys the item immediately", async () => {
          const success = await pane.destroyItem(item1, true);
          expect(item1.save).not.toHaveBeenCalled();
          expect(pane.getItems().includes(item1)).toBe(false);
          expect(item1.isDestroyed()).toBe(true);
          expect(success).toBe(true);
        });
      });
    });

    it("prompts for a generic saveable item with a dirty file state", async () => {
      item1.getFileState = () => "modified";
      item1.getURI = () => "test";
      item1.save = jasmine.createSpy("save");
      confirm.and.returnValue(Promise.resolve(2));

      expect(await pane.destroyItem(item1)).toBe(true);
      expect(confirm).toHaveBeenCalled();
      expect(item1.save).not.toHaveBeenCalled();
    });

    it("keeps a text editor open if it changes while saving before close", async () => {
      jasmine.useRealClock();
      const file = path.join(temp.mkdirSync("lumine-close-during-save-"), "file.txt");
      fs.writeFileSync(file, "original");
      const editor = await lumine.workspace.open(file);
      jasmine.unspy(editor, "shouldPromptToSave");
      const destination = lumine.workspace.paneForItem(editor);
      spyOn(destination.getContainer().getWindow(), "confirm").and.resolveTo(0);
      editor.setText("snapshot");

      const store = editor.getBuffer().buffer;
      const save = store.save.bind(store);
      const written = Promise.withResolvers();
      const finish = Promise.withResolvers();
      spyOn(store, "save").and.callFake(async (...args) => {
        const result = await save(...args);
        written.resolve();
        await finish.promise;
        return result;
      });

      const closing = destination.destroyItem(editor);
      try {
        await written.promise;
        expect(fs.readFileSync(file, "utf8")).toBe("snapshot");
        editor.setText("newer edit");
      } finally {
        finish.resolve();
      }

      expect(await closing).toBeFalse();
      expect(destination.getItems()).toContain(editor);
      if (editor.isDestroyed()) return;
      expect(editor.getFileState()).toBe("modified");
      expect(editor.getText()).toBe("newer edit");

      expect(await destination.destroyItem(editor)).toBeTrue();
      expect(fs.readFileSync(file, "utf8")).toBe("newer edit");
    });

    it("keeps a tab open when its deferred save is cancelled in the conflict dialog", async () => {
      lumine.config.set("core.promptOnSaveConflictedFile", true);
      const reportError = spyOn(pane, "handleSaveError");
      const started = Promise.withResolvers();
      const pendingEdit = Promise.withResolvers();
      let fileState = "unmodified";
      const write = jasmine.createSpy("write");
      item1.getURI = () => "test";
      item1.shouldPromptToSave = () => true;
      item1.getFileState = () => fileState;
      item1.save = jasmine.createSpy("ordinary save");
      item1.saveWithPreflight = async (beforeSave) => {
        started.resolve();
        await pendingEdit.promise;
        await beforeSave();
        write();
      };
      confirm.and.returnValues(Promise.resolve(0), Promise.resolve(1));

      const closing = pane.destroyItem(item1);
      await started.promise;
      expect(confirm).toHaveBeenCalledTimes(1);
      fileState = "conflicted";
      pendingEdit.resolve();
      expect(await closing).toBeFalse();
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(pane.getItems()).toContain(item1);
      expect(write).not.toHaveBeenCalled();
      expect(reportError).not.toHaveBeenCalled();
    });

    it("reports a deferred save write failure and keeps the tab open", async () => {
      const addWarning = spyOn(lumine.notifications, "addWarning");
      const error = new Error("Unable to write the image");
      item1.getURI = () => "test";
      item1.shouldPromptToSave = () => true;
      item1.save = jasmine.createSpy("ordinary save");
      item1.saveWithPreflight = jasmine.createSpy("deferred save").and.rejectWith(error);
      confirm.and.resolveTo(0);

      expect(await pane.destroyItem(item1)).toBeFalse();
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(showSaveDialog).not.toHaveBeenCalled();
      expect(addWarning).toHaveBeenCalledOnceWith("Unable to save file", {
        detail: error.message,
      });
      expect(pane.getItems()).toContain(item1);
    });

    it("keeps an opted-in untitled tab open when Save As returns false", async () => {
      item1.getURI = () => null;
      item1.shouldPromptToSave = () => true;
      item1.saveWithPreflight = jasmine.createSpy("deferred save");
      item1.saveAs = jasmine.createSpy("save as").and.resolveTo(false);
      confirm.and.resolveTo(0);
      showSaveDialog.and.resolveTo({ filePath: "selected.png" });

      expect(await pane.destroyItem(item1)).toBeFalse();
      expect(item1.saveWithPreflight).not.toHaveBeenCalled();
      expect(item1.saveAs).toHaveBeenCalledOnceWith("selected.png");
      expect(pane.getItems()).toContain(item1);
    });

    it("does not prompt for a read-only item in the removed state", async () => {
      item1.getFileState = () => "removed";

      expect(await pane.destroyItem(item1)).toBe(true);
      expect(confirm).not.toHaveBeenCalled();
    });

    it("does not prompt for a dirty generic item when prompting is disabled", async () => {
      lumine.config.set("core.promptOnCloseDirtyBuffer", false);
      item1.getFileState = () => "conflicted";
      item1.getURI = () => "test";
      item1.save = jasmine.createSpy("save");

      expect(await pane.destroyItem(item1)).toBe(true);
      expect(confirm).not.toHaveBeenCalled();
      expect(item1.save).not.toHaveBeenCalled();
    });

    describe("when the last item is destroyed", () => {
      describe("when the 'core.destroyEmptyPanes' config option is false (the default)", () => {
        it("does not destroy the pane, but leaves it in place with empty items", () => {
          expect(lumine.config.get("core.destroyEmptyPanes")).toBe(false);
          for (let item of pane.getItems()) {
            pane.destroyItem(item);
          }
          expect(pane.isDestroyed()).toBe(false);
          expect(pane.getActiveItem()).toBeUndefined();
          expect(() => pane.saveActiveItem()).not.toThrow();
          expect(() => pane.saveActiveItemAs()).not.toThrow();
        });
      });

      describe("when the 'core.destroyEmptyPanes' config option is true", () => {
        it("destroys the pane", () => {
          lumine.config.set("core.destroyEmptyPanes", true);
          for (let item of pane.getItems()) {
            pane.destroyItem(item);
          }
          expect(pane.isDestroyed()).toBe(true);
        });
      });
    });

    describe("when passed a permanent dock item", () => {
      it("doesn't destroy the item", async () => {
        spyOn(item1, "isPermanentDockItem").and.returnValue(true);
        const success = await pane.destroyItem(item1);
        expect(pane.getItems().includes(item1)).toBe(true);
        expect(item1.isDestroyed()).toBe(false);
        expect(success).toBe(false);
      });

      it("destroy the item if force=true", async () => {
        spyOn(item1, "isPermanentDockItem").and.returnValue(true);
        const success = await pane.destroyItem(item1, true);
        expect(pane.getItems().includes(item1)).toBe(false);
        expect(item1.isDestroyed()).toBe(true);
        expect(success).toBe(true);
      });
    });
  });

  describe("::destroyActiveItem()", () => {
    it("destroys the active item", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const activeItem = pane.getActiveItem();
      pane.destroyActiveItem();
      expect(activeItem.isDestroyed()).toBe(true);
      expect(pane.getItems().includes(activeItem)).toBe(false);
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
      expect(item1.isDestroyed()).toBe(true);
      expect(item2.isDestroyed()).toBe(true);
      expect(item3.isDestroyed()).toBe(true);
      expect(pane.getItems()).toEqual([]);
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

      expect(observed).toEqual([item1, item2, item3]);
    });
  });

  describe("when an item emits a destroyed event", () => {
    it("removes it from the list of items", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
      const [item1, , item3] = pane.getItems();
      pane.itemAtIndex(1).destroy();
      expect(pane.getItems()).toEqual([item1, item3]);
    });
  });

  describe("::destroyInactiveItems()", () => {
    it("destroys all items but the active item", () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B"), new Item("C")] }));
      const [, item2] = pane.getItems();
      pane.activateItem(item2);
      pane.destroyInactiveItems();
      expect(pane.getItems()).toEqual([item2]);
    });
  });

  describe("::saveActiveItem()", () => {
    let pane;

    beforeEach(() => {
      pane = new Pane(paneParams({ items: [new Item("A")] }));
      showSaveDialog.and.returnValue(
        Promise.resolve({ canceled: false, filePath: "/selected/path" }),
      );
    });

    for (const method of ["saveItem", "saveItemAs"]) {
      it(`does not repeat a throwing ${method} continuation as a write failure`, async () => {
        const item = pane.getActiveItem();
        item.uri = "test://continuation";
        item.save = item.saveAs = () => true;
        const continuation = jasmine
          .createSpy("continuation")
          .and.throwError("continuation failed");
        await expectAsync(pane[method](item, continuation)).toBeRejectedWithError(
          "continuation failed",
        );
        expect(continuation).toHaveBeenCalledOnceWith();
      });
    }

    describe("when the active item has a uri", () => {
      beforeEach(() => {
        pane.getActiveItem().uri = "test";
      });

      describe("when the active item has a save method", () => {
        it("saves the current item", () => {
          pane.getActiveItem().save = jasmine.createSpy("save");
          pane.saveActiveItem();
          expect(pane.getActiveItem().save).toHaveBeenCalled();
        });
      });

      describe("when the current item has no save method", () => {
        it("does nothing", () => {
          expect(pane.getActiveItem().save).toBeUndefined();
          pane.saveActiveItem();
        });
      });
    });

    describe("when the current item has no uri", () => {
      describe("when the current item has a saveAs method", () => {
        it("opens a save dialog and saves the current item as the selected path", async () => {
          pane.getActiveItem().saveAs = jasmine.createSpy("saveAs");
          await pane.saveActiveItem();
          expect(showSaveDialog.calls.mostRecent().args[0]).toEqual({});
          expect(pane.getActiveItem().saveAs).toHaveBeenCalledWith("/selected/path");
        });
      });

      describe("when the current item has no saveAs method", () => {
        it("does nothing", async () => {
          expect(pane.getActiveItem().saveAs).toBeUndefined();
          await pane.saveActiveItem();
          expect(showSaveDialog).not.toHaveBeenCalled();
        });
      });

      it("does nothing if the user cancels choosing a path", async () => {
        pane.getActiveItem().saveAs = jasmine.createSpy("saveAs");
        showSaveDialog.and.returnValue(Promise.resolve({ canceled: true }));
        await pane.saveActiveItem();
        expect(pane.getActiveItem().saveAs).not.toHaveBeenCalled();
      });
    });

    describe("when the item's saveAs rejects with a well-known IO error", () => {
      it("creates a notification", (done) => {
        pane.getActiveItem().saveAs = () => {
          const error = new Error("EACCES, permission denied '/foo'");
          error.path = "/foo";
          error.code = "EACCES";
          return Promise.reject(error);
        };

        const subscription = lumine.notifications.onDidAddNotification(function (notification) {
          expect(notification.getType()).toBe("warning");
          expect(notification.getMessage()).toBe("Unable to save file");
          expect(notification.getDetail()).toBe("Path: /foo\nEACCES, permission denied '/foo'");
          subscription.dispose();
          done();
        });
        pane.saveActiveItem();
      });
    });

    describe("when the item's saveAs throws a well-known IO error", () => {
      it("creates a notification", (done) => {
        pane.getActiveItem().saveAs = () => {
          const error = new Error("EACCES, permission denied '/foo'");
          error.path = "/foo";
          error.code = "EACCES";
          throw error;
        };

        const subscription = lumine.notifications.onDidAddNotification(function (notification) {
          expect(notification.getType()).toBe("warning");
          expect(notification.getMessage()).toBe("Unable to save file");
          expect(notification.getDetail()).toBe("Path: /foo\nEACCES, permission denied '/foo'");
          subscription.dispose();
          done();
        });
        pane.saveActiveItem();
      });
    });
  });

  describe("::saveActiveItemAs()", () => {
    let pane = null;

    beforeEach(() => {
      pane = new Pane(paneParams({ items: [new Item("A")] }));
      showSaveDialog.and.returnValue(
        Promise.resolve({ canceled: false, filePath: "/selected/path" }),
      );
    });

    describe("when the current item has a saveAs method", () => {
      it("opens the save dialog and calls saveAs on the item with the selected path", async () => {
        jasmine.useRealClock();

        pane.getActiveItem().path = __filename;
        pane.getActiveItem().saveAs = jasmine.createSpy("saveAs");
        pane.saveActiveItemAs();
        expect(showSaveDialog.calls.mostRecent().args[0]).toEqual({
          defaultPath: __filename,
        });

        await conditionPromise(() => pane.getActiveItem().saveAs.calls.count() === 1);
        expect(pane.getActiveItem().saveAs).toHaveBeenCalledWith("/selected/path");
      });
    });

    for (const changed of ["path", "revision"]) {
      it(`cancels an opted-in Save As if the item ${changed} changes during the dialog`, async () => {
        const item = pane.getActiveItem();
        const dialog = Promise.withResolvers();
        const nextAction = jasmine.createSpy("next action");
        let revision = 0;
        item.path = "original.png";
        item.getPaneItemRevision = () => revision;
        item.saveWithPreflight = jasmine.createSpy("save with preflight");
        item.saveAs = jasmine.createSpy("save as");
        showSaveDialog.and.returnValue(dialog.promise);

        const saving = pane.saveActiveItemAs(nextAction);
        expect(showSaveDialog).toHaveBeenCalledOnceWith({ defaultPath: "original.png" });
        if (changed === "path") item.path = "other.png";
        else revision++;
        dialog.resolve({ filePath: "chosen.png" });
        await saving;

        expect(item.saveAs).not.toHaveBeenCalled();
        expect(nextAction).toHaveBeenCalledTimes(1);
        expect(nextAction.calls.mostRecent().args[0]).toBeInstanceOf(Pane.SaveCancelledError);
      });
    }

    describe("when the current item does not have a saveAs method", () => {
      it("does nothing", () => {
        expect(pane.getActiveItem().saveAs).toBeUndefined();
        pane.saveActiveItemAs();
        expect(showSaveDialog).not.toHaveBeenCalled();
      });
    });

    describe("when the item's saveAs method throws a well-known IO error", () => {
      it("creates a notification", (done) => {
        pane.getActiveItem().saveAs = () => {
          const error = new Error("EACCES, permission denied '/foo'");
          error.path = "/foo";
          error.code = "EACCES";
          return Promise.reject(error);
        };

        const subscription = lumine.notifications.onDidAddNotification(function (notification) {
          expect(notification.getType()).toBe("warning");
          expect(notification.getMessage()).toBe("Unable to save file");
          expect(notification.getDetail()).toBe("Path: /foo\nEACCES, permission denied '/foo'");
          subscription.dispose();
          done();
        });
        pane.saveActiveItemAs();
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
      expect(pane.itemForURI("a")).toBe(item1);
      expect(pane.itemForURI("b")).toBe(item2);
      expect(pane.itemForURI("bogus")).toBeUndefined();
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
      expect(pane.getItems()).toEqual([item2, item3, item1, item4]);

      pane.moveItem(item2, 3);
      expect(pane.getItems()).toEqual([item3, item1, item4, item2]);

      pane.moveItem(item2, 1);
      expect(pane.getItems()).toEqual([item3, item2, item1, item4]);
    });

    it("invokes ::onDidMoveItem() observers", () => {
      const events = [];
      pane.onDidMoveItem((event) => events.push(event));

      pane.moveItem(item1, 2);
      pane.moveItem(item2, 3);
      expect(events).toEqual([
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
      expect(pane1.getItems()).toEqual([item1, item3]);
      expect(pane2.getItems()).toEqual([item4, item2, item5]);
    });

    it("invokes ::onWillRemoveItem() observers", () => {
      const events = [];
      pane1.onWillRemoveItem((event) => events.push(event));
      pane1.moveItemToPane(item2, pane2, 1);

      expect(events).toEqual([{ item: item2, index: 1, moved: true, destroyed: false }]);
    });

    it("invokes ::onDidRemoveItem() observers", () => {
      const events = [];
      pane1.onDidRemoveItem((event) => events.push(event));
      pane1.moveItemToPane(item2, pane2, 1);

      expect(events).toEqual([{ item: item2, index: 1, moved: true, destroyed: false }]);
    });

    it("does not invoke ::onDidAddPaneItem observers on the container", () => {
      const addedItems = [];
      container.onDidAddPaneItem((item) => addedItems.push(item));
      pane1.moveItemToPane(item2, pane2, 1);
      expect(addedItems).toEqual([]);
    });

    describe("when the moved item the last item in the source pane", () => {
      beforeEach(() => item5.destroy());

      describe("when the 'core.destroyEmptyPanes' config option is false (the default)", () => {
        it("does not destroy the pane or the item", () => {
          pane2.moveItemToPane(item4, pane1, 0);
          expect(pane2.isDestroyed()).toBe(false);
          expect(item4.isDestroyed()).toBe(false);
        });
      });

      describe("when the 'core.destroyEmptyPanes' config option is true", () => {
        it("destroys the pane, but not the item", () => {
          lumine.config.set("core.destroyEmptyPanes", true);
          pane2.moveItemToPane(item4, pane1, 0);
          expect(pane2.isDestroyed()).toBe(true);
          expect(item4.isDestroyed()).toBe(false);
        });
      });
    });

    describe("when the item being moved is pending", () => {
      it("is made permanent in the new pane", () => {
        const item6 = new Item("F");
        pane1.addItem(item6, { pending: true });
        expect(pane1.getPendingItem()).toEqual(item6);
        pane1.moveItemToPane(item6, pane2, 0);
        expect(pane2.getPendingItem()).not.toEqual(item6);
      });
    });

    describe("when the target pane has a pending item", () => {
      it("does not destroy the pending item", () => {
        const item6 = new Item("F");
        pane1.addItem(item6, { pending: true });
        expect(pane1.getPendingItem()).toEqual(item6);
        pane2.moveItemToPane(item5, pane1, 0);
        expect(pane1.getPendingItem()).toEqual(item6);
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
          expect(container.root.orientation).toBe("horizontal");
          expect(container.root.children).toEqual([pane2, pane3, pane1]);
        });
      });

      describe("when the parent is a column", () => {
        it("replaces itself with a row and inserts a new pane to the left of itself", () => {
          pane1.splitDown();
          const pane2 = pane1.splitLeft({ items: [new Item("B")] });
          const pane3 = pane1.splitLeft({ items: [new Item("C")] });
          const row = container.root.children[0];
          expect(row.orientation).toBe("horizontal");
          expect(row.children).toEqual([pane2, pane3, pane1]);
        });
      });
    });

    describe("::splitRight(params)", () => {
      describe("when the parent is the container root", () => {
        it("replaces itself with a row and inserts a new pane to the right of itself", () => {
          const pane2 = pane1.splitRight({ items: [new Item("B")] });
          const pane3 = pane1.splitRight({ items: [new Item("C")] });
          expect(container.root.orientation).toBe("horizontal");
          expect(container.root.children).toEqual([pane1, pane3, pane2]);
        });
      });

      describe("when `activate: false` is passed in the params", () => {
        it("creates the new pane without activating it", () => {
          pane1.activate();
          const pane2 = pane1.splitRight({ activate: false });
          expect(container.root.children).toContain(pane2);
          expect(container.getActivePane()).toBe(pane1);
        });
      });

      describe("when the parent is a column", () => {
        it("replaces itself with a row and inserts a new pane to the right of itself", () => {
          pane1.splitDown();
          const pane2 = pane1.splitRight({ items: [new Item("B")] });
          const pane3 = pane1.splitRight({ items: [new Item("C")] });
          const row = container.root.children[0];
          expect(row.orientation).toBe("horizontal");
          expect(row.children).toEqual([pane1, pane3, pane2]);
        });
      });
    });

    describe("::splitUp(params)", () => {
      describe("when the parent is the container root", () => {
        it("replaces itself with a column and inserts a new pane above itself", () => {
          const pane2 = pane1.splitUp({ items: [new Item("B")] });
          const pane3 = pane1.splitUp({ items: [new Item("C")] });
          expect(container.root.orientation).toBe("vertical");
          expect(container.root.children).toEqual([pane2, pane3, pane1]);
        });
      });

      describe("when the parent is a row", () => {
        it("replaces itself with a column and inserts a new pane above itself", () => {
          pane1.splitRight();
          const pane2 = pane1.splitUp({ items: [new Item("B")] });
          const pane3 = pane1.splitUp({ items: [new Item("C")] });
          const column = container.root.children[0];
          expect(column.orientation).toBe("vertical");
          expect(column.children).toEqual([pane2, pane3, pane1]);
        });
      });
    });

    describe("::splitDown(params)", () => {
      describe("when the parent is the container root", () => {
        it("replaces itself with a column and inserts a new pane below itself", () => {
          const pane2 = pane1.splitDown({ items: [new Item("B")] });
          const pane3 = pane1.splitDown({ items: [new Item("C")] });
          expect(container.root.orientation).toBe("vertical");
          expect(container.root.children).toEqual([pane1, pane3, pane2]);
        });
      });

      describe("when the parent is a row", () => {
        it("replaces itself with a column and inserts a new pane below itself", () => {
          pane1.splitRight();
          const pane2 = pane1.splitDown({ items: [new Item("B")] });
          const pane3 = pane1.splitDown({ items: [new Item("C")] });
          const column = container.root.children[0];
          expect(column.orientation).toBe("vertical");
          expect(column.children).toEqual([pane1, pane3, pane2]);
        });
      });
    });

    it("activates the new pane", () => {
      expect(pane1.isActive()).toBe(true);
      const pane2 = pane1.splitRight();
      expect(pane1.isActive()).toBe(false);
      expect(pane2.isActive()).toBe(true);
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
      confirm.and.callFake(async () => {
        if (confirm.calls.count() === 2) revision++;
        return 2;
      });
      await pane.close();
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(pane.getItems()).toEqual([first, second]);
      expect(pane.isAlive()).toBeTrue();
    });

    it("asks once per shared document in the last pane and runs its vetoes once", async () => {
      const container = new PaneContainer(paneParams());
      const pane = container.getRoot();
      const shared = {};
      const first = new Item("A");
      const second = new Item("B");
      first.getPaneItemDocument = second.getPaneItemDocument = () => shared;
      first.shouldPromptToSave = second.shouldPromptToSave = () => true;
      const willClose = jasmine.createSpy("willClose");
      const sub = pane.onWillDestroyItem(willClose);
      pane.addItems([first, second]);
      confirm.and.resolveTo(2);
      try {
        await pane.close();
        expect(willClose).toHaveBeenCalledTimes(2);
        expect(confirm).toHaveBeenCalledTimes(1);
        expect(pane.isAlive()).toBeTrue();
        expect(pane.getItems()).toEqual([]);
      } finally {
        sub.dispose();
        container.destroy();
      }
    });

    it("preserves tabs on a dismissed prompt or a save without a destination method", async () => {
      const item = new Item("A");
      const pane = new Pane(paneParams({ items: [item] }));
      item.shouldPromptToSave = () => true;
      confirm.and.returnValues(Promise.resolve(undefined), Promise.resolve(0));
      expect(await pane.destroyItem(item)).toBeFalse();
      expect(await pane.destroyItem(item)).toBeFalse();
      expect(pane.hasItem(item)).toBeTrue();
    });

    it("prevents a reentrant close from destroying the same tab twice", async () => {
      const item = new Item("A");
      const pane = new Pane(paneParams({ items: [item] }));
      const destroy = spyOn(item, "destroy").and.callThrough();
      const listener = pane.onWillDestroyItem(async () => {
        expect(await pane.destroyItem(item, true)).toBeFalse();
      });
      const removing = pane.onWillRemoveItem(() => pane.destroyItem(item, true));
      try {
        expect(await pane.destroyItem(item)).toBeTrue();
        expect(destroy).toHaveBeenCalledTimes(1);
      } finally {
        listener.dispose();
        removing.dispose();
      }
    });

    it("does not save from the previous pane after a tab moves during confirmation", async () => {
      const item = new Item("A", "test://moved");
      item.shouldPromptToSave = () => true;
      item.save = jasmine.createSpy("save");
      const pane = new Pane(paneParams({ items: [item] }));
      const other = new Pane(paneParams());
      const dialog = Promise.withResolvers();
      confirm.and.returnValue(dialog.promise);
      const closing = pane.destroyItem(item);
      pane.moveItemToPane(item, other, 0);
      dialog.resolve(0);
      expect(await closing).toBeFalse();
      expect(item.save).not.toHaveBeenCalled();
      expect(other.hasItem(item)).toBeTrue();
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
      expect(prepared.destroy()).toBeFalse();
      expect(item.isDestroyed()).toBeFalse();
      expect(other.hasItem(item)).toBeTrue();
      listener.dispose();
      other.destroy();
    });

    it("treats a declined overwrite as cancellation without asking for a different file", async () => {
      const item = new Item("A", "test://conflict");
      const pane = new Pane(paneParams({ items: [item] }));
      item.shouldPromptToSave = () => true;
      item.getFileState = () => "conflicted";
      item.save = jasmine.createSpy("save");
      lumine.config.set("core.promptOnSaveConflictedFile", true);
      confirm.and.returnValues(Promise.resolve(0), Promise.resolve(1));
      expect(await pane.destroyItem(item)).toBeFalse();
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(showSaveDialog).not.toHaveBeenCalled();
      expect(item.save).not.toHaveBeenCalled();
      expect(pane.hasItem(item)).toBeTrue();
    });

    it("prompts to save unsaved items before destroying the pane", async () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const [item1] = pane.getItems();

      item1.shouldPromptToSave = () => true;
      item1.getURI = () => "/test/path";
      item1.save = jasmine.createSpy("save");

      confirm.and.returnValue(Promise.resolve(0));
      await pane.close();
      expect(confirm).toHaveBeenCalled();
      expect(item1.save).toHaveBeenCalled();
      expect(pane.isDestroyed()).toBe(true);
    });

    it("does not destroy the pane if the user clicks cancel", async () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const [item1] = pane.getItems();

      item1.shouldPromptToSave = () => true;
      item1.getURI = () => "/test/path";
      item1.save = jasmine.createSpy("save");

      confirm.and.returnValue(Promise.resolve(1));

      await pane.close();
      expect(confirm).toHaveBeenCalled();
      expect(item1.save).not.toHaveBeenCalled();
      expect(pane.isDestroyed()).toBe(false);
    });

    it("does not destroy the pane if the user starts to save but then does not choose a path", async () => {
      const pane = new Pane(paneParams({ items: [new Item("A"), new Item("B")] }));
      const [item1] = pane.getItems();

      item1.shouldPromptToSave = () => true;
      item1.saveAs = jasmine.createSpy("saveAs");

      confirm.and.returnValue(Promise.resolve(0));
      showSaveDialog.and.returnValue(Promise.resolve({ canceled: true }));

      await pane.close();
      expect(lumine.applicationDelegate.confirm).toHaveBeenCalled();
      expect(confirm.calls.count()).toBe(1);
      expect(item1.saveAs).not.toHaveBeenCalled();
      expect(pane.isDestroyed()).toBe(false);
    });

    describe("when item fails to save", () => {
      let pane, item1;

      beforeEach(() => {
        pane = new Pane({
          items: [new Item("A"), new Item("B")],
          applicationDelegate: lumine.applicationDelegate,
          config: lumine.config,
        });
        [item1] = pane.getItems();

        item1.shouldPromptToSave = () => true;
        item1.getURI = () => "/test/path";

        item1.save = jasmine.createSpy("save").and.callFake(() => {
          const error = new Error("EACCES, permission denied '/test/path'");
          error.path = "/test/path";
          error.code = "EACCES";
          throw error;
        });
      });

      it("does not destroy the pane if save fails and user clicks cancel", async () => {
        let confirmations = 0;
        confirm.and.callFake(() => {
          confirmations++;
          if (confirmations === 1) {
            return Promise.resolve(0); // click save
          } else {
            return Promise.resolve(1);
          }
        }); // click cancel

        await pane.close();
        expect(lumine.applicationDelegate.confirm).toHaveBeenCalled();
        expect(confirmations).toBe(2);
        expect(item1.save).toHaveBeenCalled();
        expect(pane.isDestroyed()).toBe(false);
      });

      it("does destroy the pane if the user saves the file under a new name", async () => {
        item1.saveAs = jasmine.createSpy("saveAs").and.returnValue(true);

        let confirmations = 0;
        confirm.and.callFake(() => {
          confirmations++;
          return Promise.resolve(0);
        }); // save and then save as

        showSaveDialog.and.returnValue(Promise.resolve({ canceled: false, filePath: "new/path" }));

        await pane.close();
        expect(lumine.applicationDelegate.confirm).toHaveBeenCalled();
        expect(confirmations).toBe(2);
        expect(lumine.applicationDelegate.showSaveDialog.calls.mostRecent().args[0]).toEqual({});
        expect(item1.save).toHaveBeenCalled();
        expect(item1.saveAs).toHaveBeenCalled();
        expect(pane.isDestroyed()).toBe(true);
      });

      it("asks again if the saveAs also fails", async () => {
        item1.saveAs = jasmine.createSpy("saveAs").and.callFake(() => {
          const error = new Error("EACCES, permission denied '/test/path'");
          error.path = "/test/path";
          error.code = "EACCES";
          throw error;
        });

        let confirmations = 0;
        confirm.and.callFake(() => {
          confirmations++;
          if (confirmations < 3) {
            return Promise.resolve(0); // save, save as, save as
          } else {
            return Promise.resolve(2); // don't save
          }
        });

        showSaveDialog.and.returnValue(Promise.resolve({ canceled: false, filePath: "new/path" }));

        await pane.close();
        expect(lumine.applicationDelegate.confirm).toHaveBeenCalled();
        expect(confirmations).toBe(3);
        expect(lumine.applicationDelegate.showSaveDialog.calls.mostRecent().args[0]).toEqual({});
        expect(item1.save).toHaveBeenCalled();
        expect(item1.saveAs).toHaveBeenCalled();
        expect(pane.isDestroyed()).toBe(true);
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
      expect(itemsDestroyed).toEqual([false, false]);
    });

    it("destroys the pane's destroyable items", () => {
      const [item1, item2] = pane1.getItems();
      pane1.destroy();
      expect(item1.isDestroyed()).toBe(true);
      expect(item2.isDestroyed()).toBe(true);
    });

    describe("if the pane is active", () => {
      it("makes the previously active pane active", () => {
        expect(pane2.isActive()).toBe(true);
        pane2.destroy();
        expect(pane1.isActive()).toBe(true);
      });
    });

    describe("if the pane's parent has more than two children", () => {
      it("removes the pane from its parent", () => {
        const pane3 = pane2.splitRight();

        expect(container.root.children).toEqual([pane1, pane2, pane3]);
        pane2.destroy();
        expect(container.root.children).toEqual([pane1, pane3]);
      });
    });

    describe("if the pane's parent has two children", () => {
      it("replaces the parent with its last remaining child", () => {
        const pane3 = pane2.splitDown();

        expect(container.root.children[0]).toBe(pane1);
        expect(container.root.children[1].children).toEqual([pane2, pane3]);
        pane3.destroy();
        expect(container.root.children).toEqual([pane1, pane2]);
        pane2.destroy();
        expect(container.root).toBe(pane1);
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
      expect(pane.getPendingItem()).toBeNull();
    });

    it("opens file in pending state if 'pending' option is true", () => {
      expect(pane.getPendingItem()).toEqual(editor1);
    });

    it("terminates pending state if ::terminatePendingState is invoked", () => {
      editor1.terminatePendingState();

      expect(pane.getPendingItem()).toBeNull();
      expect(eventCount).toBe(1);
    });

    it("terminates pending state when buffer is changed", () => {
      editor1.insertText("I'll be back!");
      advanceClock(editor1.getBuffer().stoppedChangingDelay);

      expect(pane.getPendingItem()).toBeNull();
      expect(eventCount).toBe(1);
    });

    it("only calls terminate handler once when text is modified twice", async () => {
      const originalText = editor1.getText();
      editor1.insertText("Some text");
      advanceClock(editor1.getBuffer().stoppedChangingDelay);

      await editor1.save();

      editor1.insertText("More text");
      advanceClock(editor1.getBuffer().stoppedChangingDelay);

      expect(pane.getPendingItem()).toBeNull();
      expect(eventCount).toBe(1);

      // Reset fixture back to original state
      editor1.setText(originalText);
      await editor1.save();
    });

    it("only calls clearPendingItem if there is a pending item to clear", () => {
      spyOn(pane, "clearPendingItem").and.callThrough();

      editor1.terminatePendingState();
      editor1.terminatePendingState();

      expect(pane.getPendingItem()).toBeNull();
      expect(pane.clearPendingItem.calls.count()).toBe(1);
    });
  });

  describe("serialization", () => {
    let pane = null;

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
      expect(newPane.getItems()).toEqual(pane.getItems());
    });

    it("restores the active item on deserialization", () => {
      pane.activateItemAtIndex(1);
      const newPane = Pane.deserialize(pane.serialize(), lumine);
      expect(newPane.getActiveItem()).toEqual(newPane.itemAtIndex(1));
    });

    it("keeps the active tab and history order when an earlier saved item is unavailable", () => {
      const deserialize = lumine.deserializers.deserialize.bind(lumine.deserializers);
      spyOn(lumine.deserializers, "deserialize").and.callFake((state) =>
        state.name === "A" ? undefined : deserialize(state),
      );
      pane.activateItemAtIndex(1);
      const [first, second, third] = pane.getItems();
      pane.itemStack = [third, first, second];

      const restored = Pane.deserialize(pane.serialize(), lumine);
      expect(restored.getItems().map((item) => item.name)).toEqual(["B", "C"]);
      expect(restored.getActiveItem().name).toBe("B");
      expect(restored.itemStack.map((item) => item.name)).toEqual(["C", "B"]);
    });

    it("only indexes tabs whose serializers return state", () => {
      const [first, second, third] = pane.getItems();
      const omitted = new Item("Omitted", "omitted");
      pane.addItem(omitted, { index: 1 });
      pane.activateItem(second);
      pane.itemStack = [third, first, omitted, second];
      spyOn(first, "serialize").and.returnValue(null);
      spyOn(omitted, "serialize").and.returnValue(undefined);
      spyOn(second, "serialize").and.callThrough();

      const state = pane.serialize();

      expect(second.serialize.calls.count()).toBe(1);
      expect(state.items.map((item) => item.name)).toEqual(["B", "C"]);
      expect(state.activeItemIndex).toBe(0);
      expect(state.itemStackIndices).toEqual([1, 0]);
      const restored = Pane.deserialize(state, lumine);
      expect(restored.getActiveItem().name).toBe("B");
      expect(restored.itemStack.map((item) => item.name)).toEqual(["C", "B"]);
    });

    it("restores the active item when it doesn't implement getURI()", () => {
      pane.items[1].getURI = null;
      pane.activateItemAtIndex(1);
      const newPane = Pane.deserialize(pane.serialize(), lumine);
      expect(newPane.getActiveItem()).toEqual(newPane.itemAtIndex(1));
    });

    it("restores the correct item when it doesn't implement getURI() and some items weren't deserialized", () => {
      const unserializable = { canCopy: () => false };
      pane.addItem(unserializable, { index: 0 });
      pane.items[2].getURI = null;
      pane.activateItemAtIndex(2);
      const newPane = Pane.deserialize(pane.serialize(), lumine);
      expect(newPane.getActiveItem()).toEqual(newPane.itemAtIndex(1));
    });

    it("does not include items that cannot be deserialized", () => {
      spyOn(console, "warn");
      const unserializable = { canCopy: () => false };
      pane.activateItem(unserializable);

      const newPane = Pane.deserialize(pane.serialize(), lumine);
      expect(newPane.getActiveItem()).toEqual(pane.itemAtIndex(0));
      expect(newPane.getItems().length).toBe(pane.getItems().length - 1);
    });

    it("includes the pane's focus state in the serialized state", () => {
      pane.focus();
      const newPane = Pane.deserialize(pane.serialize(), lumine);
      expect(newPane.focused).toBe(true);
    });

    it("can serialize and deserialize the order of the items in the itemStack", () => {
      const [item1, item2, item3] = pane.getItems();
      pane.itemStack = [item3, item1, item2];
      const newPane = Pane.deserialize(pane.serialize(), lumine);
      expect(newPane.itemStack).toEqual(pane.itemStack);
      expect(newPane.itemStack[2]).toEqual(item2);
    });

    it("builds the itemStack if the itemStack is not serialized", () => {
      const newPane = Pane.deserialize(pane.serialize(), lumine);
      expect(newPane.getItems()).toEqual(newPane.itemStack);
    });

    it("rebuilds the itemStack if items.length does not match itemStack.length", () => {
      const [, item2, item3] = pane.getItems();
      pane.itemStack = [item2, item3];
      const newPane = Pane.deserialize(pane.serialize(), lumine);
      expect(newPane.getItems()).toEqual(newPane.itemStack);
    });

    it("does not serialize the reference to the items in the itemStack for pane items that will not be serialized", () => {
      const [item1, item2, item3] = pane.getItems();
      pane.itemStack = [item2, item1, item3];
      const unserializable = { canCopy: () => false };
      pane.activateItem(unserializable);

      const newPane = Pane.deserialize(pane.serialize(), lumine);
      expect(newPane.itemStack).toEqual([item2, item1, item3]);
    });
  });

  describe("::saveItem", () => {
    it("keeps the generic item save arguments when a caller marks the save as automatic", async () => {
      const item = new Item("Custom item", "test:custom-item");
      item.save = jasmine.createSpy("save");
      const pane = lumine.workspace.getActivePane();
      pane.addItem(item);
      const nextAction = jasmine.createSpy("next action");

      await pane.saveItem(item, nextAction, { autoSave: true });

      expect(item.save).toHaveBeenCalledOnceWith();
      expect(nextAction).toHaveBeenCalledOnceWith();
    });
  });

  describe("::saveItems", () => {
    let editor1, editor2, bufferSubscription, pane;

    beforeEach(async () => {
      const tempDir = temp.mkdirSync({ prefix: "lumine-test-pane-" });
      const fixturePath = path.join(__dirname, "fixtures", "sample.js");
      const filePath1 = path.join(tempDir, "sample1.js");
      const filePath2 = path.join(tempDir, "sample2.js");
      fs.copyFileSync(fixturePath, filePath1);
      fs.copyFileSync(fixturePath, filePath2);

      editor1 = await lumine.workspace.open(filePath1);
      editor2 = await lumine.workspace.open(filePath2);

      pane = lumine.workspace.paneForItem(editor1);
      expect(lumine.workspace.paneForItem(editor2)).toBe(pane);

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
      jasmine.useRealClock();
      for (const editor of [editor1, editor2]) {
        editor.setCursorBufferPosition([Infinity, Infinity]);
        editor.insertText("\n");
      }

      const saveItemsPromise = pane.saveItems();
      expect(saveItemsPromise instanceof Promise).toBe(true);
      expect(editor2.getBuffer().getFileState()).toBe("modified");

      await saveItemsPromise;
      expect(editor2.getBuffer().getFileState()).toBe("unmodified");
    });
  });
});
