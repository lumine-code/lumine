const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Gutter = require("../../../src/editor/decorations/gutter");
const GutterContainer = require("../../../src/editor/decorations/gutter-container");

describe("GutterContainer", () => {
  let gutterContainer = null;
  const fakeTextEditor = {
    scheduleComponentUpdate() {},
  };

  beforeEach(() => {
    gutterContainer = new GutterContainer(fakeTextEditor);
  });

  describe("when initialized", () =>
    it("it has no gutters", () => {
      assert.equal(gutterContainer.getGutters().length, 0);
    }));

  describe("::addGutter", () => {
    it("creates a new gutter", () => {
      const newGutter = gutterContainer.addGutter({
        "test-gutter": "test-gutter",
        priority: 1,
      });
      assert.deepEqual(gutterContainer.getGutters(), [newGutter]);
      assert.equal(newGutter.priority, 1);
    });

    it("throws an error if the provided gutter name is already in use", () => {
      const name = "test-gutter";
      gutterContainer.addGutter({ name });
      assert.throws(gutterContainer.addGutter.bind(null, { name }));
    });

    it("keeps added gutters sorted by ascending priority", () => {
      const gutter1 = gutterContainer.addGutter({ name: "first", priority: 1 });
      const gutter3 = gutterContainer.addGutter({ name: "third", priority: 3 });
      const gutter2 = gutterContainer.addGutter({
        name: "second",
        priority: 2,
      });
      assert.deepEqual(gutterContainer.getGutters(), [gutter1, gutter2, gutter3]);
    });
  });

  describe("::removeGutter", () => {
    let removedGutters;

    beforeEach(function () {
      gutterContainer = new GutterContainer(fakeTextEditor);
      removedGutters = [];
      gutterContainer.onDidRemoveGutter((gutterName) => removedGutters.push(gutterName));
    });

    it("removes the gutter if it is contained by this GutterContainer", () => {
      const gutter = gutterContainer.addGutter({
        "test-gutter": "test-gutter",
      });
      assert.deepEqual(gutterContainer.getGutters(), [gutter]);
      gutterContainer.removeGutter(gutter);
      assert.equal(gutterContainer.getGutters().length, 0);
      assert.deepEqual(removedGutters, [gutter.name]);
    });

    it("throws an error if the gutter is not within this GutterContainer", () => {
      const fakeOtherTextEditor = {};
      const otherGutterContainer = new GutterContainer(fakeOtherTextEditor);
      const gutter = new Gutter("gutter-name", otherGutterContainer);
      assert.throws(gutterContainer.removeGutter.bind(null, gutter));
    });
  });

  describe("::destroy", () =>
    it("clears its array of gutters and destroys custom gutters", (t) => {
      const newGutter = gutterContainer.addGutter({
        "test-gutter": "test-gutter",
        priority: 1,
      });
      const newGutterSpy = t.mock.fn();
      newGutter.onDidDestroy(newGutterSpy);

      gutterContainer.destroy();
      assert.notEqual(newGutterSpy.mock.callCount(), 0);
      assert.deepEqual(gutterContainer.getGutters(), []);
    }));
});
