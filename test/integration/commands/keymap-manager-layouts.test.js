const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const KeymapManager = require("../../../src/commands/keymaps/keymap-manager");
const {
  buildElement,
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
    for (const [title, layout] of [
      [
        "when the Dvorak QWERTY-⌘ layout is in use on macOS",
        "com.apple.keylayout.DVORAK-QWERTYCMD",
      ],
      [
        "when a custom Dvorak QWERTY-⌘ layout is in use on macOS",
        "org.unknown.keylayout.DVORAK-QWERTYCMD",
      ],
    ]) {
      describe(title, () => {
        it("uses the US layout equivalent when the command key is held down", (t) => {
          t.mock.method(KeyboardLayout, "getCurrentKeymap", () =>
            require("../../../spec/keymap-spec-helpers/keymaps/mac-dvorak-qwerty-cmd"),
          );
          t.mock.method(KeyboardLayout, "getCurrentKeyboardLayout", () => layout);
          checkKey({ key: "l", code: "KeyP", altKey: true }, "alt-l");
          checkKey({ key: "l", code: "KeyP", ctrlKey: true, altKey: true }, "ctrl-alt-l");
          checkKey({ key: "l", code: "KeyP", metaKey: true }, "cmd-p");
          checkKey({ key: "L", code: "KeyP", metaKey: true, shiftKey: true }, "shift-cmd-p");
        });
      });
    }
    describe("when the current system keymap cannot be obtained on macOS", () => {
      it("does not throw exceptions and just takes the current key value", (t) => {
        mockProcessPlatform("darwin");
        t.mock.method(KeyboardLayout, "getCurrentKeymap", () => {
          return null;
        });
        checkKey({ key: "@", code: "KeyG", modifierState: { AltGraph: true } }, "@");
        checkKey({ key: "Dead", code: "KeyU", modifierState: { AltGraph: true } }, "alt-dead");
      });
    });
    describe("international layouts", () => {
      let currentKeymap;
      beforeEach((t) => {
        currentKeymap = null;
        t.mock.method(KeyboardLayout, "getCurrentKeymap", () => {
          return currentKeymap;
        });
      });
      it("reads one map per physical stroke and observes a layout change on the next key", () => {
        mockProcessPlatform("win32");
        const reads = KeyboardLayout.getCurrentKeymap.mock;
        const key = { code: "KeyZ", key: "z" };
        currentKeymap = { KeyZ: { unmodified: "z" } };
        checkKey(key, "z");
        assert.equal(reads.callCount(), 1);
        currentKeymap = { KeyZ: { unmodified: "y", withShift: "Y" } };
        checkKey({ ...key, shiftKey: true }, "shift-y");
        assert.equal(reads.callCount(), 2);
        checkKey(
          { ...key, key: "ż", ctrlKey: true, altKey: true, modifierState: { AltGraph: true } },
          "ż",
        );
        assert.equal(reads.callCount(), 3);
      });
      it("correctly resolves to AltGraph to ctrl-alt when key is AltGraph on Windows", () => {
        mockProcessPlatform("win32");
        checkKey({ key: "AltGraph", code: "AltRight", ctrlKey: true, altKey: true }, "ctrl-alt");
      });
      it("allows ASCII characters (<= 127) to be typed via an option modifier on macOS", () => {
        mockProcessPlatform("darwin");
        currentKeymap = require("../../../spec/keymap-spec-helpers/keymaps/mac-swiss-german");
        checkKey({ key: "@", code: "KeyG", altKey: true }, "@");
        // Does not use alt variant characters outside of basic ASCII range
        checkKey({ key: "‚", code: "KeyG", altKey: true, shiftKey: true }, "alt-shift-g");
        // Does not use alt variant character if ctrl modifier is used
        checkKey({ key: "@", code: "KeyG", ctrlKey: true, altKey: true }, "ctrl-alt-g");
      });
      it("allows ASCII and non-ASCII characters to be typed via AltGr on Windows", () => {
        mockProcessPlatform("win32");
        currentKeymap = require("../../../spec/keymap-spec-helpers/keymaps/windows-swiss-german");
        checkKey({ key: "@", code: "Digit2", ctrlKey: true, altKey: true }, "@");
        checkKey({ key: "°", code: "Digit4", ctrlKey: true, altKey: true }, "°");
        currentKeymap = require("../../../spec/keymap-spec-helpers/keymaps/windows-us-international");
        checkKey({ key: "¢", code: "KeyC", ctrlKey: true, altKey: true, shiftKey: true }, "¢");
      });
      it("lets every Polish AltGr letter reach text input without dispatching Ctrl+Alt commands", () => {
        mockProcessPlatform("win32");
        const target = buildElement('<div class="editor"></div>');
        const commands = [];
        keymapManager.onDidMatchBinding(({ binding }) => commands.push(binding.command));
        currentKeymap = { ...require("../../../src/commands/keymaps/us-keymap") };
        for (const [letter, character] of Object.entries({
          a: "ą",
          c: "ć",
          e: "ę",
          l: "ł",
          n: "ń",
          o: "ó",
          s: "ś",
          x: "ź",
          z: "ż",
        })) {
          const code = `Key${letter.toUpperCase()}`;
          currentKeymap[code] = {
            ...currentKeymap[code],
            withAltGraph: character,
            withAltGraphShift: character.toUpperCase(),
          };
          keymapManager.add(`ctrl-alt-${letter}`, {
            ".editor": {
              [`ctrl-alt-${letter}`]: "test:unshifted",
              [`ctrl-alt-shift-${letter}`]: "test:shifted",
            },
          });
          for (const shiftKey of [false, true]) {
            const event = buildKeydownEvent({
              key: shiftKey ? character.toUpperCase() : character,
              code,
              shiftKey,
              target,
              modifierState: { AltGraph: true },
            });
            assert.equal(
              keymapManager.keystrokeForKeyboardEvent(event),
              `${shiftKey ? "shift-" : ""}${character}`,
            );
            keymapManager.handleKeyboardEvent(event);
            assert.equal(event.defaultPrevented, false);
          }
        }
        assert.deepEqual(commands, []);
      });
      it("keeps genuine Ctrl+Alt commands when AltGraph is absent or no variant is produced", () => {
        mockProcessPlatform("win32");
        currentKeymap = require("../../../src/commands/keymaps/us-keymap");
        const event = new KeyboardEvent("keydown", {
          key: "s",
          code: "KeyS",
          ctrlKey: true,
          altKey: true,
        });
        assert.equal(keymapManager.keystrokeForKeyboardEvent(event), "ctrl-alt-s");
        for (const shiftKey of [false, true]) {
          assert.equal(
            keymapManager.keystrokeForKeyboardEvent(
              buildKeydownEvent({ key: "S", code: "KeyS", ctrlKey: true, altKey: true, shiftKey }),
            ),
            shiftKey ? "ctrl-alt-shift-s" : "ctrl-alt-s",
          );
        }
      });
      it("preserves AltGr input when the Windows layout is missing or uses a non-Latin alphabet", () => {
        mockProcessPlatform("win32");
        for (const keymap of [
          null,
          {
            KeyA: { unmodified: "ф", withShift: "Ф" },
            KeyE: { unmodified: "у", withShift: "У", withAltGraph: "€" },
          },
        ]) {
          currentKeymap = keymap;
          checkKey({ key: "€", code: "KeyE", modifierState: { AltGraph: true } }, "€");
        }
      });
      it("replays the original Windows AltGr text after an unmatched character chord", (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        mockProcessPlatform("win32");
        currentKeymap = { ...require("../../../src/commands/keymaps/us-keymap") };
        currentKeymap.KeyZ = { ...currentKeymap.KeyZ, withAltGraph: "ż" };
        const target = buildElement('<div class="editor"></div>');
        const text = [];
        target.addEventListener("textInput", (event) => text.push(event.data));
        keymapManager.add("character-chord", { ".editor": { "ż x": "test:chord" } });
        keymapManager.handleKeyboardEvent(
          buildKeydownEvent({ key: "ż", code: "KeyZ", target, modifierState: { AltGraph: true } }),
        );
        t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
        assert.deepEqual(text, ["ż"]);
      });
      it("allows arbitrary characters to be typed via an altgraph modifier on Linux", () => {
        mockProcessPlatform("linux");
        checkKey({ key: "@", modifierState: { AltGraph: true } }, "@");
        checkKey({ key: "€", modifierState: { AltGraph: true } }, "€");
        checkKey({ key: "Ë", shiftKey: true, modifierState: { AltGraph: true } }, "shift-ë");
        checkKey({ key: "g", altKey: true, altGraphKey: false }, "alt-g");
        checkKey({ key: "e", altKey: true, altGraphKey: false }, "alt-e");
        checkKey({ key: "E", altKey: true, shiftKey: true, altGraphKey: false }, "alt-shift-e");
      });
      it("falls back to the non-alt key if other modifiers are combined with ALtGraph on Linux", () => {
        mockProcessPlatform("linux");
        currentKeymap = require("../../../spec/keymap-spec-helpers/keymaps/linux-swiss-german");
        checkKey(
          { key: "@", code: "KeyG", ctrlKey: true, modifierState: { AltGraph: true } },
          "ctrl-alt-g",
        );
        checkKey(
          { key: "@", code: "KeyG", metaKey: true, modifierState: { AltGraph: true } },
          "alt-cmd-g",
        );
        checkKey(
          { key: "@", code: "KeyG", altKey: true, modifierState: { AltGraph: true } },
          "alt-g",
        );
      });
      it("resolves events with a key value of Unknown and a code of IntlRo to '/' (this occurs on a Brazillian Portuguese keyboard layout on Mint Linux)", () => {
        mockProcessPlatform("linux");
        checkKey({ key: "Unidentified", code: "IntlRo", ctrlKey: true }, "ctrl-/");
      });
      it("on non-Latin keyboards, converts keystrokes with modifiers to U.S. layout equivalent characters", () => {
        currentKeymap = require("../../../spec/keymap-spec-helpers/keymaps/mac-greek");
        checkKey({ key: "δ", code: "KeyD" }, "d");
        checkKey({ key: "Δ", code: "KeyD", shiftKey: true }, "shift-d");
        checkKey({ key: "÷", altKey: true, code: "KeyD" }, "alt-d");
        checkKey({ key: "δ", code: "KeyD", metaKey: true }, "cmd-d");
        checkKey({ key: "Δ", code: "KeyD", metaKey: true, shiftKey: true }, "shift-cmd-d");
        // If *any* key on the keyboard is non-Latin, even characters that *are* Latin remap to the U.S. equivalent character for the physical key
        currentKeymap = require("../../../spec/keymap-spec-helpers/keymaps/mac-russian-pc");
        checkKey({ key: ".", code: "Slash", ctrlKey: true }, "ctrl-/");
        currentKeymap = require("../../../spec/keymap-spec-helpers/keymaps/mac-hebrew");
        checkKey({ key: "]", code: "BracketLeft", ctrlKey: true }, "ctrl-[");
        checkKey({ key: "[", code: "BracketRight", ctrlKey: true }, "ctrl-]");
        // Don't use U.S. counterpart for keyboards with all Latin characters
        currentKeymap = require("../../../spec/keymap-spec-helpers/keymaps/mac-turkish");
        checkKey({ key: "ö", code: "KeyX", metaKey: true }, "cmd-ö");
        // Don't blow up if A, S, D, or F don't have entries in the keymap
        currentKeymap = { KeyA: null, KeyS: null, KeyD: null, KeyF: null };
        checkKey({ key: "a", code: "KeyA", ctrlKey: true }, "ctrl-a");
      });
      it("translates dead keys to their printable equivalents on macOS, but not Windows", () => {
        mockProcessPlatform("darwin");
        currentKeymap = require("../../../spec/keymap-spec-helpers/keymaps/mac-swedish");
        checkKey({ key: "Dead", code: "BracketRight" }, "¨");
        checkKey({ key: "Dead", code: "BracketRight", shiftKey: true }, "^");
        checkKey({ key: "Dead", code: "BracketRight", altKey: true }, "~");
        // We can't determine the character for a dead key on Windows without breaking dead key handling
        // in some cases because they have a terrible API, so we don't try.
        mockProcessPlatform("win32");
        currentKeymap = require("../../../spec/keymap-spec-helpers/keymaps/windows-swedish");
        checkKey({ key: "Dead", code: "BracketRight" }, "dead");
        checkKey({ key: "Dead", code: "BracketRight", shiftKey: true }, "shift-dead");
        checkKey(
          { key: "Dead", code: "BracketRight", ctrlKey: true, altKey: true, shiftKey: true },
          "ctrl-alt-shift-dead",
        );
      });
    });
  });
});
