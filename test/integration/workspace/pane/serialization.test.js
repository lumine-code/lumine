const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { Item, usePanes } = require("../../../helpers/pane-fixture");

const { createPane, restorePane } = usePanes();
describe("serialization", () => {
  let pane = null;
  const itemState = (item) => item.serialize();

  beforeEach((t) => {
    const registration = lumine.deserializers.add(Item);
    t.after(() => registration.dispose());
    pane = createPane({
      items: [new Item("A", "a"), new Item("B", "b"), new Item("C", "c")],
      flexScale: 2,
    });
  });

  it("can serialize and deserialize the pane and all its items", () => {
    const newPane = restorePane(pane.serialize());
    assert.deepEqual(newPane.getItems().map(itemState), pane.getItems().map(itemState));
  });

  it("restores the active item on deserialization", () => {
    pane.activateItemAtIndex(1);
    const newPane = restorePane(pane.serialize());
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

    const restored = restorePane(pane.serialize());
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
    const restored = restorePane(state);
    assert.equal(restored.getActiveItem().name, "B");
    assert.deepEqual(
      restored.itemStack.map((item) => item.name),
      ["C", "B"],
    );
  });

  it("restores the active item when it doesn't implement getURI()", () => {
    pane.items[1].getURI = null;
    pane.activateItemAtIndex(1);
    const newPane = restorePane(pane.serialize());
    assert.deepEqual(newPane.getActiveItem(), newPane.itemAtIndex(1));
  });

  it("restores the correct item when it doesn't implement getURI() and some items weren't deserialized", () => {
    const unserializable = { canCopy: () => false };
    pane.addItem(unserializable, { index: 0 });
    pane.items[2].getURI = null;
    pane.activateItemAtIndex(2);
    const newPane = restorePane(pane.serialize());
    assert.deepEqual(newPane.getActiveItem(), newPane.itemAtIndex(1));
  });

  it("does not include items that cannot be deserialized", (t) => {
    t.mock.method(console, "warn", () => {});
    const unserializable = { canCopy: () => false };
    pane.activateItem(unserializable);

    const newPane = restorePane(pane.serialize());
    assert.ok(newPane.getActiveItem().isEqual(pane.itemAtIndex(0)));
    assert.equal(newPane.getItems().length, pane.getItems().length - 1);
  });

  it("includes the pane's focus state in the serialized state", () => {
    pane.focus();
    const newPane = restorePane(pane.serialize());
    assert.equal(newPane.focused, true);
  });

  it("can serialize and deserialize the order of the items in the itemStack", () => {
    const [item1, item2, item3] = pane.getItems();
    pane.itemStack = [item3, item1, item2];
    const newPane = restorePane(pane.serialize());
    assert.deepEqual(newPane.itemStack.map(itemState), pane.itemStack.map(itemState));
    assert.ok(newPane.itemStack[2].isEqual(item2));
  });

  it("builds the itemStack if the itemStack is not serialized", () => {
    const newPane = restorePane(pane.serialize());
    assert.deepEqual(newPane.getItems(), newPane.itemStack);
  });

  it("rebuilds the itemStack if items.length does not match itemStack.length", () => {
    const [, item2, item3] = pane.getItems();
    pane.itemStack = [item2, item3];
    const newPane = restorePane(pane.serialize());
    assert.deepEqual(newPane.getItems(), newPane.itemStack);
  });

  it("keeps every tab reachable when the saved history repeats an index", () => {
    const state = pane.serialize();
    state.itemStackIndices = [2, 2, 1];
    const restored = restorePane(state);
    const visited = new Set();
    for (let i = 0; i < state.items.length; i++) {
      restored.activateNextRecentlyUsedItem();
      visited.add(restored.getActiveItem());
    }
    assert.deepEqual(
      [...visited].map((item) => item.name),
      ["B", "A", "C"],
    );
    assert.deepEqual(restored.itemStack, restored.getItems());
  });

  it("does not serialize the reference to the items in the itemStack for pane items that will not be serialized", () => {
    const [item1, item2, item3] = pane.getItems();
    pane.itemStack = [item2, item1, item3];
    const unserializable = { canCopy: () => false };
    pane.activateItem(unserializable);

    const newPane = restorePane(pane.serialize());
    assert.deepEqual(newPane.itemStack.map(itemState), [item2, item1, item3].map(itemState));
  });
});
