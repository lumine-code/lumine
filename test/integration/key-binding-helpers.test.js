const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const _ = require("@lumine-code/underscore-plus");
const KeymapManager = require("../../src/keymap-manager");
const {
  keyBindingsForTarget,
  keyBindingLabelForCommand,
} = require("../../src/key-binding-helpers");

describe("targeted key binding hints", () => {
  let keymaps, workspace, editor;

  beforeEach(() => {
    keymaps = new KeymapManager();
    workspace = document.createElement("div");
    workspace.className = "hint-workspace";
    editor = document.createElement("div");
    editor.className = "hint-editor";
    workspace.append(editor);
    attachToDOM(workspace);
  });

  afterEach(() => {
    keymaps.destroy();
    workspace.remove();
  });

  function mappings(target = editor) {
    return keyBindingsForTarget(keymaps, target).map(({ keystrokes, command }) => ({
      keystrokes,
      command,
    }));
  }

  it("shows only the local winning command for an ancestor's shortcut", () => {
    keymaps.add("default", {
      ".hint-workspace": { "ctrl-x": "hint:workspace" },
      ".hint-editor": { "ctrl-x": "hint:editor" },
    });

    assert.deepEqual(mappings(), [{ keystrokes: "ctrl-x", command: "hint:editor" }]);
    assert.equal(keyBindingLabelForCommand(keymaps, "hint:workspace", editor), undefined);
    assert.equal(
      keyBindingLabelForCommand(keymaps, "hint:editor", editor),
      _.humanizeKeystroke("ctrl-x"),
    );
  });

  it("respects user overrides, specificity and priority without caching old bindings", () => {
    keymaps.add("default", { ".hint-editor": { "ctrl-x": "hint:default" } });
    const override = keymaps.add("user", { ".hint-editor": { "ctrl-x": "hint:user" } });
    assert.deepEqual(mappings(), [{ keystrokes: "ctrl-x", command: "hint:user" }]);
    override.dispose();
    assert.deepEqual(mappings(), [{ keystrokes: "ctrl-x", command: "hint:default" }]);

    keymaps.add("specific", { ".hint-workspace .hint-editor": { "ctrl-x": "hint:specific" } });
    assert.deepEqual(mappings(), [{ keystrokes: "ctrl-x", command: "hint:specific" }]);
    keymaps.add("priority", { ".hint-editor": { "ctrl-x": "hint:priority" } }, 10);
    assert.deepEqual(mappings(), [{ keystrokes: "ctrl-x", command: "hint:priority" }]);
  });

  it("keeps interleaved selector bindings in order when their priorities compare as NaN", () => {
    keymaps.add("first", { ".hint-editor": { "ctrl-y": "hint:first" } }, NaN);
    keymaps.add("second", { ".hint-workspace .hint-editor": { "ctrl-x": "hint:second" } }, NaN);
    keymaps.add("third", { ".hint-editor": { "ctrl-x": "hint:third" } }, NaN);

    assert.deepEqual(mappings(), [
      { keystrokes: "ctrl-y", command: "hint:first" },
      { keystrokes: "ctrl-x", command: "hint:second" },
    ]);
  });

  it("preserves scoped candidate order when a tied unset also matches an ancestor", (t) => {
    workspace.classList.add("hint-shared");
    editor.classList.add("hint-shared");
    keymaps.add("ancestor", { ".hint-workspace": { "ctrl-x": "hint:ancestor" } });
    keymaps.add("shared", { ".hint-shared": { "ctrl-x": "unset!" } });
    for (const binding of keymaps.getKeyBindings()) t.mock.method(binding, "compare", () => 0);

    assert.deepEqual(mappings(), []);
  });

  it("lets unset skip local bindings and reveal the ancestor's binding", (t) => {
    keymaps.add("default", {
      ".hint-workspace": { "ctrl-x": "hint:ancestor" },
      ".hint-editor": { "ctrl-x": "hint:local" },
    });
    keymaps.add("user", { ".hint-editor": { "ctrl-x": "unset!" } });

    assert.deepEqual(mappings(), [{ keystrokes: "ctrl-x", command: "hint:ancestor" }]);
    const dispatch = t.mock.method(keymaps, "dispatchCommandEvent", () => true);
    keymaps.dispatchKeystroke("ctrl-x", editor, { preventDefault() {} });
    assert.equal(dispatch.mock.calls.at(-1).arguments[0], "hint:ancestor");
  });

  it("suppresses native and abort directives instead of showing an overridden command", () => {
    keymaps.add("default", {
      ".hint-workspace": { "ctrl-x": "hint:cut", "ctrl-v": "hint:paste" },
    });
    keymaps.add("user", { ".hint-editor": { "ctrl-x": "native!", "ctrl-v": "abort!" } });

    assert.deepEqual(mappings(), []);
    assert.equal(keyBindingLabelForCommand(keymaps, "hint:cut", editor), undefined);
    assert.equal(keyBindingLabelForCommand(keymaps, "hint:paste", editor), undefined);
  });

  it("resolves complete chords and suppresses a chord whose prefix is native", () => {
    keymaps.add("default", { ".hint-editor": { "ctrl-k ctrl-x": "hint:original" } });
    keymaps.add("user", { ".hint-editor": { "ctrl-k ctrl-x": "hint:chord" } });
    assert.deepEqual(mappings(), [{ keystrokes: "ctrl-k ctrl-x", command: "hint:chord" }]);

    const native = keymaps.add("native-prefix", { ".hint-editor": { "ctrl-k": "native!" } });
    assert.deepEqual(mappings(), []);
    native.dispose();
    keymaps.add("abort-prefix", { ".hint-editor": { "ctrl-k": "abort!" } });
    assert.deepEqual(mappings(), [{ keystrokes: "ctrl-k ctrl-x", command: "hint:chord" }]);
  });

  it("matches each selector once per element without disturbing the pending sequence", (t) => {
    keymaps.add("default", {
      ".hint-editor": {
        "ctrl-k ctrl-x": "hint:chord",
        "ctrl-k ctrl-y": "hint:alternate",
      },
    });
    const find = t.mock.method(keymaps, "findKeyBindings");
    const matchesEditor = t.mock.method(editor, "webkitMatchesSelector");
    const matchesWorkspace = t.mock.method(workspace, "webkitMatchesSelector");
    const dispatch = t.mock.method(keymaps, "dispatchCommandEvent", () => {});
    const queued = ["ctrl-k"];
    const pending = [];
    keymaps.queuedKeystrokes = queued;
    keymaps.pendingPartialMatches = pending;

    assert.deepEqual(mappings(), [
      { keystrokes: "ctrl-k ctrl-y", command: "hint:alternate" },
      { keystrokes: "ctrl-k ctrl-x", command: "hint:chord" },
    ]);
    assert.deepEqual(
      find.mock.calls.map((call) => call.arguments),
      [[]],
    );
    assert.deepEqual(
      matchesEditor.mock.calls.map((call) => call.arguments),
      [[".hint-editor"]],
    );
    assert.deepEqual(
      matchesWorkspace.mock.calls.map((call) => call.arguments),
      [[".hint-editor"]],
    );
    assert.ok(!(dispatch.mock.callCount() > 0));
    assert.equal(keymaps.queuedKeystrokes, queued);
    assert.equal(keymaps.pendingPartialMatches, pending);
  });

  it("requires a target for scoped resolution while preserving unscoped tooltip lookup", () => {
    keymaps.add("default", { ".hint-editor": { "ctrl-x": "hint:editor" } });

    assert.deepEqual(keyBindingsForTarget(keymaps, null), []);
    assert.deepEqual(keyBindingsForTarget(keymaps, undefined), []);
    assert.deepEqual(keyBindingsForTarget(keymaps, document), []);
    assert.deepEqual(keyBindingsForTarget(keymaps, window), []);
    assert.deepEqual(keyBindingsForTarget(null, editor), []);
    assert.equal(keyBindingLabelForCommand(keymaps, "hint:editor", null), undefined);
    assert.equal(keyBindingLabelForCommand(keymaps, "hint:editor"), _.humanizeKeystroke("ctrl-x"));
  });
});
