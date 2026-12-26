const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Broker = require("../../../src/app/main/embedded-pane-keymap-broker");

describe("embedded pane native keymap broker", () => {
  let broker, dispatch, replay;
  const input = (key, options = {}) => ({ type: "keyDown", key, ...options });
  const set = (bindings, overrides = {}) => {
    assert.equal(
      broker.setSnapshot({
        hostId: "host",
        revision: 1,
        enabled: true,
        partialMatchTimeout: 1000,
        bindings: bindings.map((binding, rank) => ({ depth: 0, rank, ...binding })),
        ...overrides,
      }),
      true,
    );
  };
  beforeEach((t) => {
    dispatch = t.mock.fn();
    replay = t.mock.fn();
    broker = new Broker({ dispatch, replay });
  });
  afterEach(() => broker.dispose());

  it("only cancels allowed pane commands and their real pending suffixes", () => {
    set([{ keystrokes: "alt-z up", command: "pane:split-up-and-move-active-item" }]);
    assert.equal(broker.handleInput(input("x")), false);
    assert.equal(broker.handleInput(input("z", { alt: true })), true);
    assert.equal(dispatch.mock.callCount(), 0);
    assert.equal(broker.handleInput(input("ArrowUp")), true);
    assert.equal(dispatch.mock.callCount(), 1);
    assert.equal(
      dispatch.mock.calls.at(-1).arguments[0].command,
      "pane:split-up-and-move-active-item",
    );
  });

  it("respects a nearer unrelated exact binding and leaves its native key alone", () => {
    set([
      { keystrokes: "left", command: "pdf-view:previous-page", depth: 0 },
      { keystrokes: "left", command: "window:focus-pane-left", depth: 1 },
      { keystrokes: "alt-up", command: "window:focus-pane-up", depth: 1 },
    ]);
    assert.equal(broker.handleInput(input("ArrowLeft")), false);
    assert.equal(dispatch.mock.callCount(), 0);
    assert.equal(replay.mock.callCount(), 0);
  });

  it("does not capture an unrelated command's chord prefix", () => {
    set([
      { keystrokes: "alt-j x", command: "jupyter-repl:run" },
      { keystrokes: "alt-up", command: "window:focus-pane-up" },
    ]);
    assert.equal(broker.handleInput(input("j", { alt: true })), false);
    assert.equal(broker.handleInput(input("x")), false);
    assert.equal(dispatch.mock.callCount(), 0);
  });

  for (const directive of ["native!", "abort!"]) {
    it(`lets an unrelated ${directive} binding block pane capture without swallowing native input`, () => {
      set([
        { keystrokes: "alt-z", command: directive, depth: 0 },
        { keystrokes: "alt-z up", command: "window:focus-pane-up", depth: 1 },
      ]);
      assert.equal(broker.handleInput(input("z", { alt: true })), false);
      assert.equal(broker.handleInput(input("ArrowUp")), false);
      assert.equal(dispatch.mock.callCount(), 0);
      assert.equal(replay.mock.callCount(), 0);
    });
  }

  it("replays a suppressed wrong prefix and leaves its unbound suffix native", () => {
    set([{ keystrokes: "g up", command: "window:focus-pane-up" }]);
    assert.equal(broker.handleInput(input("g")), true);
    assert.equal(broker.handleInput(input("x")), false);
    assert.equal(replay.mock.callCount(), 1);
    assert.equal(replay.mock.calls.at(-1).arguments[0].key, "g");
    assert.equal(dispatch.mock.callCount(), 0);
  });

  it("keeps keyup rules and native translation on the shared matcher", () => {
    set([{ keystrokes: "alt-z ^alt", command: "window:focus-pane-up" }]);
    assert.equal(broker.handleInput(input("z", { alt: true })), true);
    assert.equal(broker.handleInput(input("Alt", { type: "keyUp" })), true);
    assert.equal(dispatch.mock.callCount(), 1);
    assert.equal(dispatch.mock.calls.at(-1).arguments[0].command, "window:focus-pane-up");
  });

  it("lets ignored modifier releases reach the child during a keydown chord", () => {
    set([{ keystrokes: "alt-z up", command: "window:focus-pane-up" }]);
    assert.equal(broker.handleInput(input("z", { alt: true })), true);
    assert.equal(broker.handleInput(input("Alt", { type: "keyUp" })), false);
    assert.equal(broker.handleInput(input("ArrowUp")), true);
    assert.equal(dispatch.mock.callCount(), 1);
    assert.equal(replay.mock.callCount(), 0);
  });

  it("clears pending ownership when the registered host changes", () => {
    set([{ keystrokes: "alt-z up", command: "window:focus-pane-up" }]);
    assert.equal(broker.handleInput(input("z", { alt: true })), true);
    set([{ keystrokes: "alt-z up", command: "window:focus-pane-up" }], {
      hostId: "other",
      revision: 2,
    });
    assert.equal(broker.handleInput(input("ArrowUp")), false);
    assert.equal(dispatch.mock.callCount(), 0);
  });

  it("leaves composition and disabled custom-resolver snapshots native", () => {
    set([{ keystrokes: "alt-up", command: "window:focus-pane-up" }]);
    assert.equal(broker.handleInput(input("ArrowUp", { alt: true, isComposing: true })), false);
    set([{ keystrokes: "alt-up", command: "window:focus-pane-up" }], {
      enabled: false,
      revision: 2,
    });
    assert.equal(broker.handleInput(input("ArrowUp", { alt: true })), false);
    assert.equal(dispatch.mock.callCount(), 0);
  });

  it("rejects malformed snapshots without replacing a valid route", () => {
    set([{ keystrokes: "alt-up", command: "window:focus-pane-up" }]);
    assert.equal(broker.setSnapshot({ hostId: "bad", revision: 2, bindings: [] }), false);
    assert.equal(broker.handleInput(input("ArrowUp", { alt: true })), true);
    assert.equal(dispatch.mock.callCount(), 1);
    assert.equal(dispatch.mock.calls.at(-1).arguments[0].hostId, "host");
  });
});
