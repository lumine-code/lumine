const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const KeymapManager = require("../../../src/commands/keymaps/keymap-manager");
const {
  appendContent,
  buildElement,
  buildKeydownEvent,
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
    describe("when the keystroke matches no bindings", () => {
      it("does not prevent the event's default action", () => {
        const event = buildKeydownEvent({ key: "q" });
        keymapManager.handleKeyboardEvent(event);
        assert(!event.defaultPrevented);
      });
    });
    describe("when the keystroke matches one binding on any particular element", () => {
      let elementA, elementB, events;
      beforeEach(() => {
        elementA = appendContent(buildElement('<div class="a"><div class="b c"></div></div>'));
        elementB = elementA.firstChild;
        events = [];
        elementA.addEventListener("x-command", (e) => {
          events.push(e);
        });
        elementA.addEventListener("y-command", (e) => {
          events.push(e);
        });
        keymapManager.add("test", {
          ".a": { "ctrl-x": "x-command", "ctrl-y": "y-command" },
          ".c": { "ctrl-y": "z-command" },
          ".b": { "ctrl-y": "y-command" },
        });
      });
      it("dispatches the matching binding's command event on the keyboard event's target", () => {
        keymapManager.handleKeyboardEvent(
          buildKeydownEvent({ key: "y", ctrlKey: true, target: elementB }),
        );
        assert.equal(events.length, 1);
        assert.equal(events[0].type, "y-command");
        assert.equal(events[0].target, elementB);
        events = [];
        keymapManager.handleKeyboardEvent(
          buildKeydownEvent({ key: "x", ctrlKey: true, target: elementB }),
        );
        assert.equal(events.length, 1);
        assert.equal(events[0].type, "x-command");
        assert.equal(events[0].target, elementB);
      });
      it("prevents the default action", () => {
        const event = buildKeydownEvent({ key: "y", ctrlKey: true, target: elementB });
        keymapManager.handleKeyboardEvent(event);
        assert(event.defaultPrevented);
      });
      describe("if .abortKeyBinding() is called on the command event", () => {
        it("proceeds directly to the next matching binding and does not prevent the keyboard event's default action", () => {
          let event;
          elementB.addEventListener("y-command", (e) => {
            events.push(e);
            return e.abortKeyBinding();
          });
          elementB.addEventListener("y-command", (e) => {
            events.push(e); // should never be called
          });
          elementB.addEventListener("z-command", (e) => {
            events.push(e);
            return e.abortKeyBinding();
          });
          event = buildKeydownEvent({ key: "y", ctrlKey: true, target: elementB });
          keymapManager.handleKeyboardEvent(event);
          assert(!event.defaultPrevented);
          assert.equal(events.length, 3);
          assert.equal(events[0].type, "y-command");
          assert.equal(events[0].target, elementB);
          assert.equal(events[1].type, "z-command");
          assert.equal(events[1].target, elementB);
          assert.equal(events[2].type, "y-command");
          assert.equal(events[2].target, elementB);
        });
      });
      describe("if the keyboard event's target is document.body", () => {
        it("starts matching keybindings at the .defaultTarget", () => {
          keymapManager.defaultTarget = elementA;
          keymapManager.handleKeyboardEvent(
            buildKeydownEvent({ key: "y", ctrlKey: true, target: document.body }),
          );
          assert.equal(events.length, 1);
          assert.equal(events[0].type, "y-command");
          assert.equal(events[0].target, elementA);
        });
      });
      describe("if the matching binding's command is 'native!'", () => {
        it("terminates without preventing the browser's default action", () => {
          let event;
          elementA.addEventListener("native!", (e) => {
            events.push(e);
          });
          keymapManager.add("test", { ".b": { "ctrl-y": "native!" } });
          event = buildKeydownEvent({ key: "y", ctrlKey: true, target: elementB });
          keymapManager.handleKeyboardEvent(event);
          assert.deepEqual(events, []);
          assert(!event.defaultPrevented);
        });
      });
      describe("if the matching binding's command is 'unset!'", () => {
        it("continues searching for a matching binding on the parent element", () => {
          let event;
          elementA.addEventListener("unset!", (e) => {
            events.push(e);
          });
          keymapManager.add("test", {
            ".a": { "ctrl-y": "x-command" },
            ".b": { "ctrl-y": "unset!" },
          });
          event = buildKeydownEvent({ key: "y", ctrlKey: true, target: elementB });
          keymapManager.handleKeyboardEvent(event);
          assert.equal(events.length, 1);
          assert.equal(events[0].type, "x-command");
          assert.equal(event.defaultPrevented, true);
        });
      });
      describe("if the matching binding's command is 'unset!' and there is another match", () => {
        it("immediately matches the other match", () => {
          let event;
          elementA.addEventListener("unset!", (e) => {
            events.push(e);
          });
          keymapManager.add("test", { ".a": { "ctrl-y": "x-command", "ctrl-y ctrl-y": "unset!" } });
          event = buildKeydownEvent({ key: "y", ctrlKey: true, target: elementA });
          keymapManager.handleKeyboardEvent(event);
          assert.equal(events.length, 1);
          assert.equal(events[0].type, "x-command");
        });
      });
      describe("if the matching binding's command is 'abort!'", () => {
        it("stops searching for a matching binding immediately and emits no command event", () => {
          let event;
          elementA.addEventListener("abort!", (e) => {
            events.push(e);
          });
          keymapManager.add("test", {
            ".a": { "ctrl-y": "y-command", "ctrl-x": "x-command" },
            ".b": { "ctrl-y": "abort!" },
          });
          event = buildKeydownEvent({ key: "y", ctrlKey: true, target: elementB });
          keymapManager.handleKeyboardEvent(event);
          assert.equal(events.length, 0);
          assert(event.defaultPrevented);
          keymapManager.handleKeyboardEvent(
            buildKeydownEvent({ key: "x", ctrlKey: true, target: elementB }),
          );
          assert.equal(events.length, 1);
        });
      });
    });
    describe("when the keystroke matches multiple bindings on the same element", () => {
      let elementA, elementB, events;
      beforeEach(() => {
        elementA = appendContent(buildElement('<div class="a"><div class="b c d"></div></div>'));
        elementB = elementA.firstChild;
        events = [];
        elementA.addEventListener(
          "command-1",
          (e) => {
            events.push(e);
          },
          false,
        );
        elementA.addEventListener(
          "command-2",
          (e) => {
            events.push(e);
          },
          false,
        );
        return elementA.addEventListener(
          "command-3",
          (e) => {
            events.push(e);
          },
          false,
        );
      });
      describe("when the bindings have the same priority", () => {
        describe("when the bindings have selectors with different specificity", () => {
          beforeEach(() => {
            keymapManager.add("test", {
              ".b.c": { "ctrl-x": "command-1" },
              ".b": { "ctrl-x": "command-2" },
            });
          });
          it("dispatches the command associated with the most specific binding", () => {
            keymapManager.handleKeyboardEvent(
              buildKeydownEvent({ key: "x", ctrlKey: true, target: elementB }),
            );
            assert.equal(events.length, 1);
            assert.equal(events[0].type, "command-1");
            assert.equal(events[0].target, elementB);
          });
        });
        describe("when the bindings have selectors with the same specificity", () => {
          it("dispatches the command associated with the most recently added binding", () => {
            keymapManager.add("test", {
              ".b.c": { "ctrl-x": "command-1" },
              ".c.d": { "ctrl-x": "command-2" },
            });
            keymapManager.handleKeyboardEvent(
              buildKeydownEvent({ key: "x", ctrlKey: true, target: elementB }),
            );
            assert.equal(events.length, 1);
            assert.equal(events[0].type, "command-2");
            assert.equal(events[0].target, elementB);
          });
        });
      });
      describe("when bindings have different priorities", () => {
        it("dispatches the command associated with the binding which has the highest priority", () => {
          keymapManager.add(
            "keybindings-with-super-priority",
            { ".c": { "ctrl-x": "command-1" } },
            2,
          );
          keymapManager.add(
            "keybindings-with-priority",
            { ".b.c.d": { "ctrl-x": "command-2" } },
            1,
          );
          keymapManager.add("normal-keybindings", { ".b.c.d": { "ctrl-x": "command-3" } }, 0);
          keymapManager.handleKeyboardEvent(
            buildKeydownEvent({ key: "x", ctrlKey: true, target: elementB }),
          );
          assert.equal(events.length, 1);
          assert.equal(events[0].type, "command-1");
          assert.equal(events[0].target, elementB);
        });
      });
    });
    it("only counts entire keystrokes when checking for partial matches", () => {
      let element, events;
      element = buildElement('<div class="a"></div>');
      keymapManager.add("test", { ".a": { "ctrl-alt-a": "command-a", "ctrl-a": "command-b" } });
      events = [];
      element.addEventListener("command-a", () => {
        events.push("command-a");
      });
      element.addEventListener("command-b", () => {
        events.push("command-b");
      });
      // Should *only* match ctrl-a, not ctrl-alt-a (can't just use a textual prefix match)
      keymapManager.handleKeyboardEvent(
        buildKeydownEvent({ key: "a", ctrlKey: true, target: element }),
      );
      assert.deepEqual(events, ["command-b"]);
    });
    it("does not enqueue keydown events consisting only of modifier keys", () => {
      let element, events;
      element = buildElement('<div class="a"></div>');
      keymapManager.add("test", { ".a": { "ctrl-a ctrl-alt-b": "command" } });
      events = [];
      element.addEventListener("command", () => {
        events.push("command");
      });
      // Simulate keydown events for the modifier key being pressed on its own
      // prior to the key it is modifying.
      keymapManager.handleKeyboardEvent(
        buildKeydownEvent({ key: "Control", ctrlKey: true, target: element }),
      );
      keymapManager.handleKeyboardEvent(
        buildKeydownEvent({ key: "a", ctrlKey: true, target: element }),
      );
      keymapManager.handleKeyboardEvent(
        buildKeydownEvent({ key: "Control", ctrlKey: true, target: element }),
      );
      keymapManager.handleKeyboardEvent(
        buildKeydownEvent({ key: "Alt", ctrlKey: true, target: element }),
      );
      keymapManager.handleKeyboardEvent(
        buildKeydownEvent({ key: "b", ctrlKey: true, altKey: true, target: element }),
      );
      assert.deepEqual(events, ["command"]);
    });
    it("allows solo modifier-keys to be bound", () => {
      let element, events;
      element = buildElement('<div class="a"></div>');
      keymapManager.add("test", { ".a": { ctrl: "command" } });
      events = [];
      element.addEventListener("command", () => {
        events.push("command");
      });
      keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "Control", target: element }));
      assert.deepEqual(events, ["command"]);
    });
    it("simulates bubbling if the target is detached", () => {
      let elementA, elementB, elementC, events;
      elementA = buildElement('<div class="a"><div class="b"><div class="c"></div></div></div>');
      elementB = elementA.firstChild;
      elementC = elementB.firstChild;
      keymapManager.add("test", { ".c": { x: "command" } });
      events = [];
      elementA.addEventListener("command", () => {
        events.push("a");
      });
      elementB.addEventListener("command", (e) => {
        events.push("b1");
        return e.stopImmediatePropagation();
      });
      elementB.addEventListener("command", (e) => {
        events.push("b2");
        assert.equal(e.target, elementC);
        assert.equal(e.currentTarget, elementB);
      });
      elementC.addEventListener("command", (e) => {
        events.push("c");
        assert.equal(e.target, elementC);
        assert.equal(e.currentTarget, elementC);
      });
      keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "x", target: elementC }));
      assert.deepEqual(events, ["c", "b1"]);
    });
  });
});
