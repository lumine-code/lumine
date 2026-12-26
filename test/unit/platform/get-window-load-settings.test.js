const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const getWindowLoadSettings = require("../../../src/platform/get-window-load-settings");

describe("getWindowLoadSettings", () => {
  afterEach(() => getWindowLoadSettings.reset());

  it("throws before bootstrap state is seeded", () => {
    assert.throws(() => getWindowLoadSettings(), /have not been bootstrapped/);
  });

  it("returns the synchronously cached bootstrap object after it is seeded", () => {
    const settings = { windowId: 7, appLocale: "en-US" };
    getWindowLoadSettings.set(settings);
    assert.equal(getWindowLoadSettings(), settings);
  });
});
