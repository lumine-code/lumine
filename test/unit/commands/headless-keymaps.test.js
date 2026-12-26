"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { KeyBinding } = require("../../../src/commands/keymaps/key-binding");
const { keystrokeForKeyboardEvent } = require("../../../src/commands/keymaps/keymap-helpers");

test("matching bindings and resolving logical keys do not open a native display", () => {
  const binding = new KeyBinding("test", "example", "alt-z", "body", 0);
  const event = { type: "keydown", key: "Z", altKey: true, getModifierState: () => false };
  assert.equal(keystrokeForKeyboardEvent(event), binding.keystrokes);
  assert.equal(keystrokeForKeyboardEvent({ ...event, key: "ArrowUp" }), "alt-up");
  assert.equal(require.cache[require.resolve("@lumine-code/keyboard-layout")], undefined);
});
