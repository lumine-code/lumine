const Service = require("../src/syntax-worker-service");
const { setTimeout, clearTimeout } = require("node:timers");
const WorkerMode = require("../src/tree-sitter-worker-language-mode");
const path = require("node:path");

describe("Syntax requests waiting for readiness", () => {
  let service;

  beforeEach(() => {
    service = new Service(lumine.grammars);
  });

  afterEach(() => service.dispose());

  for (const cancelled of [false, true]) {
    it(`handles a readiness failure after cancellation ${cancelled}`, async () => {
      const { promise: environment, reject: fail } = Promise.withResolvers();
      const error = new Error("Environment unavailable");
      const controller = new AbortController();
      spyOn(service, "ensureEnvironment").and.returnValue(environment);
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
        expect((await pending).name).toBe("AbortError");
      }
      fail(error);
      if (!cancelled) expect(await pending).toBe(error);
      // The cancelled wait must still consume the shared operation's late rejection.
      await new Promise((resolve) => setImmediate(resolve));
    });
  }
  for (const phase of ["environment", "document edits"]) {
    for (const cancellation of ["caller", "session"]) {
      it(`cancels ${cancellation} during ${phase} without cancelling another view or document`, async () => {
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
        spyOn(service, "ensureEnvironment").and.returnValue(
          phase === "environment" ? gate : Promise.resolve(),
        );
        service.client = {
          request: jasmine
            .createSpy("request")
            .and.resolveTo({ revision: 7, generation: 2, value: "ready" }),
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
          expect(result).toBe("AbortError");
          expect(service.client.request).not.toHaveBeenCalled();
        } finally {
          clearTimeout(timer);
          release();
        }
        expect(await pending).toBe("AbortError");
        expect(await surviving).toBe("ready");
        expect(service.client.request).toHaveBeenCalledTimes(1);
      });
    }
  }
});

describe("Syntax analysis shared by split editors", () => {
  it("cancels the worker grammar wait owned by a closed view and preserves the other view", async () => {
    jasmine.useRealClock();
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
      expect(await first.whenGrammarSettled()).toBeTrue();
      await mode.refresh();
      const current = mode.session.chain;
      mode.session.chain = gate.promise.then(() => current);
      const settle = service.settle.bind(service);
      const signals = [];
      spyOn(service, "settle").and.callFake((session, signal) => {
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
      expect(await retired).toBeFalse();
      expect(signals[0].aborted).toBeTrue();
      expect(signals[1].aborted).toBeFalse();
      expect(mode.session.closed).toBeFalse();
      gate.resolve();
      expect(await surviving).toBeTrue();
      expect(second.scopeDescriptorForBufferPosition([0, 0]).getScopesArray()[0]).toBe("source.js");
    } finally {
      gate.resolve();
      first.destroy();
      second.destroy();
      await service.dispose();
      await Promise.allSettled([retired, surviving]);
    }
  });

  for (const phase of ["environment", "document edits"]) {
    it(`closes one view while ${phase} is pending and keeps the other view usable`, async () => {
      jasmine.useRealClock();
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
      const modulePath = path.join(__dirname, "fixtures/syntax-worker-analysis.js");
      let pending;
      try {
        await first.whenGrammarSettled();
        await mode.refresh();
        const analyze = mode.analyze.bind(mode);
        let held = false;
        spyOn(mode, "analyze").and.callFake((...args) => {
          if (!held) {
            held = true;
            if (phase === "environment") spyOn(service, "ensureEnvironment").and.returnValue(gate);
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
        expect(result).toBeNull();
        expect(mode.session.closed).toBe(false);
        release();
        await pending;
        second.getBuffer().append("const next = 2;\n");
        const surviving = await second.analyzeSyntax(modulePath, "summary");
        expect(surviving.text).toBe(second.getText());
        expect(mode.error).toBeFalsy();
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
