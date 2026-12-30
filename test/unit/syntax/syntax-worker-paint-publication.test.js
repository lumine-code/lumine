const assert = require("node:assert/strict");
const { test } = require("node:test");
const TextBuffer = require("../../../src/buffer/text-buffer");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");

async function fixture() {
  const buffer = new TextBuffer("value # comment\n".repeat(10));
  const names = ["source.test", "comment.line.test", "string.test"];
  const grammar = {
    scopeName: names[0],
    idForScope: (name) => 1001 + names.indexOf(name) * 2,
    scopeNameForScopeId: (id) => names[(id - 1001) / 2],
    classNameForScopeId: (id) => "syntax--" + names[(id - 1001) / 2].replaceAll(".", " syntax--"),
  };
  const metadata = { queries: [], grammars: [] };
  let packet;
  const requests = [];
  const service = {
    acquire: () => ({ generation: 0, epoch: 0 }),
    settle: async () => metadata,
    release() {},
    async request(session, operation, data, options) {
      assert.equal(operation, "view");
      assert.ok(packet, "unexpected extra paint request");
      requests.push(data);
      const value = packet;
      packet = null;
      options.onChunk(value);
      return { ...metadata, syntaxReady: value.quality !== "provisional" };
    },
  };
  const mode = new WorkerMode({ buffer, grammar, service });
  mode.wantedRanges = () => [];
  mode.backgroundRange = () => null;
  buffer.setLanguageMode(mode);
  await mode.ready;
  await mode.refresh();
  const display = buffer.addDisplayLayer({ softWrapColumn: Infinity, tabLength: 4 });
  return {
    buffer,
    mode,
    display,
    requests,
    service,
    async publish(first, last, quality, rows, scope = 2, reason = null) {
      packet = {
        kind: "end",
        start: [first, 0],
        end: [last + 1, 0],
        scopes: [1],
        quality,
        reason,
        names: names.map((name, index) => [index + 1, name]),
        events: rows.flatMap((row) => [
          { position: [row, 6], open: [scope], close: [] },
          { position: [row, 15], open: [], close: [scope] },
        ]),
        folds: [],
      };
      mode.wantedRanges = () => (packet ? [{ range: [first, last], optional: false }] : []);
      await mode.refresh();
    },
    lines: () => display.getScreenLines(0, 10),
    dispose: () => buffer.destroy(),
  };
}

test("typing retains equal adjacent paint and still publishes changes on both sides", async (t) => {
  const state = await fixture();
  t.after(() => state.dispose());
  const { mode, buffer } = state;
  await state.publish(0, 9, "exact", [3, 5]);
  const before = state.lines();
  const updates = [];
  mode.onDidChangeHighlighting((range) => updates.push([range.start.row, range.end.row]));
  buffer.insert([4, 2], "x");
  await state.publish(0, 9, "exact", [3, 5]);
  const typed = state.lines();
  assert.deepEqual(updates, [[4, 4]]);
  for (const row of [3, 5]) assert.ok(typed[row] === before[row], "adjacent line should survive");
  updates.length = 0;
  buffer.insert([4, 3], '"');
  await state.publish(0, 9, "exact", [3, 5], 3);
  const changed = state.lines();
  for (const row of [3, 5]) {
    assert.ok(
      updates.some(([start, end]) => start <= row && end >= row),
      "changed neighbour must repaint",
    );
    assert.notDeepEqual(changed[row].tags, typed[row].tags);
  }
});

test("fold markers survive disjoint typing and retire on correction, replacement and reset", async (t) => {
  const state = await fixture();
  const { mode, buffer } = state;
  t.after(() => state.dispose());
  const updates = [];
  mode.onDidChangeFoldability((rows) => updates.push([...rows]));
  const folds = (rows) => ({
    event: "paint-folds",
    revision: buffer.getTextRevision(),
    generation: mode.session.generation,
    presentation: mode.presentationVersion,
    folds: rows.map((row) => [
      row,
      [
        [row, 0],
        [row + 1, 0],
      ],
    ]),
  });
  await state.publish(0, 9, "exact", []);
  const first = folds([1, 3, 5]);
  mode.receive(first);
  assert.deepEqual(updates, [[1, 3, 5]]);
  updates.length = 0;
  buffer.insert([4, 1], "x");
  buffer.insert([5, 1], "y");
  assert.deepEqual([...mode.folds.keys()], [1, 3]);
  mode.receive(first);
  assert.deepEqual([...mode.folds.keys()], [1, 3]);
  await state.publish(0, 9, "exact", []);
  mode.receive({ ...folds([]), folds: [[1, null], ...folds([3, 5]).folds] });
  assert.deepEqual(updates, [[1, 5]]);
  assert.deepEqual([...mode.folds.keys()], [3, 5]);
  mode.receive({ event: "invalidate" });
  assert.equal(mode.folds.size, 0);
});

test("unchanged fold notifications do not read row geometry", async (t) => {
  const state = await fixture();
  const { mode, buffer } = state;
  t.after(() => state.dispose());
  await state.publish(0, 9, "exact", []);
  const event = {
    event: "paint-folds",
    revision: buffer.getTextRevision(),
    generation: mode.session.generation,
    presentation: mode.presentationVersion,
    folds: Array.from({ length: 10 }, (_, row) => [
      row,
      row === 0
        ? [
            [0, 1],
            [1, 1],
          ]
        : null,
    ]),
  };
  mode.receive(event);
  const coverage = t.mock.method(mode.cache, "covers");
  mode.receive(event);
  assert.equal(coverage.mock.callCount(), 0);
});

test("limited paint removes stale folds without erasing overlapping exact controls", async (t) => {
  const state = await fixture();
  const { mode, buffer } = state;
  t.after(() => state.dispose());
  await state.publish(0, 9, "exact", []);
  mode.folds.set(1, 0).set(3, 0).set(5, 0);
  buffer.insert([4, 1], "x");
  await state.publish(2, 4, "exact", []);
  await state.publish(0, 9, "limited", [], 2, "match-limit");
  assert.deepEqual([...mode.folds.keys()], [3]);
  buffer.insert([1, 0], "\n");
  assert.deepEqual([...mode.folds.keys()], [4]);
  buffer.undo();
  assert.deepEqual([...mode.folds.keys()], [3]);
});

for (const phase of ["unchanged", "reconciled", "background"]) {
  test(`returns current metadata at the visible paint boundary (${phase})`, async () => {
    const state = await fixture();
    const { buffer, mode, service } = state;
    const requests = [];
    const context = {};
    const visible = [
      { range: [0, 1], optional: false },
      { range: [3, 4], optional: false },
    ];
    const optional = { range: [6, 7], optional: true };
    mode.publicationPending = true;
    mode.wantedRanges = () => (phase === "background" ? visible : [...visible, optional]);
    if (phase === "background") {
      mode.backgroundRange = (stamp) => {
        assert.equal(mode.typingContext, context, "metadata before optional cache eviction");
        return mode.cache.covers(buffer.clipPosition([6, 0]), buffer.clipPosition([8, 0]), stamp)
          ? null
          : optional.range;
      };
    }
    service.request = async (_session, operation, data, { onChunk }) => {
      assert.equal(operation, "view");
      const rows = [];
      requests.push(rows);
      await Promise.resolve();
      let tile = { range: data.ranges[0], optional: data.optional };
      while (tile) {
        const [first, last] = tile.range;
        rows.push(first);
        if (phase !== "unchanged" && first === 0)
          mode.receive({
            event: "highlight",
            reconciled: true,
            revision: buffer.getTextRevision(),
          });
        if (tile.optional && phase !== "unchanged") {
          assert.equal(mode.publicationPending, false);
          assert.equal(mode.typingContext, context);
        }
        tile = onChunk({
          kind: "end",
          quality: "exact",
          start: [first, 0],
          end: [last + 1, 0],
          names: [[1, "source.test"]],
          scopes: [1],
          events: [],
          folds: [],
        });
      }
      return {
        queries: [],
        grammars: [],
        syntaxReady: true,
        typingContext: context,
        typingContextRevision: buffer.getTextRevision(),
      };
    };
    try {
      await mode.refresh();
      assert.deepEqual(requests, phase === "unchanged" ? [[0, 3, 6]] : [[0, 3], [6]]);
      assert.equal(mode.typingContext, context);
      assert.equal(mode.publicationPending, false);
      assert.equal(mode.activePaint, null);
    } finally {
      state.dispose();
    }
  });
}

test("a tokenization listener can invalidate a completed tile without losing the next publication", async () => {
  const state = await fixture();
  const events = [];
  const { mode, service } = state;
  const request = service.request;
  service.request = async (...args) => ({ ...(await request(...args)), softTabs: true });
  mode.onDidChangeHighlighting((range) => {
    events.push(["highlight", range.serialize()]);
  });
  mode.onDidTokenize(() => {
    events.push(["tokenize"]);
    mode.receive({ event: "pending" });
  });
  try {
    const version = mode.presentationVersion;
    await state.publish(1, 3, "exact", [1, 2, 3]);
    assert.deepEqual(events, [
      [
        "highlight",
        [
          [1, 0],
          [3, 15],
        ],
      ],
      ["tokenize"],
    ]);
    assert.equal(mode.presentationVersion, version + 1);
    assert.equal(mode.publicationPending, true);
    await state.publish(1, 3, "exact", [1, 2, 3]);
    assert.equal(mode.publicationPending, false);
    assert.equal(events.filter(([name]) => name === "tokenize").length, 1);
  } finally {
    state.dispose();
  }
});

test("a failed worker release still clears its local paint, requests and subscriptions", async () => {
  const state = await fixture();
  const { mode, service } = state;
  const failure = new Error("release failed");
  const subscription = mode.onDidChangeHighlighting(() => {});
  try {
    await state.publish(0, 3, "exact", [1]);
    assert.ok(mode.cache.snapshots.length > 0);
    service.release = () => {
      throw failure;
    };
    assert.throws(
      () => mode.destroy(),
      (error) => error === failure,
    );
    assert.ok(subscription.disposed);
    assert.equal(mode.cache.snapshots.length, 0);
    assert.equal(mode.requests.size, 0);
    assert.doesNotThrow(() => mode.destroy());
  } finally {
    state.dispose();
  }
});

test("a due timeout retry replaces limited screen lines without a source edit", async () => {
  const state = await fixture();
  let now = 0;
  state.mode.paintRetries.now = () => now;
  state.mode.paintRetries.schedule = () => 1;
  state.mode.paintRetries.cancel = () => {};
  try {
    await state.publish(0, 9, "limited", [], 2, "timeout");
    const before = state.lines();
    const revision = state.buffer.getTextRevision();
    now = 100;
    await state.publish(0, 9, "exact", [0, 1, 2]);
    assert.equal(state.requests.length, 2);
    assert.equal(state.buffer.getTextRevision(), revision);
    assert.notEqual(state.lines()[1].id, before[1].id);
    assert.equal(state.mode.paintRetries.entries.size, 0);
  } finally {
    state.dispose();
  }
});

for (const quality of ["provisional", "limited", "exact"]) {
  test(`a corrected overlapping ${quality} tile refreshes cached screen lines without a dirty range`, async () => {
    const state = await fixture();
    try {
      await state.publish(0, 3, quality, [0, 1]);
      const old = state.lines();
      state.mode.dirtyRanges.clear();
      // Same revision/generation/presentation, larger prefetch tile. The
      // original invalidation shortcut skipped the already-covered prefix.
      await state.publish(
        0,
        9,
        "exact",
        Array.from({ length: 10 }, (_, row) => row),
      );
      const current = state.lines();
      assert.equal(current[0].id, old[0].id, "identical prefix should keep its screen line");
      for (let row = 2; row < 10; row++) {
        assert.notEqual(current[row].id, old[row].id, `row ${row} was not refreshed`);
        assert.ok(
          current[row].tags.some(
            (tag) => tag < 0 && state.display.classNameForTag(tag).includes("syntax--comment"),
          ),
          `row ${row} lost its comment`,
        );
      }
    } finally {
      state.dispose();
    }
  });
}

test("a cold preview fills only gaps and never replaces retained syntax from the surrounding document", async () => {
  const state = await fixture();
  try {
    await state.publish(2, 3, "exact", [2, 3]);
    const before = state.lines();
    state.mode.presentationVersion++;
    await state.publish(
      0,
      9,
      "provisional",
      Array.from({ length: 10 }, (_, row) => row),
      3,
    );
    const after = state.lines();
    for (const row of [2, 3]) {
      assert.equal(after[row].id, before[row].id);
      assert.deepEqual(state.mode.scopeDescriptorForPosition([row, 8]).getScopesArray(), [
        "source.test",
        "comment.line.test",
      ]);
    }
    for (const row of [0, 1, 4, 9])
      assert.deepEqual(state.mode.scopeDescriptorForPosition([row, 8]).getScopesArray(), [
        "source.test",
        "string.test",
      ]);
  } finally {
    state.dispose();
  }
});

for (const invalidation of ["edit", "configuration", "generation", "destroy"]) {
  test(`a streamed tile interrupted by ${invalidation} never enters the paint cache`, async () => {
    const state = await fixture();
    const request = state.service.request;
    state.service.request = (session, operation, data, options) => {
      const accept = options.onChunk;
      return request(session, operation, data, {
        ...options,
        onChunk(packet) {
          accept({ ...packet, kind: "events", events: packet.events.slice(0, 1) });
          if (invalidation === "edit") state.buffer.insert([0, 0], "\n");
          else if (invalidation === "configuration") state.mode.receive({ event: "pending" });
          else if (invalidation === "generation") state.mode.session.generation++;
          else state.mode.destroy();
          return accept({ kind: "end", names: [], events: packet.events.slice(1), folds: [] });
        },
      });
    };
    try {
      const publication = state.publish(0, 9, "exact", [0, 1, 2]);
      if (invalidation === "destroy") await assert.rejects(publication, { name: "AbortError" });
      else await publication;
      assert.equal(state.mode.cache.snapshots.length, 0);
    } finally {
      state.dispose();
    }
  });
}

for (const confirmed of [false, true]) {
  test(`revisits an interrupted color tile only when its retained folds lack confirmation (${confirmed})`, async (t) => {
    const state = await fixture();
    const { mode, buffer, service } = state;
    t.after(() => state.dispose());
    const reply = (fold) =>
      mode.receive({
        event: "paint-folds",
        revision: buffer.getTextRevision(),
        generation: mode.session.generation,
        presentation: mode.presentationVersion,
        folds: [[1, fold]],
      });
    const hint = [
      [1, 0],
      [3, 0],
    ];
    await state.publish(0, 9, "exact", []);
    reply(hint);
    buffer.insert([4, 1], "x");
    let rows = [0, 5];
    const requests = [];
    mode.wantedRanges = () => [{ range: rows, optional: false }];
    service.request = async (_session, _operation, data, { onChunk }) => {
      const [first, last] = data.ranges[0];
      requests.push(first);
      assert.ok(requests.length <= 3);
      onChunk({
        kind: "end",
        start: [first, 0],
        end: [last + 1, 0],
        names: [[1, "source.test"]],
        scopes: [1],
        events: [],
        quality: "exact",
      });
      if (requests.length === 1) {
        if (confirmed) reply(hint);
        rows = [6, 9];
        throw Object.assign(new Error("view changed"), { name: "AbortError" });
      }
      if (first === 0) reply(null);
      return { queries: [], grammars: [], syntaxReady: true };
    };
    await mode.refresh();
    rows = [0, 5];
    await mode.refresh();
    assert.deepEqual(requests, confirmed ? [0, 6] : [0, 6, 0]);
    assert.equal(mode.isFoldableAtRowForRendering(1), confirmed);
  });
}

test("covered viewports request exact syntax instead of downgrading retained colors to a preview", async () => {
  const state = await fixture();
  try {
    await state.publish(0, 9, "exact", [0, 1]);
    state.mode.presentationVersion++;
    await state.publish(0, 9, "exact", [0, 1, 2]);
    assert.equal(state.requests[0].allowPreview, true);
    assert.equal(state.requests[1].allowPreview, false);
  } finally {
    state.dispose();
  }
});

test("limited prefetch cannot overwrite exact current colors or strand a later correction", async () => {
  const state = await fixture();
  try {
    await state.publish(2, 3, "exact", [2, 3]);
    const before = state.lines();
    await state.publish(0, 9, "limited", []);
    const limited = state.lines();
    for (const row of [2, 3]) {
      assert.equal(limited[row].id, before[row].id);
      assert.deepEqual(state.mode.scopeDescriptorForPosition([row, 8]).getScopesArray(), [
        "source.test",
        "comment.line.test",
      ]);
    }
    assert.ok(
      state.mode.cache.covers(new TextBuffer.Point(0, 0), new TextBuffer.Point(10, 0), {
        revision: state.buffer.getTextRevision(),
        generation: 0,
        presentation: state.mode.presentationVersion,
      }),
      "limited gaps must not cause an unbounded request loop",
    );
    state.mode.presentationVersion++;
    await state.publish(
      0,
      9,
      "exact",
      Array.from({ length: 10 }, (_, row) => row),
    );
    for (const row of [0, 1, 4, 9])
      assert.deepEqual(state.mode.scopeDescriptorForPosition([row, 8]).getScopesArray(), [
        "source.test",
        "comment.line.test",
      ]);
  } finally {
    state.dispose();
  }
});

test("a preview after an edit does not rebuild retained dirty rows", async () => {
  const state = await fixture();
  try {
    await state.publish(2, 3, "exact", [2, 3]);
    const before = state.lines();
    state.mode.presentationVersion++;
    state.mode.dirtyRanges.add(state.buffer.getRange());
    await state.publish(0, 9, "provisional", []);
    const after = state.lines();
    for (const row of [2, 3]) assert.equal(after[row].id, before[row].id);
    assert.ok([...state.mode.dirtyRanges].length, "exact invalidations must survive the preview");
  } finally {
    state.dispose();
  }
});
