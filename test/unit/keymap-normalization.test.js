const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { normalizeKeystroke, normalizeKeystrokes } = require("../../src/keymap-normalization");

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
