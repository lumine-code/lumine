const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const KeymapManager = require("../../../src/commands/keymaps/keymap-manager");
const {
  buildKeydownEvent,
  installHooks,
  mockProcessPlatform,
} = require("../../../spec/keymap-spec-helpers/helpers");
const KeyboardLayout = require("@lumine-code/keyboard-layout");

describe("KeymapManager", () => {
  installHooks({ beforeEach, afterEach });
  let keymapManager;
  beforeEach(() => {
    mockProcessPlatform("darwin");
    keymapManager = new KeymapManager();
  });
  afterEach(() => keymapManager.destroy());

  function checkKey(input, expected) {
    assert.equal(
      keymapManager.keystrokeForKeyboardEvent(buildKeydownEvent(input)),
      expected,
      JSON.stringify(input),
    );
  }
  describe("::keystrokeForKeyboardEvent(event)", () => {
    describe("when no extra modifiers are pressed", () => {
      it("returns a string that identifies the unmodified keystroke", () => {
        checkKey({ key: "a" }, "a");
        checkKey({ key: "A", shiftKey: true }, "shift-a");
        checkKey({ key: "[" }, "[");
        checkKey({ key: "*", shiftKey: true }, "*");
        checkKey({ key: "ArrowLeft" }, "left");
        checkKey({ key: "Backspace" }, "backspace");
        checkKey({ key: "Delete" }, "delete");
        checkKey({ key: "PageUp" }, "pageup");
        checkKey({ key: " ", code: "Space" }, "space");
      });
    });
    describe("when a modifier key is combined with a non-modifier key", () => {
      it("returns a string that identifies the modified keystroke", () => {
        checkKey({ key: "a", altKey: true }, "alt-a");
        checkKey({ key: "[", metaKey: true }, "cmd-[");
        checkKey({ key: "[", code: "BracketLeft", shiftKey: true, metaKey: true }, "cmd-{");
        checkKey({ key: "*", ctrlKey: true, shiftKey: true }, "ctrl-*");
        checkKey({ key: "8", code: "Digit8", ctrlKey: true, shiftKey: true }, "ctrl-*");
        checkKey(
          { key: "ArrowLeft", ctrlKey: true, altKey: true, metaKey: true },
          "ctrl-alt-cmd-left",
        );
        checkKey({ key: "A", shiftKey: true }, "shift-a");
        checkKey({ key: "A", ctrlKey: true, shiftKey: true }, "ctrl-shift-a");
        checkKey({ key: "{", shiftKey: true }, "{");
      });
    });
    describe("when the KeyboardEvent.key is a capital letter due to caps lock, but shift is not pressed", () => {
      it("converts the letter to lower case", () => {
        checkKey({ key: "A", shiftKey: false }, "a");
        checkKey({ key: "A", shiftKey: false, altKey: true }, "alt-a");
      });
    });
    describe("when the KeyboardEvent.key is a lower-case letter due to caps lock + shift", () => {
      it("keeps the letter lower case and honors the shift key", () => {
        checkKey({ key: "a", shiftKey: true }, "shift-a");
        checkKey({ key: "a", shiftKey: true, altKey: true }, "alt-shift-a");
        checkKey({ key: "a", shiftKey: true, ctrlKey: true }, "ctrl-shift-a");
      });
      it("doesn't drop the ctrl-alt modifiers when there is no AltGraph variant", () => {
        checkKey({ key: "p", shiftKey: true, altKey: true, ctrlKey: true }, "ctrl-alt-shift-p");
      });
    });
    describe("when the KeyboardEvent.key is 'Delete' but KeyboardEvent.code is 'Backspace' due to pressing ctrl-delete with numlock enabled on Windows", () => {
      it("translates as ctrl-backspace instead of ctrl-delete", () => {
        checkKey({ key: "Delete", code: "Backspace", ctrlKey: true }, "ctrl-backspace");
      });
    });
    describe("when the KeyboardEvent.code is 'Backquote'", () => {
      it("identifies the physical key independently of the character produced by the layout", () => {
        checkKey(
          {
            key: "`",
            code: "Backquote",
          },
          "backquote",
        );
        checkKey({ key: "§", code: "Backquote", ctrlKey: true }, "ctrl-backquote");
        checkKey(
          { key: "~", code: "Backquote", ctrlKey: true, shiftKey: true },
          "ctrl-shift-backquote",
        );
        checkKey({ key: "Dead", code: "Backquote", ctrlKey: true }, "ctrl-backquote");
      });
    });
    describe("when the KeyboardEvent.key is '' but the KeyboardEvent.code is 'NumpadDecimal' and getModifierState('NumLock') returns false", () => {
      it("translates as delete to work around a Chrome bug on Linux", () => {
        mockProcessPlatform("linux");
        checkKey({ key: ".", code: "NumpadDecimal", modifierState: { NumLock: true } }, ".");
        checkKey({ key: "", code: "NumpadDecimal", modifierState: { NumLock: false } }, "delete");
      });
    });

    describe("when numlock is on", () => {
      it("translates numpad digits using KeyboardEvent.code", () => {
        for (let n = 0; n < 10; n++)
          checkKey(
            { key: String(n), code: "Numpad" + n, modifierState: { NumLock: true } },
            "numpad" + n,
          );
      });
    });
    describe("when numlock is off", () => {
      it("doesn't translate numpad digits using KeyboardEvent.code", () => {
        const keys = [
          ["Insert", "insert"],
          ["End", "end"],
          ["ArrowDown", "down"],
          ["PageDown", "pagedown"],
          ["ArrowLeft", "left"],
          ["Clear", "clear"],
          ["ArrowRight", "right"],
          ["Home", "home"],
          ["ArrowUp", "up"],
          ["PageUp", "pageup"],
        ];
        for (const [n, [key, expected]] of keys.entries())
          checkKey({ key, code: "Numpad" + n, modifierState: { NumLock: false } }, expected);
      });
    });
    describe("when custom keystroke resolvers are installed", () => {
      it("resolves to the keystroke string of the most recently-installed resolver returning a defined value", (t) => {
        let currentKeymap, currentLayoutName, disposable2, expectedKeystroke, keydownEvent;
        mockProcessPlatform("darwin");
        currentKeymap = require("../../../spec/keymap-spec-helpers/keymaps/mac-swiss-german");
        currentLayoutName = "com.apple.keylayout.SwissGerman";
        t.mock.method(KeyboardLayout, "getCurrentKeymap", () => {
          return currentKeymap;
        });
        t.mock.method(KeyboardLayout, "getCurrentKeyboardLayout", () => {
          return currentLayoutName;
        });
        keydownEvent = buildKeydownEvent({ key: "@", code: "KeyG", ctrlKey: true, altKey: true });
        keymapManager.addKeystrokeResolver(({ keystroke, event, layoutName, keymap }) => {
          assert.equal(keystroke, "ctrl-alt-g");
          assert.equal(event, keydownEvent);
          assert.equal(layoutName, currentLayoutName);
          assert.equal(keymap, currentKeymap);
          // simulate the user wishing to honor the alt-modified character in the presence of other modifiers
          return "ctrl-@";
        });
        assert.equal(keymapManager.keystrokeForKeyboardEvent(keydownEvent), "ctrl-@");
        // Test that multiple keystroke resolvers cascade
        disposable2 = keymapManager.addKeystrokeResolver(({ keystroke }) => {
          assert.equal(keystroke, "ctrl-@");
          // Ensure that we normalize the returned custom keystroke resolved
          return "alt-ctrl-X";
        });
        expectedKeystroke = "ctrl-alt-x";
        keymapManager.addKeystrokeResolver(({ keystroke }) => {
          assert.equal(keystroke, expectedKeystroke);
          return null;
        });
        assert.equal(keymapManager.keystrokeForKeyboardEvent(keydownEvent), expectedKeystroke);
        // Test that keystroke resolvers can be disposed
        disposable2.dispose();
        expectedKeystroke = "ctrl-@";
        assert.equal(keymapManager.keystrokeForKeyboardEvent(keydownEvent), expectedKeystroke);
      });
    });
  });
});
