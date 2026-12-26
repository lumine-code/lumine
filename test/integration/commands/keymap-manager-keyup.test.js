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
    describe("when the binding specifies a keyup handler", () => {
      let elementA, events;
      beforeEach(() => {
        elementA = appendContent(buildElement('<div class="a"></div>'));
        events = [];
        elementA.addEventListener("y-command", (_e) => {
          events.push("y-keydown");
        });
        elementA.addEventListener("y-command-ctrl-up", (_e) => {
          events.push("y-ctrl-keyup");
        });
        elementA.addEventListener("x-command-ctrl-up", (_e) => {
          events.push("x-ctrl-keyup");
        });
        elementA.addEventListener("y-command-y-up-ctrl-up", (_e) => {
          events.push("y-up-ctrl-keyup");
        });
        elementA.addEventListener("abc-secret-code-command", (_e) => {
          events.push("abc-secret-code");
        });
        elementA.addEventListener("z-command-d-e-f", (_e) => {
          events.push("z-keydown-d-e-f");
        });
        keymapManager.add("test", {
          ".a": {
            "ctrl-y": "y-command",
            "ctrl-y ^ctrl": "y-command-ctrl-up",
            "ctrl-x ^ctrl": "x-command-ctrl-up",
            "ctrl-y ^y ^ctrl": "y-command-y-up-ctrl-up",
            "a b c ^b ^a ^c": "abc-secret-code-command",
            "ctrl-z d e f": "z-command-d-e-f",
          },
        });
      });
      it("dispatches the command for a binding containing only keydown events immediately even when there is a corresponding multi-stroke binding that contains only other keyup events", () => {
        keymapManager.handleKeyboardEvent(
          buildKeydownEvent({ key: "y", ctrlKey: true, target: elementA }),
        );
        assert.deepEqual(events, ["y-keydown"]);
      });
      it("dispatches the command when a matching keystroke precedes it", (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        keymapManager.handleKeyboardEvent(
          buildKeydownEvent({ key: "y", ctrlKey: true, target: elementA }),
        );
        assert.deepEqual(events, ["y-keydown"]);
        keymapManager.handleKeyboardEvent(
          buildKeyupEvent({
            key: "y",
            ctrlKey: true,
            metaKey: true,
            shiftKey: true,
            altKey: true,
            target: elementA,
          }),
        );
        assert.deepEqual(events, ["y-keydown"]);
        keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "Control", target: elementA }));
        t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
        assert.deepEqual(events, ["y-keydown", "y-up-ctrl-keyup"]);
      });
      it("dispatches the command when the keyup comes after the partial match timeout", (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        keymapManager.handleKeyboardEvent(
          buildKeydownEvent({ key: "y", ctrlKey: true, target: elementA }),
        );
        assert.deepEqual(events, ["y-keydown"]);
        keymapManager.handleKeyboardEvent(
          buildKeyupEvent({
            key: "y",
            ctrlKey: true,
            cmd: true,
            shift: true,
            alt: true,
            target: elementA,
          }),
        );
        assert.deepEqual(events, ["y-keydown"]);
        t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
        keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "ctrl", target: elementA }));
        assert.deepEqual(events, ["y-keydown", "y-up-ctrl-keyup"]);
      });
      it("dispatches the command multiple times when multiple keydown events for the binding come in before the binding with a keyup handler", (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        keymapManager.handleKeyboardEvent(
          buildKeydownEvent({ key: "y", ctrlKey: true, target: elementA }),
        );
        assert.deepEqual(events, ["y-keydown"]);
        keymapManager.handleKeyboardEvent(
          buildKeyupEvent({ key: "y", ctrlKey: true, target: elementA }),
        );
        assert.deepEqual(events, ["y-keydown"]);
        keymapManager.handleKeyboardEvent(
          buildKeydownEvent({ key: "y", ctrlKey: true, target: elementA }),
        );
        assert.deepEqual(events, ["y-keydown", "y-keydown"]);
        t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
        assert.deepEqual(events, ["y-keydown", "y-keydown"]);
      });
      it("dispatches the command when the modifier is lifted before the character", (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        keymapManager.handleKeyboardEvent(
          buildKeydownEvent({ key: "y", ctrlKey: true, target: elementA }),
        );
        assert.deepEqual(events, ["y-keydown"]);
        keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "Control", target: elementA }));
        assert.deepEqual(events, ["y-keydown", "y-ctrl-keyup"]);
        t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
        assert.deepEqual(events, ["y-keydown", "y-ctrl-keyup"]);
      });
      it("dispatches the command when extra user-generated keyup events are not specified in the binding", (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        keymapManager.handleKeyboardEvent(
          buildKeydownEvent({ key: "x", ctrlKey: true, target: elementA }),
        );
        keymapManager.handleKeyboardEvent(
          buildKeyupEvent({
            key: "x",
            ctrlKey: true,
            target: elementA, // not specified in binding
          }),
        );
        keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "Control", target: elementA }));
        t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
        assert.deepEqual(events, ["x-ctrl-keyup"]);
      });
      it("dispatches the command when extra user-generated keydown events not specified in the binding occur between keydown and keyup", (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        keymapManager.handleKeyboardEvent(
          buildKeydownEvent({ key: "y", ctrlKey: true, target: elementA }),
        );
        assert.deepEqual(events, ["y-keydown"]);
        keymapManager.handleKeyboardEvent(
          buildKeydownEvent({
            key: "j",
            ctrlKey: true,
            target: elementA, // not specified in binding
          }),
        );
        assert.deepEqual(events, ["y-keydown"]);
        keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "Control", target: elementA }));
        t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
        assert.deepEqual(events, ["y-keydown", "y-ctrl-keyup"]);
      });
      it("does _not_ dispatch the command when extra user-generated keydown events not specified in the binding occur between keydowns", () => {
        keymapManager.handleKeyboardEvent(buildKeydownEvent("z", { ctrl: true, target: elementA }));
        keymapManager.handleKeyboardEvent(buildKeyupEvent("ctrl", { target: elementA }));
        keymapManager.handleKeyboardEvent(buildKeyupEvent("ctrl", { target: elementA }));
        keymapManager.handleKeyboardEvent(
          buildKeydownEvent("z", {
            target: elementA, // not specified in binding
          }),
        );
        keymapManager.handleKeyboardEvent(buildKeydownEvent("d", { target: elementA }));
        keymapManager.handleKeyboardEvent(buildKeydownEvent("e", { target: elementA }));
        keymapManager.handleKeyboardEvent(buildKeydownEvent("f", { target: elementA }));
        assert.deepEqual(events, []);
      });
      it("dispatches the command when multiple keyup keystrokes are specified", (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "a", target: elementA }));
        keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "b", target: elementA }));
        keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "c", target: elementA }));
        keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "a", target: elementA }));
        keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "b", target: elementA }));
        keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "c", target: elementA }));
        t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
        assert.deepEqual(events, []);
        keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "a", target: elementA }));
        keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "b", target: elementA }));
        keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "c", target: elementA }));
        keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "b", target: elementA }));
        keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "a", target: elementA }));
        keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "c", target: elementA }));
        t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
        assert.deepEqual(events, ["abc-secret-code"]);
      });
    });
  });
});
