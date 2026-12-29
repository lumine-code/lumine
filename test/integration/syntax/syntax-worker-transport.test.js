const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Client = require("../../../src/syntax/worker/client");
const { environment } = require("../../../src/syntax/worker/environment");
const KeyboardScroll = require("../../../src/ui/scroll/keyboard-scroll");
const Service = require("../../../src/syntax/worker/service");
const TextBuffer = require("../../../src/buffer/text-buffer");
const path = require("node:path");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");

describe("Syntax worker transport", () => {
  it("updates fold controls without discarding colors and rejects obsolete fold replies", (t) => {
    const { Emitter } = require("@lumine-code/event-kit");
    const buffer = new TextBuffer("a\nb\nc");
    const mode = {
      buffer,
      session: { generation: 3 },
      presentationVersion: 5,
      cache: { covers: () => true },
      folds: new Map(),
      emitter: new Emitter(),
    };
    const colors = t.mock.fn(),
      folds = t.mock.fn();
    mode.emitter.on("did-change-highlighting", colors);
    mode.emitter.on("did-change-foldability", folds);
    const event = {
      event: "paint-folds",
      revision: buffer.getTextRevision(),
      generation: 3,
      presentation: 5,
      folds: [
        [
          0,
          [
            [0, 1],
            [2, 0],
          ],
        ],
      ],
    };
    try {
      for (const stale of [{ revision: -1 }, { generation: 2 }, { presentation: 4 }])
        WorkerMode.prototype.receive.call(mode, { ...event, ...stale });
      assert.equal(mode.folds.size, 0);
      WorkerMode.prototype.receive.call(mode, event);
      assert.equal(mode.folds.has(0), true);
      assert.deepEqual(globalThis.callArgs(folds), [[new Set([0])]]);
      assert.equal(colors.mock.callCount(), 0);
      WorkerMode.prototype.receive.call(mode, event);
      assert.equal(folds.mock.callCount(), 1);
      WorkerMode.prototype.receive.call(mode, { ...event, folds: [[0, null]] });
      assert.equal(mode.folds.size, 0);
      assert.equal(folds.mock.callCount(), 2);
    } finally {
      mode.emitter.dispose();
      buffer.destroy();
    }
  });

  it("does not roll the worker generation back when an obsolete fold notification arrives", (t) => {
    const listener = t.mock.fn();
    const service = new Service(lumine.grammars);
    const session = {
      generation: 3,
      epoch: 0,
      buffer: { getTextRevision: () => 9 },
      controller: new AbortController(),
      listener,
    };
    service.sessions.set(1, session);
    const current = {
      event: "paint-folds",
      session: 1,
      generation: 3,
      revision: 9,
    };
    try {
      service.receive({ ...current, generation: 2 });
      assert.equal(session.generation, 3);
      assert.equal(listener.mock.callCount(), 0);
      service.receive({ ...current, revision: 8 });
      assert.equal(listener.mock.callCount(), 0);
      service.receive(current);
      assert.deepEqual(globalThis.callArgs(listener), [[current]]);
    } finally {
      service.sessions.delete(1);
      service.dispose();
    }
  });
  it("reclaims the active document's larger paint budget on focus loss", (t) => {
    const mode = {
      cache: { maxBytes: 8 * 1024 * 1024, evictColdSnapshots: t.mock.fn() },
      session: {},
      schedule: t.mock.fn(),
      warmupPaused: true,
    };
    WorkerMode.prototype.updateCacheAllowance.call(mode, true);
    assert.equal(mode.cache.maxBytes, 32 * 1024 * 1024);
    assert.equal(mode.cache.maxEvents, 512000);
    assert.equal(mode.warmupPaused, false);
    assert.equal(mode.schedule.mock.callCount(), 1);
    WorkerMode.prototype.updateCacheAllowance.call(mode, true);
    assert.equal(mode.schedule.mock.callCount(), 1);
    WorkerMode.prototype.updateCacheAllowance.call(mode, false);
    assert.equal(mode.cache.maxBytes, 8 * 1024 * 1024);
    assert.equal(mode.cache.maxCheckpointBytes, 2 * 1024 * 1024);
    assert.equal(mode.cache.maxEvents, 128000);
    assert.equal(mode.cache.evictColdSnapshots.mock.callCount(), 1);
  });

  for (const orientation of ["vertical", "horizontal"])
    it(`paints every ${orientation} thumb destination immediately while syntax is cold`, (t) => {
      const Component = require("../../../src/editor/view/text-editor-component");
      const positions = [];
      const component = Object.assign(Object.create(Component.prototype), {
        scrollAnimator: { cancel: t.mock.fn() },
        scrollIntentVersion: 0,
        props: {
          model: {
            isDestroyed: () => false,
            getBuffer: () => ({ getLanguageMode: () => ({ asynchronousSyntax: true }) }),
            displayLayer: { prepareHighlightingForScreenRows: () => false },
          },
        },
        settlingScrollAnchor: {},
        setScrollTop: (position) => {
          positions.push(["vertical", position]);
          return true;
        },
        setScrollLeft: (position) => {
          positions.push(["horizontal", position]);
          return true;
        },
        updateSync: t.mock.fn(),
        scheduleUpdate: t.mock.fn(),
      });
      component.keyboardScroll = new KeyboardScroll(component);
      for (const position of [100, 200, 300]) {
        component.didScrollScrollbar({ orientation, position });
        assert.equal(component.updateSync.mock.callCount(), positions.length);
      }
      assert.deepEqual(positions, [
        [orientation, 100],
        [orientation, 200],
        [orientation, 300],
      ]);
      assert.equal(component.keyboardScroll.inputVersion, 3);
      assert.equal(component.scrollAnimator.cancel.mock.callCount(), 3);
      assert.equal(component.scheduleUpdate.mock.callCount(), 0);
      if (orientation === "vertical") assert.equal(component.settlingScrollAnchor, null);
    });

  it("prepares a bounded initial window and releases the wait on paint or timeout", async (t) => {
    const buffer = new TextBuffer("const value = 1;\n".repeat(300));
    let ready = false,
      listener;
    const dispose = t.mock.fn();
    const mode = {
      buffer,
      defaultOwner: {},
      cache: { covers: () => ready },
      onDidChangeHighlighting(fn) {
        listener = fn;
        return { dispose };
      },
      requestHighlighting: t.mock.fn(),
    };
    try {
      const waiting = WorkerMode.prototype.prepareInitialHighlighting.call(mode, 9000);
      globalThis.assertCalledWith(mode.requestHighlighting, mode.defaultOwner, [[268, 300]]);
      ready = true;
      listener();
      await waiting;
      assert.equal(dispose.mock.callCount(), 1);
      ready = false;
      await WorkerMode.prototype.prepareInitialHighlighting.call(mode);
      assert.equal(dispose.mock.callCount(), 2);
      buffer.setText("x".repeat(65537));
      mode.requestHighlighting.mock.resetCalls();
      assert.equal(WorkerMode.prototype.prepareInitialHighlighting.call(mode), undefined);
      assert.equal(mode.requestHighlighting.mock.callCount(), 0);
    } finally {
      buffer.destroy();
    }
  });

  it("colors mounted lines after navigation without moving their viewport", async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    const service = new Service(lumine.grammars);
    const editor = lumine.workspace.buildTextEditor({ autoHeight: false });
    editor.setText("const value = 1; // color\n".repeat(300));
    const mode = new WorkerMode({
      buffer: editor.getBuffer(),
      grammar: lumine.grammars.grammarForScopeName("source.js"),
      service,
    });
    editor.getBuffer().setLanguageMode(mode);
    const element = editor.getElement();
    element.style.cssText = "height:200px;width:800px";
    try {
      await mode.ready;
      const owner = {};
      mode.requestHighlighting(owner, [[80, 140]], false, { priority: 0, prefetch: false });
      await mode.refresh();
      const prepared = mode.cache.captureRange(
        new TextBuffer.Point(80, 0),
        new TextBuffer.Point(140, 0),
        new TextBuffer.Point(80, 0),
        [],
      );
      const stamp = {
        revision: editor.getBuffer().getTextRevision(),
        generation: mode.session.generation,
        presentation: mode.presentationVersion,
      };
      t.mock.method(mode, "schedule", () => {});
      clearTimeout(mode.timer);
      mode.timer = null;
      mode.requestHighlighting(owner, [], false);
      mode.cache.clear();
      globalThis.attachToDOM(element);
      element.setUpdatedSynchronously(true);
      const component = element.component;
      component.didScrollScrollbar({
        orientation: "vertical",
        position: 100 * component.getLineHeight(),
      });
      assert.equal(component.getScrollTop(), 100 * component.getLineHeight());
      assert.ok(component.renderedScreenLinesStartRow > 80);
      assert.equal(element.querySelectorAll(".syntax--constant").length, 0);
      const mounted = component.mountedTileStartRow;
      const transform = component.refs.lineTiles.style.transform;
      mode.cache.replace(prepared, stamp);
      mode.emitter.emit("did-change-highlighting", new TextBuffer.Range([80, 0], [140, 0]));
      component.updateSync();
      assert.equal(component.getScrollTop(), 100 * component.getLineHeight());
      assert.equal(component.mountedTileStartRow, mounted);
      assert.equal(component.refs.lineTiles.style.transform, transform);
      assert.ok(element.querySelectorAll(".syntax--constant").length > 0);
    } finally {
      editor.destroy();
      element.remove();
      await service.dispose();
    }
  });

  it("keeps measurements behind the viewport and bounds background preparation", () => {
    const HighlightCache = require("../../../src/syntax/tree-sitter/highlighting/highlight-cache");
    const buffer = new TextBuffer({ text: "x\n".repeat(10000) });
    const owner = {},
      measurement = {};
    const mode = {
      buffer,
      cache: new HighlightCache({ maxSnapshots: 256, maxEvents: 128000 }),
      folds: new Map(),
      wantedRanges: WorkerMode.prototype.wantedRanges,
      requests: new Set(),
      requestsByOwner: new WeakMap(),
      defaultOwner: {},
      updateCacheAllowance() {},
    };
    const request = (...args) => WorkerMode.prototype.requestHighlighting.call(mode, ...args);
    const stamp = { revision: 0, generation: 0, presentation: 0 };
    try {
      request(measurement, [[9000, 9000]], false, { priority: 2, prefetch: false });
      request(owner, [[1024, 1080]], false, { priority: 0, background: true });
      const wanted = WorkerMode.prototype.wantedRanges.call(mode);
      assert.deepEqual(wanted[0], { range: [1024, 1080], optional: false });
      assert.deepEqual(
        wanted.filter(({ range: [start] }) => start >= 9000),
        [{ range: [9000, 9000], optional: false }],
      );
      const split = {};
      request(split, [[5000, 5100]], false, { priority: 0 });
      assert.deepEqual(WorkerMode.prototype.wantedRanges.call(mode).slice(0, 2), [
        { range: [1024, 1080], optional: false },
        { range: [5000, 5100], optional: false },
      ]);
      request(split, [], false);
      mode.cache.replace(
        [
          {
            start: TextBuffer.Point(1024, 0),
            end: TextBuffer.Point(1280, 0),
            scopes: [],
            events: [],
          },
        ],
        stamp,
      );
      assert.deepEqual(WorkerMode.prototype.backgroundRange.call(mode, stamp), [896, 1023]);
      mode.cache.snapshots[0].events = new Array(96000);
      assert.equal(WorkerMode.prototype.backgroundRange.call(mode, stamp), undefined);
      mode.cache.clear();
      mode.cache.replace(
        [
          {
            start: TextBuffer.Point(8000, 0),
            end: TextBuffer.Point(8128, 0),
            scopes: [],
            events: new Array(96000),
          },
        ],
        stamp,
      );
      mode.folds.set(8000, 0);
      assert.deepEqual(WorkerMode.prototype.backgroundRange.call(mode, stamp), [1024, 1151]);
      assert.equal(mode.cache.snapshots.length, 0);
      assert.equal(mode.folds.size, 0);
      request(owner, [], false);
      assert.equal(WorkerMode.prototype.backgroundRange.call(mode, stamp), undefined);
    } finally {
      buffer.destroy();
    }
  });

  it("does not repaint or revive motion for an unchanged scrollbar destination", (t) => {
    const Component = require("../../../src/editor/view/text-editor-component");
    const component = Object.assign(Object.create(Component.prototype), {
      props: { model: { isDestroyed: () => false } },
      scrollAnimator: { cancel: t.mock.fn() },
      scrollIntentVersion: 0,
      setScrollTop: t.mock.fn(() => false),
      setScrollLeft: t.mock.fn(() => false),
      updateSync: t.mock.fn(),
    });
    component.keyboardScroll = new KeyboardScroll(component);
    for (const orientation of ["vertical", "horizontal"])
      component.didScrollScrollbar({ orientation, position: 100 });
    assert.equal(component.keyboardScroll.inputVersion, 2);
    assert.equal(component.scrollAnimator.cancel.mock.callCount(), 2);
    assert.deepEqual(globalThis.callArgs(component.setScrollTop), [[100]]);
    assert.deepEqual(globalThis.callArgs(component.setScrollLeft), [[100]]);
    assert.equal(component.updateSync.mock.callCount(), 0);
  });

  it("keeps the current viewport ahead of prefetch during rapid thumb movement", () => {
    const owner = {};
    const mode = {
      buffer: { getLastRow: () => 100000, clipPosition: TextBuffer.Point.fromObject },
      cache: { covers: () => false },
      updateCacheAllowance() {},
      requests: new Set(),
      requestsByOwner: new WeakMap(),
      defaultOwner: {},
    };
    const request = (range) =>
      WorkerMode.prototype.requestHighlighting.call(mode, owner, [range], false);
    request([100, 140]);
    request([500, 540]);
    assert.deepEqual(WorkerMode.prototype.wantedRanges.call(mode)[0], {
      range: [500, 540],
      optional: false,
    });
    request([900, 940]);
    const wanted = WorkerMode.prototype.wantedRanges.call(mode);
    assert.deepEqual(wanted[0], { range: [900, 940], optional: false });
    assert.equal(
      wanted.every(({ range: [first, last] }) => last - first < 128),
      true,
    );
    request([500, 540]);
    assert.deepEqual(WorkerMode.prototype.wantedRanges.call(mode)[0], {
      range: [500, 540],
      optional: false,
    });
  });

  it("prepares every folded viewport fragment before prefetch without querying hidden rows", () => {
    const owner = {};
    const mode = {
      buffer: { getLastRow: () => 20000, clipPosition: TextBuffer.Point.fromObject },
      cache: { covers: () => false },
      updateCacheAllowance() {},
      requests: new Set(),
      requestsByOwner: new WeakMap(),
      defaultOwner: {},
    };
    WorkerMode.prototype.requestHighlighting.call(
      mode,
      owner,
      [
        [10, 10],
        [10000, 10000],
      ],
      false,
    );
    const ranges = WorkerMode.prototype.wantedRanges.call(mode);
    assert.deepEqual(ranges.slice(0, 2), [
      { range: [10, 10], optional: false },
      { range: [10000, 10000], optional: false },
    ]);
    assert.equal(
      ranges.every(({ range: [first, last] }) => last <= 10 || first >= 10000),
      true,
    );
  });

  it("makes parsed syntax available while viewport paint is still waiting", async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    const service = new Service(lumine.grammars);
    const editor = lumine.workspace.buildTextEditor();
    editor.setText("const ready = 1;\n");
    let release;
    const paint = new Promise((resolve) => {
      release = resolve;
    });
    const request = service.request.bind(service);
    t.mock.method(service, "request", (session, operation, data, options) =>
      operation === "view"
        ? paint.then(() => request(session, operation, data, options))
        : request(session, operation, data, options),
    );
    const mode = new WorkerMode({
      buffer: editor.getBuffer(),
      grammar: lumine.grammars.grammarForScopeName("source.js"),
      service,
    });
    editor.getBuffer().setLanguageMode(mode);
    try {
      await mode.ready;
      assert.equal(mode.tokenized, true);
      assert.equal(mode.cache.snapshots.length, 0);
      const result = await editor.analyzeSyntax(
        path.join(__dirname, "../../../spec", "fixtures/syntax-worker-analysis.js"),
        "summary",
      );
      assert.equal(result.text, editor.getText());
      release();
      await mode.refresh();
      assert.ok(mode.cache.snapshots.length > 0);
    } finally {
      release();
      editor.destroy();
      service.dispose();
    }
  });

  it("invalidates prefetched colors without relaying them as offscreen geometry edits", (t) => {
    const Component = require("../../../src/editor/view/text-editor-component");
    const editor = lumine.workspace.buildTextEditor();
    editor.setText("line\n".repeat(500));
    const changes = [];
    const subscription = editor.displayLayer.onDidChange((value) => changes.push(...value));
    const component = {
      props: { model: editor },
      mountedTileStartRow: 100,
      mountedTileEndRow: 150,
      scheduleUpdate: t.mock.fn(),
      spliceLineTopIndex: t.mock.fn(),
      settlingScrollAnchor: {},
    };
    const merge = t.mock.method(editor, "mergeIntersectingSelections");
    try {
      editor
        .getBuffer()
        .getLanguageMode()
        .emitter.emit("did-change-highlighting", new TextBuffer.Range([300, 0], [320, 0]));
      assert.ok(changes.length > 0);
      assert.equal(
        changes.every((change) => change.origin === "highlight"),
        true,
      );
      assert.equal(merge.mock.callCount(), 0);
      Component.prototype.didChangeDisplayLayer.call(component, changes);
      Component.prototype.didChangeDisplayLayer.call(component, [
        { origin: "highlight", newRange: new TextBuffer.Range([90, 0], [100, 0]) },
      ]);
      assert.equal(component.scheduleUpdate.mock.callCount(), 0);
      assert.equal(component.spliceLineTopIndex.mock.callCount(), 0);
      Component.prototype.didChangeDisplayLayer.call(component, [
        { origin: "highlight", newRange: new TextBuffer.Range([110, 0], [120, 0]) },
      ]);
      assert.equal(component.scheduleUpdate.mock.callCount(), 1);
      assert.ok(component.settlingScrollAnchor);
    } finally {
      subscription.dispose();
      editor.destroy();
    }
  });

  it("publishes a complete viewport across cache tiles and retargets its stream while scrolling", async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    const service = new Service(lumine.grammars);
    const editor = lumine.workspace.buildTextEditor();
    editor.setText("const value = 1; // color\n".repeat(3000));
    const mode = new WorkerMode({
      buffer: editor.getBuffer(),
      grammar: lumine.grammars.grammarForScopeName("source.js"),
      service,
    });
    editor.getBuffer().setLanguageMode(mode);
    const owner = {};
    let published = false,
      retargeted = false;
    const subscription = mode.onDidChangeHighlighting((range) => {
      if (range.start.row === 500) published = true;
    });
    try {
      await mode.ready;
      await mode.refresh();
      const request = service.request.bind(service);
      t.mock.method(service, "request", (session, operation, data, options) => {
        if (operation !== "view") return request(session, operation, data, options);
        const accept = options.onChunk;
        return request(session, operation, data, {
          ...options,
          onChunk(packet) {
            if (packet.kind !== "end" || retargeted) return accept(packet);
            mode.requestHighlighting(owner, [[2048, 2070]]);
            const answer = accept(packet);
            assert.equal(published, true);
            assert.equal(
              mode.cache.covers(TextBuffer.Point(500, 0), TextBuffer.Point(541, 0)),
              true,
            );
            assert.deepEqual(answer.range, [2048, 2070]);
            retargeted = true;
            return answer;
          },
        });
      });
      mode.requestHighlighting(owner, [[500, 540]]);
      await mode.refresh();
      assert.equal(retargeted, true);
      assert.ok(!mode.error);
      assert.equal(mode.cache.covers(TextBuffer.Point(2048, 0), TextBuffer.Point(2071, 0)), true);
      const before = service.request.mock.callCount();
      mode.requestHighlighting(owner, [[2048, 2070]]);
      await mode.refresh();
      assert.equal(service.request.mock.callCount(), before);
    } finally {
      subscription.dispose();
      editor.destroy();
      service.dispose();
    }
  });

  it("quarantines a failed grammar until explicitly retried after repair", async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    const service = new Service(lumine.grammars);
    const editor = lumine.workspace.buildTextEditor();
    editor.setText("const value = 1;\n");
    const grammar = lumine.grammars.grammarForScopeName("source.js");
    const wasm = grammar.definition.treeSitter.grammar;
    const mode = new WorkerMode({ buffer: editor.getBuffer(), grammar, service });
    editor.getBuffer().setLanguageMode(mode);
    t.mock.method(console, "error", () => {});
    try {
      await mode.ready;
      grammar.definition.treeSitter.grammar = "missing-syntax-worker-test.wasm";
      service.invalidateEnvironment();
      await conditionPromise(() => !editor.getSyntaxAvailability().available);
      assert.equal(editor.getSyntaxAvailability().reason, "failure");
      assert.equal(editor.getGrammar(), grammar);
      assert.equal(await editor.whenGrammarSettled(), false);
      assert.equal(console.error.mock.callCount(), 0);
      grammar.definition.treeSitter.grammar = wasm;
      service.invalidateEnvironment();
      assert.equal(editor.retrySyntaxAnalysis(), true);
      const replacement = editor.getBuffer().getLanguageMode();
      await replacement.ready;
      await replacement.refresh();
      assert.equal(editor.getSyntaxAvailability().available, true);
      assert.equal(replacement.tokenized, true);
      const result = await editor.analyzeSyntax(
        path.join(__dirname, "../../../spec", "fixtures/syntax-worker-analysis.js"),
        "summary",
      );
      assert.equal(result.text, editor.getText());
    } finally {
      grammar.definition.treeSitter.grammar = wasm;
      editor.destroy();
      service.dispose();
    }
  });

  it("runs portable root range policies beside the parser across edits and policy replacement", async () => {
    await lumine.packages.activatePackage("language-javascript");
    const service = new Service(lumine.grammars);
    const editor = lumine.workspace.buildTextEditor();
    const module = path.join(__dirname, "../../../spec", "fixtures/syntax-worker-analysis.js");
    const buffer = editor.getBuffer();
    editor.setText("const hidden = 0;\nconst visible = 1;\n");
    const original = lumine.grammars.setRootLanguageRanges(buffer, {
      module,
      method: "rootRanges",
      params: { prefix: "const visible" },
    });
    const mode = new WorkerMode({
      buffer,
      grammar: lumine.grammars.grammarForScopeName("source.js"),
      service,
    });
    buffer.setLanguageMode(mode);
    let replacement;
    try {
      await mode.ready;
      assert.deepEqual(await editor.analyzeSyntax(module, "rootChildren"), ["const visible = 1;"]);
      buffer.insert([0, 0], "// shifted\n");
      assert.deepEqual(await editor.analyzeSyntax(module, "rootChildren"), ["const visible = 1;"]);
      const obsolete = editor.analyzeSyntax(module, "rootChildren");
      replacement = lumine.grammars.setRootLanguageRanges(buffer, {
        module,
        method: "rootRanges",
        params: { prefix: "const hidden" },
      });
      original.dispose();
      assert.equal(await obsolete, null);
      assert.deepEqual(await editor.analyzeSyntax(module, "rootChildren"), ["const hidden = 0;"]);
      replacement.dispose();
      assert.deepEqual(await editor.analyzeSyntax(module, "rootChildren"), [
        "// shifted",
        "const hidden = 0;",
        "const visible = 1;",
      ]);
      assert.equal(await editor.isBufferRowCommented(0), true);
      assert.equal(await editor.isBufferRowCommented(1), false);
      assert.throws(
        () => lumine.grammars.setRootLanguageRanges(buffer, () => []),
        (error) => error instanceof Error && /descriptor/.test(error.message),
      );
      assert.ok(!mode.error);
    } finally {
      original.dispose();
      replacement?.dispose();
      editor.destroy();
      service.dispose();
    }
  });

  it("mirrors large insertions and independent edit batches in bounded packets", async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    const service = new Service(lumine.grammars);
    const buffer = new TextBuffer({
      text: Array.from({ length: 512 }, (_, row) => `const value${row} = ${row};`).join("\n"),
    });
    const session = service.acquire(
      buffer,
      lumine.grammars.grammarForScopeName("source.js"),
      () => {},
    );
    try {
      await service.settle(session);
      const sent = t.mock.method(service.client, "request");
      buffer.setTextInIndependentRanges(
        Array.from({ length: 512 }, (_, row) => ({
          range: [
            [row, 6],
            [row, 6],
          ],
          text: "new_",
        })),
      );
      buffer.append("\n/*" + "x".repeat(180000) + "*/\n");
      await service.settle(session);
      const result = await service.request(session, "analyze", {
        module: path.join(__dirname, "../../../spec", "fixtures/syntax-worker-analysis.js"),
        method: "summary",
      });
      assert.equal(result.text, buffer.getText());
      const calls = globalThis.callArgs(sent);
      assert.equal(calls.filter(([operation]) => operation === "edit-begin").length, 2);
      assert.equal(calls.filter(([operation]) => operation === "edit-commit").length, 2);
      assert.equal(
        calls.some(([operation]) => operation === "edit-text-chunk"),
        true,
      );
      for (const [operation, data] of calls) {
        if (operation === "edit-chunk") {
          assert.ok(data.changes.length <= 128);
          assert.ok(data.changes.reduce((sum, change) => sum + change.text.length, 0) <= 65536);
        }
        if (operation === "edit-text-chunk") assert.ok(data.text.length <= 65536);
      }
    } finally {
      service.release(session);
      buffer.destroy();
      service.dispose();
    }
  });
  it("reuses viewport tiles and publishes only affected rows after a local edit", async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    const service = new Service(lumine.grammars);
    const editor = lumine.workspace.buildTextEditor();
    editor.setText(
      Array.from({ length: 400 }, (_, i) => `const value${i} = ${i}; // comment`).join("\n"),
    );
    const mode = new WorkerMode({
      buffer: editor.getBuffer(),
      grammar: lumine.grammars.grammarForScopeName("source.js"),
      service,
    });
    editor.getBuffer().setLanguageMode(mode);
    try {
      await mode.ready;
      const requests = t.mock.method(service, "request");
      mode.requestHighlighting(editor, [[160, 180]]);
      await mode.refresh();
      const views = () => globalThis.callArgs(requests).filter((args) => args[1] === "view").length;
      const before = views();
      mode.requestHighlighting(editor, [[161, 181]]);
      await mode.refresh();
      assert.equal(views(), before);
      const updates = [];
      const subscription = mode.onDidChangeHighlighting((range) => updates.push(range));
      editor.getBuffer().insert([170, 8], "x");
      assert.equal(mode.publicationPending, true);
      const cached = editor.scopeDescriptorForBufferPosition([
        170,
        editor.lineTextForBufferRow(170).length - 1,
      ]);
      assert.equal(
        cached.getScopesArray().some((scope) => scope.startsWith("comment")),
        true,
      );
      await editor.whenGrammarSettled();
      await mode.refresh();
      assert.ok(!mode.error);
      assert.ok(updates.length > 0);
      assert.equal(
        updates.every((range) => range.start.row >= 169 && range.end.row <= 172),
        true,
      );
      subscription.dispose();
    } finally {
      editor.destroy();
      service.dispose();
    }
  });
  it("keeps unchanged fold controls visible during offscreen typing without repainting them", async () => {
    await lumine.packages.activatePackage("language-javascript");
    const service = new Service(lumine.grammars);
    const editor = lumine.workspace.buildTextEditor();
    editor.setText("function work() {\n" + "  const value = 1;\n".repeat(1000) + "}\n");
    const mode = new WorkerMode({
      buffer: editor.getBuffer(),
      grammar: lumine.grammars.grammarForScopeName("source.js"),
      service,
    });
    editor.getBuffer().setLanguageMode(mode);
    let subscription, foldSubscription;
    try {
      await mode.ready;
      mode.requestHighlighting(editor, [[0, 10]]);
      await mode.refresh();
      assert.equal(mode.isFoldableAtRowForRendering(0), true);
      const updates = [];
      const foldUpdates = [];
      subscription = mode.onDidChangeHighlighting((range) => updates.push(range));
      foldSubscription = mode.onDidChangeFoldability((rows) => foldUpdates.push(rows));
      editor.getBuffer().insert([900, 0], " ");
      assert.equal(mode.isFoldableAtRowForRendering(0), true);
      await editor.whenGrammarSettled();
      await mode.refresh();
      assert.equal(mode.isFoldableAtRowForRendering(0), true);
      assert.equal(
        updates.some((range) => range.start.row === 0),
        false,
      );
      assert.equal(
        foldUpdates.some((rows) => rows.has(0)),
        false,
      );
      // Editing the fold's own row must retire the old hint synchronously.
      editor.getBuffer().setTextInRange(
        [
          [0, 0],
          [0, Infinity],
        ],
        "// removed",
      );
      assert.equal(mode.isFoldableAtRowForRendering(0), false);
      await editor.whenGrammarSettled();
      await mode.refresh();
      assert.equal(mode.isFoldableAtRowForRendering(0), false);
    } finally {
      subscription?.dispose();
      foldSubscription?.dispose();
      editor.destroy();
      service.dispose();
    }
  });

  it("keeps untouched gutter icons through typing and Enter while commands query current syntax", async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    const service = new Service(lumine.grammars);
    const editor = lumine.workspace.buildTextEditor({ autoHeight: false });
    const element = editor.getElement();
    t.after(async () => {
      element.remove();
      editor.destroy();
      await service.dispose();
    });
    const source = [
      "// before",
      "function first() {",
      "  return 1;",
      "}",
      "// */",
      "function second() {",
      "  return 2;",
      "}",
    ].join("\n");
    editor.setText(source);
    const buffer = editor.getBuffer();
    const mode = new WorkerMode({
      buffer,
      grammar: lumine.grammars.grammarForScopeName("source.js"),
      service,
    });
    buffer.setLanguageMode(mode);
    element.style.cssText = "width: 800px; height: 480px";
    element.setUpdatedSynchronously(true);
    globalThis.attachToDOM(element);
    const icon = (row) =>
      element
        .querySelector('.line-number[data-buffer-row="' + row + '"]')
        ?.classList.contains("foldable");
    await mode.ready;
    await mode.refresh();
    assert.ok(icon(1) && icon(5));
    buffer.insert([2, 10], "0");
    assert.ok(icon(1) && icon(5));
    buffer.insert([2, 0], "\n");
    assert.ok(icon(1) && icon(6));
    editor.undo();
    assert.ok(icon(1) && icon(5));
    // Commenting a function out from another row changes real foldability.
    // The marker is only a display hint while the new answer is in flight.
    buffer.setTextInRange(
      [
        [0, 0],
        [0, Infinity],
      ],
      "/*",
    );
    assert.ok(icon(1));
    const toggle = t.mock.method(editor, "toggleFoldFromGutter");
    const heading = element.querySelector('.line-number[data-buffer-row="1"]');
    const bounds = heading.getBoundingClientRect();
    element.component.didMouseDownOnLineNumberGutter({
      target: heading.querySelector(".icon-right"),
      button: 0,
      clientX: bounds.right - 2,
      clientY: bounds.top + bounds.height / 2,
    });
    assert.deepEqual(globalThis.callArgs(toggle), [[1]]);
    await toggle.mock.calls[0].result;
    assert.deepEqual(editor.unfoldAll(), []);
    assert.equal(await editor.isFoldableAtBufferRow(1), false);
    await mode.refresh();
    assert.equal(icon(1), false);
    assert.equal(icon(5), true);
    await editor.toggleFoldFromGutter(1);
    assert.deepEqual(editor.unfoldAll(), []);
    // Explicit folds from inside the comment still select the enclosing
    // block, both at the supplied row and at the current cursor.
    await editor.foldBufferRow(1);
    assert.deepEqual(
      editor.unfoldAll().map((range) => range.start.row),
      [0],
    );
    editor.setCursorBufferPosition([1, 4]);
    await editor.foldCurrentRow();
    assert.deepEqual(
      editor.unfoldAll().map((range) => range.start.row),
      [0],
    );
    editor.undo();
    editor.undo();
    await mode.atGrammarSettlement();
    await mode.refresh();
    assert.equal(editor.getText(), source);
    assert.ok(icon(1) && icon(5));
    buffer.insert([2, 1], " ");
    const a = editor.toggleFoldFromGutter(1);
    const b = editor.toggleFoldFromGutter(1);
    await Promise.all([a, b]);
    assert.equal(editor.isFoldedAtBufferRow(1), false);
    buffer.insert([2, 1], " ");
    await editor.toggleFoldFromGutter(1);
    assert.deepEqual(
      editor.unfoldAll().map((range) => range.start.row),
      [1],
    );
  });
  it("retains every newline indentation intent in a rapid multi-line typing burst", async () => {
    await lumine.packages.activatePackage("language-javascript");
    const service = new Service(lumine.grammars);
    const editor = lumine.workspace.buildTextEditor();
    editor.setText("if (ok) {\n}");
    const mode = new WorkerMode({
      buffer: editor.getBuffer(),
      grammar: lumine.grammars.grammarForScopeName("source.js"),
      service,
    });
    editor.getBuffer().setLanguageMode(mode);
    try {
      await mode.ready;
      editor.update({ autoIndent: true, tabLength: 2, softTabs: true });
      editor.setCursorBufferPosition([0, 9]);
      for (let index = 0; index < 4; index++) {
        editor.insertNewline();
        editor.insertText("work();");
      }
      await editor.whenGrammarSettled();
      assert.equal(editor.getText(), "if (ok) {\n" + "  work();\n".repeat(4) + "}");
    } finally {
      editor.destroy();
      service.dispose();
    }
  });

  for (const multiple of [false, true])
    it(`keeps indentation when typing immediately after Enter (${multiple ? "multiple cursors" : "one cursor"})`, async () => {
      await lumine.packages.activatePackage("language-javascript");
      const service = new Service(lumine.grammars);
      const editor = lumine.workspace.buildTextEditor({
        tabLength: 2,
        softTabs: true,
        autoIndent: true,
      });
      editor.setText(multiple ? "if (one) {\n}\nif (two) {\n}" : "if (one) {\n}");
      const mode = new WorkerMode({
        buffer: editor.getBuffer(),
        grammar: lumine.grammars.grammarForScopeName("source.js"),
        service,
      });
      editor.getBuffer().setLanguageMode(mode);
      try {
        await mode.ready;
        editor.update({ autoIndent: true, tabLength: 2, softTabs: true });
        assert.equal(editor.shouldAutoIndent(), true);
        editor.setSelectedBufferRanges(
          multiple
            ? [
                [
                  [0, 10],
                  [0, 10],
                ],
                [
                  [2, 10],
                  [2, 10],
                ],
              ]
            : [
                [
                  [0, 10],
                  [0, 10],
                ],
              ],
        );
        editor.insertNewline();
        editor.insertText("value()");
        await editor.whenGrammarSettled();
        assert.equal(
          editor.getText(),
          multiple
            ? "if (one) {\n  value()\n}\nif (two) {\n  value()\n}"
            : "if (one) {\n  value()\n}",
        );
      } finally {
        editor.destroy();
        service.dispose();
      }
    });
  it("recreates the syntax owner from current text after a crash without retrying forever", async () => {
    await lumine.packages.activatePackage("language-javascript");
    const service = new Service(lumine.grammars);
    const buffer = new TextBuffer({ text: "const value = 1;\n" });
    const events = [];
    const session = service.acquire(
      buffer,
      lumine.grammars.grammarForScopeName("source.js"),
      (event) => events.push(event.event),
    );
    try {
      await service.settle(session);
      buffer.insert([0, 6], "edited_");
      const first = service.client;
      first.close(new Error("simulated worker crash"));
      buffer.append("// during restart\n");
      await service.settle(session);
      assert.notEqual(service.client, first);
      const result = await service.request(session, "analyze", {
        module: path.join(__dirname, "../../../spec", "fixtures/syntax-worker-analysis.js"),
        method: "summary",
      });
      assert.equal(result.text, buffer.getText());
      assert.ok(events.includes("recovering"));
      assert.ok(events.includes("recovered"));
      service.client.close(new Error("repeated worker crash"));
      await assert.rejects(service.settle(session), { name: "AbortError" });
      assert.ok(events.includes("unavailable"));
      assert.equal(service.client, null);
    } finally {
      service.release(session);
      buffer.destroy();
      service.dispose();
    }
  });
  it("plans editor indentation, comments, folds and syntax selections in the parser owner", async () => {
    await lumine.packages.activatePackage("language-javascript");
    const service = new Service(lumine.grammars);
    const editor = lumine.workspace.buildTextEditor({ tabLength: 2, softTabs: true });
    editor.setText("function example() {\nreturn 3;\n}\n");
    const mode = new WorkerMode({
      buffer: editor.getBuffer(),
      grammar: lumine.grammars.grammarForScopeName("source.js"),
      service,
    });
    editor.getBuffer().setLanguageMode(mode);
    try {
      await mode.ready;
      await editor.autoIndentBufferRows(0, 2);
      assert.equal(editor.lineTextForBufferRow(1), "  return 3;");
      await editor.whenGrammarSettled();
      await editor.foldAll();
      assert.equal(editor.isFoldedAtBufferRow(0), true);
      editor.unfoldAll();
      editor.setCursorBufferPosition([1, 9]);
      await editor.selectLargerSyntaxNode();
      assert.equal(editor.getSelectedText(), "3");
      editor.setSelectedBufferRanges([
        [
          [0, 0],
          [0, 0],
        ],
        [
          [1, 2],
          [1, 2],
        ],
      ]);
      await editor.toggleLineCommentsInSelection();
      assert.match(editor.lineTextForBufferRow(0), /^\/\//);
      assert.match(editor.lineTextForBufferRow(1), /^\s*\/\//);
      await editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(0), "function example() {");
      assert.equal(editor.lineTextForBufferRow(1), "  return 3;");
      const result = await editor.analyzeSyntax(
        path.join(__dirname, "../../../spec", "fixtures/syntax-worker-analysis.js"),
        "summary",
      );
      assert.equal(result.text, editor.getText());
      assert.equal(mode.rootLanguageLayer, undefined);
    } finally {
      editor.destroy();
      service.dispose();
    }
  });
  it("loads the core through its browser bootstrap and returns versioned scopes", async () => {
    await lumine.packages.activatePackage("language-javascript");
    const client = new Client();
    try {
      await client.request("environment", environment(lumine.grammars, 1, { specMode: true }));
      const data = { session: 1, revision: 0, scopeName: "source.js", path: "example.js" };
      await client.request("open", data);
      await client.request("append", { session: 1, text: "function example() {\n return 3;\n}\n" });
      await client.request("initialize", data);
      const settled = await client.request("settle", data);
      assert.equal(settled.revision, 0);
      assert.equal(settled.value.parseError, null);
      const view = await client.request("view", { ...data, ranges: [[0, 3]] });
      assert.ok(view.value.tiles[0].events.length > 2);
      assert.equal(
        view.value.scopes.some(([, name]) => name === "source.js"),
        true,
      );
      await client.request("close", data);
    } finally {
      client.close();
    }
  });

  it("mirrors edits made during startup and closes a document without retaining its requests", async () => {
    await lumine.packages.activatePackage("language-javascript");
    const service = new Service(lumine.grammars);
    const buffer = new TextBuffer({ text: "const value = 3;\n" });
    const session = service.acquire(
      buffer,
      lumine.grammars.grammarForScopeName("source.js"),
      () => {},
    );
    try {
      buffer.insert([0, 6], "new_");
      await service.settle(session);
      const result = await service.request(session, "analyze", {
        module: path.join(__dirname, "../../../spec", "fixtures/syntax-worker-analysis.js"),
        method: "summary",
      });
      assert.equal(result.text, buffer.getText());
      assert.equal(service.client.pending.size, 0);
      service.release(session);
      assert.equal(service.sessions.size, 0);
    } finally {
      buffer.destroy();
      service.dispose();
    }
  });
});
