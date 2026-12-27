const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const PasteProviderRegistry = require("../../../src/editor/input/paste-provider-registry");

describe("PasteProviderRegistry", () => {
  let registry;

  beforeEach(() => {
    registry = new PasteProviderRegistry();
  });

  it("offers a paste to providers in priority order until one claims it", () => {
    const calls = [];
    registry.add({ handlePaste: () => calls.push("low") && true }, { priority: 1 });
    registry.add({ handlePaste: () => calls.push("high") && false }, { priority: 10 });
    registry.add({ handlePaste: () => calls.push("unused") && true });

    assert.equal(registry.handlePaste({ target: { type: "text-editor" } }), true);
    assert.deepEqual(calls, ["high", "low"]);
  });

  it("falls through when no provider claims the paste", () => {
    registry.add({ handlePaste: () => false });
    assert.equal(registry.handlePaste({ target: { type: "directory" } }), false);
  });

  it("awaits an asynchronous provider before offering the paste to the next one", async () => {
    const calls = [];
    registry.add({ handlePaste: async () => calls.push("first") && false });
    registry.add({ handlePaste: async () => calls.push("second") && true });
    registry.add({ handlePaste: () => calls.push("unused") && true });

    assert.equal(await registry.handlePaste({ target: { type: "terminal" } }), true);
    assert.deepEqual(calls, ["first", "second"]);
  });

  it("returns a disposable that unregisters the provider", (t) => {
    const provider = { handlePaste: t.mock.fn(() => true) };
    const registration = registry.add(provider);
    registration.dispose();

    assert.equal(registry.handlePaste({}), false);
    assert.equal(provider.handlePaste.mock.callCount(), 0);
  });

  it("continues to the next provider when the current provider unregisters itself", () => {
    const calls = [];
    const first = registry.add({
      handlePaste() {
        calls.push("first");
        first.dispose();
        return false;
      },
    });
    registry.add({ handlePaste: () => calls.push("second") && true });

    assert.equal(registry.handlePaste({}), true);
    assert.deepEqual(calls, ["first", "second"]);
  });

  it("continues after an asynchronous provider is unregistered while deciding", async (t) => {
    let resolveFirst;
    const first = registry.add({
      handlePaste: () => new Promise((resolve) => (resolveFirst = resolve)),
    });
    const second = t.mock.fn(() => true);
    registry.add({ handlePaste: second });

    const result = registry.handlePaste({});
    first.dispose();
    resolveFirst(false);

    assert.equal(await result, true);
    assert.equal(second.mock.callCount(), 1);
  });

  it("skips removed providers and defers new registrations to the next paste", () => {
    const calls = [];
    let added = false;
    registry.add({
      handlePaste() {
        calls.push("first");
        removed.dispose();
        if (!added) {
          added = true;
          registry.add({ handlePaste: () => calls.push("new") && true }, { priority: 10 });
        }
        return false;
      },
    });
    const removed = registry.add({ handlePaste: () => calls.push("removed") && true });
    registry.add({ handlePaste: () => calls.push("last") && false });

    assert.equal(registry.handlePaste({}), false);
    assert.deepEqual(calls, ["first", "last"]);
    assert.equal(registry.handlePaste({}), true);
    assert.deepEqual(calls, ["first", "last", "new"]);
  });

  it("stops offering an in-flight paste after the registry is cleared", async (t) => {
    let resolveFirst;
    registry.add({ handlePaste: () => new Promise((resolve) => (resolveFirst = resolve)) });
    const second = t.mock.fn(() => true);
    registry.add({ handlePaste: second });

    const result = registry.handlePaste({});
    registry.clear();
    resolveFirst(false);

    assert.equal(await result, false);
    assert.equal(second.mock.callCount(), 0);
  });
});
