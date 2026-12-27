const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const PartialKeyupMatcher = require("../../../src/commands/keymaps/partial-keyup-matcher.js");
const { KeyBinding } = require("../../../src/commands/keymaps/key-binding");

describe("PartialKeyupMatcher", () => {
  it("keeps release progress independent for two matchers using the same binding", () => {
    const first = new PartialKeyupMatcher();
    const second = new PartialKeyupMatcher();
    const binding = makeBinding("ctrl-shift-tab ^ctrl ^shift");
    first.addPendingMatch(binding);
    second.addPendingMatch(binding);
    assert.deepEqual(first.getMatches("^ctrl"), []);
    assert.deepEqual(second.getMatches("^shift"), []);
    assert.deepEqual(first.getMatches("^shift"), [binding]);
    assert.deepEqual(second.getMatches("^ctrl"), []);
    second.removeBindings(new Set([binding]));
    assert.deepEqual(second.getMatches("^shift"), []);
  });

  it("queries the next keyup and exact owner without consuming the pending match", () => {
    const matcher = new PartialKeyupMatcher();
    const binding = makeBinding("ctrl-shift-tab ^ctrl ^shift");
    const target = {};
    matcher.addPendingMatch(binding, target);
    assert.equal(matcher.canMatchForTarget("^ctrl", target), true);
    assert.equal(matcher.canMatchForTarget("^ctrl", target), true);
    assert.equal(matcher.canMatchForTarget("^shift", target), false);
    assert.equal(matcher.canMatchForTarget("^ctrl", {}), false);
    matcher.getMatches("^ctrl");
    assert.equal(matcher.canMatchForTarget("^shift", target), true);
    matcher.clear();
    assert.equal(matcher.canMatchForTarget("^shift", target), false);
  });

  for (const [binding, releases] of [
    [
      "ctrl-tab ^ctrl",
      [
        ["^ctrl", true],
        ["^ctrl", false],
      ],
    ],
    [
      "ctrl-shift-tab ^ctrl-shift",
      [
        ["^ctrl", false],
        ["^shift", false],
      ],
    ],
    [
      "ctrl-shift-tab ^ctrl ^shift",
      [
        ["^shift", false],
        ["^ctrl", false],
        ["^shift", true],
        ["^ctrl", false],
      ],
    ],
  ]) {
    it(`tracks key releases for ${binding}`, () => {
      const matcher = new PartialKeyupMatcher();
      const pending = makeBinding(binding);
      matcher.addPendingMatch(pending);
      for (const [key, matched] of releases) {
        const matches = matcher.getMatches(key);
        assert.equal(matches.length, matched ? 1 : 0, key);
        if (matched) assert.equal(matches[0], pending);
      }
    });
  }
});

function makeBinding(binding) {
  return new KeyBinding("test", "test", binding, "body", 0);
}
