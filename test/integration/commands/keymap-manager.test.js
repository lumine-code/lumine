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

  it("screens unrelated first strokes and preserves matching past a leading release", (t) => {
    keymapManager.add("first-stroke-test", {
      "*": {
        a: "fixture:press",
        "a b": "fixture:chord",
        "a ^a": "fixture:pending-release",
        b: "fixture:unrelated",
        "^x": "fixture:release",
      },
    });
    const [press, chord, pendingRelease, unrelated, release] = keymapManager.getKeyBindings();
    const matchUnrelated = t.mock.method(unrelated, "matchesKeystrokes");

    assert.deepEqual(keymapManager.findMatchCandidates(["a"], [chord]), {
      exactMatchCandidates: [press],
      partialMatchCandidates: [pendingRelease],
      pendingKeyupMatchCandidates: [pendingRelease],
    });
    assert.deepEqual(keymapManager.findMatchCandidates(["^x"]).exactMatchCandidates, [release]);
    assert.equal(matchUnrelated.mock.callCount(), 0);

    assert.deepEqual(keymapManager.findMatchCandidates(["^x", "a"]), {
      exactMatchCandidates: [press],
      partialMatchCandidates: [chord, pendingRelease],
      pendingKeyupMatchCandidates: [pendingRelease],
    });
  });

  describe("pending keyboard relay query", () => {
    let target, other;
    beforeEach(() => {
      target = document.createElement("div");
      target.className = "relay-host";
      other = document.createElement("div");
      other.className = "relay-host";
      keymapManager.add("relay-test", { ".relay-host": { "alt-z up": "relay:up" } });
    });

    for (const removal of ["dispose", "removeBindingsFromSource"]) {
      it(`forgets a pending Ctrl release on ${removal}`, (t) => {
        const registration = keymapManager.add("temporary", {
          ".relay-host": { "ctrl-tab": "relay:down", "ctrl-tab ^ctrl": "relay:release" },
        });
        const onRelease = t.mock.fn();
        target.addEventListener("relay:release", onRelease);
        const release = buildKeyupEvent({ key: "Control", target });
        keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "Tab", ctrlKey: true, target }));
        assert.equal(keymapManager.shouldContinuePendingKeyboardEvent(release), true);
        if (removal === "dispose") registration.dispose();
        else keymapManager.removeBindingsFromSource("temporary");
        const pending = keymapManager.shouldContinuePendingKeyboardEvent(release);
        keymapManager.handleKeyboardEvent(release);
        assert.equal(onRelease.mock.callCount(), 0);
        assert.equal(pending, false);
        assert.equal(release.defaultPrevented, false);
      });
    }

    it("does not revive a keyup when the keydown handler removes its own source", (t) => {
      keymapManager.add("temporary", {
        ".relay-host": { "ctrl-y": "relay:down", "ctrl-y ^ctrl": "relay:release" },
      });
      target.addEventListener("relay:down", () =>
        keymapManager.removeBindingsFromSource("temporary"),
      );
      const release = buildKeyupEvent({ key: "Control", target });
      const onRelease = t.mock.fn();
      target.addEventListener("relay:release", onRelease);
      keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "y", ctrlKey: true, target }));
      assert.equal(keymapManager.shouldContinuePendingKeyboardEvent(release), false);
      keymapManager.handleKeyboardEvent(release);
      assert.equal(onRelease.mock.callCount(), 0);
    });

    for (const expired of [false, true]) {
      it(`keeps only the original surviving release ${expired ? "after" : "before"} the timeout`, (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        keymapManager.add("kept", {
          ".relay-host": { "ctrl-y": "relay:down", "ctrl-y ^ctrl": "relay:kept" },
        });
        const old = keymapManager.add("temporary", {
          ".relay-host": { "ctrl-y ^ctrl": "relay:removed" },
        });
        const observed = [];
        for (const command of ["relay:removed", "relay:kept", "relay:new"])
          target.addEventListener(command, () => observed.push(command));
        keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "y", ctrlKey: true, target }));
        if (expired) t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
        old.dispose();
        keymapManager.add("temporary", { ".relay-host": { "ctrl-y ^ctrl": "relay:new" } });
        keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "Control", target }));
        assert.deepEqual(observed, ["relay:kept"]);
      });
    }

    it("replays a printable prefix when the partial match observer removes its binding", (t) => {
      const input = t.mock.method(keymapManager, "simulateTextInput", () => {});
      const chord = keymapManager.add("temporary", { ".relay-host": { "d o": "relay:chord" } });
      keymapManager.onDidPartiallyMatchBindings(() => chord.dispose());
      keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "d", target }));
      assert.equal(input.mock.callCount(), 1);
      assert.equal(keymapManager.pendingPartialMatches, null);
    });

    it("releases a printable prefix once when the last partial binding is removed", (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const input = t.mock.method(keymapManager, "simulateTextInput", () => {});
      const chord = keymapManager.add("temporary", { ".relay-host": { "d o": "relay:chord" } });
      const prefix = buildKeydownEvent({ key: "d", target });
      keymapManager.handleKeyboardEvent(prefix);
      assert.equal(prefix.defaultPrevented, true);
      chord.dispose();
      assert.equal(keymapManager.pendingPartialMatches, null);
      assert.equal(keymapManager.pendingStateTimeoutHandle, null);
      assert.equal(input.mock.callCount(), 1);
      assert.equal(input.mock.calls[0].arguments[0], prefix);
      t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
      assert.equal(input.mock.callCount(), 1);
    });

    it("only requests events from the exact pending host without changing state", () => {
      const arrow = buildKeydownEvent({ key: "ArrowUp", target });
      assert.equal(keymapManager.shouldContinuePendingKeyboardEvent(arrow), false);
      keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "z", altKey: true, target }));
      const queue = [...keymapManager.queuedKeyboardEvents];
      const matches = keymapManager.pendingPartialMatches;
      assert.equal(keymapManager.shouldContinuePendingKeyboardEvent(arrow), true);
      assert.equal(keymapManager.shouldContinuePendingKeyboardEvent(arrow), true);
      assert.equal(
        keymapManager.shouldContinuePendingKeyboardEvent(arrow, { target: other }),
        false,
      );
      assert.equal(arrow.defaultPrevented, false);
      assert.deepEqual(keymapManager.queuedKeyboardEvents, queue);
      assert.equal(keymapManager.pendingPartialMatches, matches);
    });

    it("relays a wrong suffix to cancel the chord while keeping that suffix native", () => {
      keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "z", altKey: true, target }));
      const suffix = buildKeydownEvent({ key: "x", target });
      assert.equal(keymapManager.shouldContinuePendingKeyboardEvent(suffix), true);
      keymapManager.handleKeyboardEvent(suffix);
      assert.equal(suffix.defaultPrevented, false);
      assert.equal(keymapManager.shouldContinuePendingKeyboardEvent(suffix), false);
    });

    it("normalizes a queued body event to the default host target", () => {
      keymapManager.defaultTarget = target;
      keymapManager.handleKeyboardEvent(
        buildKeydownEvent({ key: "z", altKey: true, target: document.body }),
      );
      assert.equal(
        keymapManager.shouldContinuePendingKeyboardEvent(
          buildKeydownEvent({ key: "ArrowUp", target }),
        ),
        true,
      );
    });

    it("requests only the retained target's next keyup after the partial timeout", (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      keymapManager.add("relay-keyup", {
        ".relay-host": { "ctrl-y": "relay:down", "ctrl-y ^ctrl": "relay:release" },
      });
      keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "y", ctrlKey: true, target }));
      t.mock.timers.tick(keymapManager.getPartialMatchTimeout());
      const release = buildKeyupEvent({ key: "Control", target });
      assert.equal(keymapManager.pendingPartialMatches, null);
      assert.equal(keymapManager.shouldContinuePendingKeyboardEvent(release), true);
      assert.equal(keymapManager.shouldContinuePendingKeyboardEvent(release), true);
      assert.equal(
        keymapManager.shouldContinuePendingKeyboardEvent(release, { target: other }),
        false,
      );
      assert.equal(
        keymapManager.shouldContinuePendingKeyboardEvent(buildKeyupEvent({ key: "x", target })),
        false,
      );
      assert.equal(
        keymapManager.shouldContinuePendingKeyboardEvent(buildKeydownEvent({ key: "x", target })),
        false,
      );
      keymapManager.handleKeyboardEvent(release);
      assert.equal(release.defaultPrevented, true);
      assert.equal(keymapManager.shouldContinuePendingKeyboardEvent(release), false);
    });

    it("keeps pending ownership private to the manager and clears it on reset", () => {
      keymapManager.add("relay-keyup", {
        ".relay-host": { "ctrl-y": "relay:down", "ctrl-y ^ctrl": "relay:release" },
      });
      keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "y", ctrlKey: true, target }));
      const release = buildKeyupEvent({ key: "Control", target });
      const separate = new KeymapManager();
      try {
        assert.equal(separate.shouldContinuePendingKeyboardEvent(release), false);
        assert.equal(keymapManager.shouldContinuePendingKeyboardEvent(release), true);
        keymapManager.clear();
        assert.equal(keymapManager.shouldContinuePendingKeyboardEvent(release), false);
      } finally {
        separate.destroy();
      }
    });

    it("keeps composition input outside the relay", () => {
      keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "z", altKey: true, target }));
      assert.equal(
        keymapManager.shouldContinuePendingKeyboardEvent(
          new KeyboardEvent("keydown", { key: "x", isComposing: true }),
          { target },
        ),
        false,
      );
    });
  });
  describe("::build(source, bindings)", () => {
    it("normalizes alphabetic keys case-insensitively without inferring shift", () => {
      for (const [key, expected] of [
        ["ctrl-shift-l", "ctrl-shift-l"],
        ["ctrl-shift-L", "ctrl-shift-l"],
        ["ctrl-L", "ctrl-l"],
      ]) {
        const [binding] = keymapManager.build("test", { "*": { [key]: "command" } });
        assert.equal(binding.keystrokes, expected, key);
      }
    });
    it("normalizes the order of modifier keys based on the Apple interface guidelines", () => {
      for (const [key, expected] of [
        ["alt-cmd-ctrl-shift-l", "ctrl-alt-shift-cmd-l"],
        ["shift-ctrl-l", "ctrl-shift-l"],
        ["alt-ctrl-l", "ctrl-alt-l"],
        ["ctrl-alt--", "ctrl-alt--"],
      ]) {
        const [binding] = keymapManager.build("test", { "*": { [key]: "command" } });
        assert.equal(binding.keystrokes, expected, key);
      }
    });

    for (const [title, bindings] of [
      [
        "rejects bindings with unknown modifier keys and logs a warning to the console",
        { "*": { "meta-shift-A": "a" } },
      ],
      [
        "rejects bindings with an invalid selector and logs a warning to the console",
        { "<>": { "shift-a": "a" } },
      ],
      [
        "rejects bindings with an empty command and logs a warning to the console",
        { body: { "shift-a": "" } },
      ],
      [
        "rejects bindings without a command and logs a warning to the console",
        { body: { "shift-a": null } },
      ],
      ["rejects bindings with a non object command", { body: "my-sweet-command:that-is-evil" }],
    ]) {
      it(title, (t) => {
        const warn = t.mock.method(console, "warn", () => {});
        assert.equal(keymapManager.build("test", bindings).length, 0);
        assert.equal(warn.mock.callCount(), 1);
      });
    }
    it("ignores bindings with an invalid selector when throwOnInvalidSelector is false", (t) => {
      const warn = t.mock.method(console, "warn", () => {});
      assert.equal(keymapManager.build("test", { "<>": { "shift-a": "a" } }, 0, false).length, 1);
      assert.equal(warn.mock.callCount(), 0);
    });
  });
  describe("::add(source, bindings)", () => {
    it("registers the new bindings", () => {
      keymapManager.add("foo", { body: { "ctrl-a": "x", "ctrl-b": "y" } });
      const event = buildKeydownEvent({ key: "A", ctrlKey: true, target: document.body });
      keymapManager.handleKeyboardEvent(event);
      assert.equal(event.defaultPrevented, true);
    });
    it("returns a disposable allowing the added bindings to be removed", () => {
      keymapManager.add("foo", { ".a": { "ctrl-a": "x" }, ".b": { "ctrl-b": "y" } });
      const disposable = keymapManager.add("bar", { ".c": { "ctrl-c": "z" } });
      const counts = () =>
        ["x", "y", "z"].map((command) => keymapManager.findKeyBindings({ command }).length);
      assert.deepEqual(counts(), [1, 1, 1]);
      disposable.dispose();
      assert.deepEqual(counts(), [1, 1, 0]);
    });
  });
  describe("::findKeyBindings({command, target, keystrokes})", () => {
    let elementA, elementB;
    beforeEach(() => {
      elementA = appendContent(
        buildElement('<div class="a"><div class="b c"></div><div class="d"></div></div>'),
      );
      elementB = elementA.querySelector(".b.c");
      keymapManager.add("test", {
        ".a": { "ctrl-a": "x", "ctrl-b": "y" },
        ".b": { "ctrl-c": "x" },
        ".b.c": { "ctrl-d": "x" },
        ".d": { "ctrl-e": "x" },
      });
    });
    describe("when only passed a command", () => {
      it("returns all bindings that dispatch the given command", () => {
        const keystrokes = keymapManager
          .findKeyBindings({ command: "x" })
          .map((b) => b.keystrokes)
          .sort();
        assert.deepEqual(keystrokes, ["ctrl-a", "ctrl-c", "ctrl-d", "ctrl-e"]);
      });
    });
    describe("when only passed a target", () => {
      it("returns all bindings that can be invoked from the given target", () => {
        const keystrokes = keymapManager
          .findKeyBindings({ target: elementB })
          .map((b) => b.keystrokes);
        assert.deepEqual(keystrokes, ["ctrl-d", "ctrl-c", "ctrl-b", "ctrl-a"]);
      });
    });
    describe("when passed keystrokes", () => {
      it("returns all bindings that can be invoked with the given keystrokes", () => {
        const keystrokes = keymapManager
          .findKeyBindings({ keystrokes: "ctrl-a" })
          .map((b) => b.keystrokes);
        assert.deepEqual(keystrokes, ["ctrl-a"]);
      });
    });
    describe("when passed a command and a target", () => {
      it("returns all bindings that would invoke the given command from the given target element, ordered by specificity", () => {
        const keystrokes = keymapManager
          .findKeyBindings({ command: "x", target: elementB })
          .map((b) => b.keystrokes);
        assert.deepEqual(keystrokes, ["ctrl-d", "ctrl-c", "ctrl-a"]);
      });
    });
  });
  describe("events", () => {
    it("emits `matched` when a key binding matches an event", (t) => {
      let binding, keyboardEventTarget, keystrokes;
      const handler = t.mock.fn();
      keymapManager.onDidMatchBinding(handler);
      keymapManager.add("test", {
        body: { "ctrl-x": "used-command" },
        "*": { "ctrl-x": "unused-command" },
        ".not-in-the-dom": { "ctrl-x": "unmatched-command" },
      });
      keymapManager.handleKeyboardEvent(
        buildKeydownEvent({ key: "x", ctrlKey: true, target: document.body }),
      );
      assert.equal(handler.mock.callCount(), 1);
      ({ keystrokes, binding, keyboardEventTarget } = handler.mock.calls[0].arguments[0]);
      assert.equal(keystrokes, "ctrl-x");
      assert.equal(binding.command, "used-command");
      assert.equal(keyboardEventTarget, document.body);
    });
    it("emits `matched-partially` when a key binding partially matches an event", (t) => {
      let keyboardEventTarget, keystrokes, partiallyMatchedBindings;
      const handler = t.mock.fn();
      keymapManager.onDidPartiallyMatchBindings(handler);
      keymapManager.add("test", {
        body: { "ctrl-x 1": "command-1", "ctrl-x 2": "command-2", "a c ^c ^a": "command-3" },
      });
      keymapManager.handleKeyboardEvent(
        buildKeydownEvent({ key: "x", ctrlKey: true, target: document.body }),
      );
      assert.equal(handler.mock.callCount(), 1);
      ({ keystrokes, partiallyMatchedBindings, keyboardEventTarget } =
        handler.mock.calls[0].arguments[0]);
      assert.equal(keystrokes, "ctrl-x");
      assert.equal(partiallyMatchedBindings.length, 2);
      assert.deepEqual(
        partiallyMatchedBindings.map(({ command }) => command),
        ["command-1", "command-2"],
      );
      assert.equal(keyboardEventTarget, document.body);
    });
    it("emits `matched-partially` when a key binding that contains keyup keystrokes partially matches an event", (t) => {
      let keyboardEventTarget, keystrokes, partiallyMatchedBindings;
      const handler = t.mock.fn();
      keymapManager.onDidPartiallyMatchBindings(handler);
      keymapManager.add("test", { body: { "a c ^c ^a": "command-1" } });
      keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "a", target: document.body }));
      keymapManager.handleKeyboardEvent(buildKeydownEvent({ key: "c", target: document.body }));
      assert(handler.mock.callCount() > 0);
      ({ keystrokes } = handler.mock.calls[0].arguments[0]);
      assert.equal(keystrokes, "a");
      ({ keystrokes, partiallyMatchedBindings, keyboardEventTarget } =
        handler.mock.calls[1].arguments[0]);
      assert.equal(keystrokes, "a c");
      assert.equal(partiallyMatchedBindings.length, 1);
      assert.deepEqual(
        partiallyMatchedBindings.map(({ command }) => command),
        ["command-1"],
      );
      assert.equal(keyboardEventTarget, document.body);
      handler.mock.resetCalls();
      keymapManager.handleKeyboardEvent(buildKeyupEvent({ key: "c", target: document.body }));
      assert.equal(handler.mock.callCount(), 1);
      ({ keystrokes, partiallyMatchedBindings, keyboardEventTarget } =
        handler.mock.calls[0].arguments[0]);
      assert.equal(keystrokes, "a c ^c");
      assert.equal(partiallyMatchedBindings.length, 1);
      assert.deepEqual(
        partiallyMatchedBindings.map(({ command }) => command),
        ["command-1"],
      );
      assert.equal(keyboardEventTarget, document.body);
    });
    it("emits `match-failed` when no key bindings match the event", (t) => {
      let keyboardEventTarget, keystrokes;
      const handler = t.mock.fn();
      keymapManager.onDidFailToMatchBinding(handler);
      keymapManager.add("test", { body: { "ctrl-x": "command" } });
      keymapManager.handleKeyboardEvent(
        buildKeydownEvent({ key: "y", ctrlKey: true, target: document.body }),
      );
      assert.equal(handler.mock.callCount(), 1);
      ({ keystrokes, keyboardEventTarget } = handler.mock.calls[0].arguments[0]);
      assert.equal(keystrokes, "ctrl-y");
      assert.equal(keyboardEventTarget, document.body);
    });
  });
});
