const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter } = require("@lumine-code/event-kit");
const Mode = require("../../../src/syntax/tree-sitter/worker-language-mode");
const Service = require("../../../src/syntax/worker/service");
const Config = require("../../../src/config/config");
const GrammarRegistry = require("../../../src/syntax/grammar-registry");
const HighlightCache = require("../../../src/syntax/tree-sitter/highlighting/highlight-cache");
const RangeList = require("../../../src/syntax/tree-sitter/range-list");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { Point, Range } = TextBuffer;

function fixture({ maxBytes = 1600, events = () => 4, provisional = false } = {}) {
  const buffer = new TextBuffer({ text: "abcdef\n".repeat(1000) });
  const mode = Object.create(Mode.prototype);
  const delivered = [];
  const owners = [];
  const service = {
    interactions: 0,
    noteInteraction() {
      this.interactions++;
    },
    async request(session, operation, data, { onChunk }) {
      assert.equal(operation, "view");
      let range = data.ranges[0];
      while (range) {
        if (delivered.length >= 32)
          throw new Error("Paint did not stop after optional cache eviction");
        delivered.push(range);
        const [first, last] = range;
        const next = await onChunk({
          kind: "end",
          start: buffer.clipPosition([first, 0]),
          end: buffer.clipPosition([last + 1, 0]),
          scopes: [1],
          names: [[1, "source.js"]],
          events: Array.from({ length: events(range) }, (_, index) => ({
            position: new Point(first, index),
            open: [1],
            close: [],
          })),
          folds: [],
          quality: provisional ? "provisional" : "exact",
        });
        range = next?.range;
      }
      return { queries: [], grammars: ["source.js"], syntaxReady: !provisional };
    },
  };
  Object.assign(mode, {
    buffer,
    service,
    cache: new HighlightCache({ maxBytes, maxSnapshots: 256, maxEvents: 128000 }),
    session: { generation: 0, epoch: 0 },
    publicationPending: provisional,
    presentationVersion: 0,
    warmupPaused: false,
    requests: new Set(),
    requestsByOwner: new WeakMap(),
    defaultOwner: {},
    grammar: { scopeName: "source.js", idForScope: () => 1 },
    folds: new Map(),
    dirtyRanges: new RangeList(),
    invalidateAll: false,
    emitter: new Emitter(),
    schedule() {},
    // These fixtures deliberately exercise eviction at a tiny fixed budget.
    // Focus-dependent production allowances are tested separately below.
    updateCacheAllowance() {},
  });
  // These fixtures isolate admission/eviction from the delayed retry policy,
  // whose visible-owner lifecycle is exercised by syntax-paint-retries tests.
  mode.paintRetries = new (require("../../../src/syntax/painting/paint-retries"))({
    ready() {},
    wanted: () => false,
  });
  const request = (ranges, options = {}, owner = {}) => {
    owners.push(owner);
    mode.requestHighlighting(owner, ranges, false, { priority: 0, prefetch: false, ...options });
    return owner;
  };
  const stamp = () => ({
    revision: buffer.getTextRevision(),
    generation: mode.session.generation,
    presentation: mode.presentationVersion,
  });
  return {
    buffer,
    mode,
    service,
    delivered,
    request,
    stamp,
    dispose() {
      mode.paintRetries.clear();
      mode.emitter.dispose();
      buffer.destroy();
    },
  };
}

function replacementAtRow(row) {
  const range = new Range([row, 1], [row, 2]);
  return { oldRange: range, newRange: range, newText: "y" };
}

test("typing metadata follows primary views independently of prefetch and minimap requests", async (t) => {
  const state = fixture({ maxBytes: 100000 });
  t.after(() => state.dispose());
  const { mode, service, request } = state;
  const view = t.mock.method(service, "request");
  const main = request([[300, 467]]);
  const twin = request([
    [650, 654],
    [800, 816],
  ]);
  assert.deepEqual(mode.session.typingRows, [800, 816]);
  request([], {}, twin);
  assert.deepEqual(mode.session.typingRows, [320, 447]);
  const minimap = request([[0, 130]], { priority: 2 });
  await mode.refresh();
  assert.deepEqual(view.mock.calls[0].arguments[2].typingRows, [320, 447]);
  request([[870, 955]], { priority: 2 }, minimap);
  await mode.refresh();
  assert.deepEqual(view.mock.calls.at(-1).arguments[2].typingRows, [320, 447]);
  request([], {}, main);
  assert.equal(mode.session.typingRows, undefined);
});

test("a syntax edit batch merges its dirty rows with earlier intervals once", () => {
  const control = fixture();
  const batched = fixture();
  try {
    const regions = [new Range([2, 0], [13, 0]), new Range([40, 0], [62, 0])];
    control.mode.dirtyRanges.addAll(regions);
    batched.mode.dirtyRanges.addAll(regions);
    const changes = Array.from({ length: 128 }, (_, index) => replacementAtRow(4 * index + 10));
    const merge = batched.mode.dirtyRanges.addAll.bind(batched.mode.dirtyRanges);
    let merges = 0;
    batched.mode.dirtyRanges.addAll = (ranges) => {
      merges++;
      return merge(ranges);
    };

    for (const change of changes) control.mode.bufferDidChange(change);
    batched.mode.bufferDidChangeBatch(changes[0], changes.length, changes);

    assert.equal(merges, 1);
    assert.deepEqual(batched.mode.dirtyRanges.ranges, control.mode.dirtyRanges.ranges);
    assert.deepEqual(batched.mode.cache.edits, control.mode.cache.edits);
    assert.equal(batched.mode.presentationVersion, control.mode.presentationVersion);
  } finally {
    control.dispose();
    batched.dispose();
  }
});

test("a reentrant paint abort sees the completed edit prefix, even if a later edit fails", () => {
  const { mode, dispose } = fixture();
  try {
    mode.dirtyRanges.add(new Range([0, 0], [3, 0]));
    const [first, second, third] = [10, 30, 50].map(replacementAtRow);
    const refresh = new AbortController();
    let captured;
    refresh.signal.addEventListener("abort", () => {
      captured = mode.dirtyRanges.ranges.map((range) => range.serialize());
      mode.bufferDidChange(replacementAtRow(70));
    });
    const edit = mode.cache.edit.bind(mode.cache);
    const failure = new Error("Cannot advance paint");
    mode.cache.edit = (change, options) => {
      if (change === third) throw failure;
      edit(change, options);
      if (change === first) mode.refreshController = refresh;
    };

    assert.throws(
      () => mode.bufferDidChangeBatch(first, 3, [first, second, third]),
      (error) => error === failure,
    );
    assert.deepEqual(captured, [
      [
        [0, 0],
        [3, 0],
      ],
      [
        [9, 0],
        [12, 0],
      ],
    ]);
    assert.deepEqual(
      mode.dirtyRanges.ranges.map((range) => range.serialize()),
      [
        [
          [0, 0],
          [3, 0],
        ],
        [
          [9, 0],
          [12, 0],
        ],
        [
          [29, 0],
          [32, 0],
        ],
        [
          [69, 0],
          [72, 0],
        ],
      ],
    );
    assert.equal(mode.presentationVersion, 4);
    assert.equal(mode.cache.edits.length, 3);
  } finally {
    dispose();
  }
});

test("focus loss reclaims cold paint fragments within the inactive document allowance", () => {
  const state = fixture();
  try {
    Mode.prototype.updateCacheAllowance.call(state.mode, true);
    for (let row = 0; row < 16; row++) {
      state.mode.cache.replace(
        [
          {
            start: new Point(row, 0),
            end: new Point(row + 1, 0),
            scopes: [],
            events: Array.from({ length: 8000 }, () => ({
              position: new Point(row, 0),
              open: [1],
              close: [1],
            })),
          },
        ],
        state.stamp(),
      );
    }
    assert.ok(state.mode.cache.estimatedBytes > 8 * 1024 * 1024);
    state.mode.folds.set(0, 0).set(15, 0);
    Mode.prototype.updateCacheAllowance.call(state.mode, false);
    assert.ok(state.mode.cache.estimatedBytes <= 8 * 1024 * 1024);
    assert.deepEqual([...state.mode.folds.keys()], [15]);
    assert.equal(state.mode.cache.covers(new Point(15, 0), new Point(16, 0)), true);
    Mode.prototype.updateCacheAllowance.call(state.mode, true);
    assert.equal(state.mode.cache.maxBytes, 32 * 1024 * 1024);
    assert.equal(state.mode.warmupPaused, false);
  } finally {
    state.dispose();
  }
});

test("byte-budget eviction stops the two-prefetch-tile ping-pong below old event limits", async () => {
  const state = fixture();
  try {
    state.request([[128, 128]], { prefetch: true });
    await state.mode.refresh();
    assert.deepEqual(state.delivered, [
      [128, 128],
      [128, 255],
      [256, 383],
      [0, 127],
    ]);
    assert.equal(state.mode.warmupPaused, true);
    assert.ok(state.mode.cache.eventCount < state.mode.cache.maxEvents * 0.75);
    assert.equal(
      state.mode.cache.covers(new Point(128, 0), new Point(129, 0), state.stamp()),
      true,
    );
    await state.mode.refresh();
    assert.equal(state.delivered.length, 4);
  } finally {
    state.dispose();
  }
});

test("keeps the scroll lead and both visible editors ahead of idle-only cache fills", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const state = fixture({ maxBytes: 100000 });
  t.after(() => state.dispose());
  const { mode, service, delivered, request } = state;
  const wake = t.mock.method(mode, "schedule");
  service.noteInteraction = Service.prototype.noteInteraction;
  const advance = (ms) => {
    now += ms;
    t.mock.timers.tick(ms);
  };
  const main = request([[384, 410]], { background: true, prefetch: true });
  request([[800, 810]]);
  await mode.refresh();
  assert.deepEqual(delivered.slice(0, 2), [
    [800, 810],
    [384, 410],
  ]);
  assert.ok(
    delivered.some(([first]) => first === 512),
    "prefetch ahead of the visible rows",
  );
  assert.ok(
    delivered.every(([first]) => first >= 256),
    "no distant fills yet",
  );
  assert.equal(mode.getHighlightingStatus().state, "ready");
  const timer = mode.warmupTimer;
  assert.ok(timer != null);

  advance(160);
  request([[128, 150]], { background: true }, main);
  const before = delivered.length;
  await mode.refresh();
  assert.deepEqual(delivered.slice(before), [[128, 150]]);
  assert.ok(mode.warmupTimer === timer, "the newer viewport shares the pending wake-up");
  advance(80);
  assert.equal(wake.mock.callCount(), 0);
  advance(160);
  assert.equal(wake.mock.callCount(), 1);
  await mode.refresh();
  assert.ok(
    delivered.some(([first]) => first === 0),
    "idle fill follows the latest viewport",
  );
  assert.equal(mode.warmupTimer, null);
});

test("an idle wake-up waits for the active paint and ignores lost owners and teardown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  for (const action of ["resume", "hide", "destroy", "fail"]) {
    const state = fixture({ maxBytes: 100000 });
    const { mode, service, request } = state;
    const wake = t.mock.method(mode, "schedule");
    const pending = Promise.withResolvers();
    service.release = () => {};
    try {
      service.lastInteraction = now;
      const owner = request([[256, 257]], { background: true });
      await mode.refresh();
      assert.deepEqual(state.delivered, [[256, 257]]);
      mode.refreshPromise = pending.promise;
      now += 300;
      t.mock.timers.tick(300);
      assert.equal(wake.mock.callCount(), 0);
      if (action === "hide") request([], {}, owner);
      if (action === "destroy") mode.destroy();
      mode.refreshPromise = null;
      if (action === "fail") {
        pending.reject(new Error("worker unavailable"));
        await assert.rejects(pending.promise, /worker unavailable/);
      } else {
        pending.resolve();
        await pending.promise;
      }
      assert.equal(mode.warmupTimer, null);
      assert.equal(wake.mock.callCount(), action === "resume" ? 1 : 0, action);
    } finally {
      pending.resolve();
      state.dispose();
    }
  }
});

test("background warming stops after eviction even when retained bytes remain below 75 percent", async () => {
  const state = fixture({ events: ([first, last]) => (first === last ? 1 : 4) });
  try {
    state.request([[128, 128]], { background: true });
    await state.mode.refresh();
    assert.deepEqual(state.delivered, [
      [128, 128],
      [0, 127],
      [129, 256],
    ]);
    assert.ok(state.mode.cache.estimatedBytes < state.mode.cache.maxBytes * 0.75);
    assert.equal(state.mode.warmupPaused, true);
    assert.equal(state.mode.backgroundRange(state.stamp()), undefined);
  } finally {
    state.dispose();
  }
});

test("required primary fragments finish beyond the soft byte allowance and auxiliary requests do not stay protected", async () => {
  const state = fixture({ maxBytes: 1000 });
  try {
    state.request([
      [128, 128],
      [256, 256],
      [384, 384],
    ]);
    state.request([[600, 900]], { priority: 2 });
    await state.mode.refresh();
    assert.deepEqual(state.delivered, [
      [128, 128],
      [256, 256],
      [384, 384],
    ]);
    assert.equal(state.mode.cache.getStats().overBudget, true);
    assert.equal(state.mode.warmupPaused, true);
    for (const row of [128, 256, 384])
      assert.equal(
        state.mode.cache.covers(new Point(row, 0), new Point(row + 1, 0), state.stamp()),
        true,
      );
    assert.deepEqual(state.mode.wantedRanges(), [
      { range: [128, 128], optional: false },
      { range: [256, 256], optional: false },
      { range: [384, 384], optional: false },
    ]);
  } finally {
    state.dispose();
  }
});

test("current viewport colors are ready while full document syntax is still pending", async () => {
  const state = fixture();
  try {
    state.request([[128, 128]]);
    state.mode.tokenized = true;
    const request = state.service.request;
    state.service.request = async (...args) => ({
      ...(await request(...args)),
      syntaxReady: false,
    });
    state.mode.publicationPending = true;
    await state.mode.refresh();
    assert.equal(state.mode.publicationPending, true);
    assert.equal(state.mode.getHighlightingStatus().state, "ready");
    state.service.settle = async () => ({ queries: ["indentsQuery"], grammars: ["source.js"] });
    state.mode.receive({
      event: "highlight",
      revision: state.buffer.getTextRevision(),
      reconciled: true,
    });
    await state.mode.refresh();
    assert.equal(state.mode.getHighlightingStatus().state, "ready");
    assert.equal(state.mode.publicationPending, false);
    assert.deepEqual([...state.mode.availableQueries], ["indentsQuery"]);
  } finally {
    state.dispose();
  }
});

test("jumping to a disjoint viewport cancels active paint for the previous location", async () => {
  const state = fixture();
  try {
    const controller = new AbortController();
    state.mode.refreshController = controller;
    state.mode.activePaint = { range: [10, 20], optional: false };
    const owner = state.request([[12, 13]]);
    await Promise.resolve();
    assert.equal(controller.signal.aborted, false);
    state.request([[500, 501]], {}, owner);
    await Promise.resolve();
    assert.equal(controller.signal.aborted, true);
  } finally {
    state.dispose();
  }
});

test("a minimap range cannot protect unrelated cached fragments against primary paint", async () => {
  const state = fixture();
  try {
    state.request([
      [300, 300],
      [400, 400],
    ]);
    state.request([[0, 1000]], { priority: 2 });
    state.mode.cache.replace(
      [
        {
          start: new Point(512, 0),
          end: new Point(640, 0),
          scopes: [1],
          events: Array.from({ length: 4 }, (_, i) => ({
            position: new Point(512, i),
            open: [1],
            close: [],
          })),
        },
      ],
      state.stamp(),
    );
    await state.mode.refresh();
    assert.deepEqual(state.delivered, [
      [300, 300],
      [400, 400],
    ]);
    assert.equal(state.mode.cache.covers(new Point(512, 0), new Point(640, 0)), false);
    assert.equal(state.mode.getHighlightingStatus().state, "ready");
  } finally {
    state.dispose();
  }
});

test("repeated or auxiliary requests do not rearm warming, while genuine primary/source changes do", () => {
  const state = fixture();
  try {
    const ranges = [[128, 140]];
    const owner = state.request(ranges);
    const auxiliary = state.request([[300, 400]], { priority: 2 });
    const interactions = state.service.interactions;
    state.mode.warmupPaused = true;
    state.mode.requestHighlighting(owner, [[128, 140]], false, { priority: 0 });
    state.mode.requestHighlighting(auxiliary, [[500, 800]], false, { priority: 2 });
    assert.equal(state.mode.warmupPaused, true);
    assert.equal(state.service.interactions, interactions);
    ranges[0][0] = 129;
    state.mode.requestHighlighting(owner, ranges, false, { priority: 0 });
    assert.equal(state.mode.warmupPaused, false);
    assert.equal(state.service.interactions, interactions + 1);
    state.mode.warmupPaused = true;
    state.mode.receive({ event: "pending" });
    assert.equal(state.mode.warmupPaused, false);
    state.mode.warmupPaused = true;
    state.mode.bufferDidChange({
      oldRange: new Range([0, 0], [0, 1]),
      newRange: new Range([0, 0], [0, 1]),
      newText: "x",
    });
    assert.equal(state.mode.warmupPaused, false);
  } finally {
    state.dispose();
  }
});

function put(state, { quality = "exact", reason = null, stamp = state.stamp() } = {}) {
  state.mode.cache.replace(
    [{ start: new Point(0, 0), end: new Point(1, 0), scopes: [1], events: [], quality, reason }],
    stamp,
  );
}

test("highlighting status distinguishes stale revisions, grammar generations and presentation identities", () => {
  const state = fixture();
  try {
    state.request([[0, 0]]);
    for (const field of ["revision", "generation", "presentation"]) {
      put(state, { stamp: { ...state.stamp(), [field]: -1 } });
      assert.equal(state.mode.getHighlightingStatus().state, "retained");
    }
    put(state);
    assert.equal(state.mode.getHighlightingStatus().state, "ready");
    state.mode.publicationPending = true;
    assert.equal(state.mode.getHighlightingStatus().state, "ready");
    state.mode.presentationVersion++;
    state.mode.publicationPending = false;
    assert.equal(state.mode.getHighlightingStatus().state, "retained");
    put(state);
    assert.equal(state.mode.getHighlightingStatus().state, "ready");
  } finally {
    state.dispose();
  }
});

test("only current preview tiles report provisional and exact limited coverage remains explicit", () => {
  const state = fixture();
  try {
    state.request([[0, 0]]);
    state.mode.publicationPending = true;
    assert.equal(state.mode.getHighlightingStatus().state, "pending");
    put(state, { quality: "provisional", reason: "source-window" });
    assert.deepEqual(state.mode.getHighlightingStatus(), {
      state: "provisional",
      revision: 0,
      reasons: ["source-window"],
    });
    state.mode.presentationVersion++;
    assert.deepEqual(state.mode.getHighlightingStatus(), {
      state: "retained",
      revision: 0,
      reasons: [],
    });
    state.mode.publicationPending = false;
    put(state, { quality: "limited", reason: "source-window" });
    assert.deepEqual(state.mode.getHighlightingStatus(), {
      state: "limited",
      revision: 0,
      reasons: ["source-window"],
    });
  } finally {
    state.dispose();
  }
});

test("status locates retained fragments after a lazy newline shift before classifying coverage", () => {
  const state = fixture();
  try {
    state.request([[11, 11]]);
    state.mode.cache.replace(
      [
        {
          start: new Point(10, 0),
          end: new Point(11, 0),
          scopes: [1],
          events: [],
          quality: "exact",
        },
      ],
      state.stamp(),
    );
    state.buffer.insert(new Point(0, 0), "\n");
    state.mode.bufferDidChange({
      oldRange: new Range([0, 0], [0, 0]),
      newRange: new Range([0, 0], [1, 0]),
      newText: "\n",
    });
    assert.equal(state.mode.cache.snapshots[0].start.row, 10);
    assert.equal(state.mode.getHighlightingStatus().state, "retained");
    assert.equal(state.mode.cache.snapshots[0].start.row, 11);
  } finally {
    state.dispose();
  }
});

test("a provisional paint reply preserves semantic metadata and never emits a false tokenization", async () => {
  const state = fixture({ provisional: true });
  try {
    state.request([[0, 0]]);
    state.mode.availableQueries = new Set(["tagsQuery"]);
    state.mode.usedGrammarScopes = ["source.js", "source.regexp"];
    state.mode.softTabsHint = false;
    state.mode.tokenized = true;
    let tokenizations = 0;
    state.mode.emitter.on("did-tokenize", () => tokenizations++);
    await state.mode.refresh();
    assert.deepEqual([...state.mode.availableQueries], ["tagsQuery"]);
    assert.deepEqual(state.mode.usedGrammarScopes, ["source.js", "source.regexp"]);
    assert.equal(state.mode.softTabsHint, false);
    assert.equal(state.mode.publicationPending, true);
    assert.equal(tokenizations, 0);
  } finally {
    state.dispose();
  }
});

test("a preview response never emits exact settlement through the worker service", async () => {
  const buffer = new TextBuffer({ text: "const x = 1;" });
  const events = [];
  const session = {
    id: 1,
    epoch: 0,
    generation: 0,
    buffer,
    controller: new AbortController(),
    chain: Promise.resolve(),
    listener: (event) => events.push(event),
  };
  let syntaxReady = false;
  const service = new Service(new GrammarRegistry({ config: new Config() }));
  Object.assign(service, {
    ensureEnvironment: () => Promise.resolve(),
    client: {
      close() {},
      request: async () => ({
        revision: buffer.getTextRevision(),
        generation: 0,
        syntaxReady,
        value: { syntaxReady },
      }),
    },
  });
  try {
    assert.deepEqual(await service.request(session, "view"), { syntaxReady: false });
    assert.deepEqual(events, []);
    syntaxReady = true;
    assert.deepEqual(await service.request(session, "view"), { syntaxReady: true });
    assert.deepEqual(events, [{ event: "settled", revision: buffer.getTextRevision() }]);
  } finally {
    service.dispose();
    buffer.destroy();
  }
});

test("cached primary scrolling postpones recycling until 750 ms of genuine quiet", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const state = fixture();
  const service = Object.create(Service.prototype);
  let recycled = 0;
  Object.assign(service, {
    sessions: new Map([[1, {}]]),
    client: { pending: new Map() },
    recover() {
      recycled++;
    },
  });
  state.mode.service = service;
  const advance = (ms) => {
    now += ms;
    t.mock.timers.tick(ms);
  };
  try {
    const owner = state.request([[128, 128]]);
    const auxiliary = state.request([[0, 1000]], { priority: 2 });
    state.mode.cache.replace(
      [{ start: new Point(0, 0), end: new Point(1000, 0), scopes: [1], events: [] }],
      state.stamp(),
    );
    service.scheduleRecycle();
    advance(500);
    assert.equal(state.mode.requestHighlighting(owner, [[129, 129]], false, { priority: 0 }), true);
    advance(250);
    advance(250);
    assert.equal(recycled, 0);
    state.mode.requestHighlighting(owner, [[130, 130]], false, { priority: 0 });
    advance(250);
    advance(250);
    advance(249);
    state.mode.requestHighlighting(owner, [[130, 130]], false, { priority: 0 });
    state.mode.requestHighlighting(auxiliary, [[10, 990]], false, { priority: 2 });
    assert.equal(service.lastInteraction, 1000);
    assert.equal(recycled, 0);
    advance(1);
    assert.equal(recycled, 1);
  } finally {
    state.dispose();
  }
});

test("focus changes mark interaction without retaining a strong buffer or resetting on repeated focus", () => {
  const service = Object.create(Service.prototype);
  const first = {},
    second = {};
  let interactions = 0;
  const controls = [];
  Object.assign(service, {
    sessions: new Map([
      [1, { id: 1, buffer: first }],
      [2, { id: 2, buffer: second }],
    ]),
    client: { send: (message) => controls.push(message) },
    noteInteraction() {
      interactions++;
    },
  });
  service.focusBuffer(first);
  service.focusBuffer(first);
  assert.equal(interactions, 1);
  assert.ok(service.focusedBuffer instanceof WeakRef);
  service.focusBuffer(second);
  service.focusBuffer(undefined);
  service.focusBuffer(undefined);
  assert.equal(interactions, 3);
  assert.equal(service.focusedBuffer, null);
  assert.deepEqual(
    controls.map((message) => message.session),
    [1, 1, 2, null, null],
  );
});

test("a transient cold query cannot strand a minimap's covered rows without their scopes", async () => {
  const Host = require("../../../src/syntax/worker/host");
  const state = fixture({ maxBytes: 8 * 1024 * 1024 });
  const host = new Host();
  let timedOut = false;
  let minimapAttempts = 0;
  const scopeName = (id) => (id === 1 ? "source.js" : "comment.line.js");
  const worker = {
    id: 1,
    revision: state.buffer.getTextRevision(),
    scopeName: "source.js",
    buffer: state.buffer,
    mode: {
      scopeNameForScopeId: scopeName,
      getFoldRangeForRow: () => null,
      buildHighlightIterator() {
        let row,
          last,
          closing = false;
        const iterator = {
          limitedReason: null,
          seek(start, endRow) {
            row = start.row;
            last = endRow;
            if (row <= 200 && last >= 200) {
              minimapAttempts++;
              if (!timedOut) {
                timedOut = true;
                iterator.limitedReason = "timeout";
              }
            }
            return [1];
          },
          getPosition: () =>
            iterator.limitedReason || row > last ? Point.INFINITY : new Point(row, closing ? 4 : 1),
          getOpenScopeIds: () => (closing ? [] : [2]),
          getCloseScopeIds: () => (closing ? [2] : []),
          moveToSuccessor() {
            if (closing) row++;
            closing = !closing;
          },
        };
        return iterator;
      },
    },
  };
  host.metadata = () => ({ syntaxReady: true, queries: [], grammars: ["source.js"] });
  state.mode.grammar = {
    scopeName: "source.js",
    idForScope: (name) => (name === "source.js" ? 1 : 2),
    scopeNameForScopeId: scopeName,
  };
  state.service.request = (session, operation, data, { onChunk, signal }) =>
    host.view(worker, data.ranges, onChunk, () => signal.throwIfAborted(), data.follow);
  try {
    state.request([[0, 30]], { priority: 0 });
    state.request([[0, 249]], { priority: 2 });
    await state.mode.refresh();
    assert.equal(timedOut, true);
    assert.equal(minimapAttempts, 2);
    assert.equal(state.mode.warmupPaused, false);
    assert.equal(state.mode.cache.covers(new Point(0, 0), new Point(250, 0), state.stamp()), true);
    assert.ok(
      state.mode.scopeDescriptorForPosition(new Point(200, 2)).scopes.includes("comment.line.js"),
    );
    assert.ok(state.mode.cache.snapshots.every((snapshot) => snapshot.quality === "exact"));
  } finally {
    state.dispose();
    host.close();
  }
});

test("optimistic token extension reads bounded source slices and never lazy insertion strings", () => {
  const { PieceTree } = require("../../../src/text/model/text-model");
  const buffer = new TextBuffer({ text: "ab" });
  const mode = Object.assign(Object.create(Mode.prototype), {
    buffer,
    cache: { insertionScopes: () => ({ left: [1, 2], continuous: [1] }) },
    grammar: {
      scopeName: "source.js",
      idForScope: () => 1,
      scopeNameForScopeId: (id) => (id === 1 ? "source.js" : "variable.other.js"),
    },
  });
  try {
    assert.deepEqual(
      mode.scopesForInsertion({
        oldRange: new Range([0, 1], [0, 1]),
        newRange: new Range([0, 1], [0, 2]),
        newTextSource: new PieceTree("b"),
        get newText() {
          return assert.fail("typing must use its bounded source");
        },
      }),
      [1, 2],
    );
    for (const [oldRange, newRange] of [
      [new Range([0, 1], [0, 2]), new Range([0, 1], [0, 2])],
      [new Range([0, 1], [0, 1]), new Range([0, 1], [1, 2])],
      [new Range([0, 1], [0, 1]), new Range([0, 1], [0, 2 ** 30])],
    ]) {
      assert.equal(
        mode.scopesForInsertion({
          oldRange,
          newRange,
          get newTextSource() {
            return assert.fail("geometry must reject large/multiline/replacement edits first");
          },
          get newText() {
            return assert.fail("a bulk edit must not materialize for token extension");
          },
        }),
        undefined,
      );
    }
  } finally {
    buffer.destroy();
  }
});
