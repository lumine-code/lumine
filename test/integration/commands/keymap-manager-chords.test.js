const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const KeymapManager = require("../../../src/commands/keymaps/keymap-manager");
const {
  appendContent,
  buildElement,
  buildKeydownEvent,
  buildKeyupEvent,
  installHooks,
  mockProcessPlatform,
} = require("../../../spec/keymap-spec-helpers/helpers");

describe("KeymapManager", () => {
  installHooks({ beforeEach, afterEach });
  let keymapManager;
  beforeEach(() => {
    mockProcessPlatform("darwin");
    keymapManager = new KeymapManager();
  });
  afterEach(() => keymapManager.destroy());

  describe("::handleKeyboardEvent(event)", () => {
    describe("when the keystroke partially matches bindings", () => {
      let editor, events, workspace;
      beforeEach(() => {
        workspace = appendContent(
          buildElement('<div class="workspace"><div class="editor"></div></div>'),
        );
        editor = workspace.firstChild;
        keymapManager.add("test", {
          ".workspace": {
            "d o g": "dog",
            "d p": "dp",
            "v i v a": "viva!",
            "v i v": "viv",
            "shift shift-S x": "shift-then-s",
          },
          ".editor": { v: "enter-visual-mode" },
          ".editor.visual-mode": { "i w": "select-inside-word" },
        });
        events = [];
        editor.addEventListener("textInput", (event) => {
          events.push(`input:${event.data}`);
        });
        workspace.addEventListener("dog", () => {
          events.push("dog");
        });
        workspace.addEventListener("dp", () => {
          events.push("dp");
        });
        workspace.addEventListener("viva!", () => {
          events.push("viva!");
        });
        workspace.addEventListener("viv", () => {
          events.push("viv");
        });
        workspace.addEventListener("select-inside-word", () => {
          events.push("select-inside-word");
        });
        return workspace.addEventListener("enter-visual-mode", () => {
          events.push("enter-visual-mode");
          return editor.classList.add("visual-mode");
        });
      });
      describe("when subsequent keystrokes yield an exact match", () => {
        it("dispatches the command associated with the matched multi-keystroke binding", () => {
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "v", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "v", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "i", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "i", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "v", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "v", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "a", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "a", target: editor }));
          assert.deepEqual(events, ["viva!"]);
        });
      });
      describe("when subsequent keystrokes yield no matches", () => {
        it("disables the bindings with the longest keystroke sequences and replays the queued keystrokes", () => {
          let iEvent, kEvent, vEvent, wEvent;
          keymapManager.handleKeyboardEvent(
            (vEvent = buildKeydownEvent({ key: "v", target: editor })),
          );
          keymapManager.handleKeyboardEvent(
            (iEvent = buildKeydownEvent({ key: "i", target: editor })),
          );
          keymapManager.handleKeyboardEvent(
            (wEvent = buildKeydownEvent({ key: "w", target: editor })),
          );
          assert.equal(vEvent.defaultPrevented, true);
          assert.equal(iEvent.defaultPrevented, true);
          assert.equal(wEvent.defaultPrevented, true);
          assert.deepEqual(events, ["enter-visual-mode", "select-inside-word"]);
          events = [];
          keymapManager.handleKeyboardEvent(
            (vEvent = buildKeydownEvent({ key: "v", target: editor })),
          );
          keymapManager.handleKeyboardEvent(
            (iEvent = buildKeydownEvent({ key: "i", target: editor })),
          );
          keymapManager.handleKeyboardEvent(
            (kEvent = buildKeydownEvent({ key: "k", target: editor })),
          );
          assert.equal(vEvent.defaultPrevented, true);
          assert.equal(iEvent.defaultPrevented, true);
          assert.equal(kEvent.defaultPrevented, false);
          assert.deepEqual(events, ["enter-visual-mode", "input:i"]);
        });
        // FIXME
        // expect(clearTimeout).toHaveBeenCalled()
        it("dispatches a text-input event for any replayed keyboard events that would have inserted characters", () => {
          let lastEvent;
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "d", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "o", target: editor }));
          keymapManager.handleKeyboardEvent(
            (lastEvent = buildKeydownEvent({ key: "q", target: editor })),
          );
          assert.deepEqual(events, ["input:d", "input:o"]);
          assert(!lastEvent.defaultPrevented);
          events = [];
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "Shift", target: editor }));
          keymapManager.handleKeyboardEvent(
            buildKeydownEvent({ key: "S", target: editor, shiftKey: true }),
          );
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "y", target: editor }));
          assert.deepEqual(events, ["input:S"]);
        });
      });
      describe("when the currently queued keystrokes exactly match at least one binding", () => {
        it("disables partially-matching bindings and replays the queued keystrokes if the ::partialMatchTimeout expires", (t) => {
          t.mock.timers.enable({ apis: ["setTimeout"] });
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "v", target: editor }));
          assert.deepEqual(events, []);
          t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
          assert.deepEqual(events, ["enter-visual-mode"]);
          events = [];
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "v", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "v", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "i", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "i", target: editor }));
          assert.deepEqual(events, []);
          t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
          assert.deepEqual(events, ["enter-visual-mode", "input:i"]);
          events = [];
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "v", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "v", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "i", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "i", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "v", target: editor }));
          assert.deepEqual(events, []);
          t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
          assert.deepEqual(events, ["viv"]);
        });
        it("disables partially-matching bindings and replays the queued keystrokes if the ::partialMatchTimeout expires, even when the exact match contains the control or meta key", (t) => {
          t.mock.timers.enable({ apis: ["setTimeout"] });
          keymapManager.add("test", {
            ".workspace": { "ctrl-d o g": "control-dog", "ctrl-d": "control-d" },
          });
          workspace.addEventListener("control-dog", () => {
            events.push("control-dog");
          });
          workspace.addEventListener("control-d", () => {
            events.push("control-d");
          });
          keymapManager.handleKeyboardEvent(
            buildKeydownEvent({ key: "d", ctrlKey: true, target: editor }),
          );
          assert.deepEqual(events, []);
          t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
          assert.deepEqual(events, ["control-d"]);
          // Also make sure we canceled the arpeggio.
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "o", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "g", target: editor }));
          t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
          assert.deepEqual(events, ["control-d"]);
          // Alright, now let's just double check with meta instead of control.
          events = [];
          keymapManager.add("test", {
            ".workspace": { "cmd-d o g": "meta-dog", "cmd-d": "meta-d" },
          });
          workspace.addEventListener("meta-dog", () => {
            events.push("meta-dog");
          });
          workspace.addEventListener("meta-d", () => {
            events.push("meta-d");
          });
          keymapManager.handleKeyboardEvent(
            buildKeydownEvent({ key: "d", metaKey: true, target: editor }),
          );
          assert.deepEqual(events, []);
          t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
          assert.deepEqual(events, ["meta-d"]);
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "o", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "g", target: editor }));
          t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
          assert.deepEqual(events, ["meta-d"]);
        });
        it("does not enter a pending state or prevent the default action if the matching binding's command is 'native!'", (t) => {
          t.mock.timers.enable({ apis: ["setTimeout"] });
          let event;
          keymapManager.add("test", { ".workspace": { v: "native!" } });
          event = buildKeydownEvent({ key: "v", target: editor });
          keymapManager.handleKeyboardEvent(event);
          assert(!event.defaultPrevented);
          t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
          assert.equal(keymapManager.queuedKeyboardEvents.length, 0);
        });
      });
      describe("when the first queued keystroke corresponds to a character insertion", () => {
        it("disables partially-matching bindings and replays the queued keystrokes if the ::partialMatchTimeout expires", (t) => {
          t.mock.timers.enable({ apis: ["setTimeout"] });
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "d", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "o", target: editor }));
          t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
          assert.deepEqual(events, ["input:d", "input:o"]);
        });
      });
      describe("when the currently queued keystrokes don't exactly match any bindings", () => {
        it("never times out of the pending state", (t) => {
          t.mock.timers.enable({ apis: ["setTimeout"] });
          keymapManager.add("test", { ".workspace": { "ctrl-d o g": "control-dog" } });
          workspace.addEventListener("control-dog", () => {
            events.push("control-dog");
          });
          keymapManager.handleKeyboardEvent(
            buildKeydownEvent({ key: "d", ctrlKey: true, target: editor }),
          );
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "o", target: editor }));
          t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
          t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
          assert.deepEqual(events, []);
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "g", target: editor }));
          assert.deepEqual(events, ["control-dog"]);
        });
      });
      describe("when the partially matching bindings all map to the 'unset!' directive", () => {
        it("ignores the 'unset!' bindings and invokes the command associated with the matching binding as normal", () => {
          keymapManager.add("test-2", { ".workspace": { "v i v a": "unset!", "v i v": "unset!" } });
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "v", target: editor }));
          assert.deepEqual(events, ["enter-visual-mode"]);
        });
      });
      describe("when a subsequent keystroke begins a new match of an already pending binding", () => {
        it("can finish a shorter binding and immediately restart the same prefix during replay", (t) => {
          t.mock.timers.enable({ apis: ["setTimeout"] });
          keymapManager.add("overlap", {
            ".workspace": {
              a: "first",
              "a b": "second",
              "a b c": "long",
              "b c": "other",
              "b c d": "last",
            },
          });
          keymapManager.onDidMatchBinding(({ binding }) => events.push(binding.command));
          for (const key of ["a", "b", "a", "c"]) {
            keymapManager.handleKeyboardEvent(buildKeydownEvent({ key, target: editor }));
          }
          t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
          assert.deepEqual(events, ["second", "first"]);
          assert.equal(keymapManager.pendingPartialMatches, null);
          assert.equal(keymapManager.queuedKeyboardEvents.length, 0);
        });

        it("keeps the next chord available after a press and its release finish during replay", (t) => {
          t.mock.timers.enable({ apis: ["setTimeout"] });
          keymapManager.add("release-and-restart", {
            ".editor": { a: "press", "a b": "short" },
            ".workspace": { "a b c": "long", "a ^a": "release" },
          });
          keymapManager.onDidMatchBinding(({ binding }) => events.push(binding.command));
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "a", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "a", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "a", target: editor }));
          assert.deepEqual(events, ["press", "release"]);
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "b", target: editor }));
          t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
          assert.deepEqual(events, ["press", "release", "short"]);
        });

        it("recognizes the match", () => {
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "d", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "o", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "d", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "o", target: editor }));
          keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "g", target: editor }));
          assert.deepEqual(events, ["input:d", "input:o", "dog"]);
        });
      });
    });
  });
});
