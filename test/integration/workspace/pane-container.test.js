const { describe, beforeEach, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const specClock = require("../../../spec/helpers/test-clock")();
const { copyableElement } = require("../../../spec/helpers/pane-item-fixtures");
const PaneContainer = require("../../../src/workspace/panes/pane-container");
const Pane = require("../../../src/workspace/panes/pane");
const ItemRegistry = require("../../../src/workspace/items/item-registry");
const { Disposable, Emitter } = require("@lumine-code/event-kit");

describe("PaneContainer", () => {
  let confirm, params;

  beforeEach((t) => {
    const confirmation = Promise.resolve(0);
    confirm = t.mock.method(lumine.applicationDelegate, "confirm", () => confirmation);
    params = {
      location: "center",
      config: lumine.config,
      deserializerManager: lumine.deserializers,
      applicationDelegate: lumine.applicationDelegate,
      viewRegistry: lumine.views,
    };
  });

  it("finds the first occupied split without flattening panes or reading later items", (t) => {
    const container = new PaneContainer(params);
    try {
      const right = container.getActivePane().splitRight({ activate: false });
      const lower = right.splitDown({ activate: false });
      const last = lower.splitRight({ activate: false });
      assert.equal(container.hasPaneItems(), false);
      assert.equal(container.getFirstPaneItem(), undefined);
      const first = {};
      const second = {};
      last.addItem(second);
      lower.addItem(first);

      const panes = t.mock.method(container, "getPanes");
      const items = t.mock.method(container.getRoot(), "getItems");
      const later = t.mock.method(last, "itemAtIndex");
      assert.equal(container.hasPaneItems(), true);
      assert.equal(container.getFirstPaneItem(), first);
      assert.equal(panes.mock.callCount(), 0);
      assert.equal(items.mock.callCount(), 0);
      assert.equal(later.mock.callCount(), 0);

      lower.removeItem(first);
      assert.equal(container.getFirstPaneItem(), second);
      last.removeItem(second);
      assert.equal(container.hasPaneItems(), false);
    } finally {
      container.destroy();
    }
    assert.equal(container.hasPaneItems(), false);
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
      assert.equal(container.getRoot().getOrientation(), "horizontal");
      assert.deepEqual(container.getRoot().getChildren(), [stack, column]);
      assert.equal(container.getActivePane(), top);

      column.destroy();
      assert.equal(container.getRoot(), stack);
      assert.deepEqual(container.serialize(), before);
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
      assert.equal(container.getRoot(), root);
      assert.deepEqual(root.getChildren(), [top, row, bottom]);
      assert.deepEqual(
        root.getChildren().map((child) => child.getFlexScale()),
        [1.25, 1.25, 0.75],
      );

      top.destroy();
      assert.deepEqual(container.serialize(), before);
    } finally {
      container.destroy();
    }
  });

  describe("::paneForItem()", () => {
    it("finds live membership without copying item lists", (t) => {
      const container = new PaneContainer(params);
      try {
        const source = container.getActivePane();
        source.addItem({});
        const item = {};
        const destination = source.splitRight({ items: [item], activate: false });
        const absent = {};
        const snapshot = destination.getItems();
        snapshot.splice(0, 1, absent);

        const sourceReads = t.mock.method(source, "getItems");
        const destinationReads = t.mock.method(destination, "getItems");
        const enumerate = t.mock.method(container, "getPanes");
        assert.equal(container.paneForItem(item), destination);
        assert.equal(container.paneForItem(absent), undefined);
        assert.equal(sourceReads.mock.callCount(), 0);
        assert.equal(destinationReads.mock.callCount(), 0);
        assert.equal(enumerate.mock.callCount(), 0);

        destination.moveItemToPane(item, source, undefined, { preserveSourcePane: true });
        assert.equal(container.paneForItem(item), source);
        source.removeItem(item);
        assert.equal(container.paneForItem(item), undefined);
      } finally {
        container.destroy();
      }
    });

    it("keeps ownership with the same pane across transfer and rollback", (t) => {
      const release = t.mock.fn();
      const register = t.mock.fn(() => new Disposable(release));
      const registry = new ItemRegistry({ onAdd: register });
      const source = new PaneContainer({ ...params, globalItemRegistry: registry });
      const target = new PaneContainer({ ...params, globalItemRegistry: registry });
      const moving = source.getRoot();
      const placeholder = target.getRoot();
      const item = {};
      try {
        moving.addItem(item);
        moving.setContainer(target, { transferred: true });
        assert.equal(source.hasPaneItems(), false);
        assert.equal(target.hasPaneItems(), false);
        assert.equal(registry.paneForItem(item), undefined);
        assert.equal(source.paneForItem(item), undefined);
        assert.equal(target.paneForItem(item), undefined);

        source.setRoot(new Pane(params));
        source.didActivatePane(source.getRoot());
        target.setRoot(moving);
        target.didActivatePane(moving);
        assert.equal(target.hasPaneItems(), true);
        assert.equal(target.paneForItem(item), moving);

        moving.setContainer(source, { transferred: true });
        target.setRoot(placeholder);
        target.didActivatePane(placeholder);
        source.setRoot(moving);
        source.didActivatePane(moving);
        assert.equal(source.hasPaneItems(), true);
        assert.equal(target.hasPaneItems(), false);
        assert.equal(source.paneForItem(item), moving);
        assert.equal(target.paneForItem(item), undefined);
        assert.deepEqual(globalThis.callArgs(register), [[item]]);
        assert.equal(release.mock.callCount(), 0);
        moving.removeItem(item);
        assert.equal(release.mock.callCount(), 1);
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

        assert.deepEqual(seen, [pane, undefined]);
        assert.deepEqual(pane.getItems(), [last, first]);
        assert.equal(container.paneForItem(first), pane);
        assert.equal(container.paneForItem(last), pane);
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
        assert.throws(
          () => original.splitRight({ items: [staged, failedItem] }),
          (thrown) => thrown === failure,
        );
        assert.equal(container.getRoot(), original);
        assert.equal(registry.hasItem(staged), false);
        assert.equal(registry.hasItem(failedItem), false);
        assert.equal(container.paneForItem(existing), original);

        const restored = new Pane({ ...params, items: [staged, failedItem] });
        assert.throws(
          () =>
            container.deserialize(
              { version: 1, activePaneId: restored.id, root: {} },
              { deserialize: () => restored },
            ),
          (thrown) => thrown === failure,
        );
        assert.equal(container.getRoot(), original);
        assert.equal(container.getActivePane(), original);
        assert.equal(container.paneForItem(existing), original);
        assert.equal(registry.hasItem(staged), false);
      } finally {
        container.destroy();
      }
    });

    it("releases every owner when one registration throws during container teardown", (t) => {
      const first = {};
      const second = {};
      const failure = new Error("unable to dispose the first item");
      const release = t.mock.fn((item) => {
        if (item === first) throw failure;
      });
      const registry = new ItemRegistry({ onAdd: (item) => new Disposable(() => release(item)) });
      const container = new PaneContainer({ ...params, globalItemRegistry: registry });
      container.getRoot().addItems([first, second]);

      assert.throws(
        () => container.destroy(),
        (thrown) => thrown === failure,
      );
      assert.deepEqual(globalThis.callArgs(release), [[first], [second]]);
      assert.equal(registry.hasItem(first), false);
      assert.equal(registry.hasItem(second), false);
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
      assert.equal(pane3A.focused, true);

      const containerB = new PaneContainer(params);
      containerB.deserialize(containerA.serialize(), lumine.deserializers);
      const pane3B = containerB.getPanes()[2];
      assert.equal(pane3B.focused, true);
    });

    it("preserves the active pane across serialization, independent of focus", () => {
      pane3A.activate();
      assert.equal(containerA.getActivePane(), pane3A);

      const containerB = new PaneContainer(params);
      containerB.deserialize(containerA.serialize(), lumine.deserializers);
      const pane3B = containerB.getPanes()[2];
      assert.equal(containerB.getActivePane(), pane3B);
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
      assert.deepEqual(observedActivePanes, [pane3B]);
      assert.deepEqual(activeStatusesByPane.get(pane3B), [false, true]);
      assert.deepEqual(activeStatusesByPane.get(containerB.getPanes()[0]), [false, false]);
      assert.deepEqual(activeStatusesByPane.get(containerB.getPanes()[1]), [false, false]);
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
        assert.deepEqual(initializationErrors, []);
        assert.deepEqual(unregisteredPanes, panes.slice(1));
        assert.deepEqual(
          panes.map((pane) => elements.get(pane)?.getModel()),
          panes,
        );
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
      assert.equal(containerB.getActivePane(), containerB.getPanes()[0]);
    });

    it("starts a new activation order when replacing the layout", () => {
      const containerB = new PaneContainer(params);
      const oldPane = containerB.getActivePane().splitRight().splitRight();
      containerB.deserialize(containerA.serialize(), lumine.deserializers);
      const [pane1B, pane2B, pane3B] = containerB.getPanes();

      pane3B.destroy();

      assert.equal(containerB.getActivePane(), pane1B);
      assert.equal(oldPane.isActive(), false);

      pane2B.activate();
      pane2B.destroy();

      assert.equal(containerB.getActivePane(), pane1B);
    });

    describe("if there are empty panes after deserialization", () => {
      beforeEach((t) => {
        t.mock.method(console, "warn", () => {});
        pane3A.getItems()[0].serialize = () => ({ deserializer: "Bogus" });
      });

      describe("if the 'core.destroyEmptyPanes' config option is false (the default)", () => {
        it("leaves the empty panes intact", () => {
          const state = containerA.serialize();
          const containerB = new PaneContainer(params);
          containerB.deserialize(state, lumine.deserializers);
          const [leftPane, column] = containerB.getRoot().getChildren();
          const [topPane, bottomPane] = column.getChildren();

          assert.equal(leftPane.getItems().length, 1);
          assert.equal(topPane.getItems().length, 1);
          assert.equal(bottomPane.getItems().length, 0);
        });
      });

      describe("if the 'core.destroyEmptyPanes' config option is true", () => {
        it("removes empty panes on deserialization", () => {
          lumine.config.set("core.destroyEmptyPanes", true);

          const state = containerA.serialize();
          const containerB = new PaneContainer(params);
          containerB.deserialize(state, lumine.deserializers);
          const [leftPane, rightPane] = containerB.getRoot().getChildren();

          assert.equal(leftPane.getItems().length, 1);
          assert.equal(rightPane.getItems().length, 1);
        });
      });
    });
  });

  it("does not allow the root pane to be destroyed", () => {
    const container = new PaneContainer(params);
    container.getRoot().destroy();
    assert.notEqual(container.getRoot(), undefined);
    assert.equal(container.getRoot().isDestroyed(), false);
  });

  describe("::getActivePane()", () => {
    let container, pane1, pane2;

    beforeEach(() => {
      container = new PaneContainer(params);
      pane1 = container.getRoot();
    });

    it("returns the first pane if no pane has been made active", () => {
      assert.equal(container.getActivePane(), pane1);
      assert.equal(pane1.isActive(), true);
    });

    it("returns the most pane on which ::activate() was most recently called", () => {
      pane2 = pane1.splitRight();
      pane2.activate();
      assert.equal(container.getActivePane(), pane2);
      assert.equal(pane1.isActive(), false);
      assert.equal(pane2.isActive(), true);
      pane1.activate();
      assert.equal(container.getActivePane(), pane1);
      assert.equal(pane1.isActive(), true);
      assert.equal(pane2.isActive(), false);
    });

    it("returns the previously active pane if the current active pane is destroyed", () => {
      pane2 = pane1.splitRight();
      pane2.activate();
      pane2.destroy();
      assert.equal(container.getActivePane(), pane1);
      assert.equal(pane1.isActive(), true);
    });

    it("returns to the last used pane instead of wrapping to the first pane", () => {
      pane2 = pane1.splitRight();
      const pane3 = pane2.splitRight();
      pane2.activate();
      pane3.activate();

      pane3.destroy();

      assert.equal(container.getActivePane(), pane2);
      assert.equal(pane2.isFocused(), true);

      pane2.destroy();

      assert.equal(container.getActivePane(), pane1);
    });

    it("uses the latest activation when a pane has been visited more than once", () => {
      pane2 = pane1.splitRight();
      const pane3 = pane2.splitRight();
      pane1.activate();
      pane2.activate();
      pane3.activate();
      pane1.activate();

      pane1.destroy();

      assert.equal(container.getActivePane(), pane3);
    });

    it("skips closed inactive panes without changing the active pane", () => {
      pane2 = pane1.splitRight();
      const pane3 = pane2.splitRight();
      pane2.activate();
      pane3.activate();

      pane2.destroy();

      assert.equal(container.getActivePane(), pane3);

      pane3.destroy();

      assert.equal(container.getActivePane(), pane1);
    });

    it("uses layout order when no surviving pane has been active", () => {
      pane2 = pane1.splitRight({ activate: false });
      pane1.splitDown({ activate: false });

      pane1.destroy();

      assert.equal(container.getActivePane(), container.getPanes()[0]);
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
      assert.deepEqual(observed, [pane1, pane2]);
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
      assert.deepEqual(observed, [pane2.itemAtIndex(1), pane2.itemAtIndex(0)]);
    });

    it("invokes observers when the active pane changes", () => {
      pane1.activate();
      pane2.activate();
      assert.deepEqual(observed, [pane1.itemAtIndex(0), pane2.itemAtIndex(0)]);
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

      assert.doesNotThrow(() => container.destroy());
      assert.deepEqual(observed, []);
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
        assert.equal(container.getActivePaneItem(), item);
        observed.push(item);
      });
    });

    afterEach(() => {
      return container.destroy();
    });

    it("selects and focuses an item in another pane with one final notification", () => {
      pane2.activateItem(item4, { activatePane: true });

      assert.equal(container.getActivePane(), pane2);
      assert.equal(container.getActivePaneItem(), item4);
      assert.deepEqual(panes, [pane2]);
      assert.deepEqual(observed, [item4]);
      assert.equal(pane1.isFocused(), false);
      assert.equal(pane2.isFocused(), true);
    });

    it("leaves ordinary item selection in an inactive pane inactive", () => {
      pane2.activateItem(item4);

      assert.equal(container.getActivePane(), pane1);
      assert.equal(pane2.getActiveItem(), item4);
      assert.deepEqual(panes, []);
      assert.deepEqual(observed, []);
    });

    it("moves the active item to a split without publishing its source's fallback", () => {
      const split = pane1.transactActiveState(() => {
        const split = pane1.splitRight({ activate: false });
        pane1.moveItemToPane(item1, split, undefined, { preserveSourcePane: true });
        split.activateItem(item1, { activatePane: true });
        return split;
      });

      assert.equal(container.getActivePane(), split);
      assert.equal(pane1.getActiveItem(), item2);
      assert.deepEqual(panes, [split]);
      assert.deepEqual(observed, [item1]);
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

      assert.equal(container.getActivePane(), split);
      assert.equal(container.getActivePaneItem(), item1);
      assert.deepEqual(panes, [split]);
      assert.deepEqual(observed, [item1]);
    });

    it("copies an active item into a split and publishes the copy once", () => {
      const copy = { canCopy: () => false };
      item1.copy = () => copy;
      const split = pane1.splitRight({ items: [item1.copy()] });

      assert.equal(container.getActivePane(), split);
      assert.equal(pane1.getActiveItem(), item1);
      assert.deepEqual(observed, [copy]);
    });

    it("closes the final item of an active pane without publishing an empty context", () => {
      lumine.config.set("core.destroyEmptyPanes", true);
      pane1.removeItem(item2, false);
      pane1.destroyItem(item1);

      assert.equal(container.getActivePane(), pane2);
      assert.deepEqual(panes, [pane2]);
      assert.deepEqual(observed, [item3]);
    });

    it("still publishes an empty context when the remaining pane becomes empty", () => {
      pane2.destroy();
      pane1.removeItem(item2, false);
      panes.length = 0;
      observed.length = 0;
      pane1.destroyItem(item1);

      assert.equal(container.getActivePane(), pane1);
      assert.deepEqual(panes, []);
      assert.deepEqual(observed, [undefined]);
    });

    it("moves the sole active item into a populated pane without publishing its previous item", () => {
      lumine.config.set("core.destroyEmptyPanes", true);
      pane1.removeItem(item2, false);
      pane1.transactActiveState(() => {
        pane1.moveItemToPane(item1, pane2);
        pane2.activateItem(item1);
      });

      assert.equal(container.getActivePane(), pane2);
      assert.equal(pane2.getActiveItem(), item1);
      assert.deepEqual(panes, [pane2]);
      assert.deepEqual(observed, [item1]);
    });

    it("retains the source's final fallback when a move leaves the source active", () => {
      pane1.transactActiveState(() => {
        pane1.moveItemToPane(item1, pane2);
        pane2.activateItem(item1);
      });

      assert.equal(container.getActivePane(), pane1);
      assert.equal(pane2.getActiveItem(), item1);
      assert.deepEqual(observed, [item2]);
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
        assert.deepEqual(localItems, [item2, item4]);
        assert.deepEqual(observed, []);
        assert.deepEqual(panes, []);
        assert.deepEqual(activated, []);
        return item4;
      });

      assert.equal(result, item4);
      assert.deepEqual(observed, [item4]);
      assert.deepEqual(panes, [pane2]);
      assert.deepEqual(activated, [pane2]);
    });

    it("does not publish temporary selections that return to the initial context", () => {
      pane1.transactActiveState(() => {
        pane1.activateItem(item2);
        pane1.activateItem(item1);
      });

      assert.deepEqual(observed, []);
      specClock.tick(100);
      assert.deepEqual(observed, []);
    });

    it("flushes committed changes and clears the transaction after an exception", () => {
      const error = new Error("Selection interrupted");
      assert.throws(
        () =>
          pane1.transactActiveState(() => {
            pane2.activateItem(item4, { activatePane: true });
            throw error;
          }),
        (thrown) => thrown === error,
      );
      assert.deepEqual(observed, [item4]);

      pane1.activateItem(item2, { activatePane: true });
      assert.deepEqual(observed, [item4, item2]);
    });

    it("rejects asynchronous transactions before invoking their callback", () => {
      let invoked = false;
      assert.throws(
        () =>
          pane1.transactActiveState(async () => {
            invoked = true;
          }),
        (error) => error instanceof TypeError && /synchronous callback/.test(error.message),
      );
      assert.equal(invoked, false);

      assert.throws(
        () => pane1.transactActiveState(() => Promise.resolve()),
        (error) => error instanceof TypeError && /cannot return a Promise/.test(error.message),
      );
      pane1.activateItem(item2);
      assert.deepEqual(observed, [item2]);
    });

    it("keeps an ordinary pane activation immediate", () => {
      pane2.activate();

      assert.deepEqual(panes, [pane2]);
      assert.deepEqual(observed, [item3]);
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
          assert.deepEqual(otherItems, []);
        });

        assert.deepEqual(otherItems, [item4]);
        assert.deepEqual(observed, []);
      } finally {
        other.destroy();
      }
    });
  });

  it("keeps the active notebook's observer if subscribing immediately selects it", (t) => {
    const container = new PaneContainer(params);
    t.after(() => container.destroy());
    const pane = container.getActivePane();
    const releaseFirst = t.mock.fn();
    const releaseNext = t.mock.fn();
    const next = {
      canCopy: () => false,
      onDidChangeActiveTextEditors: () => new Disposable(releaseNext),
    };
    const initial = {
      canCopy: () => false,
      onDidChangeActiveTextEditors() {
        pane.activateItem(next);
        return new Disposable(releaseFirst);
      },
    };
    pane.addItems([initial, next]);
    pane.activateItem(initial);
    const observation = container.observeActiveEmbeddedTextEditor(() => {});
    assert.equal(pane.getActiveItem(), next);
    assert.equal(releaseFirst.mock.callCount(), 1);
    assert.equal(releaseNext.mock.callCount(), 0);
    observation.dispose();
    assert.equal(releaseNext.mock.callCount(), 1);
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
      assert.deepEqual(observed, []);
      specClock.tick(100);
      assert.deepEqual(observed, [pane2.itemAtIndex(0)]);
    });

    it("invokes observers once when the active pane changes", () => {
      pane1.activate();
      pane2.activate();
      assert.deepEqual(observed, []);
      specClock.tick(100);
      assert.deepEqual(observed, [pane2.itemAtIndex(0)]);
    });

    it("keeps the final item when an observer activates another pane immediately", () => {
      const first = pane1.getActiveItem();
      const last = pane2.getActiveItem();
      container.onDidChangeActivePaneItem((item) => {
        if (item === first) pane2.activate();
      });
      pane1.activate();
      assert.equal(container.getActivePaneItem(), last);
      specClock.tick(100);
      assert.deepEqual(observed, [last]);
    });

    it("never arms another delay after an active-item observer destroys the container", () => {
      container.onDidChangeActivePaneItem(() => container.destroy());
      pane1.activate();
      assert.equal(container.stoppedChangingActivePaneItemTimeout, null);
      specClock.tick(100);
      assert.deepEqual(observed, []);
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
      assert.deepEqual(activatedPanes, [pane1, pane1, pane2, pane2]);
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

      assert.deepEqual(observed, [pane1, pane2, pane3, pane4]);
    });
  });

  describe("::observePaneItems()", () => {
    it("invokes observers with all current and future pane items", () => {
      const container = new PaneContainer(params);
      container.getRoot().addItems([{ canCopy: () => false }, { canCopy: () => false }]);
      container.getRoot().splitRight({ items: [{ canCopy: () => false }] });
      const pane2 = container.getPanes()[1];
      const observed = [];
      container.observePaneItems((pane) => observed.push(pane));

      const pane3 = pane2.splitDown({ items: [{ canCopy: () => false }] });
      pane3.addItems([{ canCopy: () => false }, { canCopy: () => false }]);

      assert.deepEqual(observed, container.getPaneItems());
    });
  });

  describe("::confirmClose()", () => {
    let container, pane1, pane2;

    beforeEach((t) => {
      class TestItem {
        constructor() {
          this.fileState = "modified";
          this.save = t.mock.fn(() => {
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
      const confirmation = Promise.resolve(0);
      confirm.mock.mockImplementation(() => confirmation);
      const saved = await container.confirmClose();
      assert.equal(confirm.mock.callCount(), 2);
      assert.ok(saved);
      for (const item of container.getPaneItems()) {
        assert.equal(item.save.mock.callCount(), 1);
        assert.equal(item.getFileState(), "unmodified");
      }
    });

    it("refuses to close if the save method disappears while the first prompt is open", async () => {
      const dialog = Promise.withResolvers();
      confirm.mock.mockImplementation(() => dialog.promise);
      const closing = container.confirmClose();
      const [first, second] = container.getPaneItems();
      delete first.save;
      dialog.resolve(0);
      assert.equal(await closing, false);
      assert.equal(confirm.mock.callCount(), 1);
      assert.equal(first.getFileState(), "modified");
      assert.equal(second.save.mock.callCount(), 0);
    });

    it("returns false if the user cancels saving any modified file", async () => {
      const confirmation = Promise.resolve(1);
      confirm.mock.mockImplementation(() => confirmation);
      const saved = await container.confirmClose();
      assert.equal(confirm.mock.callCount(), 1);
      assert.ok(!saved);
      for (const item of container.getPaneItems()) assert.equal(item.save.mock.callCount(), 0);
    });
  });

  describe("::onDidAddPane(callback)", () => {
    it("invokes the given callback when panes are added", () => {
      const container = new PaneContainer(params);
      const events = [];
      container.onDidAddPane((event) => {
        assert.equal(container.getPanes().includes(event.pane), true);
        events.push(event);
      });

      const pane1 = container.getActivePane();
      const pane2 = pane1.splitRight();
      const pane3 = pane2.splitDown();

      assert.deepEqual(events, [{ pane: pane2 }, { pane: pane3 }]);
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

      assert.deepEqual(events, [[{ pane: pane2 }, { itemsDestroyed: [false] }]]);
    });
  });

  describe("::onDidDestroyPane(callback)", () => {
    it("invokes the given callback when panes are destroyed", () => {
      const container = new PaneContainer(params);
      const events = [];
      container.onDidDestroyPane((event) => {
        assert.equal(container.getPanes().includes(event.pane), false);
        events.push(event);
      });

      const pane1 = container.getActivePane();
      const pane2 = pane1.splitRight();
      const pane3 = pane2.splitDown();

      pane2.destroy();
      pane3.destroy();

      assert.deepEqual(events, [{ pane: pane2 }, { pane: pane3 }]);
    });

    it("invokes the given callback when the container is destroyed", () => {
      const container = new PaneContainer(params);
      const events = [];
      container.onDidDestroyPane((event) => {
        assert.equal(container.getPanes().includes(event.pane), false);
        events.push(event);
      });

      const pane1 = container.getActivePane();
      const pane2 = pane1.splitRight();
      const pane3 = pane2.splitDown();

      container.destroy();

      assert.deepEqual(events, [{ pane: pane1 }, { pane: pane2 }, { pane: pane3 }]);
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

      assert.equal(events.length, 6);
      assert.deepEqual(events[1], ["did", { item: item1, pane: pane1, index: 0 }]);
      assert.deepEqual(events[3], ["did", { item: item3, pane: pane2, index: 1 }]);
      assert.deepEqual(events[5], ["did", { item: item2, pane: pane2, index: 0 }]);

      assert.deepEqual(events[0][0], "will");
      assert.deepEqual(events[0][1].item, item1);
      assert.deepEqual(events[0][1].pane, pane1);
      assert.deepEqual(events[0][1].index, 0);
      assert.deepEqual(typeof events[0][1].prevent, "function");

      assert.deepEqual(events[2][0], "will");
      assert.deepEqual(events[2][1].item, item3);
      assert.deepEqual(events[2][1].pane, pane2);
      assert.deepEqual(events[2][1].index, 1);
      assert.deepEqual(typeof events[2][1].prevent, "function");

      assert.deepEqual(events[4][0], "will");
      assert.deepEqual(events[4][1].item, item2);
      assert.deepEqual(events[4][1].pane, pane2);
      assert.deepEqual(events[4][1].index, 0);
      assert.deepEqual(typeof events[4][1].prevent, "function");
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

      assert.equal(item1.saved, true);
      assert.equal(item2.saved, false);
      assert.equal(item3.saved, true);
    });

    it("returns a promise that waits for every pane to save", async () => {
      specClock.useRealClock();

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

      assert.equal(saveAllPromise instanceof Promise, true);
      assert.equal(item1.saved, true);
      assert.equal(item2.saved, false);

      await saveAllPromise;

      assert.equal(item2.saved, true);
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
      globalThis.attachToDOM(container.getElement());
    });

    it("focuses the surviving pane's active item, not the bare pane", async () => {
      const pane1 = container.getActivePane();
      const item1 = focusableItem();
      pane1.addItem(item1);
      const pane2 = pane1.splitRight({ items: [focusableItem()] });
      pane2.getElement().focus();

      await withoutFocusEvents(() => pane2.close());

      assert.equal(container.getActivePane(), pane1);
      assert.equal(document.activeElement, item1);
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

      assert.equal(container.getActivePane(), paneC);
      assert.equal(document.activeElement, itemC);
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

      assert.equal(container.getActivePane(), pane2);
      assert.equal(document.activeElement, item2);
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

      assert.equal(container.getActivePane(), paneA);
      assert.equal(paneB.isFocused(), false);
      assert.equal(document.activeElement, itemA);
    });
  });
});
