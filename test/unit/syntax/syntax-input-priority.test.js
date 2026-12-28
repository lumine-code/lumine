const { test } = require("node:test");
const assert = require("node:assert/strict");
const Host = require("../../../src/syntax/worker/host");
const Parser = require("../../../src/syntax/tree-sitter/parser");
const scheduler = require("../../../src/syntax/tree-sitter/scheduler");
const { configuration } = require("../../../src/syntax/worker/environment");

async function setup(
  text = "class Record:\n    field = 1\n",
  files = ["language-python/grammars/python.json"],
) {
  const host = new Host();
  try {
    for (const [key, schema] of Object.entries(require("../../../src/config/schema")))
      host.config.setSchema(key, schema);
    const grammars = files.map((name) => {
      const file = require.resolve(name);
      return { file, definition: require("@lumine-code/season").readFileSync(file) };
    });
    await host.dispatch("environment", {
      version: 1,
      configuration: configuration(host.config),
      grammars,
      modules: [],
      specMode: true,
    });
    const data = {
      session: 1,
      revision: 0,
      scopeName: grammars[0].definition.scopeName,
      path: "example.py",
    };
    await host.dispatch("open", data);
    await host.dispatch("append", { session: 1, text });
    await host.dispatch("initialize", data);
    await host.dispatch("settle", data);
    const session = host.sessions.get(1);
    session.mode.queryBudget = { now: () => 0 };
    return { host, data, session };
  } catch (error) {
    host.close();
    throw error;
  }
}

function input(data, target) {
  return {
    ...data,
    target,
    changes: [{ startIndex: 13, oldEndIndex: 13, text: "\n" }],
    ranges: [[1, 1]],
    inline: true,
    tabLength: 4,
    options: {
      isPastedText: false,
      rowOptions: new Map([[1, { preserveLeadingWhitespace: true, skipBlankLines: false }]]),
    },
  };
}

function holdInputPlanning(t, host, count = 1) {
  const gates = Array.from({ length: count }, () => ({
    entered: Promise.withResolvers(),
    release: Promise.withResolvers(),
  }));
  const dispatch = host.dispatchOperation;
  let next = 0;
  t.mock.method(host, "dispatchOperation", async function (operation, data, options = {}) {
    const session = this.sessions.get(data.session);
    if (
      (operation === "input-indent" ||
        (operation === "prepared-indent" && session?.purpose === "input")) &&
      data.target == null &&
      session?.parent != null &&
      next < gates.length
    ) {
      const gate = gates[next++];
      gate.entered.resolve();
      const { signal } = options;
      let cancelled = false;
      let abort, subscription;
      try {
        await new Promise((resolve) => {
          abort = () => {
            cancelled = true;
            resolve();
          };
          subscription = session.buffer.onDidDestroy(abort);
          signal?.addEventListener("abort", abort, { once: true });
          gate.release.promise.then(resolve);
          if (signal?.aborted) abort();
        });
      } finally {
        signal?.removeEventListener("abort", abort);
        subscription?.dispose();
      }
      if (cancelled || signal?.aborted || this.closed || this.sessions.get(session.id) !== session)
        throw Object.assign(new Error("Input planning was cancelled"), { name: "AbortError" });
    }
    return dispatch.call(this, operation, data, options);
  });
  return gates;
}

function observeView(t, host, session, events, onSeek) {
  const blocked = Promise.withResolvers();
  const wait = host.waitForInput.bind(host);
  t.mock.method(host, "waitForInput", (...args) => {
    const pending = wait(...args);
    if (pending) blocked.resolve();
    return pending;
  });
  const build = session.mode.buildHighlightIterator;
  t.mock.method(session.mode, "buildHighlightIterator", function (...args) {
    const iterator = build.apply(this, args);
    const seek = iterator.seek;
    t.mock.method(iterator, "seek", function (...seekArgs) {
      events.push("seek");
      const scopes = seek.apply(this, seekArgs);
      onSeek?.(iterator);
      return scopes;
    });
    return iterator;
  });
  const fold = session.mode.getFoldRangeForRow;
  t.mock.method(session.mode, "getFoldRangeForRow", function (...args) {
    events.push("fold");
    return fold.apply(this, args);
  });
  return blocked.promise;
}

function track(tasks, promise) {
  tasks.push(promise);
  void promise.catch(() => {});
  return promise;
}

async function cleanup(host, gates, tasks) {
  for (const gate of gates) gate.release.resolve();
  if (!host.closed) host.close();
  await Promise.allSettled(tasks);
}

async function planInput(host, data, request, transport) {
  if (transport === "bounded") return host.dispatch("input-indent", request);
  const { target } = request;
  try {
    await host.dispatch("fork", { ...data, target, purpose: "input" });
    await host.dispatch("edit", {
      session: target,
      beforeRevision: 0,
      revision: 1,
      changes: request.changes,
    });
    await host.dispatch("initialize", {
      session: target,
      indentationRanges: request.ranges,
      indentationOptions: request.options,
    });
    return await host.dispatch("prepared-indent", {
      ...request,
      session: target,
      target: undefined,
      revision: 1,
    });
  } finally {
    host.closeSession(target);
  }
}

for (const prior of ["move", "annotated move", "embedded move", "indent", "error", "gap"]) {
  test(
    `repeated line moves use a complete live journal after a pending ${prior}`,
    { timeout: 10000 },
    async (t) => {
      const lines = ["a = 1\r\n", "b = 2\r\n", "c = 3\r\n"];
      const files = ["language-python/grammars/python.json"];
      let source = lines.join("");
      if (prior === "error") source += "broken = (\r\n";
      if (prior === "annotated move") {
        files.push("language-todo/grammars/todo.json");
        source += "# TODO: follow up\r\n";
      }
      if (prior === "embedded move") files.unshift("language-ipython/grammars/ipython.json");
      const { host, session, data } = await setup(source, files);
      const { mode, buffer } = session;
      const start = lines[0].length;
      const root = mode.rootLanguageLayer.backgroundTree;
      const gate = Promise.withResolvers();
      try {
        if (prior === "annotated move" || prior === "embedded move") {
          const children = [...mode.rootLanguageLayer.childLayerMarkers];
          assert.equal(children.length, 1);
          assert.equal(
            children[0].languageLayer.grammar.scopeName,
            prior === "annotated move" ? "text.todo" : "source.python",
          );
        }
        t.mock.method(mode, "waitForRootUpdate", () => gate.promise);
        const acquire = mode.acquireInputParsePriority.bind(mode);
        const warm = t.mock.method(mode, "acquireInputParsePriority", (priority) => {
          gate.resolve();
          return acquire(priority);
        });
        const live = [
          { startIndex: 2 * start, oldEndIndex: 2 * start, text: lines[0] },
          { startIndex: 0, oldEndIndex: start, text: "" },
        ];
        if (prior === "indent")
          live.push({ startIndex: 2 * start, oldEndIndex: 2 * start, text: "  " });
        await host.dispatch("edit", { session: 1, beforeRevision: 0, revision: 1, changes: live });
        mode.waitForRootUpdate.mock.restore();
        const before = buffer.getText();
        assert.notEqual(root.revision, buffer.getTextRevision());
        if (prior === "gap") mode.document.clearHistory();
        const copies = t.mock.method(Parser, "prepareTree");
        const result = await host.dispatch("prepared-indent", {
          ...data,
          revision: 1,
          target: 2,
          changes: [
            { startIndex: 0, oldEndIndex: start, text: "" },
            { startIndex: start, oldEndIndex: start, text: lines[1] },
          ],
          ranges: [[1, 1]],
          inline: true,
          tabLength: 4,
          options: { isPastedText: false },
        });
        assert.deepEqual(result.value.levels, [[1, 0]]);
        const replayable = prior === "move" || prior === "annotated move";
        assert.equal(warm.mock.callCount(), replayable ? 0 : 1);
        if (replayable) {
          const replay = copies.mock.calls.find(({ arguments: args }) => args[0] === root);
          assert.ok(replay);
          assert.equal(replay.arguments[2].edits.length, 4);
          assert.equal(replay.arguments[1].toString(), source);
          assert.ok(mode.rootLanguageLayer.backgroundTree === root);
        }
        assert.equal(host.sessions.size, 1);
        assert.equal(buffer.getText(), before);
        gate.resolve();
        await host.dispatch("settle", { ...data, revision: 1 });
        assert.equal(mode.rootLanguageLayer.tree.revision, buffer.getTextRevision());
        assert.equal(root.input, source);
      } finally {
        gate.resolve();
        host.close();
      }
    },
  );
}

for (const transport of ["bounded", "streamed"]) {
  test(
    `${transport} token edits use the pending parent revision as their incremental parse base`,
    async (t) => {
      const source = "class Record:\n    field = 1\n";
      const { host, data, session } = await setup(source);
      const { mode, buffer } = session;
      const stale = mode.rootLanguageLayer.backgroundTree;
      const copies = t.mock.method(Parser, "copySnapshot");
      const gate = Promise.withResolvers();
      try {
        // Hold one live edit before its parse. The next command must
        // obtain that revision before parsing the private draft.
        t.mock.method(mode, "waitForRootUpdate", () => gate.promise);
        const acquire = mode.acquireInputParsePriority.bind(mode);
        t.mock.method(mode, "acquireInputParsePriority", (priority) => {
          const release = acquire(priority);
          gate.resolve();
          return release;
        });
        const index = source.indexOf("1");
        await host.dispatch("edit", {
          session: session.id,
          beforeRevision: data.revision,
          revision: 1,
          changes: [{ startIndex: index, oldEndIndex: index + 1, text: "2" }],
        });
        mode.waitForRootUpdate.mock.restore();
        assert.notEqual(stale.revision, buffer.getTextRevision());
        const current = { ...data, revision: 1 };
        const request = input(current, 2);
        request.changes = [{ startIndex: index, oldEndIndex: index + 1, text: "next" }];
        request.options = { isPastedText: false };
        const result = await planInput(host, current, request, transport);
        assert.deepEqual(result.value.levels, [[1, 1]]);
        assert.equal(copies.mock.callCount(), 1);
        const base = copies.mock.calls[0].arguments[0];
        assert.notEqual(base, stale);
        assert.equal(base.revision, buffer.getTextRevision());
        assert.equal(base, mode.rootLanguageLayer.backgroundTree);
        assert.equal(mode.inputParseDemand, null);
        assert.equal(buffer.lineForRow(1), "    field = 2");
        assert.equal(host.sessions.size, 1);
      } finally {
        gate.resolve();
        host.close();
      }
    },
    { timeout: 10000 },
  );

  test(
    `${transport} Enter wakes and prioritizes the parent parse it needs`,
    async (t) => {
      const source = "class Record:\n    field = 1\n#" + "x".repeat(525000) + "\n";
      const { host, data, session } = await setup(source);
      const mode = session.mode;
      const priorities = [];
      const run = scheduler.runSlices;
      t.mock.method(scheduler, "runSlices", function (operation, options) {
        priorities.push(options.priority());
        return run.call(this, operation, options);
      });
      const index = source.indexOf("1");
      try {
        mode.deferLargeBufferUpdates = true;
        mode.syncTimeoutMicros = 0;
        // Model a second edit within the quiet period regardless of how long
        // the host takes to apply the large-buffer splice on this machine.
        const editTime = performance.now();
        const editClock = t.mock.method(performance, "now", () => editTime);
        try {
          mode.lastLargeBufferEditAt = editTime;
          await host.dispatch("edit", {
            session: session.id,
            beforeRevision: data.revision,
            revision: 1,
            changes: [{ startIndex: index, oldEndIndex: index + 1, text: "2" }],
          });
          assert.ok(mode.pendingRootUpdatePromise, "The parent edit must be coalescing");
        } finally {
          editClock.mock.restore();
        }
        // Keep the quiet period open until the input dependency takes priority.
        mode.lastLargeBufferEditAt = performance.now() + 30000;
        const current = { ...data, revision: 1 };
        const result = await planInput(host, current, input(current, 2), transport);
        assert.deepEqual(result.value.levels, [[1, 1]]);
        assert.deepEqual(priorities, [-100], "Only the authoritative parent needs a parser");
        assert.equal(mode.inputParseDemand, null);
        assert.equal(mode.pendingRootUpdatePromise, null);
        assert.equal(mode.tree.revision, session.buffer.getTextRevision());
        assert.equal(session.buffer.lineForRow(1), "    field = 2");
      } finally {
        host.close();
      }
    },
    { timeout: 10000 },
  );

  test(
    `${transport} Enter releases parent priority when its private session closes`,
    async (t) => {
      const { host, data, session } = await setup();
      const mode = session.mode;
      const entered = Promise.withResolvers();
      const settled = Promise.withResolvers();
      mode.publicationPending = true;
      t.mock.method(mode, "atGrammarSettlement", () => {
        entered.resolve();
        return settled.promise;
      });
      try {
        const pending = planInput(host, data, input(data, 2), transport);
        const rejected = assert.rejects(pending, { name: "AbortError" });
        await entered.promise;
        assert.equal(mode.inputParsePriority(session.buffer.getTextRevision()), -100);
        host.closeSession(2);
        await rejected;
        assert.equal(mode.inputParseDemand, null);
      } finally {
        settled.resolve({});
        host.close();
      }
    },
    { timeout: 10000 },
  );
}

test("cancelling a token edit releases its scoped parse waiter and parent priority", async (t) => {
  const { host, session, data } = await setup();
  const { mode } = session;
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const pending = mode.waitForHighlightRange.bind(mode);
  t.mock.method(mode, "waitForRootUpdate", () => gate.promise);
  t.mock.method(mode, "waitForHighlightRange", (...args) => {
    const result = pending(...args);
    entered.resolve();
    return result;
  });
  try {
    await host.dispatch("edit", {
      session: session.id,
      beforeRevision: data.revision,
      revision: 1,
      changes: [{ startIndex: 6, oldEndIndex: 12, text: "Sample" }],
    });
    const request = input({ ...data, revision: 1 }, 2);
    request.changes[0].text = "\n    a";
    const controller = new AbortController();
    const reply = host.dispatch("input-indent", request, { signal: controller.signal });
    const rejected = assert.rejects(reply, { name: "AbortError" });
    await entered.promise;
    assert.equal(mode.highlightRangeWaiters.size, 1);
    controller.abort();
    await rejected;
    assert.equal(mode.highlightRangeWaiters.size, 0);
    assert.equal(mode.inputParseDemand, null);
    assert.equal(host.sessions.size, 1);
  } finally {
    gate.resolve();
    host.close();
  }
});

test(
  "a pending input plan postpones view queries until its complete result is available",
  { timeout: 10000 },
  async (t) => {
    const { host, data, session } = await setup();
    const gates = holdInputPlanning(t, host),
      tasks = [],
      events = [];
    const blocked = observeView(t, host, session, events);
    try {
      const pendingInput = track(
        tasks,
        host.dispatch("input-indent", input(data, 2)).then((result) => {
          events.push("input-result");
          return result;
        }),
      );
      await gates[0].entered.promise;
      const pendingView = track(tasks, host.dispatch("view", { ...data, ranges: [[0, 1]] }));
      await blocked;
      assert.deepEqual(events, []);
      gates[0].release.resolve();
      assert.deepEqual((await pendingInput).value.levels, [[1, 1]]);
      const painted = await pendingView;
      assert.equal(painted.value.tiles.length, 1);
      assert.equal(events[0], "input-result");
      assert.ok(events.includes("seek"));
      assert.equal(events.filter((event) => event === "fold").length, 2);
    } finally {
      await cleanup(host, gates, tasks);
    }
  },
);

test(
  "overlapping input requests retain priority until both results are available",
  { timeout: 10000 },
  async (t) => {
    const { host, data, session } = await setup();
    const gates = holdInputPlanning(t, host, 2),
      tasks = [],
      events = [];
    const blocked = observeView(t, host, session, events);
    try {
      const first = track(
        tasks,
        host.dispatch("input-indent", input(data, 2)).then((result) => {
          events.push("first-result");
          return result;
        }),
      );
      await gates[0].entered.promise;
      const second = track(
        tasks,
        host.dispatch("input-indent", input(data, 3)).then((result) => {
          events.push("second-result");
          return result;
        }),
      );
      await gates[1].entered.promise;
      const pendingView = track(tasks, host.dispatch("view", { ...data, ranges: [[0, 1]] }));
      await blocked;
      gates[0].release.resolve();
      await first;
      await new Promise(setImmediate);
      assert.deepEqual(events, ["first-result"]);
      gates[1].release.resolve();
      await second;
      await pendingView;
      assert.deepEqual(events.slice(0, 2), ["first-result", "second-result"]);
      assert.ok(events.includes("seek"));
    } finally {
      await cleanup(host, gates, tasks);
    }
  },
);

test(
  "aborting an input request releases presentation without leaking the private document",
  { timeout: 10000 },
  async (t) => {
    const { host, data, session } = await setup();
    const gates = holdInputPlanning(t, host),
      tasks = [],
      events = [];
    const blocked = observeView(t, host, session, events);
    const controller = new AbortController();
    try {
      const pendingInput = track(
        tasks,
        host.dispatch("input-indent", input(data, 2), {
          signal: controller.signal,
        }),
      );
      const rejected = assert.rejects(pendingInput, { name: "AbortError" });
      await gates[0].entered.promise;
      const pendingView = track(tasks, host.dispatch("view", { ...data, ranges: [[0, 1]] }));
      await blocked;
      assert.deepEqual(events, []);
      controller.abort(Object.assign(new Error("Cancelled input"), { name: "AbortError" }));
      await rejected;
      await pendingView;
      assert.ok(events.includes("seek"));
      assert.equal(host.sessions.size, 1);
      assert.equal(host.sessions.get(1).forks.size, 0);
    } finally {
      await cleanup(host, gates, tasks);
    }
  },
);

test(
  "a new input joining after the previous reply keeps presentation behind the queued wake",
  { timeout: 10000 },
  async (t) => {
    const { host, data, session } = await setup();
    const gates = holdInputPlanning(t, host, 2),
      tasks = [],
      events = [];
    const blocked = observeView(t, host, session, events);
    try {
      const first = track(
        tasks,
        host.dispatch("input-indent", input(data, 2)).then((result) => {
          events.push("first-result");
          return result;
        }),
      );
      await gates[0].entered.promise;
      const pendingView = track(tasks, host.dispatch("view", { ...data, ranges: [[0, 1]] }));
      await blocked;
      gates[0].release.resolve();
      await first;
      // The first result is available, but its setImmediate wake has not run.
      // A newly accepted input must retain priority across that pending wake.
      const second = track(
        tasks,
        host.dispatch("input-indent", input(data, 3)).then((result) => {
          events.push("second-result");
          return result;
        }),
      );
      await gates[1].entered.promise;
      await new Promise(setImmediate);
      assert.deepEqual(events, ["first-result"]);
      gates[1].release.resolve();
      await second;
      await pendingView;
      assert.deepEqual(events.slice(0, 2), ["first-result", "second-result"]);
      assert.ok(events.includes("seek"));
    } finally {
      await cleanup(host, gates, tasks);
    }
  },
);

for (const transport of ["bounded", "streamed"])
  test(
    `a followed view waits for ${transport} input before seeking its acknowledged next viewport`,
    { timeout: 10000 },
    async (t) => {
      const { host, data, session } = await setup(
        "class Record:\n    first = 1\n    second = 2\n    third = 3\n",
      );
      const gates = holdInputPlanning(t, host),
        tasks = [],
        events = [],
        firstTile = Promise.withResolvers(),
        acknowledgement = Promise.withResolvers();
      const blocked = observeView(t, host, session, events);
      let tiles = 0;
      try {
        const pendingView = track(
          tasks,
          host.dispatch(
            "view",
            {
              ...data,
              ranges: [[0, 1]],
              stream: true,
              follow: true,
            },
            {
              emit(packet) {
                if (packet.kind !== "end") return;
                if (++tiles === 1) {
                  firstTile.resolve();
                  return acknowledgement.promise;
                }
              },
            },
          ),
        );
        await firstTile.promise;
        const pendingInput = track(
          tasks,
          planInput(host, data, input(data, 2), transport).then((result) => {
            events.push("input-result");
            return result;
          }),
        );
        await gates[0].entered.promise;
        acknowledgement.resolve({ range: [2, 3] });
        await blocked;
        assert.equal(events.filter((event) => event === "seek").length, 1);
        gates[0].release.resolve();
        await pendingInput;
        await pendingView;
        assert.equal(tiles, 2);
        const seeks = events.flatMap((event, index) => (event === "seek" ? [index] : []));
        assert.ok(seeks.length >= 2);
        assert.ok(seeks[1] > events.indexOf("input-result"));
      } finally {
        acknowledgement.resolve();
        await cleanup(host, gates, tasks);
      }
    },
  );

test(
  "an input arriving during a timeout retry yield postpones the repeated paint query",
  { timeout: 10000 },
  async (t) => {
    const { host, data, session } = await setup();
    const gates = holdInputPlanning(t, host),
      tasks = [],
      events = [];
    let seeks = 0,
      pendingInput;
    const blocked = observeView(t, host, session, events, (iterator) => {
      if (++seeks !== 1) return;
      iterator.limitedReason = "timeout";
      setImmediate(() => {
        pendingInput = track(
          tasks,
          host.dispatch("input-indent", input(data, 2)).then((result) => {
            events.push("input-result");
            return result;
          }),
        );
      });
    });
    try {
      const pendingView = track(tasks, host.dispatch("view", { ...data, ranges: [[0, 1]] }));
      await gates[0].entered.promise;
      await blocked;
      assert.deepEqual(events, ["seek"]);
      gates[0].release.resolve();
      await pendingInput;
      await pendingView;
      assert.deepEqual(events.slice(0, 3), ["seek", "input-result", "seek"]);
      assert.equal(seeks, 2);
    } finally {
      await cleanup(host, gates, tasks);
    }
  },
);

for (const transport of ["bounded", "streamed"])
  test(
    `${transport} input accepted while a preview is loading postpones its first paint query`,
    { timeout: 10000 },
    async (t) => {
      const { host, data, session } = await setup();
      const gates = holdInputPlanning(t, host),
        tasks = [],
        events = [],
        previewReady = Promise.withResolvers(),
        releasePreview = Promise.withResolvers(),
        packets = [];
      const blocked = observeView(t, host, session, events);
      const getPreview = host.previews.get.bind(host.previews);
      t.mock.method(host.previews, "get", async (...args) => {
        // Model a successful load. Expiry is covered by syntax-preview.test.js.
        // get() registers the preview before yielding. Disarm only its optional
        // deadline, leaving parser, input and paint scheduling intact.
        const loading = getPreview(...args);
        clearTimeout(host.previews.entries.get(session.id)?.timer);
        const preview = await loading;
        assert.ok(preview);
        preview.mode.queryBudget = { now: () => 0 };
        const build = preview.mode.buildHighlightIterator;
        t.mock.method(preview.mode, "buildHighlightIterator", function (...buildArgs) {
          const iterator = build.apply(this, buildArgs);
          const seek = iterator.seek;
          t.mock.method(iterator, "seek", function (...seekArgs) {
            events.push("preview-seek");
            return seek.apply(this, seekArgs);
          });
          return iterator;
        });
        previewReady.resolve();
        await releasePreview.promise;
        return preview;
      });
      session.mode.publicationPending = true;
      const current = () => {
        if (host.closed || host.sessions.get(session.id) !== session)
          throw Object.assign(new Error("View was superseded"), { name: "AbortError" });
      };
      // An operation that fails or finishes too early cannot signal its next
      // gate. Report the first failure without waiting for the test timeout.
      const waitForGate = async (gate, task, message) => {
        const reached = await Promise.race([gate.then(() => true), task.then(() => false)]);
        assert.ok(reached, message);
      };
      try {
        const pendingView = track(
          tasks,
          host.previewView(session, [0, 1], async (packet) => packets.push(packet), current),
        );
        await waitForGate(
          previewReady.promise,
          pendingView,
          "View ended before loading the preview",
        );
        // A pure whitespace projection settles the retained parent source and
        // supersedes this forced preview. A real token insertion takes the
        // parsed input path, preserving the independent loading-preview case.
        const request = input(data, 2);
        request.changes[0].text = "\n# note";
        const pendingInput = track(
          tasks,
          planInput(host, data, request, transport).then((result) => {
            events.push("input-result");
            return result;
          }),
        );
        await waitForGate(gates[0].entered.promise, pendingInput, "Input ended before planning");
        releasePreview.resolve();
        await waitForGate(blocked, pendingView, "View ended before waiting for input");
        assert.deepEqual(events, []);
        gates[0].release.resolve();
        await pendingInput;
        assert.equal((await pendingView).syntaxReady, false);
        assert.deepEqual(events, ["input-result", "preview-seek"]);
        assert.ok(packets.some((packet) => packet.quality === "provisional"));
      } finally {
        releasePreview.resolve();
        await cleanup(host, gates, tasks);
      }
    },
  );

test(
  "closing the host cancels a view waiting behind input without querying its destroyed mode",
  { timeout: 10000 },
  async (t) => {
    const { host, data, session } = await setup();
    const gates = holdInputPlanning(t, host),
      tasks = [],
      events = [];
    const blocked = observeView(t, host, session, events);
    try {
      const pendingInput = track(tasks, host.dispatch("input-indent", input(data, 2)));
      const rejectedInput = assert.rejects(pendingInput, { name: "AbortError" });
      await gates[0].entered.promise;
      const pendingView = track(tasks, host.dispatch("view", { ...data, ranges: [[0, 1]] }));
      const rejectedView = assert.rejects(pendingView, { name: "AbortError" });
      await blocked;
      host.close();
      await Promise.all([rejectedInput, rejectedView]);
      assert.deepEqual(events, []);
      assert.equal(host.sessions.size, 0);
      assert.equal(host.inputBarrier, null);
    } finally {
      await cleanup(host, gates, tasks);
    }
  },
);

test(
  "a view can cancel its own wait while the input remains pending",
  { timeout: 10000 },
  async (t) => {
    const { host, data, session } = await setup();
    const gates = holdInputPlanning(t, host),
      tasks = [],
      events = [];
    const blocked = observeView(t, host, session, events);
    const controller = new AbortController();
    try {
      const pendingInput = track(tasks, host.dispatch("input-indent", input(data, 2)));
      await gates[0].entered.promise;
      const pendingView = track(
        tasks,
        host.dispatch(
          "view",
          { ...data, ranges: [[0, 1]] },
          {
            signal: controller.signal,
          },
        ),
      );
      const rejected = assert.rejects(pendingView, { name: "AbortError" });
      await blocked;
      controller.abort(Object.assign(new Error("View was superseded"), { name: "AbortError" }));
      await rejected;
      assert.deepEqual(events, []);
      assert.ok(host.inputBarrier);
      gates[0].release.resolve();
      assert.deepEqual((await pendingInput).value.levels, [[1, 1]]);
      assert.deepEqual(events, []);
    } finally {
      await cleanup(host, gates, tasks);
    }
  },
);

test(
  "fold collection yields to a queued input task and resumes after its complete result",
  { timeout: 10000 },
  async (t) => {
    const { host, data, session } = await setup("value = 1\n".repeat(32));
    const tasks = [],
      inputStarted = Promise.withResolvers(),
      releaseInput = Promise.withResolvers(),
      folds = [],
      events = [];
    let inputTask,
      inputScheduled,
      rowsAtInput,
      now = performance.now();
    t.mock.method(performance, "now", () => (now += 5));
    t.mock.method(session.mode, "getFoldRangeForRow", (row) => {
      folds.push(row);
      if (!inputScheduled) {
        inputScheduled = true;
        setImmediate(() => {
          inputTask = track(
            tasks,
            host.withInputPriority(async () => {
              rowsAtInput = folds.length;
              inputStarted.resolve();
              await releaseInput.promise;
              events.push("input-result");
            }),
          );
        });
      }
      return null;
    });
    try {
      const pendingView = track(
        tasks,
        host.dispatch("view", { ...data, ranges: [[0, 31]] }).then((result) => {
          events.push("view-result");
          return result;
        }),
      );
      await inputStarted.promise;
      assert.ok(rowsAtInput > 0 && rowsAtInput < 32);
      await new Promise(setImmediate);
      assert.equal(folds.length, rowsAtInput);
      releaseInput.resolve();
      await inputTask;
      const painted = await pendingView;
      assert.deepEqual(
        folds,
        Array.from({ length: 32 }, (_, row) => row),
      );
      assert.deepEqual(events, ["input-result", "view-result"]);
      assert.equal(painted.value.tiles[0].folds.length, 32);
    } finally {
      releaseInput.resolve();
      await cleanup(host, [], tasks);
    }
  },
);

test(
  "projected whitespace input avoids parsing while both input transports and paste keep their scheduler priorities",
  { timeout: 10000 },
  async (t) => {
    const source = "# %%\nclass Record:\n    field = 1\n";
    const { host, data } = await setup(source, [
      "language-ipython/grammars/ipython.json",
      "language-python/grammars/python.json",
    ]);
    const install = host.installModeCurrent;
    t.mock.method(host, "installModeCurrent", function (session) {
      const result = install.call(this, session);
      // Exercise resumable WASM work even though this fixture could otherwise
      // complete inside the synchronous allowance and never enter the queue.
      if (session.parent) session.mode.syncTimeoutMicros = 0;
      return result;
    });
    const contexts = new WeakMap(),
      records = [];
    let phase = "projection";
    const parse = Parser.prototype.parse;
    t.mock.method(Parser.prototype, "parse", function (text, options) {
      contexts.set(options.priority, options.runtimeContext.scopeName);
      return parse.call(this, text, options);
    });
    const run = scheduler.runSlices;
    t.mock.method(scheduler, "runSlices", function (operation, options) {
      records.push({
        phase,
        scopeName: contexts.get(options.priority),
        priority: options.priority(),
      });
      return run.call(this, operation, options);
    });
    host.control({ operation: "focus", session: data.session });
    const request = {
      ...data,
      changes: [{ startIndex: 18, oldEndIndex: 18, text: "\n" }],
      ranges: [[2, 2]],
      inline: true,
      tabLength: 4,
      options: {
        isPastedText: false,
        rowOptions: new Map([[2, { preserveLeadingWhitespace: true, skipBlankLines: false }]]),
      },
    };
    try {
      const parentSettlement = t.mock.method(host.sessions.get(1).mode, "atGrammarSettlement");
      const projected = await host.dispatch("input-indent", { ...request, target: 2 });
      assert.deepEqual(projected.value.levels, [[2, 1]]);
      assert.equal(records.length, 0, "A whitespace projection must not submit a parser job");
      assert.equal(
        parentSettlement.mock.callCount(),
        0,
        "A current parent snapshot is already ready",
      );
      phase = "input";
      request.changes = [{ startIndex: 18, oldEndIndex: 18, text: "\n# note" }];
      const plannedInput = await host.dispatch("input-indent", { ...request, target: 2 });
      phase = "streamed-input";
      const plannedStreamedInput = await host.dispatch("prepared-indent", {
        ...request,
        target: 3,
      });
      phase = "bulk";
      const plannedBulk = await host.dispatch("prepared-indent", {
        ...request,
        target: 4,
        options: { ...request.options, isPastedText: true },
      });
      assert.deepEqual(plannedInput.value.levels, [[2, 1]]);
      assert.deepEqual(plannedStreamedInput.value, plannedInput.value);
      assert.deepEqual(plannedBulk.value, plannedInput.value);
      for (const name of ["input", "streamed-input", "bulk"]) {
        const submitted = records.filter((record) => record.phase === name);
        const root = submitted.find((record) => record.scopeName === "source.python.ipy"),
          child = submitted.find((record) => record.scopeName === "source.python");
        assert.ok(root, `Missing ${name} root parser submission`);
        assert.ok(child, `Missing ${name} injected parser submission`);
        assert.equal(child.priority - root.priority, 1);
        if (name !== "bulk") {
          for (const { priority } of submitted) {
            assert.ok(priority < -10, "Input must outrank preview parsing");
            assert.ok(priority < 0, "Input must outrank focused-document background parsing");
          }
        } else {
          for (const { priority } of submitted)
            assert.ok(priority >= 100, "Bulk private documents keep ordinary background priority");
        }
      }
      assert.equal(host.sessions.size, 1);
      assert.equal(host.sessions.get(1).buffer.getText(), source);
    } finally {
      host.close();
    }
  },
);
