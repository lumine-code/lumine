const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("block decoration property lifecycle", () => {
  let editor, element, component, additionalEditors;

  beforeEach(() => {
    editor = lumine.workspace.buildTextEditor({ autoHeight: false });
    editor.setText("line with content\n".repeat(30));
    element = component = null;
    additionalEditors = [];
  });

  afterEach(() => {
    editor.destroy();
    for (const model of additionalEditors) model.destroy();
    element?.remove();
  });

  function attach() {
    element = editor.getElement();
    element.style.width = "600px";
    element.style.height = "300px";
    attachToDOM(element);
    component = element.getComponent();
    component.updateSync();
  }

  function item(height) {
    const element = document.createElement("div");
    element.style.height = `${height}px`;
    return element;
  }

  function decorate(
    properties,
    marker = editor.markBufferPosition([2, 0], { invalidate: "never" }),
  ) {
    return editor.decorateMarker(marker, properties);
  }

  function rowTop(row) {
    return component.pixelPositionAfterBlocksForRow(row);
  }

  function anotherEditor() {
    const model = lumine.workspace.buildTextEditor({ autoHeight: false });
    model.setText("replacement model\n".repeat(30));
    additionalEditors.push(model);
    return model;
  }

  it("patches width-dependent blocks before measurement with wrapping disabled", () => {
    editor.setSoftWrapped(false);
    attach();
    const before = rowTop(3);
    const block = item(20);
    decorate({ type: "block", position: "after", item: block });
    component.updateSync();
    const subscription = element.onWillMeasureBlockDecorations(() => {
      block.style.height = element.getWidth() < 400 ? "80px" : "20px";
    });
    for (const width of [300, 600]) {
      element.style.width = width + "px";
      component.didResize();
      assert.equal(rowTop(3), before + (width === 300 ? 80 : 20));
    }
    subscription.dispose();
    element.style.width = "300px";
    component.didResize();
    assert.equal(rowTop(3), before + 20);
  });

  it("measures a batch of growing blocks once before returning to paint", (t) => {
    attach();
    element.setUpdatedSynchronously(false);
    const blocks = [item(10), item(20)];
    for (const block of blocks) decorate({ type: "block", position: "after", item: block });
    component.updateSync();
    const before = rowTop(14);
    const update = t.mock.method(component, "updateSync");
    for (const block of blocks) block.style.height = "50px";
    const entries = blocks.map((target) => ({ target, contentRect: { height: 50 } }));
    component.didResizeBlockDecorations(entries);
    assert.equal(rowTop(14), before + 70);
    component.didResizeBlockDecorations(entries);
    assert.equal(update.mock.callCount(), 1);
  });

  it("keeps the gutter and later tiles aligned without observer feedback", async () => {
    attach();
    element.setUpdatedSynchronously(false);
    const block = item(25);
    decorate({ type: "block", position: "after", item: block });
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    await frame();
    await frame();
    const errors = [];
    const onError = (event) => {
      if (event.message.includes("ResizeObserver")) errors.push(event.message);
    };
    const before = rowTop(14);
    window.addEventListener("error", onError);
    try {
      for (const height of [95, 25]) {
        block.style.height = height + "px";
        await frame();
        assert.equal(rowTop(14), before + height - 25);
      }
      assert.deepEqual(errors, []);
    } finally {
      window.removeEventListener("error", onError);
    }
  });

  it("moves a measured block between before and after without changing total height", () => {
    attach();
    const before = rowTop(2);
    const block = item(40);
    const decoration = decorate({ type: "block", position: "before", item: block });
    component.updateSync();
    const totalHeight = component.getScrollHeight();
    assert.equal(rowTop(2), before + 40);

    decoration.setProperties({ type: "block", position: "after", item: block });
    component.updateSync();

    assert.equal(rowTop(2), before);
    assert.equal(component.getScrollHeight(), totalHeight);
    assert.equal(component.lineTopIndex.followingBlockIds.has(decoration), true);
  });

  it("transfers item measurement and resize ownership and ignores stale observer entries", (t) => {
    attach();
    const before = rowTop(2);
    const previous = item(40);
    const replacement = item(70);
    const decoration = decorate({ type: "block", position: "before", item: previous });
    component.updateSync();
    const observer = component.blockDecorationResizeObserver;
    t.mock.method(observer, "observe");
    t.mock.method(observer, "unobserve");

    decoration.setProperties({ type: "block", position: "before", item: replacement });
    component.updateSync();

    assert.equal(rowTop(2), before + 70);
    assert.ok(
      observer.unobserve.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [previous]),
      ),
    );
    assert.ok(
      observer.observe.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [replacement]),
      ),
    );
    assert.equal(component.blockDecorationsByElement.has(previous), false);
    assert.equal(component.blockDecorationElements.has(previous), false);
    assert.equal(previous.isConnected, false);
    assert.equal(replacement.isConnected, true);

    component.didResizeBlockDecorations([{ target: previous, contentRect: { height: 300 } }]);
    assert.equal(component.blockDecorationsToMeasure.size, 0);
    replacement.style.height = "90px";
    component.didResizeBlockDecorations([{ target: replacement, contentRect: { height: 90 } }]);
    component.updateSync();
    assert.equal(rowTop(2), before + 90);
  });

  it("registers blocks introduced through properties and removes them when the type changes", () => {
    attach();
    const before = rowTop(2);
    const block = item(40);
    const decoration = decorate({ type: "line", class: "property-lifecycle" });
    assert.equal(component.blockDecorationStates.has(decoration), false);

    decoration.setProperties({ type: "block", position: "before", item: block });
    component.updateSync();
    assert.equal(rowTop(2), before + 40);

    decoration.setProperties({ type: "line", class: "property-lifecycle" });
    component.updateSync();
    assert.equal(rowTop(2), before);
    assert.equal(component.lineTopIndex.blockEndNodesById.has(decoration), false);
    assert.equal(component.blockDecorationElements.has(block), false);

    decoration.setProperties({ type: "block", position: "before", item: block });
    component.updateSync();
    assert.equal(rowTop(2), before + 40);
    assert.equal(component.blockDecorationStates.size, 1);
  });

  it("registers initial type arrays before a model has a view", () => {
    const block = item(40);
    const decoration = decorate({
      type: ["block", "line"],
      class: "initial-block-type-array",
      position: "before",
      item: block,
    });

    attach();

    assert.equal(rowTop(2), 2 * component.getLineHeight() + 40);
    assert.equal(component.blockDecorationStates.has(decoration), true);
    assert.equal(component.heightsByBlockDecoration.get(decoration), 40);
  });

  it("restores the latest item and type after marker invalidation and undo", () => {
    attach();
    const layer = editor.addMarkerLayer({ maintainHistory: true });
    const marker = layer.markBufferRange(
      [
        [2, 0],
        [2, 4],
      ],
      { invalidate: "touch" },
    );
    const previous = item(40);
    const replacement = item(70);
    const decoration = decorate({ type: "block", position: "before", item: previous }, marker);
    component.updateSync();

    editor.getBuffer().insert([2, 1], "x");
    component.updateSync();
    assert.equal(marker.isValid(), false);
    assert.equal(component.lineTopIndex.blockEndNodesById.has(decoration), false);
    decoration.setProperties({ type: "block", position: "after", item: replacement });

    editor.undo();
    component.updateSync();
    assert.equal(marker.isValid(), true);
    assert.equal(component.heightsByBlockDecoration.get(decoration), 70);
    assert.equal(component.lineTopIndex.followingBlockIds.has(decoration), true);
    assert.equal(component.blockDecorationElements.has(previous), false);
    assert.equal(component.blockDecorationElements.has(replacement), true);

    editor.getBuffer().insert([2, 1], "x");
    decoration.setProperties({ type: "line", class: "invalid-type-change" });
    editor.undo();
    component.updateSync();
    assert.equal(marker.isValid(), true);
    assert.equal(component.lineTopIndex.blockEndNodesById.has(decoration), false);
    assert.equal(component.blockDecorationElements.has(replacement), false);
  });

  it("disposes per-decoration listeners and the observer when their owners retire", (t) => {
    attach();
    const first = decorate({ type: "block", item: item(40) });
    const second = decorate({ type: "block", item: item(30) });
    component.updateSync();
    const firstSubscriptions = component.blockDecorationStates.get(first).subscriptions;
    const secondSubscriptions = component.blockDecorationStates.get(second).subscriptions;
    t.mock.method(firstSubscriptions, "dispose");
    t.mock.method(secondSubscriptions, "dispose");
    t.mock.method(component.blockDecorationResizeObserver, "disconnect");

    first.destroy();
    assert.equal(firstSubscriptions.dispose.mock.callCount(), 1);
    assert.equal(component.blockDecorationStates.has(first), false);
    assert.equal(component.lineTopIndex.blockEndNodesById.has(first), false);

    editor.destroy();
    assert.equal(secondSubscriptions.dispose.mock.callCount(), 1);
    assert.equal(component.blockDecorationStates.size, 0);
    assert.equal(component.blockDecorationElements.size, 0);
    assert.equal(component.blockDecorationResizeObserver.disconnect.mock.callCount(), 1);
    assert.equal(component.blockDecorationLifetime, null);
  });

  it("keeps a scroll requested by a block's deselection callback during removal", (t) => {
    class ScrollOnDeselect extends HTMLElement {
      static get observedAttributes() {
        return ["data-block-decoration-selected"];
      }

      attributeChangedCallback(name, oldValue, newValue) {
        if (newValue === null) this.onDeselect();
      }
    }
    const tagName = "block-decoration-scroll-on-deselect";
    customElements.define(tagName, ScrollOnDeselect);
    editor.setText("line with content\n".repeat(150));
    attach();

    const originalRowTop = rowTop(2);
    const block = document.createElement(tagName);
    block.style.display = "block";
    block.style.height = "60px";
    block.onDeselect = t.mock.fn(() => {
      element.setScrollTop(900);
      return element.getScrollTop();
    });
    const decoration = decorate({ type: "block", position: "before", item: block });
    component.updateSync();
    assert.equal(rowTop(2), originalRowTop + 60);
    element.setScrollTop(300);
    block.setAttribute("data-block-decoration-selected", "");
    assert.ok(!(block.onDeselect.mock.callCount() > 0));

    decoration.destroy();
    component.updateSync();

    assert.equal(block.onDeselect.mock.callCount(), 1);
    assert.equal(block.onDeselect.mock.calls.at(-1).result, 900);
    assert.equal(rowTop(2), originalRowTop);
    assert.equal(element.getScrollTop(), 900);
  });

  it("rebinds block ownership when the real editor element changes models", (t) => {
    attach();
    const oldItem = item(40);
    const previous = decorate({ type: "block", position: "before", item: oldItem });
    component.updateSync();
    const index = component.lineTopIndex;
    const nextModel = anotherEditor();
    const nextItem = item(70);
    const next = nextModel.decorateMarker(nextModel.markBufferPosition([2, 0]), {
      type: "block",
      position: "before",
      item: nextItem,
    });
    let stale;
    const removeAttribute = oldItem.removeAttribute.bind(oldItem);
    t.mock.method(oldItem, "removeAttribute", (name) => {
      removeAttribute(name);
      if (name === "data-block-decoration-selected" && !stale) {
        stale = decorate({ type: "block", item: item(200) });
      }
    });

    element.setModel(nextModel);
    component.updateSync();
    const later = nextModel.decorateMarker(nextModel.markBufferPosition([4, 0]), {
      type: "block",
      position: "before",
      item: item(30),
    });
    component.updateSync();
    previous.getMarker().setHeadBufferPosition([3, 0]);
    editor.destroy();
    component.updateSync();

    assert.equal(component.lineTopIndex, index);
    assert.equal(component.blockDecorationOwner.model, nextModel);
    assert.equal(component.blockDecorationStates.has(previous), false);
    assert.equal(component.blockDecorationStates.has(stale), false);
    assert.equal(component.blockDecorationStates.has(next), true);
    assert.equal(component.blockDecorationStates.has(later), true);
    assert.equal(rowTop(5), 5 * component.getLineHeight() + 100);
  });

  it("ignores an old destruction callback copied before a model replacement", () => {
    const nextModel = anotherEditor();
    const next = nextModel.decorateMarker(nextModel.markBufferPosition([2, 0]), {
      type: "block",
      item: item(40),
    });
    // Registered before the component's lifetime listener. Event delivery can
    // still hold that listener after setModel disposes its subscription.
    editor.onDidDestroy(() => element.setModel(nextModel));
    attach();

    editor.destroy();

    assert.equal(element.getModel(), nextModel);
    assert.equal(component.blockDecorationOwner.model, nextModel);
    assert.equal(component.blockDecorationStates.has(next), true);
    assert.equal(component.lineTopIndex.blockEndNodesById.has(next), true);
  });

  it("does not insert a replacement when selection cleanup invalidates its marker", (t) => {
    attach();
    const layer = editor.addMarkerLayer({ maintainHistory: true });
    const marker = layer.markBufferRange(
      [
        [2, 0],
        [2, 4],
      ],
      { invalidate: "touch" },
    );
    const previous = item(40);
    const replacement = item(70);
    const decoration = decorate({ type: "block", item: previous }, marker);
    component.updateSync();
    const removeAttribute = previous.removeAttribute.bind(previous);
    let invalidated = false;
    t.mock.method(previous, "removeAttribute", (name) => {
      removeAttribute(name);
      if (name === "data-block-decoration-selected" && !invalidated) {
        invalidated = true;
        editor.getBuffer().insert([2, 1], "x");
      }
    });

    decoration.setProperties({ type: "block", item: replacement });
    component.updateSync();

    assert.equal(marker.isValid(), false);
    assert.equal(component.lineTopIndex.blockEndNodesById.has(decoration), false);
    assert.equal(component.blockDecorationElements.has(replacement), false);
    editor.undo();
    component.updateSync();
    assert.equal(component.heightsByBlockDecoration.get(decoration), 70);
  });
});
