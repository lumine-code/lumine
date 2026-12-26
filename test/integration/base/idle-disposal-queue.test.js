const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { IdleDisposalQueue } = require("../../../src/base/idle-disposal-queue");

describe("Idle disposal in the renderer", () => {
  it("calls the browser timer with its valid receiver", async () => {
    const queue = new IdleDisposalQueue({ quietMs: 0 });
    const disposed = [];
    await new Promise((resolve) => {
      queue.add(1, (value) => {
        disposed.push(value);
        resolve();
      });
    });
    assert.deepEqual(disposed, [1]);
    assert.equal(queue.pending.length, 0);
  });
});
