const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { Item, usePanes } = require("../../../helpers/pane-fixture");

const { createPane, createContainer } = usePanes();
describe("::moveItem(item, index)", () => {
  let pane, item1, item2, item3, item4;

  beforeEach(() => {
    pane = createPane({
      items: [new Item("A"), new Item("B"), new Item("C"), new Item("D")],
    });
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
    container = createContainer({ config: lumine.config });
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
    container = createContainer({
      config: lumine.config,
      deserializerManager: lumine.deserializers,
    });
    pane1 = container.getActivePane();
    item1 = new Item("A");
    pane1.addItem(item1);
  });

  for (const [split, orientation, first, parentSplit] of [
    ["splitLeft", "horizontal", true, "splitDown"],
    ["splitRight", "horizontal", false, "splitDown"],
    ["splitUp", "vertical", true, "splitRight"],
    ["splitDown", "vertical", false, "splitRight"],
  ]) {
    for (const nested of [false, true]) {
      it(`${split} inserts siblings in a ${orientation} axis ${nested ? "inside the other axis" : "at the root"}`, () => {
        if (nested) pane1[parentSplit]();
        const pane2 = pane1[split]({ items: [new Item("B")] });
        const pane3 = pane1[split]({ items: [new Item("C")] });
        const axis = nested ? container.root.children[0] : container.root;
        assert.equal(axis.orientation, orientation);
        assert.deepEqual(axis.children, first ? [pane2, pane3, pane1] : [pane1, pane3, pane2]);
      });
    }
  }
  it("creates the new pane without activating it", () => {
    pane1.activate();
    const pane2 = pane1.splitRight({ activate: false });
    assert.ok(container.root.children.includes(pane2));
    assert.equal(container.getActivePane(), pane1);
  });
  it("activates the new pane", () => {
    assert.equal(pane1.isActive(), true);
    const pane2 = pane1.splitRight();
    assert.equal(pane1.isActive(), false);
    assert.equal(pane2.isActive(), true);
  });
});

describe("::destroy()", () => {
  let container, pane1, pane2;

  beforeEach(() => {
    container = createContainer({ config: lumine.config });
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
