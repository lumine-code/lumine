const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Service = require("../../src/syntax-worker-service");
const { setTimeout, clearTimeout } = require("node:timers");
const WorkerMode = require("../../src/tree-sitter-worker-language-mode");
const path = require("node:path");

describe("Syntax requests waiting for readiness", () => {
  let service;

  beforeEach(() => {
    service = new Service(lumine.grammars);
  });

  afterEach(() => service.dispose());

  for (const cancelled of [false, true]) {
    it(`handles a readiness failure after cancellation ${cancelled}`, async (t) => {
      const { promise: environment, reject: rejectEnvironment } = Promise.withResolvers();
      const error = new Error("Environment unavailable");
      const controller = new AbortController();
      t.mock.method(service, "ensureEnvironment", () => environment);
      const session = {
        controller: new AbortController(),
        epoch: 1,
        buffer: { getTextRevision: () => 1 },
      };
      const pending = service
        .request(session, "analyze", {}, { signal: controller.signal })
        .catch((error) => error);
      if (cancelled) {
        controller.abort();
        assert.equal((await pending).name, "AbortError");
      }
      rejectEnvironment(error);
      if (!cancelled) assert.equal(await pending, error);
      // The cancelled wait must still consume the shared operation's late rejection.
      await new Promise((resolve) => setImmediate(resolve));
    });
  }
  for (const phase of ["environment", "document edits"]) {
    for (const cancellation of ["caller", "session"]) {
      it(`cancels ${cancellation} during ${phase} without cancelling another view or document`, async (t) => {
        let release, timer;
        const gate = new Promise((resolve) => {
          release = resolve;
        });
        const session = () => ({
          controller: new AbortController(),
          epoch: 1,
          generation: 2,
          buffer: { getTextRevision: () => 7 },
          chain: phase === "document edits" ? gate : Promise.resolve(),
        });
        const first = session();
        const second = cancellation === "caller" ? first : session();
        t.mock.method(
          service,
          "ensureEnvironment",
          ((value) => () => {
            return value;
          })(phase === "environment" ? gate : Promise.resolve()),
        );
        service.client = {
          request: t.mock.fn(
            ((value) => () => {
              return Promise.resolve(value);
            })({ revision: 7, generation: 2, value: "ready" }),
          ),
          close() {},
        };
        const controller = new AbortController();
        const pending = service.request(first, "analyze", {}, { signal: controller.signal }).then(
          () => "unexpected success",
          (error) => error.name,
        );
        const surviving = service.request(second, "analyze");
        await Promise.resolve();
        if (cancellation === "caller") controller.abort();
        else first.controller.abort();
        try {
          const result = await Promise.race([
            pending,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve("still waiting"), 50);
            }),
          ]);
          assert.equal(result, "AbortError");
          assert.ok(!(service.client.request.mock.callCount() > 0));
        } finally {
          clearTimeout(timer);
          release();
        }
        assert.equal(await pending, "AbortError");
        assert.equal(await surviving, "ready");
        assert.equal(service.client.request.mock.callCount(), 1);
      });
    }
  }
});

describe("Syntax analysis shared by split editors", () => {
  it("cancels the worker grammar wait owned by a closed view and preserves the other view", async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    const service = new Service(lumine.grammars);
    const first = lumine.workspace.buildTextEditor();
    first.setText("const value = 1;\n");
    const buffer = first.getBuffer();
    const mode = new WorkerMode({
      buffer,
      grammar: lumine.grammars.grammarForScopeName("source.js"),
      service,
    });
    buffer.setLanguageMode(mode);
    const second = first.copy();
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    let retired, surviving;
    try {
      assert.equal(await first.whenGrammarSettled(), true);
      await mode.refresh();
      const current = mode.session.chain;
      mode.session.chain = gate.promise.then(() => current);
      const settle = service.settle.bind(service);
      const signals = [];
      t.mock.method(service, "settle", (session, signal) => {
        if (signal) {
          signals.push(signal);
          if (signals.length === 2) entered.resolve();
        }
        return settle(session, signal);
      });

      retired = first.whenGrammarSettled();
      surviving = second.whenGrammarSettled();
      await entered.promise;
      first.destroy();
      assert.equal(await retired, false);
      assert.equal(signals[0].aborted, true);
      assert.equal(signals[1].aborted, false);
      assert.equal(mode.session.closed, false);
      gate.resolve();
      assert.equal(await surviving, true);
      assert.equal(
        second.scopeDescriptorForBufferPosition([0, 0]).getScopesArray()[0],
        "source.js",
      );
    } finally {
      gate.resolve();
      first.destroy();
      second.destroy();
      await service.dispose();
      await Promise.allSettled([retired, surviving]);
    }
  });

  for (const phase of ["environment", "document edits"]) {
    it(`closes one view while ${phase} is pending and keeps the other view usable`, async (t) => {
      await lumine.packages.activatePackage("language-javascript");
      const service = new Service(lumine.grammars);
      const first = lumine.workspace.buildTextEditor();
      first.setText("const value = 1;\n");
      const mode = new WorkerMode({
        buffer: first.getBuffer(),
        grammar: lumine.grammars.grammarForScopeName("source.js"),
        service,
      });
      first.getBuffer().setLanguageMode(mode);
      const second = first.copy();
      let release, entered, timer;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      const started = new Promise((resolve) => {
        entered = resolve;
      });
      const modulePath = path.join(__dirname, "../../spec", "fixtures/syntax-worker-analysis.js");
      let pending;
      try {
        await first.whenGrammarSettled();
        await mode.refresh();
        const analyze = mode.analyze.bind(mode);
        let held = false;
        t.mock.method(mode, "analyze", (...args) => {
          if (!held) {
            held = true;
            if (phase === "environment") t.mock.method(service, "ensureEnvironment", () => gate);
            else {
              const previous = mode.session.chain;
              mode.session.chain = gate.then(() => previous);
            }
            entered();
          }
          return analyze(...args);
        });
        pending = first.analyzeSyntax(modulePath, "summary");
        await started;
        first.destroy();
        const result = await Promise.race([
          pending,
          new Promise((resolve) => {
            timer = setTimeout(() => resolve("still waiting"), 100);
          }),
        ]);
        assert.equal(result, null);
        assert.equal(mode.session.closed, false);
        release();
        await pending;
        second.getBuffer().append("const next = 2;\n");
        const surviving = await second.analyzeSyntax(modulePath, "summary");
        assert.equal(surviving.text, second.getText());
        assert.ok(!mode.error);
      } finally {
        clearTimeout(timer);
        release();
        first.destroy();
        second.destroy();
        await service.dispose();
        await pending;
      }
    });
  }
});
