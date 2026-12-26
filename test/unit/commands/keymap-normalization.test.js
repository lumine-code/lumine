const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeKeystroke,
  normalizeKeystrokes,
  isModifierKeyup,
  isKeyup,
} = require("../../../src/commands/keymaps/normalization");

describe("platform-independent keystroke normalization", () => {
  it("resolves portable modifiers for an explicit platform without changing the process", () => {
    for (const [platform, primary] of [
      ["win32", "ctrl"],
      ["linux", "ctrl"],
      ["darwin", "cmd"],
    ]) {
      assert.equal(
        normalizeKeystrokes("CmdOrCtrl-K CmdOrCtrl-SHIFT-F", platform),
        `${primary}-k ${platform === "darwin" ? "shift-cmd" : "ctrl-shift"}-f`,
      );
    }
  });

  it("keeps canonical modifier order, removes duplicates and normalizes release strokes", () => {
    assert.equal(normalizeKeystroke("cmd-shift-alt-ctrl-ctrl-A", "linux"), "ctrl-alt-shift-cmd-a");
    assert.equal(
      normalizeKeystrokes("ctrl-tab ^ctrl-tab ^shift-ctrl", "linux"),
      "ctrl-tab ^tab ^ctrl-shift",
    );
    assert.equal(normalizeKeystroke("^", "darwin"), "^");
  });

  it("preserves minus and punctuation keys while rejecting malformed sequences", () => {
    assert.equal(normalizeKeystrokes("cmdorctrl-- cmdorctrl-|", "win32"), "ctrl-- ctrl-|");
    for (const keys of ["ctrl-", "ctrl-a-b", "ctrl-a shift-", ""]) {
      assert.equal(normalizeKeystrokes(keys, "win32"), false);
    }
  });
});

describe(".normalizeKeystrokes(keystrokes)", () => {
  it("parses and normalizes the keystrokes", () => {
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

describe("cmdorctrl modifier in .normalizeKeystrokes(keystrokes)", () => {
  const cmdorctrl = process.platform === "darwin" ? "cmd" : "ctrl";
  it("resolves cmdorctrl to cmd on darwin, ctrl on win32/linux", () => {
    assert.equal(normalizeKeystrokes("cmdorctrl-f"), `${cmdorctrl}-f`);
    // canonical order is ctrl < alt < shift < cmd, so ctrl precedes shift but shift precedes cmd
    const expectedWithShift = process.platform === "darwin" ? "shift-cmd-f" : "ctrl-shift-f";
    assert.equal(normalizeKeystrokes("cmdorctrl-shift-f"), expectedWithShift);
    assert.equal(normalizeKeystrokes("cmdorctrl-k cmdorctrl-d"), `${cmdorctrl}-k ${cmdorctrl}-d`);
  });
});

describe(".isModifierKeyup(keystroke)", () => {
  it("returns true for single modifier keyups", () => {
    assert.equal(isModifierKeyup("^ctrl"), true);
    assert.equal(isModifierKeyup("^shift"), true);
    assert.equal(isModifierKeyup("^alt"), true);
    assert.equal(isModifierKeyup("^cmd"), true);
    assert.equal(isModifierKeyup("^ctrl-shift"), true);
    assert.equal(isModifierKeyup("^alt-cmd"), true);
  });
  it("returns false for modifier keydowns", () => {
    assert.equal(isModifierKeyup("ctrl-x"), false);
    assert.equal(isModifierKeyup("shift-x"), false);
    assert.equal(isModifierKeyup("alt-x"), false);
    assert.equal(isModifierKeyup("cmd-x"), false);
    assert.equal(isModifierKeyup("ctrl-shift-x"), false);
    assert.equal(isModifierKeyup("alt-cmd-x"), false);
  });
});

describe(".isKeyup(keystrokes)", () => {
  it("return false for single ^", () => {
    assert.equal(isKeyup("^"), false);
  });
  it("return true when keystroke starts with ^", () => {
    assert.equal(isKeyup("^a"), true);
    assert.equal(isKeyup("^ctrl"), true);
    assert.equal(isKeyup("^shift"), true);
  });
});
