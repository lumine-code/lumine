const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const Gutter = require("../../../src/editor/decorations/gutter");

describe("Gutter", () => {
  const fakeGutterContainer = {
    scheduleComponentUpdate() {},
  };
  const name = "name";

  describe("::hide", () =>
    it("hides the gutter if it is visible.", () => {
      const options = {
        name,
        visible: true,
      };
      const gutter = new Gutter(fakeGutterContainer, options);
      const events = [];
      gutter.onDidChangeVisible((gutter) => events.push(gutter.isVisible()));

      assert.equal(gutter.isVisible(), true);
      gutter.hide();
      assert.equal(gutter.isVisible(), false);
      assert.deepEqual(events, [false]);
      gutter.hide();
      assert.equal(gutter.isVisible(), false);
      // An event should only be emitted when the visibility changes.
      assert.equal(events.length, 1);
    }));

  describe("::show", () =>
    it("shows the gutter if it is hidden.", () => {
      const options = {
        name,
        visible: false,
      };
      const gutter = new Gutter(fakeGutterContainer, options);
      const events = [];
      gutter.onDidChangeVisible((gutter) => events.push(gutter.isVisible()));

      assert.equal(gutter.isVisible(), false);
      gutter.show();
      assert.equal(gutter.isVisible(), true);
      assert.deepEqual(events, [true]);
      gutter.show();
      assert.equal(gutter.isVisible(), true);
      // An event should only be emitted when the visibility changes.
      assert.equal(events.length, 1);
    }));

  describe("::destroy", () => {
    let mockGutterContainer, mockGutterContainerRemovedGutters;

    beforeEach(() => {
      mockGutterContainerRemovedGutters = [];
      mockGutterContainer = {
        removeGutter(destroyedGutter) {
          mockGutterContainerRemovedGutters.push(destroyedGutter);
        },
      };
    });

    it("removes the gutter from its container.", () => {
      const gutter = new Gutter(mockGutterContainer, { name });
      gutter.destroy();
      assert.deepEqual(mockGutterContainerRemovedGutters, [gutter]);
    });

    it("calls all callbacks registered on ::onDidDestroy.", () => {
      const gutter = new Gutter(mockGutterContainer, { name });
      let didDestroy = false;
      gutter.onDidDestroy(() => {
        didDestroy = true;
      });
      gutter.destroy();
      assert.equal(didDestroy, true);
    });

    it("does not allow destroying the line-number gutter", () => {
      const gutter = new Gutter(mockGutterContainer, { name: "line-number" });
      assert.throws(gutter.destroy);
    });
  });
});

describe("Native class-only gutter decorations", () => {
  let editor;
  let element;

  afterEach(() => {
    editor?.destroy();
    element?.remove();
  });

  async function paint() {
    const pending = element.getNextUpdatePromise();
    element.getComponent().scheduleUpdate();
    await pending;
  }

  for (const itemProperties of [{ item: null }, {}]) {
    it(`renders, moves, and removes a gutter background with ${itemProperties.item === null ? "a null" : "an omitted"} item`, async () => {
      editor = lumine.workspace.buildTextEditor();
      editor.setText("first\nsecond\nthird\nfourth");
      element = editor.getElement();
      element.style.cssText = "width: 400px; height: 180px;";
      element.setUpdatedSynchronously(false);
      const stylesheet = document.createElement("style");
      stylesheet.textContent =
        ".native-class-only-background { width: 100%; background-color: rgb(20, 100, 160); }";
      attachToDOM(stylesheet);
      const gutter = editor.addGutter({ name: "background-only", type: "decorated" });
      gutter.getElement().style.width = "20px";
      const marker = editor.markBufferRange([
        [0, 0],
        [1, Infinity],
      ]);
      const decoration = gutter.decorateMarker(marker, {
        class: "native-class-only-background",
        ...itemProperties,
      });
      attachToDOM(element);
      await paint();
      const component = element.getComponent();
      const background = gutter.getElement().querySelector(".native-class-only-background");
      assert.notEqual(background, null);
      assert.equal(background.childElementCount, 0);
      assert.equal(getComputedStyle(background).backgroundColor, "rgb(20, 100, 160)");
      assert.equal(parseFloat(background.style.top), 0);
      assert.ok(
        Math.round(
          Math.abs(parseFloat(background.style.height) - 2 * component.getLineHeight()) * 1000,
        ) <= 5,
      );
      marker.setBufferRange([
        [2, 0],
        [2, Infinity],
      ]);
      await paint();
      const moved = gutter.getElement().querySelector(".native-class-only-background");
      assert.equal(moved.childElementCount, 0);
      assert.ok(
        Math.round(Math.abs(parseFloat(moved.style.top) - 2 * component.getLineHeight()) * 1000) <=
          5,
      );
      assert.ok(
        Math.round(Math.abs(parseFloat(moved.style.height) - component.getLineHeight()) * 1000) <=
          5,
      );
      marker.destroy();
      await paint();
      assert.equal(decoration.isDestroyed(), true);
      assert.equal(gutter.getElement().querySelector(".native-class-only-background"), null);
    });
  }
});
