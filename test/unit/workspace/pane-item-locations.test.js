const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  defaultLocationForItem,
  allowedLocationsForItem,
  isItemAllowedInLocation,
} = require("../../../src/workspace/panes/pane-item-locations");

describe("pane item locations", () => {
  it("keeps an item without location hooks in the workspace center", () => {
    const item = {};

    assert.equal(defaultLocationForItem(item), "center");
    assert.deepEqual(allowedLocationsForItem(item), ["center"]);
    assert.equal(isItemAllowedInLocation(item, "center"), true);
    assert.equal(isItemAllowedInLocation(item, "bottom"), false);
  });

  it("uses the declared default as the only implicit allowed location", () => {
    const item = { getDefaultLocation: () => "right" };

    assert.equal(defaultLocationForItem(item), "right");
    assert.deepEqual(allowedLocationsForItem(item), ["right"]);
    assert.equal(isItemAllowedInLocation(item, "right"), true);
    assert.equal(isItemAllowedInLocation(item, "left"), false);
  });

  it("preserves an explicit list of allowed locations", () => {
    const item = {
      getDefaultLocation: () => "right",
      getAllowedLocations: () => ["right", "left"],
    };

    assert.deepEqual(allowedLocationsForItem(item), ["right", "left"]);
    assert.equal(isItemAllowedInLocation(item, "left"), true);
    assert.equal(isItemAllowedInLocation(item, "bottom"), false);
  });
});
