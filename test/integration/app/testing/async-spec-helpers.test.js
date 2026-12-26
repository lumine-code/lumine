const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const {
  conditionPromise,
  emitterEventPromise,
  flushMicrotasks,
  timeoutPromise,
  waitForFrames,
} = require("../../../../spec/helpers/async-spec-helpers");
const { Emitter } = require("@lumine-code/event-kit");

// Capture the original timer before simulating a frozen renderer clock.
const realSetTimeout = window.setTimeout.bind(window);

describe("spec/helpers/async-spec-helpers", () => {
  beforeEach((t) => {
    t.mock.method(Date, "now", () => 0);
    t.mock.method(window, "setTimeout", () => 1);
    t.mock.method(window, "clearTimeout", () => {});
  });

  it("installs every waiter as a global", () => {
    assert.equal(window.conditionPromise, conditionPromise);
    assert.equal(window.emitterEventPromise, emitterEventPromise);
    assert.equal(window.flushMicrotasks, flushMicrotasks);
    assert.equal(window.timeoutPromise, timeoutPromise);
    assert.equal(window.waitForFrames, waitForFrames);
  });

  it("waits on a real timer the frozen clock cannot reach", async () => {
    // `window.setTimeout` is spied by now. If `timeoutPromise` scheduled
    // through the spy, nothing here would ever advance the clock and this
    // would hang until the spec timeout.
    assert.notEqual(window.setTimeout, realSetTimeout);
    await timeoutPromise(1);
  });

  describe("flushMicrotasks", () => {
    it("lets a promise chain run to completion", async () => {
      const order = [];
      Promise.resolve()
        .then(() => order.push("a"))
        .then(() => order.push("b"))
        .then(() => order.push("c"));

      assert.deepEqual(order, []);
      await flushMicrotasks();
      assert.deepEqual(order, ["a", "b", "c"]);
    });

    it("yields many more turns than a bare await", async () => {
      let ticks = 0;
      const tick = () => {
        if (++ticks < 50) Promise.resolve().then(tick);
      };
      Promise.resolve().then(tick);

      await Promise.resolve();
      assert.ok(ticks < 50);

      await flushMicrotasks(60);
      assert.equal(ticks, 50);
    });
  });

  describe("conditionPromise", () => {
    // The property git-chunk depends on: a condition that is true now and false
    // again a moment later must still be seen.
    it("checks before it sleeps", async () => {
      let checks = 0;
      await conditionPromise(() => ++checks === 1, "a condition true only at first");
      assert.equal(checks, 1);
    });

    it("resolves once a synchronous condition holds", async () => {
      let satisfied = false;
      realSetTimeout(() => (satisfied = true), 20);

      await conditionPromise(() => satisfied, "the flag to be set", 2000);
      assert.equal(satisfied, true);
    });

    it("resolves once an asynchronous condition holds", async () => {
      let satisfied = false;
      realSetTimeout(() => (satisfied = true), 20);

      await conditionPromise(async () => satisfied, "the flag to be set", 2000);
      assert.equal(satisfied, true);
    });

    // A frozen clock used to make polling spin until the test itself timed out.
    it("gives up on the real clock even though Date.now is frozen", async () => {
      const frozenAt = Date.now();

      await assert.rejects(
        conditionPromise(() => false, "something impossible", 150),
        /Timed out waiting on something impossible/,
      );

      // Still frozen: the helper must not have advanced the clock to escape.
      assert.equal(Date.now(), frozenAt);
    });

    it("propagates an error thrown by the condition", async () => {
      await assert.rejects(
        conditionPromise(() => {
          throw new Error("condition exploded");
        }),
        /condition exploded/,
      );
    });
  });

  describe("waitForFrames", () => {
    // Deliberately few frames: an unfocused renderer throttles them to about
    // one a second, and the local spec timeout is five.
    it("resolves once the condition holds", async () => {
      let framesSeen = 0;

      await waitForFrames(() => ++framesSeen >= 2, { frames: 60 });
      assert.equal(framesSeen, 2);
    });

    it("gives up after the frame budget", async () => {
      await assert.rejects(
        waitForFrames(() => false, { frames: 2, description: "something impossible" }),
        /Timed out waiting on something impossible after 2 frames/,
      );
    });

    it("propagates an error thrown by the condition", async () => {
      await assert.rejects(
        waitForFrames(() => {
          throw new Error("condition exploded");
        }),
        /condition exploded/,
      );
    });
  });

  describe("emitterEventPromise", () => {
    it("resolves when the event is emitted", async () => {
      const emitter = new Emitter();
      realSetTimeout(() => emitter.emit("did-thing"), 10);

      await emitterEventPromise(emitter, "did-thing");
    });

    // The same defect as conditionPromise's, arriving by a different route:
    // this used to arm its timeout through the faked `setTimeout`, so a missed
    // event hung instead of reporting which event never arrived.
    it("gives up on the real clock when the event never arrives", async () => {
      const emitter = new Emitter();

      await assert.rejects(
        emitterEventPromise(emitter, "never", 100),
        /Timed out waiting for 'never' event/,
      );
    });
  });
});
