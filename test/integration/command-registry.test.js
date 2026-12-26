const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const CommandRegistry = require("../../src/command-registry");
const KeymapManager = require("../../src/keymap-manager");
const _ = require("@lumine-code/underscore-plus");

describe("CommandRegistry", () => {
  let registry, parent, child, grandchild, keymapManager;

  beforeEach(() => {
    keymapManager = null;
    parent = document.createElement("div");
    child = document.createElement("div");
    grandchild = document.createElement("div");
    parent.classList.add("parent");
    child.classList.add("child");
    grandchild.classList.add("grandchild");
    child.appendChild(grandchild);
    parent.appendChild(child);
    attachToDOM(parent);

    registry = new CommandRegistry();
    registry.attach(parent);
  });

  afterEach(() => {
    registry.destroy();
    keymapManager?.destroy();
  });

  it("dispatches in another document without reaching the owning window's listeners", async (t) => {
    const frame = document.createElement("iframe");
    parent.append(frame);
    const childWindow = frame.contentWindow;
    const root = document.createElement("div");
    root.className = "auxiliary-command-root";
    childWindow.document.body.append(root);
    const observation = registry.attach(childWindow);
    const local = t.mock.fn();
    const main = t.mock.fn();
    registry.add(childWindow, "test:auxiliary", local);
    registry.add(window, "test:auxiliary", main);
    registry.add(window, "test:main-window", main);
    await registry.dispatch(root, "test:auxiliary");
    assert.equal(local.mock.callCount(), 1);
    assert.equal(main.mock.callCount(), 0);
    assert.deepEqual(
      registry.findCommands({ target: root }).map(({ name }) => name),
      ["test:auxiliary"],
    );
    observation.dispose();
    root.dispatchEvent(new CustomEvent("test:auxiliary", { bubbles: true }));
    assert.equal(local.mock.callCount(), 1);
    frame.remove();
  });

  describe("when a command event is dispatched on an element", () => {
    it("invokes callbacks with selectors matching the target", () => {
      let called = false;
      registry.add(".grandchild", "command", function (event) {
        assert.equal(this, grandchild);
        assert.equal(event.type, "command");
        assert.equal(event.eventPhase, Event.BUBBLING_PHASE);
        assert.equal(event.target, grandchild);
        assert.equal(event.currentTarget, grandchild);
        called = true;
      });

      grandchild.dispatchEvent(new CustomEvent("command", { bubbles: true }));
      assert.equal(called, true);
    });

    it("invokes callbacks with selectors matching ancestors of the target", () => {
      const calls = [];

      registry.add(".child", "command", function (event) {
        assert.equal(this, child);
        assert.equal(event.target, grandchild);
        assert.equal(event.currentTarget, child);
        calls.push("child");
      });

      registry.add(".parent", "command", function (event) {
        assert.equal(this, parent);
        assert.equal(event.target, grandchild);
        assert.equal(event.currentTarget, parent);
        calls.push("parent");
      });

      grandchild.dispatchEvent(new CustomEvent("command", { bubbles: true }));
      assert.deepEqual(calls, ["child", "parent"]);
    });

    it("invokes inline listeners prior to listeners applied via selectors", () => {
      const calls = [];
      registry.add(".grandchild", "command", () => calls.push("grandchild"));
      registry.add(child, "command", () => calls.push("child-inline"));
      registry.add(".child", "command", () => calls.push("child"));
      registry.add(".parent", "command", () => calls.push("parent"));

      grandchild.dispatchEvent(new CustomEvent("command", { bubbles: true }));
      assert.deepEqual(calls, ["grandchild", "child-inline", "child", "parent"]);
    });

    it("orders multiple matching listeners for an element by selector specificity", () => {
      child.classList.add("foo", "bar");
      const calls = [];

      registry.add(".foo.bar", "command", () => calls.push(".foo.bar"));
      registry.add(".foo", "command", () => calls.push(".foo"));
      registry.add(".bar", "command", () => calls.push(".bar")); // specificity ties favor commands added later, like CSS

      grandchild.dispatchEvent(new CustomEvent("command", { bubbles: true }));
      assert.deepEqual(calls, [".foo.bar", ".bar", ".foo"]);
    });

    it("orders inline listeners by reverse registration order", () => {
      const calls = [];
      registry.add(child, "command", () => calls.push("child1"));
      registry.add(child, "command", () => calls.push("child2"));
      child.dispatchEvent(new CustomEvent("command", { bubbles: true }));
      assert.deepEqual(calls, ["child2", "child1"]);
    });

    it("stops bubbling through ancestors when .stopPropagation() is called on the event", (t) => {
      const calls = [];

      registry.add(".parent", "command", () => calls.push("parent"));
      registry.add(".child", "command", () => calls.push("child-2"));
      registry.add(".child", "command", (event) => {
        calls.push("child-1");
        event.stopPropagation();
      });

      const dispatchedEvent = new CustomEvent("command", { bubbles: true });
      t.mock.method(dispatchedEvent, "stopPropagation", () => {});
      grandchild.dispatchEvent(dispatchedEvent);
      assert.deepEqual(calls, ["child-1", "child-2"]);
      assert.notEqual(dispatchedEvent.stopPropagation.mock.callCount(), 0);
    });

    it("stops invoking callbacks when .stopImmediatePropagation() is called on the event", (t) => {
      const calls = [];

      registry.add(".parent", "command", () => calls.push("parent"));
      registry.add(".child", "command", () => calls.push("child-2"));
      registry.add(".child", "command", (event) => {
        calls.push("child-1");
        event.stopImmediatePropagation();
      });

      const dispatchedEvent = new CustomEvent("command", { bubbles: true });
      t.mock.method(dispatchedEvent, "stopImmediatePropagation", () => {});
      grandchild.dispatchEvent(dispatchedEvent);
      assert.deepEqual(calls, ["child-1"]);
      assert.notEqual(dispatchedEvent.stopImmediatePropagation.mock.callCount(), 0);
    });

    it("forwards .preventDefault() calls from the synthetic event to the original", (t) => {
      registry.add(".child", "command", (event) => event.preventDefault());

      const dispatchedEvent = new CustomEvent("command", { bubbles: true });
      t.mock.method(dispatchedEvent, "preventDefault", () => {});
      grandchild.dispatchEvent(dispatchedEvent);
      assert.notEqual(dispatchedEvent.preventDefault.mock.callCount(), 0);
    });

    it("forwards .abortKeyBinding() calls from the synthetic event to the original", (t) => {
      registry.add(".child", "command", (event) => event.abortKeyBinding());

      const dispatchedEvent = new CustomEvent("command", { bubbles: true });
      dispatchedEvent.abortKeyBinding = t.mock.fn();
      grandchild.dispatchEvent(dispatchedEvent);
      assert.notEqual(dispatchedEvent.abortKeyBinding.mock.callCount(), 0);
    });

    it("copies non-standard properties from the original event to the synthetic event", () => {
      let syntheticEvent = null;
      registry.add(".child", "command", (event) => (syntheticEvent = event));

      const dispatchedEvent = new CustomEvent("command", { bubbles: true });
      dispatchedEvent.nonStandardProperty = "testing";
      grandchild.dispatchEvent(dispatchedEvent);
      assert.equal(syntheticEvent.nonStandardProperty, "testing");
    });

    it("allows listeners to be removed via a disposable returned by ::add", () => {
      let calls = [];

      const disposable1 = registry.add(".parent", "command", () => calls.push("parent"));
      const disposable2 = registry.add(".child", "command", () => calls.push("child"));

      disposable1.dispose();
      grandchild.dispatchEvent(new CustomEvent("command", { bubbles: true }));
      assert.deepEqual(calls, ["child"]);

      calls = [];
      disposable2.dispose();
      grandchild.dispatchEvent(new CustomEvent("command", { bubbles: true }));
      assert.deepEqual(calls, []);
    });

    it("allows multiple commands to be registered under one selector when called with an object", () => {
      let calls = [];

      const disposable = registry.add(".child", {
        "command-1"() {
          calls.push("command-1");
        },
        "command-2"() {
          calls.push("command-2");
        },
      });

      grandchild.dispatchEvent(new CustomEvent("command-1", { bubbles: true }));
      grandchild.dispatchEvent(new CustomEvent("command-2", { bubbles: true }));

      assert.deepEqual(calls, ["command-1", "command-2"]);

      calls = [];
      disposable.dispose();
      grandchild.dispatchEvent(new CustomEvent("command-1", { bubbles: true }));
      grandchild.dispatchEvent(new CustomEvent("command-2", { bubbles: true }));
      assert.deepEqual(calls, []);
    });

    it("invokes callbacks registered with ::onWillDispatch and ::onDidDispatch", () => {
      const sequence = [];

      registry.onDidDispatch((event) => sequence.push(["onDidDispatch", event]));

      registry.add(".grandchild", "command", (event) => sequence.push(["listener", event]));

      registry.onWillDispatch((event) => sequence.push(["onWillDispatch", event]));

      grandchild.dispatchEvent(new CustomEvent("command", { bubbles: true }));

      assert.equal(sequence[0][0], "onWillDispatch");
      assert.equal(sequence[1][0], "listener");
      assert.equal(sequence[2][0], "onDidDispatch");

      assert.equal(sequence[0][1] === sequence[1][1] && sequence[1][1] === sequence[2][1], true);
      assert.equal(sequence[0][1].constructor, CustomEvent);
      assert.equal(sequence[0][1].target, grandchild);
    });
  });

  describe("::add(selector, commandName, callback)", () => {
    it("throws an error when called with an invalid selector", () => {
      const badSelector = "<>";
      let addError = null;
      try {
        registry.add(badSelector, "foo:bar", () => {});
      } catch (error) {
        addError = error;
      }
      assert.ok(addError.message.includes(badSelector));
    });

    it("throws an error when called with a null callback and selector target", () => {
      const badCallback = null;

      assert.throws(
        () => {
          registry.add(".selector", "foo:bar", badCallback);
        },
        (thrown) =>
          require("node:util").isDeepStrictEqual(
            thrown,
            new Error("Cannot register a command with a null listener."),
          ),
      );
    });

    it("throws an error when called with a null callback and object target", () => {
      const badCallback = null;

      assert.throws(
        () => {
          registry.add(document.body, "foo:bar", badCallback);
        },
        (thrown) =>
          require("node:util").isDeepStrictEqual(
            thrown,
            new Error("Cannot register a command with a null listener."),
          ),
      );
    });

    it("throws an error when called with an object listener without a didDispatch method", () => {
      const badListener = {
        title: "a listener without a didDispatch callback",
        description: "this should throw an error",
      };

      assert.throws(
        () => {
          registry.add(document.body, "foo:bar", badListener);
        },
        (thrown) =>
          require("node:util").isDeepStrictEqual(
            thrown,
            new Error(
              "Listener must be a callback function or an object with a didDispatch method.",
            ),
          ),
      );
    });
  });

  describe("::canDispatch(target, commandName)", () => {
    it("matches the target and its ancestors without invoking handlers", (t) => {
      const handler = t.mock.fn();
      registry.add(".grandchild", "test:local", handler);
      registry.add(".parent", "test:ancestor", handler);

      assert.equal(registry.canDispatch(grandchild, "test:local"), true);
      assert.equal(registry.canDispatch(child, "test:local"), false);
      assert.equal(registry.canDispatch(grandchild, "test:ancestor"), true);
      assert.equal(handler.mock.callCount(), 0);
    });

    it("honors mini and read-only exclusions in the registered scope", () => {
      child.classList.add("text-editor");
      registry.add(".text-editor:not([mini]):not([readonly])", "test:edit", () => {});

      assert.equal(registry.canDispatch(grandchild, "test:edit"), true);
      child.setAttribute("mini", "");
      assert.equal(registry.canDispatch(grandchild, "test:edit"), false);
      child.removeAttribute("mini");
      child.setAttribute("readonly", "");
      assert.equal(registry.canDispatch(grandchild, "test:edit"), false);
      child.removeAttribute("readonly");
      assert.equal(registry.canDispatch(grandchild, "test:edit"), true);
    });

    it("finds inline handlers only on the target's route and observes their disposal", () => {
      const registration = registry.add(child, "test:inline", () => {});

      assert.equal(registry.canDispatch(grandchild, "test:inline"), true);
      assert.equal(registry.canDispatch(parent, "test:inline"), false);
      registration.dispose();
      assert.equal(registry.canDispatch(grandchild, "test:inline"), false);
    });

    it("observes selector disposal without treating the remaining command event as registered", () => {
      const registration = registry.add(".parent", "test:scoped", () => {});

      assert.equal(registry.canDispatch(grandchild, "test:scoped"), true);
      registration.dispose();
      assert.equal(registry.canDispatch(grandchild, "test:scoped"), false);
    });

    it("includes detached ancestors and the target's window", () => {
      parent.remove();
      registry.add(".parent", "test:detached", () => {});
      registry.add(window, "test:window", () => {});

      assert.equal(registry.canDispatch(grandchild, "test:detached"), true);
      assert.equal(registry.canDispatch(grandchild, "test:window"), true);
      assert.equal(registry.canDispatch(document, "test:window"), true);
      assert.equal(registry.canDispatch(window, "test:window"), true);
    });

    it("stays in a foreign target's window instead of reaching the registry's window", () => {
      const frame = document.createElement("iframe");
      parent.append(frame);
      const childWindow = frame.contentWindow;
      const target = childWindow.document.createElement("div");
      childWindow.document.body.append(target);
      registry.add(window, "test:main-window", () => {});
      registry.add(childWindow, "test:foreign-window", () => {});

      assert.equal(registry.canDispatch(target, "test:main-window"), false);
      assert.equal(registry.canDispatch(target, "test:foreign-window"), true);
      assert.equal(registry.canDispatch(childWindow.document, "test:foreign-window"), true);
      assert.equal(registry.canDispatch(childWindow, "test:foreign-window"), true);
      target.remove();
      assert.equal(registry.getCommandPresentation("test:main-window", { target }), null);
      assert.equal(
        registry.getCommandPresentation("test:foreign-window", { target }).enabled,
        true,
      );
      frame.remove();
    });

    it("returns false for missing commands or targets", () => {
      registry.add(".parent", "test:known", () => {});

      assert.equal(registry.canDispatch(grandchild, "test:unknown"), false);
      assert.equal(registry.canDispatch(grandchild, "toString"), false);
      assert.equal(registry.canDispatch(grandchild, null), false);
      assert.equal(registry.canDispatch(grandchild, ""), false);
      assert.equal(registry.canDispatch(null, "test:known"), false);
      assert.equal(registry.canDispatch(undefined, "test:known"), false);
      assert.equal(registry.canDispatch(), false);
    });

    it("looks up only the requested command and stops at the first match", (t) => {
      registry.add(".grandchild", "test:requested", () => {});
      registry.add(".parent", "test:requested", () => {});
      registry.add(".grandchild", "test:unrelated", () => {});
      registry.add(grandchild, "test:unrelated-inline", () => {});
      t.mock.method(registry, "findCommands", () => {
        throw new Error("Must not build a command catalogue");
      });
      const laterMatch = registry.selectorBasedListenersByCommandName["test:requested"][1];
      t.mock.method(laterMatch, "matchesTarget", () => {
        throw new Error("Must stop after the first match");
      });
      const preventScan = {
        ownKeys() {
          throw new Error("Must not scan unrelated commands");
        },
      };
      registry.selectorBasedListenersByCommandName = new Proxy(
        registry.selectorBasedListenersByCommandName,
        preventScan,
      );
      registry.inlineListenersByCommandName = new Proxy(
        registry.inlineListenersByCommandName,
        preventScan,
      );

      assert.equal(registry.canDispatch(grandchild, "test:requested"), true);
      assert.equal(registry.canDispatch(child, "test:unrelated-inline"), false);
    });
  });

  describe("::onDidChange(callback)", () => {
    it("notifies after selector and inline registrations are added and removed", () => {
      const states = [];
      registry.onDidChange(() => states.push(registry.canDispatch(grandchild, "test:change")));

      const selector = registry.add(".parent", "test:change", () => {});
      selector.dispose();
      const inline = registry.add(child, "test:change", () => {});
      inline.dispose();

      assert.deepEqual(states, [true, false, true, false]);
    });

    it("survives clear and ignores disposal from a cleared generation", (t) => {
      const oldSelector = registry.add(".parent", "test:change", () => {});
      const oldInline = registry.add(child, "test:inline-change", () => {});
      const changed = t.mock.fn();
      registry.onDidChange(changed);

      registry.clear();
      assert.equal(changed.mock.callCount(), 1);
      assert.equal(registry.canDispatch(grandchild, "test:change"), false);
      registry.add(".parent", "test:change", () => {});
      registry.add(child, "test:inline-change", () => {});
      assert.equal(changed.mock.callCount(), 3);
      oldSelector.dispose();
      oldInline.dispose();
      assert.equal(changed.mock.callCount(), 3);
      assert.equal(registry.canDispatch(grandchild, "test:change"), true);
      assert.equal(registry.canDispatch(grandchild, "test:inline-change"), true);
    });

    it("notifies after restoring a snapshot and ignores a displaced registration's disposal", (t) => {
      registry.add(".parent", "test:snapshot", () => {});
      const snapshot = registry.getSnapshot();
      const discarded = registry.add(".grandchild", "test:discarded", () => {});
      const changed = t.mock.fn(() => {
        assert.equal(registry.canDispatch(grandchild, "test:snapshot"), true);
        assert.equal(registry.canDispatch(grandchild, "test:discarded"), false);
      });
      registry.onDidChange(changed);

      registry.restoreSnapshot(snapshot);
      assert.equal(changed.mock.callCount(), 1);
      discarded.dispose();
      assert.equal(changed.mock.callCount(), 1);
    });

    it("stops notifications when the subscription or registry is disposed", (t) => {
      const changed = t.mock.fn();
      const subscription = registry.onDidChange(changed);
      registry.add(".parent", "test:before-dispose", () => {});
      subscription.dispose();
      registry.add(".parent", "test:after-dispose", () => {});
      assert.equal(changed.mock.callCount(), 1);

      const destroyed = t.mock.fn();
      registry.onDidChange(destroyed);
      registry.destroy();
      registry.clear();
      assert.equal(destroyed.mock.callCount(), 0);
    });
  });

  describe("::findCommands({target})", () => {
    function listenerWithLabel(displayName) {
      return { displayName, didDispatch() {} };
    }

    it("returns command descriptors that can be invoked on the target or its ancestors", () => {
      registry.add(".parent", "namespace:command-1", () => {});
      registry.add(".child", "namespace:command-2", () => {});
      registry.add(".grandchild", "namespace:command-3", () => {});
      registry.add(".grandchild.no-match", "namespace:command-4", () => {});

      registry.add(grandchild, "namespace:inline-command-1", () => {});
      registry.add(child, "namespace:inline-command-2", () => {});

      const commands = registry.findCommands({ target: grandchild });
      const nonJqueryCommands = _.reject(commands, (cmd) => cmd.jQuery);
      assert.deepEqual(nonJqueryCommands, [
        {
          name: "namespace:inline-command-1",
          displayName: "Namespace: Inline Command 1",
        },
        { name: "namespace:command-3", displayName: "Namespace: Command 3" },
        {
          name: "namespace:inline-command-2",
          displayName: "Namespace: Inline Command 2",
        },
        { name: "namespace:command-2", displayName: "Namespace: Command 2" },
        { name: "namespace:command-1", displayName: "Namespace: Command 1" },
      ]);
    });

    it("stops matching a command after the first selector match on the closest element", (t) => {
      const name = "namespace:command";
      registry.add(".parent", name, listenerWithLabel("Ancestor"));
      registry.add(".grandchild", name, listenerWithLabel("First match"));
      registry.add(".parent .grandchild", name, listenerWithLabel("More specific match"));
      const matches = t.mock.method(grandchild, "webkitMatchesSelector");
      const matchesAncestor = t.mock.method(parent, "webkitMatchesSelector");

      assert.deepEqual(registry.findCommands({ target: grandchild }), [
        { name, displayName: "First match" },
      ]);
      assert.deepEqual(
        matches.mock.calls.map((call) => call.arguments),
        [[".parent"], [".grandchild"]],
      );
      assert.equal(matchesAncestor.mock.callCount(), 0);

      grandchild.classList.remove("grandchild");
      assert.deepEqual(registry.findCommands({ target: grandchild }), [
        { name, displayName: "Ancestor" },
      ]);
    });

    it("keeps all inline descriptors at the winning scope in registration order", () => {
      const shared = "namespace:shared";
      const local = "namespace:local";
      const scoped = "namespace:scoped";
      registry.add(parent, shared, listenerWithLabel("Ancestor inline"));
      registry.add(parent, scoped, listenerWithLabel("Farther inline"));
      registry.add(grandchild, local, listenerWithLabel("Local inline"));
      const first = registry.add(grandchild, shared, listenerWithLabel("First inline"));
      const second = registry.add(grandchild, shared, listenerWithLabel("Second inline"));
      registry.add(".grandchild", shared, listenerWithLabel("Same-scope selector"));
      registry.add(".child", scoped, listenerWithLabel("Nearer selector"));

      assert.deepEqual(registry.findCommands({ target: grandchild }), [
        { name: shared, displayName: "First inline" },
        { name: shared, displayName: "Second inline" },
        { name: local, displayName: "Local inline" },
        { name: scoped, displayName: "Nearer selector" },
      ]);

      first.dispose();
      assert.deepEqual(registry.findCommands({ target: grandchild })[0], {
        name: shared,
        displayName: "Second inline",
      });
      second.dispose();
      assert.deepEqual(registry.findCommands({ target: grandchild }), [
        { name: local, displayName: "Local inline" },
        { name: shared, displayName: "Same-scope selector" },
        { name: scoped, displayName: "Nearer selector" },
      ]);
    });

    it("returns command descriptors with arbitrary metadata if set in a listener object", () => {
      registry.add(".grandchild", "namespace:command-1", () => {});
      registry.add(".grandchild", "namespace:command-2", {
        displayName: "Custom Command 2",
        metadata: {
          some: "other",
          object: "data",
        },
        didDispatch() {},
      });
      registry.add(".grandchild", "namespace:command-3", {
        name: "some:other:incorrect:commandname",
        displayName: "Custom Command 3",
        metadata: {
          some: "other",
          object: "data",
        },
        didDispatch() {},
      });

      const commands = registry.findCommands({ target: grandchild });
      assert.deepEqual(commands, [
        {
          displayName: "Namespace: Command 1",
          name: "namespace:command-1",
        },
        {
          displayName: "Custom Command 2",
          metadata: {
            some: "other",
            object: "data",
          },
          name: "namespace:command-2",
        },
        {
          displayName: "Custom Command 3",
          metadata: {
            some: "other",
            object: "data",
          },
          name: "namespace:command-3",
        },
      ]);
    });

    it("returns command descriptors with arbitrary metadata if set on a listener function", () => {
      function listener() {}
      listener.displayName = "Custom Command 2";
      listener.metadata = {
        some: "other",
        object: "data",
      };

      registry.add(".grandchild", "namespace:command-2", listener);
      const commands = registry.findCommands({ target: grandchild });
      assert.deepEqual(commands, [
        {
          displayName: "Custom Command 2",
          metadata: {
            some: "other",
            object: "data",
          },
          name: "namespace:command-2",
        },
      ]);
    });
  });

  describe("::getCommandPresentation(commandName, {target})", () => {
    it("only matches the requested registrations and preserves scoped labels and current state", (t) => {
      const command = "namespace:scoped";
      const detail = { enabled: false };
      const metadata = (displayName) => ({
        displayName,
        isAvailable: (query) => query.detail.enabled,
        didDispatch() {},
      });
      registry.add(".parent", command, metadata("Ancestor"));
      registry.add(".grandchild", command, metadata("First selector"));
      registry.add(".parent .grandchild", command, metadata("Specific selector"));
      const firstInline = registry.add(grandchild, command, metadata("First inline"));
      const latestInline = registry.add(grandchild, command, {
        ...metadata("Latest inline"),
        checked: (query) => query.detail.enabled,
      });
      registry.add(".unrelated", "namespace:unrelated", () => {});
      const [unrelated] = registry.selectorBasedListenersByCommandName["namespace:unrelated"];
      const match = t.mock.method(unrelated, "matchesTarget");
      const catalogue = t.mock.method(registry, "findCommands");
      const presentation = () =>
        registry.getCommandPresentation(command, { target: grandchild, detail });

      assert.partialDeepStrictEqual(presentation(), {
        displayName: "First inline",
        type: "checkbox",
        checked: false,
        enabled: false,
      });
      detail.enabled = true;
      assert.partialDeepStrictEqual(presentation(), {
        displayName: "First inline",
        type: "checkbox",
        checked: true,
        enabled: true,
      });
      firstInline.dispose();
      assert.equal(presentation().displayName, "Latest inline");
      latestInline.dispose();
      assert.equal(presentation().displayName, "First selector");
      assert.equal(match.mock.callCount(), 0);
      assert.equal(catalogue.mock.callCount(), 0);
    });

    it("combines command metadata with deduplicated effective keybindings", (t) => {
      keymapManager = new KeymapManager();
      keymapManager.add("presentation", {
        ".child": { "ctrl-x": "namespace:command", "alt-x": "namespace:command" },
        ".parent": { "ctrl-x": "namespace:command" },
      });
      t.mock.method(keymapManager, "findKeyBindings");
      registry.destroy();
      registry = new CommandRegistry({ keymapManager });
      registry.attach(parent);
      registry.add(grandchild, "namespace:command", {
        displayName: "A Command",
        description: "Does one thing.",
        didDispatch() {},
      });

      const presentation = registry.getCommandPresentation("namespace:command", {
        target: grandchild,
        bindingTarget: child,
      });

      assert.deepEqual(presentation, {
        name: "namespace:command",
        displayName: "A Command",
        description: "Does one thing.",
        enabled: true,
        keystrokes: ["alt-x", "ctrl-x"],
      });
      assert.equal(Object.isFrozen(presentation), true);
      assert.equal(Object.isFrozen(presentation.keystrokes), true);
      assert.deepEqual(
        keymapManager.findKeyBindings.mock.calls.map((call) => call.arguments),
        [[]],
      );
      assert.equal(
        registry.getCommandPresentation("namespace:missing", { target: grandchild }),
        null,
      );
    });
  });

  describe("::getCommandPresentations({target})", () => {
    it("scans commands and keybindings once for a complete frozen catalogue", (t) => {
      keymapManager = new KeymapManager();
      keymapManager.add("presentation", {
        ".child": { "ctrl-x": "namespace:first", "alt-y": "namespace:second" },
        ".parent": { "ctrl-x": "namespace:first" },
      });
      t.mock.method(keymapManager, "findKeyBindings");
      registry.destroy();
      registry = new CommandRegistry({ keymapManager });
      registry.attach(parent);
      registry.add(".grandchild", {
        "namespace:first": { displayName: "First", didDispatch() {} },
        "namespace:second": { displayName: "Second", didDispatch() {} },
      });
      const matches = t.mock.method(grandchild, "webkitMatchesSelector");

      const presentations = registry.getCommandPresentations({
        target: grandchild,
        bindingTarget: child,
      });

      assert.deepEqual(presentations, [
        { name: "namespace:first", displayName: "First", enabled: true, keystrokes: ["ctrl-x"] },
        { name: "namespace:second", displayName: "Second", enabled: true, keystrokes: ["alt-y"] },
      ]);
      assert.deepEqual(
        matches.mock.calls.map((call) => call.arguments),
        [[".grandchild"]],
      );
      assert.deepEqual(
        keymapManager.findKeyBindings.mock.calls.map((call) => call.arguments),
        [[]],
      );
      assert.equal(Object.isFrozen(presentations), true);
      assert.equal(presentations.every(Object.isFrozen), true);
      assert.equal(
        presentations.every(({ keystrokes }) => Object.isFrozen(keystrokes)),
        true,
      );
    });

    it("keeps catalogue order, nearest labels, dispatch choice priority and ancestor availability", (t) => {
      const command = "namespace:scoped";
      const context = { allowed: true };
      registry.resolveContext = t.mock.fn(() => context);
      registry.add(".parent", command, {
        displayName: "Ancestor",
        isAvailable: (query) => query.context.allowed,
        didDispatch() {},
      });
      registry.add(".grandchild", command, {
        displayName: "First match",
        checked: false,
        isAvailable: () => false,
        didDispatch() {},
      });
      registry.add(".child .grandchild", command, {
        displayName: "Specific",
        checked: (query) => query.context.allowed,
        isAvailable: () => false,
        didDispatch() {},
      });
      registry.add(grandchild, "namespace:inline", () => {});
      registry.add(child, "namespace:farther", () => {});
      const matches = t.mock.method(grandchild, "webkitMatchesSelector");
      const batch = registry.getCommandPresentations({ target: grandchild });
      assert.deepEqual(
        batch.map(({ name }) => name),
        ["namespace:inline", command, "namespace:farther"],
      );
      assert.deepEqual(batch[1], {
        name: command,
        displayName: "First match",
        type: "checkbox",
        checked: true,
        enabled: true,
        keystrokes: [],
      });
      assert.deepEqual(
        matches.mock.calls.map((call) => call.arguments),
        [[".parent"], [".grandchild"], [".child .grandchild"]],
      );
      assert.equal(registry.resolveContext.mock.callCount(), 1);

      matches.mock.resetCalls();
      assert.deepEqual(registry.getCommandPresentation(command, { target: grandchild }), batch[1]);
      assert.deepEqual(
        matches.mock.calls.map((call) => call.arguments),
        [[".parent"], [".grandchild"], [".child .grandchild"]],
      );
      assert.equal(registry.resolveContext.mock.callCount(), 2);
    });

    it("filters once per scoped name before evaluating its state or availability", (t) => {
      const checked = t.mock.fn(() => true);
      const isAvailable = t.mock.fn(() => false);
      const hidden = { hiddenInCommandPalette: true, checked, isAvailable, didDispatch() {} };
      registry.add(grandchild, "namespace:hidden", hidden);
      registry.add(grandchild, "namespace:hidden", () => {});
      registry.add(".parent", "namespace:hidden", () => {});
      registry.add(".child", "namespace:visible", () => {});
      registry.add(".other", "namespace:unmatched", hidden);
      const filter = t.mock.fn((command) => !command.hiddenInCommandPalette);

      const commands = registry.getCommandPresentations({ target: grandchild, filter });
      assert.deepEqual(
        commands.map(({ name }) => name),
        ["namespace:visible"],
      );
      assert.deepEqual(
        filter.mock.calls.map((call) => call.arguments).map(([entry]) => entry.name),
        ["namespace:hidden", "namespace:visible"],
      );
      assert.equal(checked.mock.callCount(), 0);
      assert.equal(isAvailable.mock.callCount(), 0);
    });
  });

  describe("::createCommandStateReader()", () => {
    it("shares only CSS matches within a pass and rechecks the live target at dispatch", (t) => {
      const command = "namespace:choice";
      const didDispatch = t.mock.fn();
      const isAvailable = t.mock.fn(({ detail }) => detail.allowed);
      const checked = t.mock.fn(({ detail }) => detail.selected);
      registry.add(".grandchild", command, { checked, isAvailable, didDispatch });
      const matches = t.mock.method(grandchild, "webkitMatchesSelector");
      const read = registry.createCommandStateReader();
      const detail = { allowed: true, selected: false };
      assert.deepEqual(read(command, { target: grandchild, detail }), {
        enabled: true,
        state: { type: "checkbox", checked: false },
      });
      detail.selected = true;
      assert.deepEqual(read(command, { target: grandchild, detail, includeAvailability: false }), {
        enabled: false,
        state: { type: "checkbox", checked: true },
      });
      detail.allowed = false;
      assert.deepEqual(read(command, { target: grandchild, detail, includeState: false }), {
        enabled: false,
        state: null,
      });
      assert.deepEqual(
        matches.mock.calls.map((call) => call.arguments),
        [[".grandchild"]],
      );
      assert.equal(isAvailable.mock.callCount(), 2);
      assert.equal(checked.mock.callCount(), 2);
      assert.equal(registry.dispatch(grandchild, command, detail), null);
      assert.equal(isAvailable.mock.callCount(), 3);
      assert.equal(didDispatch.mock.callCount(), 0);
      grandchild.classList.remove("grandchild");
      assert.equal(
        registry.createCommandStateReader()(command, { target: grandchild, detail }),
        null,
      );
    });
  });

  describe("keybinding precedence in command presentations", () => {
    beforeEach(() => {
      keymapManager = new KeymapManager();
      registry.destroy();
      registry = new CommandRegistry({ keymapManager });
      registry.attach(parent);
      registry.add(grandchild, "namespace:local", () => {});
      registry.add(parent, "namespace:global", () => {});
      keymapManager.add("default", {
        ".parent": { f11: "namespace:global", "ctrl-alt-f11": "namespace:global" },
      });
    });

    function presentation(name, bindingTarget = grandchild) {
      const single = registry.getCommandPresentation(name, { target: grandchild, bindingTarget });
      const batch = registry
        .getCommandPresentations({ target: grandchild, bindingTarget })
        .find((command) => command.name === name);
      assert.deepEqual(batch, single);
      return single;
    }

    it("removes a shadowed F11 without disabling the command or its other shortcut", async (t) => {
      const handler = t.mock.fn();
      registry.add(parent, "namespace:global", handler);
      const override = keymapManager.add(
        "user",
        { ".grandchild": { f11: "namespace:local" } },
        100,
      );

      assert.deepEqual(presentation("namespace:local").keystrokes, ["f11"]);
      assert.deepEqual(presentation("namespace:global").keystrokes, ["ctrl-alt-f11"]);
      assert.equal(presentation("namespace:global").enabled, true);
      await registry.dispatch(grandchild, "namespace:global");
      assert.equal(handler.mock.callCount(), 1);

      override.dispose();
      assert.deepEqual(presentation("namespace:global").keystrokes, ["ctrl-alt-f11", "f11"]);
    });

    it("resolves shortcuts at the binding target independently of the command target", () => {
      keymapManager.add("user", { ".grandchild": { f11: "namespace:local" } }, 100);

      assert.deepEqual(presentation("namespace:local", child).keystrokes, []);
      assert.deepEqual(presentation("namespace:global", child).keystrokes, ["ctrl-alt-f11", "f11"]);
      assert.equal(presentation("namespace:local", child).enabled, true);
      assert.deepEqual(presentation("namespace:global", null).keystrokes, []);
    });

    it("shows primary bindings while preserving a handler's runtime fallback", (t) => {
      registry.add(grandchild, "namespace:local", (event) => event.abortKeyBinding());
      const fallback = t.mock.fn();
      registry.add(parent, "namespace:global", fallback);
      keymapManager.add("user", { ".grandchild": { f11: "namespace:local" } }, 100);

      assert.deepEqual(presentation("namespace:local").keystrokes, ["f11"]);
      assert.deepEqual(presentation("namespace:global").keystrokes, ["ctrl-alt-f11"]);
      assert.equal(fallback.mock.callCount(), 0);
      assert.equal(
        keymapManager.dispatchKeystroke("f11", grandchild, { preventDefault() {} }),
        true,
      );
      assert.equal(fallback.mock.callCount(), 1);
    });
  });

  describe("::dispatch(target, commandName)", () => {
    it("simulates invocation of the given command ", () => {
      let called = false;
      registry.add(".grandchild", "command", function (event) {
        assert.equal(this, grandchild);
        assert.equal(event.type, "command");
        assert.equal(event.eventPhase, Event.BUBBLING_PHASE);
        assert.equal(event.target, grandchild);
        assert.equal(event.currentTarget, grandchild);
        called = true;
      });

      registry.dispatch(grandchild, "command");
      assert.equal(called, true);
    });

    it("returns a promise if any listeners matched the command", () => {
      registry.add(".grandchild", "command", () => {});

      assert.equal(registry.dispatch(grandchild, "command").constructor.name, "Promise");
      assert.equal(registry.dispatch(grandchild, "bogus"), null);
      assert.equal(registry.dispatch(parent, "command"), null);
    });

    it("returns a promise that resolves when the listeners resolve", async () => {
      registry.add(".grandchild", "command", () => 1);
      registry.add(".grandchild", "command", () => Promise.resolve(2));
      registry.add(
        ".grandchild",
        "command",
        () =>
          new Promise((resolve) => {
            setTimeout(() => {
              resolve(3);
            }, 1);
          }),
      );

      const values = await registry.dispatch(grandchild, "command");
      assert.deepEqual(values, [3, 2, 1]);
    });

    it("returns a promise that rejects when a listener is rejected", async () => {
      registry.add(".grandchild", "command", () => 1);
      registry.add(".grandchild", "command", () => Promise.resolve(2));
      registry.add(
        ".grandchild",
        "command",
        () =>
          new Promise((resolve, reject) => {
            setTimeout(() => {
              reject(3);
            }, 1);
          }),
      );

      let value;
      try {
        value = await registry.dispatch(grandchild, "command");
      } catch (err) {
        value = err;
      }
      assert.equal(value, 3);
    });
  });

  describe("::getSnapshot and ::restoreSnapshot", () =>
    it("removes all command handlers except for those in the snapshot", () => {
      registry.add(".parent", "namespace:command-1", () => {});
      registry.add(".child", "namespace:command-2", () => {});
      const snapshot = registry.getSnapshot();
      registry.add(".grandchild", "namespace:command-3", () => {});

      assert.deepEqual(registry.findCommands({ target: grandchild }).slice(0, 3), [
        { name: "namespace:command-3", displayName: "Namespace: Command 3" },
        { name: "namespace:command-2", displayName: "Namespace: Command 2" },
        { name: "namespace:command-1", displayName: "Namespace: Command 1" },
      ]);

      registry.restoreSnapshot(snapshot);

      assert.deepEqual(registry.findCommands({ target: grandchild }).slice(0, 2), [
        { name: "namespace:command-2", displayName: "Namespace: Command 2" },
        { name: "namespace:command-1", displayName: "Namespace: Command 1" },
      ]);

      registry.add(".grandchild", "namespace:command-3", () => {});
      registry.restoreSnapshot(snapshot);

      assert.deepEqual(registry.findCommands({ target: grandchild }).slice(0, 2), [
        { name: "namespace:command-2", displayName: "Namespace: Command 2" },
        { name: "namespace:command-1", displayName: "Namespace: Command 1" },
      ]);
    }));

  describe("::attach(rootNode)", () =>
    it("adds event listeners for any previously-added commands", (t) => {
      const registry2 = new CommandRegistry();

      const commandSpy = t.mock.fn();
      registry2.add(".grandchild", "command-1", commandSpy);

      grandchild.dispatchEvent(new CustomEvent("command-1", { bubbles: true }));
      assert.equal(commandSpy.mock.callCount(), 0);

      registry2.attach(parent);

      grandchild.dispatchEvent(new CustomEvent("command-1", { bubbles: true }));
      assert.notEqual(commandSpy.mock.callCount(), 0);
    }));
});

describe("command registry reset generations", () => {
  it("keeps a replacement command when a lease from the cleared generation is disposed", () => {
    const CommandRegistry = require("../../src/command-registry");
    const commands = new CommandRegistry();
    const old = commands.add("lumine-workspace", { "test:reset-command": () => {} });
    commands.clear();
    const current = commands.add("lumine-workspace", {
      "test:reset-command": { description: "Current generation.", didDispatch() {} },
    });
    old.dispose();
    assert.equal(
      commands
        .findCommands({ target: lumine.workspace.getElement() })
        .some(
          (command) =>
            command.name === "test:reset-command" && command.description === "Current generation.",
        ),
      true,
    );
    current.dispose();
    commands.clear();
  });
});
