"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  dispatchSamples,
  presentationSamples,
  firstTypingWindow,
  firstRenderingWork,
  marks,
  prefix,
  traceTyping,
} = require("../benchmark/helpers/typing-presentation");

test("typing samples separate queued input from layouts that verify several prefixes", () => {
  const result = dispatchSamples(
    [3000, 3010, 3020, 3030],
    [3001.25, 3034.75, 3036.5, 3040],
    [
      [1, 3006.125],
      [3, 3039.25],
      [4, 3044.5],
    ],
  );
  assert.deepEqual(result, {
    dispatchStartMs: [0, 10, 20, 30],
    dispatchToInputMs: [1.25, 24.75, 16.5, 10],
    dispatchToLayoutMs: [6.13, 29.25, 19.25, 14.5],
    layoutPrefixes: [1, 3, 4],
  });
});

test("typing samples reject unmatched, incomplete and inconsistent observations", () => {
  assert.throws(() => dispatchSamples([1], [], []), /Unmatched/);
  assert.throws(() => dispatchSamples([2], [1], [[1, 4]]), /clock order/);
  assert.throws(() => dispatchSamples([2], [3], [[1, 2]]), /preceded input/);
  assert.throws(() => dispatchSamples([1, 2], [3, 4], [[1, 8]]), /Missing final/);
  assert.throws(
    () =>
      dispatchSamples(
        [1, 2],
        [3, 4],
        [
          [1, 8],
          [1, 9],
        ],
      ),
    /visible prefixes/,
  );
  assert.throws(
    () =>
      dispatchSamples(
        [1, 2],
        [3, 4],
        [
          [1, 8],
          [2, 7],
        ],
      ),
    /visible prefixes/,
  );
  assert.throws(() => dispatchSamples([3, 2], [4, 5], [[2, 8]]), /Unordered/);
  assert.throws(() => dispatchSamples([1], [2], [[1, Infinity]]), /clock order/);
});

const begin = (ts, id) => ({ name: "AnimationFrame", ph: "b", ts, args: { id } });
const end = (ts) => ({ name: "AnimationFrame", ph: "e", ts });
const mark = (ts, n) => ({ name: prefix + n, ts });
const feedback = (ts, id, sequence) => ({
  name: "AnimationFrame::Presentation",
  ts,
  args: { id, begin_frame_id: { sequence_number: sequence } },
});

test("the first 60 ms count missed slots and only prefixes already shown", () => {
  const inputs = [100, 108, 124, 152, 160];
  const latency = [16, 8, 10, 8, 4];
  const frames = [76, 106, 116, 126, 136, 146, 156, 186];
  assert.deepEqual(firstTypingWindow(frames, inputs, latency, 10), {
    inputs: 4,
    laidOutInputs: 3,
    missed: 0,
  });
  assert.equal(firstTypingWindow([95, 125, 145, 185], inputs, latency, 10).missed, 4);
});

test("early style and layout costs are clipped to input time on the renderer thread", () => {
  const events = [
    { name: "Layout", ts: 68000, dur: 7000 },
    { name: marks.start, ts: 10000 },
    { name: "UpdateLayoutTree", ts: 9000, dur: 2500, args: { elementCount: 6 } },
    { name: "UpdateLayoutTree", ts: 15000, dur: 1800, tid: 2 },
    { name: "Layout", ts: 15000, dur: 2000, pid: 3 },
    { name: "Layout", ts: 70000, dur: 3000 },
    { name: "Paint", ts: 11000, dur: 250 },
  ].map((event) => ({ pid: 1, tid: 1, ...event }));
  assert.deepEqual(firstRenderingWork(events), {
    stylePasses: 1,
    styledElements: 6,
    styleMs: 1.5,
    layouts: 1,
    layoutMs: 2,
  });
  assert.throws(() => firstRenderingWork([]), /Missing first typing input/);
});

test("typing matches the rendered frame even when older feedback arrives after the layout", () => {
  const events = [
    feedback(22000, "first", 20),
    begin(1000, "first"),
    mark(2000, 2),
    end(4000),
    feedback(5000, "previous", 17),
    begin(8000, "second"),
    mark(9000, 3),
    end(10000),
    feedback(29000, "second", 22),
    { ...feedback(31000, "first", 23), tid: 2 },
  ];
  assert.deepEqual(presentationSamples(events, [12, 4, 6]), {
    presentedUpdates: 2,
    layoutToPresentationMs: [20, 20, 20],
    inputToPresentationMs: [32, 24, 26],
  });
});

test("missing and unsubmitted frames keep their input slots without borrowing a later paint", () => {
  const events = [
    begin(10, "a"),
    mark(20, 1),
    end(30),
    begin(40, "b"),
    mark(50, 2),
    end(60),
    feedback(70, "b", 0),
    mark(80, 3),
    begin(90, "c"),
    mark(100, 4),
    end(110),
    feedback(4100, "c", 30),
  ];
  assert.deepEqual(presentationSamples(events, [3, 5, 6, 9]).inputToPresentationMs, [
    null,
    null,
    null,
    13,
  ]);
  assert.throws(() => presentationSamples(events, [3, 5, 6]), /order/);
  assert.throws(() => presentationSamples(events.slice(0, -1), [3, 5, 6, 9]), /missing Chromium/);
  assert.throws(() => presentationSamples([], [3]), /Missing verified/);
});

test("a failed typing run still ends the trace", async () => {
  const calls = [];
  const handlers = new Map();
  const client = {
    on: (name, callback) => handlers.set(name, callback),
    async send(method) {
      calls.push(method);
      if (method === "Tracing.end") handlers.get("Tracing.tracingComplete")();
    },
  };
  await assert.rejects(
    traceTyping(client, async () => {
      throw new Error("lost focus");
    }),
    /lost focus/,
  );
  assert.deepEqual(calls, ["Tracing.start", "Tracing.end"]);
});
