"use strict";

const { it } = require("node:test");
const assert = require("node:assert/strict");
const {
  formatCommandName,
  formatPackageName,
  formatKeystroke,
} = require("../../../src/commands/presentation/labels");

it("uses the same whole-word vocabulary in package names and command titles", () => {
  for (const [name, expected] of [
    ["github-panel", "GitHub Panel"],
    ["git-commit", "Git Commit"],
    ["jupyter-repl", "Jupyter REPL"],
    ["css-ide", "CSS IDE"],
    ["fileName_pref", "File Name pref"],
    ["language-csharp", "Language C#"],
    ["preview-latex-pdf", "Preview LaTeX PDF"],
    ["", ""],
  ])
    assert.equal(formatPackageName(name), expected);
  assert.equal(formatCommandName("github-panel:open-url"), "GitHub Panel: Open URL");
  assert.equal(formatCommandName("application:hide"), "Application: Hide");
  assert.equal(formatCommandName("close-tab"), "Close Tab");
});

it("formats chords, literal hyphens and shifted punctuation on every platform", () => {
  for (const [binding, standard, mac] of [
    ["cmdorctrl-x ctrl-y", "Ctrl+X Ctrl+Y", "⌘X ⌃Y"],
    ["cmd--", "Cmd+-", "⌘-"],
    ["-", "-", "-"],
    ["ctrl-~ n", "Ctrl+Shift+\x60 N", "⌃⇧\x60 N"],
    ["alt-shift-+", "Alt+Shift+=", "⌥⇧="],
    ["cmdorctrl-shift-?", "Ctrl+Shift+/", "⌘⇧/"],
    ["option-left", "Alt+Left", "⌥←"],
    ["shift-f12", "Shift+F12", "⇧F12"],
    ["enter", "Enter", "⏎"],
    ["cmdorctrl-RMB", "Ctrl+RMB", "⌘RMB"],
    ["constructor", "Constructor", "constructor"],
    ["", "", ""],
  ]) {
    assert.equal(formatKeystroke(binding, "darwin"), mac);
    assert.equal(formatKeystroke(binding, "win32"), standard);
    assert.equal(formatKeystroke(binding, "linux"), standard);
  }
  assert.equal(formatKeystroke("ctrl-x"), process.platform === "darwin" ? "⌃X" : "Ctrl+X");
});
