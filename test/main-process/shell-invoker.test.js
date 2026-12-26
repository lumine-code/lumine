const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const sinon = require("sinon");
const ShellInvoker = require("../../src/shell-invoker");

describe("ShellInvoker", () => {
  it("delegates other shell actions directly", async () => {
    const invoker = new ShellInvoker({ trashItem: async (target) => target });
    assert.strictEqual(await invoker.invoke("trashItem", "/tmp/old.txt"), "/tmp/old.txt");
  });

  it("opens a second path while the first system request is pending", async () => {
    const reply = Promise.withResolvers();
    const openPath = sinon.stub().resolves("");
    openPath.withArgs("first.dwg").returns(reply.promise);
    const invoker = new ShellInvoker({ openPath }, { accessPath: async () => {} });
    let secondFinished = false;
    const first = invoker.invoke("openPath", "first.dwg");
    const second = invoker.invoke("openPath", "second.jpg").then(() => {
      secondFinished = true;
    });

    try {
      await new Promise(setImmediate);
      assert.deepEqual(openPath.args, [["first.dwg"], ["second.jpg"]]);
      assert.strictEqual(secondFinished, true);
    } finally {
      reply.resolve("");
      await Promise.all([first, second]);
    }
  });

  it("rejects missing paths before invoking the operating system", async () => {
    const openPath = sinon.stub().resolves("");
    const invoker = new ShellInvoker({ openPath });

    await assert.rejects(invoker.invoke("openPath", `${__filename}.does-not-exist`), {
      code: "ENOENT",
    });
    assert.strictEqual(openPath.callCount, 0);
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

  for (const action of ["openPath", "openExternal"]) {
    it(`bounds a pending ${action} and consumes a late failure`, async () => {
      const clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let rejectOperation;
      const invoker = new ShellInvoker(
        {
          [action]: () =>
            new Promise((_, reject) => {
              rejectOperation = reject;
            }),
        },
        { timeout: 100, accessPath: async () => {} },
      );
      try {
        const rejected = assert.rejects(invoker.invoke(action, "target"), {
          code: "ETIMEDOUT",
          message: /operation may still complete/,
        });
        await clock.tickAsync(100);
        await rejected;
        rejectOperation(new Error("late system failure"));
        await clock.tickAsync(0);
        assert.strictEqual(clock.countTimers(), 0);
      } finally {
        clock.restore();
      }
    });
  }

  it("does not launch a path after its preflight has timed out", async () => {
    const clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let releasePreflight;
    const openPath = sinon.stub().resolves("");
    const invoker = new ShellInvoker(
      { openPath },
      {
        timeout: 100,
        accessPath: () => new Promise((resolve) => (releasePreflight = resolve)),
      },
    );
    try {
      const rejected = assert.rejects(invoker.invoke("openPath", "target"), { code: "ETIMEDOUT" });
      await clock.tickAsync(100);
      await rejected;
      releasePreflight();
      await clock.tickAsync(0);
      assert.strictEqual(openPath.callCount, 0);
      assert.strictEqual(clock.countTimers(), 0);
    } finally {
      clock.restore();
    }
  });
});
