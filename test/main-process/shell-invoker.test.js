const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { setImmediate: nextTurn } = require("node:timers/promises");
const ShellInvoker = require("../../src/platform/process/shell-invoker");

describe("ShellInvoker", () => {
  it("delegates other shell actions directly", async () => {
    const invoker = new ShellInvoker({ trashItem: async (target) => target });
    assert.strictEqual(await invoker.invoke("trashItem", "/tmp/old.txt"), "/tmp/old.txt");
  });

  it("opens a second path while the first system request is pending", async (t) => {
    const reply = Promise.withResolvers();
    const openPath = t.mock.fn((target) =>
      target === "first.dwg" ? reply.promise : Promise.resolve(""),
    );
    const invoker = new ShellInvoker({ openPath }, { accessPath: async () => {} });
    let secondFinished = false;
    const first = invoker.invoke("openPath", "first.dwg");
    const second = invoker.invoke("openPath", "second.jpg").then(() => {
      secondFinished = true;
    });

    try {
      await nextTurn();
      assert.deepEqual(
        openPath.mock.calls.map((call) => call.arguments),
        [["first.dwg"], ["second.jpg"]],
      );
      assert.strictEqual(secondFinished, true);
    } finally {
      reply.resolve("");
      await Promise.all([first, second]);
    }
  });

  it("rejects missing paths before invoking the operating system", async (t) => {
    const openPath = t.mock.fn(async () => "");
    const invoker = new ShellInvoker({ openPath });

    await assert.rejects(invoker.invoke("openPath", `${__filename}.does-not-exist`), {
      code: "ENOENT",
    });
    assert.strictEqual(openPath.mock.callCount(), 0);
  });

  it("resolves successful path opens without a platform error string", async () => {
    const invoker = new ShellInvoker({ openPath: async () => "" });
    assert.strictEqual(await invoker.invoke("openPath", __filename), undefined);
  });

  it("rejects a platform refusal with its message", async () => {
    const invoker = new ShellInvoker({ openPath: async () => "No file association" });
    await assert.rejects(invoker.invoke("openPath", __filename), {
      message: "No file association",
      code: "EOPENFAILED",
    });
  });

  // Check that the deadline handle is cleared and no other timer is left behind.
  function trackDeadline(t) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const schedule = t.mock.method(globalThis, "setTimeout");
    const cancel = t.mock.method(globalThis, "clearTimeout");
    return () => {
      assert.equal(schedule.mock.callCount(), 1);
      assert.equal(cancel.mock.callCount(), 1);
      assert.equal(cancel.mock.calls[0].arguments[0], schedule.mock.calls[0].result);
    };
  }

  for (const action of ["openPath", "openExternal"]) {
    it(`bounds a pending ${action} and consumes a late failure`, async (t) => {
      const assertCleared = trackDeadline(t);
      const operation = Promise.withResolvers();
      const open = t.mock.fn(() => operation.promise);
      const invoker = new ShellInvoker(
        { [action]: open },
        { timeout: 100, accessPath: async () => {} },
      );
      const rejected = assert.rejects(invoker.invoke(action, "target"), {
        code: "ETIMEDOUT",
        message: /operation may still complete/,
      });
      await nextTurn();
      assert.equal(open.mock.callCount(), 1);
      t.mock.timers.tick(100);
      await rejected;
      operation.reject(new Error("late system failure"));
      await nextTurn();
      assertCleared();
    });
  }

  it("does not launch a path after its preflight has timed out", async (t) => {
    const assertCleared = trackDeadline(t);
    const preflight = Promise.withResolvers();
    const openPath = t.mock.fn(async () => "");
    const invoker = new ShellInvoker(
      { openPath },
      { timeout: 100, accessPath: () => preflight.promise },
    );
    const rejected = assert.rejects(invoker.invoke("openPath", "target"), { code: "ETIMEDOUT" });
    t.mock.timers.tick(100);
    await rejected;
    preflight.resolve();
    await nextTurn();
    assert.equal(openPath.mock.callCount(), 0);
    assertCleared();
  });
});
