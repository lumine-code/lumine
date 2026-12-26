const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const { watchDirectory, watchFile, ripgrepPath } = require("lumine");

describe("the lumine module", () => {
  it("does not expose the removed Atom module", () => {
    assert.throws(() => require("atom"));
  });

  it("exposes the bundled ripgrep binary path", () => {
    assert.equal(typeof ripgrepPath, "string");
    assert.equal(fs.existsSync(ripgrepPath), true);
  });

  it("exposes the path watchers", () => {
    assert.equal(typeof watchDirectory, "function");
    assert.equal(require("lumine").watchPath, undefined);
    assert.equal(typeof watchFile, "function");
  });
});
