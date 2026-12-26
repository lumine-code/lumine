const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

var isKeyup, isModifierKeyup, normalizeKeystrokes;

({ normalizeKeystrokes, isModifierKeyup, isKeyup } = require("../../src/keymap-helpers"));

describe(".normalizeKeystrokes(keystrokes)", function () {
  it("parses and normalizes the keystrokes", function () {
    assert.equal(normalizeKeystrokes("ctrl--"), "ctrl--");
    assert.equal(normalizeKeystrokes("ctrl-x"), "ctrl-x");
    assert.equal(normalizeKeystrokes("a"), "a");
    assert.equal(normalizeKeystrokes("shift-a"), "shift-a");
    assert.equal(normalizeKeystrokes("ctrl-N"), "ctrl-n");
    assert.equal(normalizeKeystrokes("CTRL-SHIFT-N"), "ctrl-shift-n");
    assert.equal(normalizeKeystrokes("shift-9"), "shift-9");
    assert.equal(normalizeKeystrokes("-"), "-");
    assert.equal(normalizeKeystrokes("- -"), "- -");
    assert.equal(normalizeKeystrokes("a b"), "a b");
    assert.equal(normalizeKeystrokes("cmd-k cmd-v"), "cmd-k cmd-v");
    assert.equal(normalizeKeystrokes("cmd-cmd"), "cmd");
    assert.equal(normalizeKeystrokes("cmd-shift"), "shift-cmd");
    assert.equal(normalizeKeystrokes("cmd-shift-a"), "shift-cmd-a");
    assert.equal(normalizeKeystrokes("cmd-ctrl-alt--"), "ctrl-alt-cmd--");
    assert.equal(normalizeKeystrokes("ctrl-y   ^y"), "ctrl-y ^y");
    assert.equal(normalizeKeystrokes("ctrl-y ^ctrl-y"), "ctrl-y ^y");
    assert.equal(normalizeKeystrokes("cmd-shift-y ^cmd-shift-y"), "shift-cmd-y ^y");
    assert.equal(normalizeKeystrokes("ctrl-y ^ctrl-y ^ctrl"), "ctrl-y ^y ^ctrl");
    assert.equal(
      normalizeKeystrokes("ctrl-y ^ctrl-shift-alt-cmd-y ^ctrl ^shift ^alt ^cmd"),
      "ctrl-y ^y ^ctrl ^shift ^alt ^cmd",
    );
    assert.equal(normalizeKeystrokes("a b c ^a ^b ^c"), "a b c ^a ^b ^c");
    assert.equal(normalizeKeystrokes("a-b"), false);
    assert.equal(normalizeKeystrokes("---"), false);
    assert.equal(normalizeKeystrokes("cmd-a-b"), false);
    assert.equal(normalizeKeystrokes("-a-b"), false);
    assert.equal(normalizeKeystrokes("ctrl-"), false);
    assert.equal(normalizeKeystrokes("--"), false);
    assert.equal(normalizeKeystrokes("- "), false);
    assert.equal(normalizeKeystrokes("a "), false);
  });
});

describe("cmdorctrl modifier in .normalizeKeystrokes(keystrokes)", function () {
  var cmdorctrl;
  cmdorctrl = process.platform === "darwin" ? "cmd" : "ctrl";
  it("resolves cmdorctrl to cmd on darwin, ctrl on win32/linux", function () {
    var expectedWithShift;
    assert.equal(normalizeKeystrokes("cmdorctrl-f"), `${cmdorctrl}-f`);
    // canonical order is ctrl < alt < shift < cmd, so ctrl precedes shift but shift precedes cmd
    expectedWithShift = process.platform === "darwin" ? "shift-cmd-f" : "ctrl-shift-f";
    assert.equal(normalizeKeystrokes("cmdorctrl-shift-f"), expectedWithShift);
    assert.equal(normalizeKeystrokes("cmdorctrl-k cmdorctrl-d"), `${cmdorctrl}-k ${cmdorctrl}-d`);
  });
});

describe(".isModifierKeyup(keystroke)", function () {
  it("returns true for single modifier keyups", function () {
    assert.equal(isModifierKeyup("^ctrl"), true);
    assert.equal(isModifierKeyup("^shift"), true);
    assert.equal(isModifierKeyup("^alt"), true);
    assert.equal(isModifierKeyup("^cmd"), true);
    assert.equal(isModifierKeyup("^ctrl-shift"), true);
    assert.equal(isModifierKeyup("^alt-cmd"), true);
  });
  it("returns false for modifier keydowns", function () {
    assert.equal(isModifierKeyup("ctrl-x"), false);
    assert.equal(isModifierKeyup("shift-x"), false);
    assert.equal(isModifierKeyup("alt-x"), false);
    assert.equal(isModifierKeyup("cmd-x"), false);
    assert.equal(isModifierKeyup("ctrl-shift-x"), false);
    assert.equal(isModifierKeyup("alt-cmd-x"), false);
  });
});

describe(".isKeyup(keystrokes)", function () {
  it("return false for single ^", function () {
    assert.equal(isKeyup("^"), false);
  });
  it("return true when keystroke starts with ^", function () {
    assert.equal(isKeyup("^a"), true);
    assert.equal(isKeyup("^ctrl"), true);
    assert.equal(isKeyup("^shift"), true);
  });
});
