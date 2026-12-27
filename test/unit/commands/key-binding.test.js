const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { KeyBinding, MATCH_TYPES } = require("../../../src/commands/keymaps/key-binding");

it("matches a binding by its first stroke or its complete sequence", () => {
  const binding = new KeyBinding("test", "example", "ctrl-a b c", "body", 0);
  assert.equal(binding.matches("ctrl-a"), true);
  assert.equal(binding.matches("ctrl-a b c"), true);
  assert.equal(binding.matches("ctrl-a b"), false);
  assert.equal(binding.matches("b"), false);
});

describe("KeyBinding.matchesKeystrokes", () => {
  for (const [binding, input, expected] of [
    ["ctrl-tab ^tab ^ctrl", "ctrl-tab ^tab ^ctrl", "exact"],
    ["ctrl-tab ^ctrl", "ctrl-tab ^tab ^ctrl", "exact"],
    ["a b c", "a ^a b ^b c", "exact"],
    ["a b ^b c", "a ^a b ^b c", "exact"],
    ["a ^", "a ^a ^", "exact"],
    ["ctrl-tab ^tab", "ctrl-tab ^tab ^ctrl", false],
    ["a b c", "a ^a b ^b c ^c", false],
    ["a b ^b c", "a ^a b ^b c ^c", false],
    ["a", "a ^a b ^b c ^c", false],
    ["a", "a ^a", false],
    ["a c", "a ^a b ^b c ^c", false],
    ["a b ^d", "a ^a b ^b c ^c", false],
    ["a d ^d", "a ^a b ^b c ^c", false],
    ["a d ^d", "^c", false],
    ["a b ^b", "a", "partial"],
    ["a b c", "a", "partial"],
    ["a b c", "a ^a", "partial"],
    ["a b c", "a ^a b", "partial"],
    ["a b c", "a ^a b ^b", "partial"],
    ["a b c", "a ^a d ^d", false],
    ["g a ^", "g ^g a ^a", "partial"],
    ["a b ^b", "a b", MATCH_TYPES.PENDING_KEYUP],
  ]) {
    it(`${binding} against ${input} returns ${expected}`, () => {
      const keyBinding = new KeyBinding("test", "test", binding, "body", 0);
      assert.equal(keyBinding.matchesKeystrokes(input.split(" ")), expected);
    });
  }
});
