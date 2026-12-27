const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  getProjectStateKey,
  getWindowProjectStateKey,
} = require("../../../src/session/project/project-state-keys");

describe("project state keys", () => {
  it("identifies a project independently of root order", () => {
    assert.equal(getProjectStateKey(["/b", "/a"]), getProjectStateKey(["/a", "/b"]));
  });

  it("gives different windows private keys for the same project", () => {
    assert.notEqual(
      getWindowProjectStateKey("window-a", ["/project"]),
      getWindowProjectStateKey("window-b", ["/project"]),
    );
  });

  it("persists empty sessions privately without a shared project index", () => {
    assert.equal(getProjectStateKey([]), null);
    assert.equal(getWindowProjectStateKey("window-a", []), "editor-window-a-empty");
    assert.notEqual(
      getWindowProjectStateKey("window-a", []),
      getWindowProjectStateKey("window-b", []),
    );
  });
});
