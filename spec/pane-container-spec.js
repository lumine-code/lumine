const { copyableElement } = require("./helpers/pane-item-fixtures");
const PaneContainer = require("../src/pane-container");
const Pane = require("../src/pane");
const ItemRegistry = require("../src/item-registry");
const { Disposable, Emitter } = require("@lumine-code/event-kit");

describe("PaneContainer", () => {
  let confirm, params;

  beforeEach(() => {
    confirm = spyOn(lumine.applicationDelegate, "confirm").and.returnValue(Promise.resolve(0));
    params = {
      location: "center",
      config: lumine.config,
      deserializerManager: lumine.deserializers,
      applicationDelegate: lumine.applicationDelegate,
      viewRegistry: lumine.views,
    };
  });

  it("finds the first occupied split without flattening panes or reading later items", () => {
    const container = new PaneContainer(params);
    try {
      const right = container.getActivePane().splitRight({ activate: false });
      const lower = right.splitDown({ activate: false });
      const last = lower.splitRight({ activate: false });
      expect(container.hasPaneItems()).toBeFalse();
      expect(container.getFirstPaneItem()).toBeUndefined();
      const first = {};
      const second = {};
      last.addItem(second);
      lower.addItem(first);

      const panes = spyOn(container, "getPanes").and.callThrough();
      const items = spyOn(container.getRoot(), "getItems").and.callThrough();
      const later = spyOn(last, "itemAtIndex").and.callThrough();
      expect(container.hasPaneItems()).toBeTrue();
      expect(container.getFirstPaneItem()).toBe(first);
      expect(panes).not.toHaveBeenCalled();
      expect(items).not.toHaveBeenCalled();
      expect(later).not.toHaveBeenCalled();

      lower.removeItem(first);
      expect(container.getFirstPaneItem()).toBe(second);
      last.removeItem(second);
      expect(container.hasPaneItems()).toBeFalse();
    } finally {
      container.destroy();
    }
    expect(container.hasPaneItems()).toBeFalse();
  });

  it("adds a full column next to stacked dock panes and restores the stack on cancellation", () => {
    const container = new PaneContainer({ ...params, location: "left" });
    try {
      const top = container.getRoot();
      const bottom = top.splitDown({ activate: false });
      const stack = container.getRoot();
      top.setFlexScale(0.75);
      bottom.setFlexScale(1.25);
      const before = container.serialize();

      const column = bottom.splitAtContainerEdge("right", { activate: false });
      expect(container.getRoot().getOrientation()).toBe("horizontal");
      expect(container.getRoot().getChildren()).toEqual([stack, column]);
      expect(container.getActivePane()).toBe(top);

      column.destroy();
      expect(container.getRoot()).toBe(stack);
      expect(container.serialize()).toEqual(before);
    } finally {
      container.destroy();
    }
  });

  it("inserts a full row above a nested row on the existing dock axis", () => {
    const container = new PaneContainer({ ...params, location: "bottom" });
    try {
      const left = container.getRoot();
      const bottom = left.splitDown({ activate: false });
      const root = container.getRoot();
      const right = left.splitRight({ activate: false });
      const row = left.getParent();
      row.setFlexScale(1.25);
      bottom.setFlexScale(0.75);
      const before = container.serialize();

      const top = right.splitAtContainerEdge("up", { activate: false, flexScale: 1.25 });
      expect(container.getRoot()).toBe(root);
      expect(root.getChildren()).toEqual([top, row, bottom]);
      expect(root.getChildren().map((child) => child.getFlexScale())).toEqual([1.25, 1.25, 0.75]);

      top.destroy();
      expect(container.serialize()).toEqual(before);
    } finally {
      container.destroy();
    }
  });

  describe("::paneForItem()", () => {
    it("finds live membership without copying item lists", () => {
      const container = new PaneContainer(params);
      try {
        const source = container.getActivePane();
        source.addItem({});
        const item = {};
        const destination = source.splitRight({ items: [item], activate: false });
        const absent = {};
        const snapshot = destination.getItems();
        snapshot.splice(0, 1, absent);

        const sourceReads = spyOn(source, "getItems").and.callThrough();
        const destinationReads = spyOn(destination, "getItems").and.callThrough();
        const enumerate = spyOn(container, "getPanes").and.callThrough();
        expect(container.paneForItem(item)).toBe(destination);
        expect(container.paneForItem(absent)).toBeUndefined();
        expect(sourceReads).not.toHaveBeenCalled();
        expect(destinationReads).not.toHaveBeenCalled();
        expect(enumerate).not.toHaveBeenCalled();

        destination.moveItemToPane(item, source, undefined, { preserveSourcePane: true });
        expect(container.paneForItem(item)).toBe(source);
        source.removeItem(item);
        expect(container.paneForItem(item)).toBeUndefined();
      } finally {
        container.destroy();
      }
    });

    it("keeps ownership with the same pane across transfer and rollback", () => {
      const release = jasmine.createSpy("release");
      const register = jasmine.createSpy("register").and.callFake(() => new Disposable(release));
      const registry = new ItemRegistry({ onAdd: register });
      const source = new PaneContainer({ ...params, globalItemRegistry: registry });
      const target = new PaneContainer({ ...params, globalItemRegistry: registry });
      const moving = source.getRoot();
      const placeholder = target.getRoot();
      const item = {};
      try {
        moving.addItem(item);
        moving.setContainer(target, { transferred: true });
        expect(source.hasPaneItems()).toBeFalse();
        expect(target.hasPaneItems()).toBeFalse();
        expect(registry.paneForItem(item)).toBeUndefined();
        expect(source.paneForItem(item)).toBeUndefined();
        expect(target.paneForItem(item)).toBeUndefined();

        source.setRoot(new Pane(params));
        source.didActivatePane(source.getRoot());
        target.setRoot(moving);
        target.didActivatePane(moving);
        expect(target.hasPaneItems()).toBeTrue();
        expect(target.paneForItem(item)).toBe(moving);

        moving.setContainer(source, { transferred: true });
        target.setRoot(placeholder);
        target.didActivatePane(placeholder);
        source.setRoot(moving);
        source.didActivatePane(moving);
        expect(source.hasPaneItems()).toBeTrue();
        expect(target.hasPaneItems()).toBeFalse();
        expect(source.paneForItem(item)).toBe(moving);
        expect(target.paneForItem(item)).toBeUndefined();
        expect(register).toHaveBeenCalledOnceWith(item);
        expect(release).not.toHaveBeenCalled();
        moving.removeItem(item);
        expect(release).toHaveBeenCalledTimes(1);
      } finally {
        source.destroy();
        target.destroy();
      }
    });

    it("keeps neighboring items registered when a removal observer reenters", () => {
      const container = new PaneContainer(params);
      const pane = container.getRoot();
      const first = {};
      const removed = {};
      const last = {};
      try {
        pane.addItems([first, removed, last]);
        const seen = [];
        pane.onWillRemoveItem(({ item }) => {
          if (item !== removed || seen.length) return;
          seen.push(container.paneForItem(removed));
          pane.removeItem(removed);
          pane.moveItem(last, 0);
        });
        pane.onDidRemoveItem(({ item }) => {
          if (item === removed) seen.push(container.paneForItem(removed));
        });

        pane.removeItem(removed);

        expect(seen).toEqual([pane, undefined]);
        expect(pane.getItems()).toEqual([last, first]);
        expect(container.paneForItem(first)).toBe(pane);
        expect(container.paneForItem(last)).toBe(pane);
      } finally {
        container.destroy();
      }
    });

    it("restores the attached pane and its registrations when a new layout cannot be registered", () => {
      const failedItem = {};
      const failure = new Error("unable to register item");
      const registry = new ItemRegistry({
        onAdd(item) {
          if (item === failedItem) throw failure;
        },
      });
      const container = new PaneContainer({ ...params, globalItemRegistry: registry });
      const original = container.getRoot();
      const existing = {};
      const staged = {};
      try {
        original.addItem(existing);
        expect(() => original.splitRight({ items: [staged, failedItem] })).toThrow(failure);
        expect(container.getRoot()).toBe(original);
        expect(registry.hasItem(staged)).toBeFalse();
        expect(registry.hasItem(failedItem)).toBeFalse();
        expect(container.paneForItem(existing)).toBe(original);

        const restored = new Pane({ ...params, items: [staged, failedItem] });
        expect(() =>
          container.deserialize(
            { version: 1, activePaneId: restored.id, root: {} },
            { deserialize: () => restored },
          ),
        ).toThrow(failure);
        expect(container.getRoot()).toBe(original);
        expect(container.getActivePane()).toBe(original);
        expect(container.paneForItem(existing)).toBe(original);
        expect(registry.hasItem(staged)).toBeFalse();
      } finally {
        container.destroy();
      }
    });

    it("releases every owner when one registration throws during container teardown", () => {
      const first = {};
      const second = {};
      const failure = new Error("unable to dispose the first item");
      const release = jasmine.createSpy("release").and.callFake((item) => {
        if (item === first) throw failure;
      });
      const registry = new ItemRegistry({ onAdd: (item) => new Disposable(() => release(item)) });
      const container = new PaneContainer({ ...params, globalItemRegistry: registry });
      container.getRoot().addItems([first, second]);

      expect(() => container.destroy()).toThrow(failure);
      expect(release.calls.allArgs()).toEqual([[first], [second]]);
      expect(registry.hasItem(first)).toBeFalse();
      expect(registry.hasItem(second)).toBeFalse();
    });
  });

  describe("serialization", () => {
    let containerA, pane1A, pane2A, pane3A;

    beforeEach(() => {
      // This is a dummy item to prevent panes from being empty on deserialization
      class Item {
        canCopy() {
          return false;
        }

        static deserialize() {
          return new this();
        }
        serialize() {
          return { deserializer: "Item" };
        }
      }
      lumine.deserializers.add(Item);

      containerA = new PaneContainer(params);
      pane1A = containerA.getActivePane();
      pane1A.addItem(new Item());
      pane2A = pane1A.splitRight({ items: [new Item()] });
      pane3A = pane2A.splitDown({ items: [new Item()] });
      pane3A.focus();
    });

    it("preserves the focused pane across serialization", () => {
      expect(pane3A.focused).toBe(true);

      const containerB = new PaneContainer(params);
      containerB.deserialize(containerA.serialize(), lumine.deserializers);
      const pane3B = containerB.getPanes()[2];
      expect(pane3B.focused).toBe(true);
    });

    it("preserves the active pane across serialization, independent of focus", () => {
      pane3A.activate();
      expect(containerA.getActivePane()).toBe(pane3A);

      const containerB = new PaneContainer(params);
      containerB.deserialize(containerA.serialize(), lumine.deserializers);
      const pane3B = containerB.getPanes()[2];
      expect(containerB.getActivePane()).toBe(pane3B);
    });

    it("updates active-pane observers when the restored pane becomes active", () => {
      pane3A.activate();
      const containerB = new PaneContainer(params);
      const observedActivePanes = [];
      const activeStatusesByPane = new Map();

      // Workspace views observe panes before deserialization assigns the
      // restored active pane, so initialize their active-status subscriptions
      // at the same point in the lifecycle.
      containerB.observePanes((pane) => {
        const activeStatuses = [];
        activeStatusesByPane.set(pane, activeStatuses);
        pane.observeActive((active) => activeStatuses.push(active));
      });
      containerB.onDidChangeActivePane((pane) => observedActivePanes.push(pane));
      containerB.deserialize(containerA.serialize(), lumine.deserializers);

      const pane3B = containerB.getPanes()[2];
      expect(observedActivePanes).toEqual([pane3B]);
      expect(activeStatusesByPane.get(pane3B)).toEqual([false, true]);
      expect(activeStatusesByPane.get(containerB.getPanes()[0])).toEqual([false, false]);
      expect(activeStatusesByPane.get(containerB.getPanes()[1])).toEqual([false, false]);
    });

    it("creates every restored pane view when observation starts with the first restored item", () => {
      const containerB = new PaneContainer(params);
      const elements = new Map();
      const unregisteredPanes = [];
      const initializationErrors = [];
      const viewProvider = lumine.views.addViewProvider(pane1A.getActiveItem().constructor, () =>
        document.createElement("div"),
      );
      let started = false;
      let paneSubscription;
      const itemSubscription = containerB.onDidAddPaneItem(() => {
        if (started) return;
        started = true;
        // Lazy pane decorations start with the first restored item, while
        // later siblings in the restored tree still have no container.
        try {
          paneSubscription = containerB.observePanes((pane) => {
            if (!pane.getContainer()) unregisteredPanes.push(pane);
            elements.set(pane, pane.getElement());
          });
        } catch (error) {
          initializationErrors.push(error);
        }
      });

      try {
        containerB.deserialize(containerA.serialize(), lumine.deserializers);

        const panes = containerB.getPanes();
        expect(initializationErrors).toEqual([]);
        expect(unregisteredPanes).toEqual(panes.slice(1));
        expect(panes.map((pane) => elements.get(pane)?.getModel())).toEqual(panes);
      } finally {
        itemSubscription.dispose();
        paneSubscription?.dispose();
        viewProvider.dispose();
        containerB.destroy();
      }
    });

    it("makes the first pane active if no pane exists for the activePaneId", () => {
      pane3A.activate();
      const state = containerA.serialize();
      state.activePaneId = -22;
      const containerB = new PaneContainer(params);
      containerB.deserialize(state, lumine.deserializers);
      expect(containerB.getActivePane()).toBe(containerB.getPanes()[0]);
    });

    it("starts a new activation order when replacing the layout", () => {
      const containerB = new PaneContainer(params);
      const oldPane = containerB.getActivePane().splitRight().splitRight();
      containerB.deserialize(containerA.serialize(), lumine.deserializers);
      const [pane1B, pane2B, pane3B] = containerB.getPanes();

      pane3B.destroy();

      expect(containerB.getActivePane()).toBe(pane1B);
      expect(oldPane.isActive()).toBe(false);

      pane2B.activate();
      pane2B.destroy();

      expect(containerB.getActivePane()).toBe(pane1B);
    });

    describe("if there are empty panes after deserialization", () => {
      beforeEach(() => {
        spyOn(console, "warn");
        pane3A.getItems()[0].serialize = () => ({ deserializer: "Bogus" });
      });

      describe("if the 'core.destroyEmptyPanes' config option is false (the default)", () =>
        it("leaves the empty panes intact", () => {
          const state = containerA.serialize();
          const containerB = new PaneContainer(params);
          containerB.deserialize(state, lumine.deserializers);
          const [leftPane, column] = containerB.getRoot().getChildren();
          const [topPane, bottomPane] = column.getChildren();

          expect(leftPane.getItems().length).toBe(1);
          expect(topPane.getItems().length).toBe(1);
          expect(bottomPane.getItems().length).toBe(0);
        }));

      describe("if the 'core.destroyEmptyPanes' config option is true", () =>
        it("removes empty panes on deserialization", () => {
          lumine.config.set("core.destroyEmptyPanes", true);

          const state = containerA.serialize();
          const containerB = new PaneContainer(params);
          containerB.deserialize(state, lumine.deserializers);
          const [leftPane, rightPane] = containerB.getRoot().getChildren();

          expect(leftPane.getItems().length).toBe(1);
          expect(rightPane.getItems().length).toBe(1);
        }));
    });
  });

  it("does not allow the root pane to be destroyed", () => {
    const container = new PaneContainer(params);
    container.getRoot().destroy();
    expect(container.getRoot()).toBeDefined();
    expect(container.getRoot().isDestroyed()).toBe(false);
  });

  describe("::getActivePane()", () => {
    let container, pane1, pane2;

    beforeEach(() => {
      container = new PaneContainer(params);
      pane1 = container.getRoot();
    });

    it("returns the first pane if no pane has been made active", () => {
      expect(container.getActivePane()).toBe(pane1);
      expect(pane1.isActive()).toBe(true);
    });

    it("returns the most pane on which ::activate() was most recently called", () => {
      pane2 = pane1.splitRight();
      pane2.activate();
      expect(container.getActivePane()).toBe(pane2);
      expect(pane1.isActive()).toBe(false);
      expect(pane2.isActive()).toBe(true);
      pane1.activate();
      expect(container.getActivePane()).toBe(pane1);
      expect(pane1.isActive()).toBe(true);
      expect(pane2.isActive()).toBe(false);
    });

    it("returns the previously active pane if the current active pane is destroyed", () => {
      pane2 = pane1.splitRight();
      pane2.activate();
      pane2.destroy();
      expect(container.getActivePane()).toBe(pane1);
      expect(pane1.isActive()).toBe(true);
    });

    it("returns to the last used pane instead of wrapping to the first pane", () => {
      pane2 = pane1.splitRight();
      const pane3 = pane2.splitRight();
      pane2.activate();
      pane3.activate();

      pane3.destroy();

      expect(container.getActivePane()).toBe(pane2);
      expect(pane2.isFocused()).toBe(true);

      pane2.destroy();

      expect(container.getActivePane()).toBe(pane1);
    });

    it("uses the latest activation when a pane has been visited more than once", () => {
      pane2 = pane1.splitRight();
      const pane3 = pane2.splitRight();
      pane1.activate();
      pane2.activate();
      pane3.activate();
      pane1.activate();

      pane1.destroy();

      expect(container.getActivePane()).toBe(pane3);
    });

    it("skips closed inactive panes without changing the active pane", () => {
      pane2 = pane1.splitRight();
      const pane3 = pane2.splitRight();
      pane2.activate();
      pane3.activate();

      pane2.destroy();

      expect(container.getActivePane()).toBe(pane3);

      pane3.destroy();

      expect(container.getActivePane()).toBe(pane1);
    });

    it("uses layout order when no surviving pane has been active", () => {
      pane2 = pane1.splitRight({ activate: false });
      pane1.splitDown({ activate: false });

      pane1.destroy();

      expect(container.getActivePane()).toBe(container.getPanes()[0]);
    });
  });

  describe("::onDidChangeActivePane()", () => {
    let container, pane1, pane2, observed;

    beforeEach(() => {
      container = new PaneContainer(params);
      container.getRoot().addItems([{ canCopy: () => false }, { canCopy: () => false }]);
      container
        .getRoot()
        .splitRight({ items: [{ canCopy: () => false }, { canCopy: () => false }] });
      [pane1, pane2] = container.getPanes();

      observed = [];
      container.onDidChangeActivePane((pane) => observed.push(pane));
    });

    it("invokes observers when the active pane changes", () => {
      pane1.activate();
      pane2.activate();
      expect(observed).toEqual([pane1, pane2]);
    });
  });

  describe("::onDidChangeActivePaneItem()", () => {
    let container, pane1, pane2, observed;

    beforeEach(() => {
      container = new PaneContainer(params);
      container.getRoot().addItems([{ canCopy: () => false }, { canCopy: () => false }]);
      container
        .getRoot()
        .splitRight({ items: [{ canCopy: () => false }, { canCopy: () => false }] });
      [pane1, pane2] = container.getPanes();

      observed = [];
      container.onDidChangeActivePaneItem((item) => observed.push(item));
    });

    it("invokes observers when the active item of the active pane changes", () => {
      pane2.activateNextItem();
      pane2.activateNextItem();
      expect(observed).toEqual([pane2.itemAtIndex(1), pane2.itemAtIndex(0)]);
    });

    it("invokes observers when the active pane changes", () => {
      pane1.activate();
      pane2.activate();
      expect(observed).toEqual([pane1.itemAtIndex(0), pane2.itemAtIndex(0)]);
    });

    it("does not expose already-destroyed items while the container is being destroyed", () => {
      const disposedEmitter = new Emitter();
      const stubItem = {
        canCopy: () => false,
        destroy() {
          disposedEmitter.dispose();
        },
        onDidChangeTitle(callback) {
          return disposedEmitter.on("did-change-title", callback);
        },
      };
      const activeItemEmitter = new Emitter();
      const activeItem = {
        canCopy: () => false,
        destroy() {
          activeItemEmitter.emit("did-destroy");
        },
        onDidDestroy(callback) {
          return activeItemEmitter.on("did-destroy", callback);
        },
      };

      pane2.addItems([stubItem, activeItem]);
      pane2.activateItem(activeItem);
      observed.length = 0;
      container.onDidChangeActivePaneItem((item) => item.onDidChangeTitle(() => {}));

      expect(() => container.destroy()).not.toThrow();
      expect(observed).toEqual([]);
    });
  });

  describe("composite active pane changes", () => {
    let container, pane1, pane2, item1, item2, item3, item4, observed, panes;

    beforeEach(() => {
      item1 = { canCopy: () => false };
      item2 = { canCopy: () => false };
      item3 = { canCopy: () => false };
      item4 = { canCopy: () => false };
      container = new PaneContainer(params);
      pane1 = container.getActivePane();
      pane1.addItems([item1, item2]);
      pane2 = pane1.splitRight({ items: [item3, item4], activate: false });
      container.cancelStoppedChangingActivePaneItemTimeout();
      observed = [];
      panes = [];
      container.onDidChangeActivePane((pane) => panes.push(pane));
      container.onDidChangeActivePaneItem((item) => {
        expect(container.getActivePaneItem()).toBe(item);
        observed.push(item);
      });
    });

    afterEach(() => container.destroy());

    it("selects and focuses an item in another pane with one final notification", () => {
      pane2.activateItem(item4, { activatePane: true });

      expect(container.getActivePane()).toBe(pane2);
      expect(container.getActivePaneItem()).toBe(item4);
      expect(panes).toEqual([pane2]);
      expect(observed).toEqual([item4]);
      expect(pane1.isFocused()).toBe(false);
      expect(pane2.isFocused()).toBe(true);
    });

    it("leaves ordinary item selection in an inactive pane inactive", () => {
      pane2.activateItem(item4);

      expect(container.getActivePane()).toBe(pane1);
      expect(pane2.getActiveItem()).toBe(item4);
      expect(panes).toEqual([]);
      expect(observed).toEqual([]);
    });

    it("moves the active item to a split without publishing its source's fallback", () => {
      const split = pane1.transactActiveState(() => {
        const split = pane1.splitRight({ activate: false });
        pane1.moveItemToPane(item1, split, undefined, { preserveSourcePane: true });
        split.activateItem(item1, { activatePane: true });
        return split;
      });

      expect(container.getActivePane()).toBe(split);
      expect(pane1.getActiveItem()).toBe(item2);
      expect(panes).toEqual([split]);
      expect(observed).toEqual([item1]);
    });

    it("moves a sole active item to a split without publishing an empty or unrelated pane", () => {
      pane1.removeItem(item2, false);
      observed.length = 0;
      const split = pane1.transactActiveState(() => {
        const split = pane1.splitRight({ activate: false });
        pane1.moveItemToPane(item1, split, undefined, { preserveSourcePane: true });
        split.activateItem(item1, { activatePane: true });
        return split;
      });

      expect(container.getActivePane()).toBe(split);
      expect(container.getActivePaneItem()).toBe(item1);
      expect(panes).toEqual([split]);
      expect(observed).toEqual([item1]);
    });

    it("copies an active item into a split and publishes the copy once", () => {
      const copy = { canCopy: () => false };
      item1.copy = () => copy;
      const split = pane1.splitRight({ items: [item1.copy()] });

      expect(container.getActivePane()).toBe(split);
      expect(pane1.getActiveItem()).toBe(item1);
      expect(observed).toEqual([copy]);
    });

    it("closes the final item of an active pane without publishing an empty context", () => {
      lumine.config.set("core.destroyEmptyPanes", true);
      pane1.removeItem(item2, false);
      pane1.destroyItem(item1);

      expect(container.getActivePane()).toBe(pane2);
      expect(panes).toEqual([pane2]);
      expect(observed).toEqual([item3]);
    });

    it("still publishes an empty context when the remaining pane becomes empty", () => {
      pane2.destroy();
      pane1.removeItem(item2, false);
      panes.length = 0;
      observed.length = 0;
      pane1.destroyItem(item1);

      expect(container.getActivePane()).toBe(pane1);
      expect(panes).toEqual([]);
      expect(observed).toEqual([undefined]);
    });

    it("moves the sole active item into a populated pane without publishing its previous item", () => {
      lumine.config.set("core.destroyEmptyPanes", true);
      pane1.removeItem(item2, false);
      pane1.transactActiveState(() => {
        pane1.moveItemToPane(item1, pane2);
        pane2.activateItem(item1);
      });

      expect(container.getActivePane()).toBe(pane2);
      expect(pane2.getActiveItem()).toBe(item1);
      expect(panes).toEqual([pane2]);
      expect(observed).toEqual([item1]);
    });

    it("retains the source's final fallback when a move leaves the source active", () => {
      pane1.transactActiveState(() => {
        pane1.moveItemToPane(item1, pane2);
        pane2.activateItem(item1);
      });

      expect(container.getActivePane()).toBe(pane1);
      expect(pane2.getActiveItem()).toBe(item1);
      expect(observed).toEqual([item2]);
    });

    it("keeps local view events immediate and combines nested operations synchronously", () => {
      const localItems = [];
      const activated = [];
      pane1.onDidChangeActiveItem((item) => localItems.push(item));
      pane2.onDidChangeActiveItem((item) => localItems.push(item));
      container.onDidActivatePane((pane) => activated.push(pane));
      const result = pane1.transactActiveState(() => {
        pane1.activateItem(item2);
        pane2.activateItem(item4, { activatePane: true });
        expect(localItems).toEqual([item2, item4]);
        expect(observed).toEqual([]);
        expect(panes).toEqual([]);
        expect(activated).toEqual([]);
        return item4;
      });

      expect(result).toBe(item4);
      expect(observed).toEqual([item4]);
      expect(panes).toEqual([pane2]);
      expect(activated).toEqual([pane2]);
    });

    it("does not publish temporary selections that return to the initial context", () => {
      pane1.transactActiveState(() => {
        pane1.activateItem(item2);
        pane1.activateItem(item1);
      });

      expect(observed).toEqual([]);
      advanceClock(100);
      expect(observed).toEqual([]);
    });

    it("flushes committed changes and clears the transaction after an exception", () => {
      const error = new Error("Selection interrupted");
      expect(() =>
        pane1.transactActiveState(() => {
          pane2.activateItem(item4, { activatePane: true });
          throw error;
        }),
      ).toThrow(error);
      expect(observed).toEqual([item4]);

      pane1.activateItem(item2, { activatePane: true });
      expect(observed).toEqual([item4, item2]);
    });

    it("rejects asynchronous transactions before invoking their callback", () => {
      let invoked = false;
      expect(() =>
        pane1.transactActiveState(async () => {
          invoked = true;
        }),
      ).toThrowError(TypeError, /synchronous callback/);
      expect(invoked).toBe(false);

      expect(() => pane1.transactActiveState(() => Promise.resolve())).toThrowError(
        TypeError,
        /cannot return a Promise/,
      );
      pane1.activateItem(item2);
      expect(observed).toEqual([item2]);
    });

    it("keeps an ordinary pane activation immediate", () => {
      pane2.activate();

      expect(panes).toEqual([pane2]);
      expect(observed).toEqual([item3]);
    });

    it("enlists another container before a direct active-item mutation", () => {
      const other = new PaneContainer(params);
      const otherPane = other.getActivePane();
      otherPane.addItems([item3, item4]);
      const otherItems = [];
      other.onDidChangeActivePaneItem((item) => otherItems.push(item));

      try {
        pane1.transactActiveState(() => {
          otherPane.setActiveItem(item4);
          expect(otherItems).toEqual([]);
        });

        expect(otherItems).toEqual([item4]);
        expect(observed).toEqual([]);
      } finally {
        other.destroy();
      }
    });
  });

  describe("::onDidStopChangingActivePaneItem()", () => {
    let container, pane1, pane2, observed;

    beforeEach(() => {
      container = new PaneContainer(params);
      container.getRoot().addItems([{ canCopy: () => false }, { canCopy: () => false }]);
      container
        .getRoot()
        .splitRight({ items: [{ canCopy: () => false }, { canCopy: () => false }] });
      [pane1, pane2] = container.getPanes();

      observed = [];
      container.onDidStopChangingActivePaneItem((item) => observed.push(item));
    });

    it("invokes observers once when the active item of the active pane changes", () => {
      pane2.activateNextItem();
      pane2.activateNextItem();
      expect(observed).toEqual([]);
      advanceClock(100);
      expect(observed).toEqual([pane2.itemAtIndex(0)]);
    });

    it("invokes observers once when the active pane changes", () => {
      pane1.activate();
      pane2.activate();
      expect(observed).toEqual([]);
      advanceClock(100);
      expect(observed).toEqual([pane2.itemAtIndex(0)]);
    });
  });

  describe("::onDidActivatePane", () => {
    it("invokes observers when a pane is activated (even if it was already active)", () => {
      const container = new PaneContainer(params);
      container.getRoot().splitRight();
      const [pane1, pane2] = container.getPanes();

      const activatedPanes = [];
      container.onDidActivatePane((pane) => activatedPanes.push(pane));

      pane1.activate();
      pane1.activate();
      pane2.activate();
      pane2.activate();
      expect(activatedPanes).toEqual([pane1, pane1, pane2, pane2]);
    });
  });

  describe("::observePanes()", () => {
    it("invokes observers with all current and future panes", () => {
      const container = new PaneContainer(params);
      container.getRoot().splitRight();
      const [pane1, pane2] = container.getPanes();

      const observed = [];
      container.observePanes((pane) => observed.push(pane));

      const pane3 = pane2.splitDown();
      const pane4 = pane2.splitRight();

      expect(observed).toEqual([pane1, pane2, pane3, pane4]);
    });
  });

  describe("::observePaneItems()", () =>
    it("invokes observers with all current and future pane items", () => {
      const container = new PaneContainer(params);
      container.getRoot().addItems([{ canCopy: () => false }, { canCopy: () => false }]);
      container.getRoot().splitRight({ items: [{ canCopy: () => false }] });
      const pane2 = container.getPanes()[1];
      const observed = [];
      container.observePaneItems((pane) => observed.push(pane));

      const pane3 = pane2.splitDown({ items: [{ canCopy: () => false }] });
      pane3.addItems([{ canCopy: () => false }, { canCopy: () => false }]);

      expect(observed).toEqual(container.getPaneItems());
    }));

  describe("::confirmClose()", () => {
    let container, pane1, pane2;

    beforeEach(() => {
      class TestItem {
        constructor() {
          this.fileState = "modified";
          this.save = jasmine.createSpy("save").and.callFake(() => {
            this.fileState = "unmodified";
          });
        }

        canCopy() {
          return false;
        }

        getFileState() {
          return this.fileState;
        }

        shouldPromptToSave() {
          return this.fileState !== "unmodified";
        }
        getURI() {
          return "test";
        }
      }

      container = new PaneContainer(params);
      container.getRoot().splitRight();
      [pane1, pane2] = container.getPanes();
      pane1.addItem(new TestItem());
      pane2.addItem(new TestItem());
    });

    it("returns true if the user saves all modified files when prompted", async () => {
      confirm.and.returnValue(Promise.resolve(0));
      const saved = await container.confirmClose();
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(saved).toBeTruthy();
      for (const item of container.getPaneItems()) {
        expect(item.save).toHaveBeenCalledTimes(1);
        expect(item.getFileState()).toBe("unmodified");
      }
    });

    it("refuses to close if the save method disappears while the first prompt is open", async () => {
      const dialog = Promise.withResolvers();
      confirm.and.returnValue(dialog.promise);
      const closing = container.confirmClose();
      const [first, second] = container.getPaneItems();
      delete first.save;
      dialog.resolve(0);
      expect(await closing).toBeFalse();
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(first.getFileState()).toBe("modified");
      expect(second.save).not.toHaveBeenCalled();
    });

    it("returns false if the user cancels saving any modified file", async () => {
      confirm.and.returnValue(Promise.resolve(1));
      const saved = await container.confirmClose();
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(saved).toBeFalsy();
      for (const item of container.getPaneItems()) expect(item.save).not.toHaveBeenCalled();
    });
  });

  describe("::onDidAddPane(callback)", () => {
    it("invokes the given callback when panes are added", () => {
      const container = new PaneContainer(params);
      const events = [];
      container.onDidAddPane((event) => {
        expect(container.getPanes().includes(event.pane)).toBe(true);
        events.push(event);
      });

      const pane1 = container.getActivePane();
      const pane2 = pane1.splitRight();
      const pane3 = pane2.splitDown();

      expect(events).toEqual([{ pane: pane2 }, { pane: pane3 }]);
    });
  });

  describe("::onWillDestroyPane(callback)", () => {
    it("invokes the given callback before panes or their items are destroyed", () => {
      class TestItem {
        canCopy() {
          return false;
        }

        constructor() {
          this._isDestroyed = false;
        }
        destroy() {
          this._isDestroyed = true;
        }
        isDestroyed() {
          return this._isDestroyed;
        }
      }

      const container = new PaneContainer(params);
      const events = [];
      container.onWillDestroyPane((event) => {
        const itemsDestroyed = event.pane.getItems().map((item) => item.isDestroyed());
        events.push([event, { itemsDestroyed }]);
      });

      const pane1 = container.getActivePane();
      const pane2 = pane1.splitRight();
      pane2.addItem(new TestItem());

      pane2.destroy();

      expect(events).toEqual([[{ pane: pane2 }, { itemsDestroyed: [false] }]]);
    });
  });

  describe("::onDidDestroyPane(callback)", () => {
    it("invokes the given callback when panes are destroyed", () => {
      const container = new PaneContainer(params);
      const events = [];
      container.onDidDestroyPane((event) => {
        expect(container.getPanes().includes(event.pane)).toBe(false);
        events.push(event);
      });

      const pane1 = container.getActivePane();
      const pane2 = pane1.splitRight();
      const pane3 = pane2.splitDown();

      pane2.destroy();
      pane3.destroy();

      expect(events).toEqual([{ pane: pane2 }, { pane: pane3 }]);
    });

    it("invokes the given callback when the container is destroyed", () => {
      const container = new PaneContainer(params);
      const events = [];
      container.onDidDestroyPane((event) => {
        expect(container.getPanes().includes(event.pane)).toBe(false);
        events.push(event);
      });

      const pane1 = container.getActivePane();
      const pane2 = pane1.splitRight();
      const pane3 = pane2.splitDown();

      container.destroy();

      expect(events).toEqual([{ pane: pane1 }, { pane: pane2 }, { pane: pane3 }]);
    });
  });

  describe("::onWillDestroyPaneItem() and ::onDidDestroyPaneItem()", () => {
    it("invokes the given callbacks when an item will be destroyed on any pane", async () => {
      const container = new PaneContainer(params);
      const pane1 = container.getRoot();
      const item1 = { canCopy: () => false };
      const item2 = { canCopy: () => false };
      const item3 = { canCopy: () => false };

      pane1.addItem(item1);
      const events = [];
      container.onWillDestroyPaneItem((event) => events.push(["will", event]));
      container.onDidDestroyPaneItem((event) => events.push(["did", event]));
      const pane2 = pane1.splitRight({ items: [item2, item3] });

      await pane1.destroyItem(item1);
      await pane2.destroyItem(item3);
      await pane2.destroyItem(item2);

      expect(events.length).toBe(6);
      expect(events[1]).toEqual(["did", { item: item1, pane: pane1, index: 0 }]);
      expect(events[3]).toEqual(["did", { item: item3, pane: pane2, index: 1 }]);
      expect(events[5]).toEqual(["did", { item: item2, pane: pane2, index: 0 }]);

      expect(events[0][0]).toEqual("will");
      expect(events[0][1].item).toEqual(item1);
      expect(events[0][1].pane).toEqual(pane1);
      expect(events[0][1].index).toEqual(0);
      expect(typeof events[0][1].prevent).toEqual("function");

      expect(events[2][0]).toEqual("will");
      expect(events[2][1].item).toEqual(item3);
      expect(events[2][1].pane).toEqual(pane2);
      expect(events[2][1].index).toEqual(1);
      expect(typeof events[2][1].prevent).toEqual("function");

      expect(events[4][0]).toEqual("will");
      expect(events[4][1].item).toEqual(item2);
      expect(events[4][1].pane).toEqual(pane2);
      expect(events[4][1].index).toEqual(0);
      expect(typeof events[4][1].prevent).toEqual("function");
    });
  });

  describe("::saveAll()", () => {
    it("saves all pane items whose file state is dirty", async () => {
      const container = new PaneContainer(params);
      const pane1 = container.getRoot();
      pane1.splitRight();

      const item1 = {
        canCopy: () => false,
        saved: false,
        getURI() {
          return "";
        },
        getFileState() {
          return "modified";
        },
        save() {
          this.saved = true;
        },
      };
      const item2 = {
        canCopy: () => false,
        saved: false,
        getURI() {
          return "";
        },
        getFileState() {
          return "unmodified";
        },
        save() {
          this.saved = true;
        },
      };
      const item3 = {
        canCopy: () => false,
        saved: false,
        getURI() {
          return "";
        },
        getFileState() {
          return "removed";
        },
        save() {
          this.saved = true;
        },
      };

      pane1.addItem(item1);
      pane1.addItem(item2);
      pane1.addItem(item3);

      await container.saveAll();

      expect(item1.saved).toBe(true);
      expect(item2.saved).toBe(false);
      expect(item3.saved).toBe(true);
    });

    it("returns a promise that waits for every pane to save", async () => {
      jasmine.useRealClock();

      const container = new PaneContainer(params);
      const pane1 = container.getRoot();
      const pane2 = pane1.splitRight();

      const item1 = {
        canCopy: () => false,
        saved: false,
        getURI() {
          return "";
        },
        getFileState() {
          return "modified";
        },
        save() {
          this.saved = true;
        },
      };
      const item2 = {
        canCopy: () => false,
        saved: false,
        getURI() {
          return "";
        },
        getFileState() {
          return "conflicted";
        },
        save() {
          return new Promise((resolve) => {
            setTimeout(() => {
              this.saved = true;
              resolve();
            }, 50);
          });
        },
      };

      pane1.addItem(item1);
      pane2.addItem(item2);

      const saveAllPromise = container.saveAll();

      expect(saveAllPromise instanceof Promise).toBe(true);
      expect(item1.saved).toBe(true);
      expect(item2.saved).toBe(false);

      await saveAllPromise;

      expect(item2.saved).toBe(true);
    });
  });

  describe("when the active pane is closed", () => {
    let container;

    const focusableItem = () => {
      const element = copyableElement("div");
      element.tabIndex = -1;
      return element;
    };

    // A pane element only hands focus on to its item from its own capture
    // listener, and a `focus()` call fires no event at all while the window is
    // not the focused one -- the state a native menu leaves the renderer in.
    // Swallowing the event stands in for that, so these cover `Close Pane` as
    // it is actually reached: from a menu, with nothing delivering the event.
    const withoutFocusEvents = async (fn) => {
      const swallow = (event) => event.stopPropagation();
      document.addEventListener("focus", swallow, { capture: true });
      try {
        await fn();
      } finally {
        document.removeEventListener("focus", swallow, { capture: true });
      }
    };

    beforeEach(() => {
      container = new PaneContainer(params);
      jasmine.attachToDOM(container.getElement());
    });

    it("focuses the surviving pane's active item, not the bare pane", async () => {
      const pane1 = container.getActivePane();
      const item1 = focusableItem();
      pane1.addItem(item1);
      const pane2 = pane1.splitRight({ items: [focusableItem()] });
      pane2.getElement().focus();

      await withoutFocusEvents(() => pane2.close());

      expect(container.getActivePane()).toBe(pane1);
      expect(document.activeElement).toBe(item1);
    });

    it("focuses the surviving pane's active item when that pane is reparented", async () => {
      // a | (b over c): closing b collapses the inner axis, so the pane that
      // was just activated is also the one whose element is re-attached.
      const paneA = container.getActivePane();
      paneA.addItem(focusableItem());
      const paneB = paneA.splitRight({ items: [focusableItem()] });
      const itemC = focusableItem();
      const paneC = paneB.splitDown({ items: [itemC] });
      paneC.activate();
      paneB.activate();
      paneB.getElement().focus();

      await withoutFocusEvents(() => paneB.close());

      expect(container.getActivePane()).toBe(paneC);
      expect(document.activeElement).toBe(itemC);
    });

    it("returns DOM focus to the last used pane after closing the third pane", async () => {
      const pane1 = container.getActivePane();
      pane1.addItem(focusableItem());
      const item2 = focusableItem();
      const pane2 = pane1.splitRight({ items: [item2] });
      const pane3 = pane2.splitRight({ items: [focusableItem()] });
      pane2.getElement().focus();
      pane3.getElement().focus();

      await withoutFocusEvents(() => pane3.close());

      expect(container.getActivePane()).toBe(pane2);
      expect(document.activeElement).toBe(item2);
    });

    it("leaves the reparented pane's focus claim behind when another pane wins", async () => {
      // a | (b over c): closing c reparents b, but a is the pane that was
      // activated, so b must not take the focus back on its way up.
      const paneA = container.getActivePane();
      const itemA = focusableItem();
      paneA.addItem(itemA);
      const paneB = paneA.splitRight({ items: [focusableItem()] });
      const paneC = paneB.splitDown({ items: [focusableItem()] });
      paneA.activate();
      paneC.getElement().focus();

      await withoutFocusEvents(() => paneC.close());

      expect(container.getActivePane()).toBe(paneA);
      expect(paneB.isFocused()).toBe(false);
      expect(document.activeElement).toBe(itemA);
    });
  });
});
