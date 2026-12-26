const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter } = require("@lumine-code/event-kit");
const Environment = require("../../../src/app/renderer/environment");
const { timeoutPromise: wait } = require("../../../spec/helpers/async-spec-helpers");
const { calledWith, returns, matchesError } = require("../../helpers/environment");

describe("Environment error handling", () => {
  describe("uncaught error handlers", () => {
    let devToolsPromise = null;
    beforeEach((testContext) => {
      devToolsPromise = Promise.resolve();
      testContext.mock.method(lumine.window, "openDevTools", returns(devToolsPromise));
      testContext.mock.method(lumine.window, "executeJavaScriptInDevTools", () => {});
    });

    it("will open the dev tools when an error is triggered", async () => {
      try {
        a + 1; // eslint-disable-line no-undef
      } catch (e) {
        window.onerror(e.toString(), "abc", 2, 3, e);
      }

      await devToolsPromise;
      assert.ok(lumine.window.openDevTools.mock.callCount() > 0);
      assert.ok(lumine.window.executeJavaScriptInDevTools.mock.callCount() > 0);
    });

    describe("event listener exceptions", () => {
      let registration;
      let subscription;
      let environment;

      afterEach(() => {
        registration?.dispose();
        subscription?.dispose();
        environment?.destroy();
        registration = subscription = environment = null;
      });

      it("keeps synchronous listener failures in spec mode by default", (testContext) => {
        const emitter = new Emitter();
        const error = new Error("Spec listener failure");
        const laterListener = testContext.mock.fn();
        emitter.on("change", () => {
          throw error;
        });
        emitter.on("change", laterListener);

        assert.throws(() => emitter.emit("change", 42), matchesError(error));
        assert.equal(laterListener.mock.callCount(), 0);
      });

      it("reports an opted-in listener failure and still calls later listeners", async (testContext) => {
        const emitter = new Emitter();
        const error = new Error("Reported listener failure");
        const reported = Promise.withResolvers();
        const didThrow = testContext.mock.fn(reported.resolve);
        const laterListener = testContext.mock.fn();
        // Let Chromium deliver the deliberate exception to the application's
        // handler in its own document. The test window still reports unrelated errors.
        const frame = document.createElement("iframe");
        attachToDOM(frame);
        frame.contentWindow.onerror = window.onerror;
        const report = testContext.mock.method(window, "reportError", (failure) =>
          frame.contentWindow.reportError(failure),
        );
        try {
          registration = lumine.installEventHandlerExceptionHandler();
          subscription = lumine.runtime.onDidThrowError(didThrow);
          emitter.on("change", () => {
            throw error;
          });
          emitter.on("change", laterListener);

          assert.doesNotThrow(() => emitter.emit("change", 42));
          assert.deepEqual(globalThis.callArgs(laterListener), [[42]]);
          await reported.promise;
          assert.equal(didThrow.mock.callCount(), 1);
          assert.equal(report.mock.callCount(), 1);
          assert.equal(didThrow.mock.calls.at(-1).arguments[0].originalError, error);
        } finally {
          report.mock.restore();
          frame.remove();
        }
      });

      it("owns production listener reporting until the environment is destroyed", (testContext) => {
        const domWindow = {
          requestIdleCallback() {},
          addEventListener() {},
          removeEventListener() {},
          reportError: testContext.mock.fn(),
        };
        environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
        testContext.mock.method(environment.window, "isSpecMode", () => false);
        environment.initialize({
          window: domWindow,
          document: document.implementation.createHTMLDocument(),
        });
        const emitter = new Emitter();
        const error = new Error("Production listener failure");
        const laterListener = testContext.mock.fn();
        emitter.on("change", () => {
          throw error;
        });
        emitter.on("change", laterListener);

        assert.doesNotThrow(() => emitter.emit("change", 42));
        assert.deepEqual(globalThis.callArgs(domWindow.reportError), [[error]]);
        assert.deepEqual(globalThis.callArgs(laterListener), [[42]]);

        environment.destroy();
        environment = null;
        laterListener.mock.resetCalls();
        assert.throws(() => emitter.emit("change", 43), matchesError(error));
        assert.equal(laterListener.mock.callCount(), 0);
      });
    });

    describe("::onWillThrowError", () => {
      let willThrowSpy = null;
      // These outlive their spec otherwise, and one of them calls
      // preventDefault() — every later spec would find the dev tools suppressed.
      let subscription = null;

      beforeEach((testContext) => {
        willThrowSpy = testContext.mock.fn();
      });

      afterEach(() => subscription?.dispose());

      it("is called when there is an error", () => {
        let error = null;
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);
        try {
          a + 1; // eslint-disable-line no-undef
        } catch (e) {
          error = e;
          window.onerror(e.toString(), "abc", 2, 3, e);
        }

        delete willThrowSpy.mock.calls.at(-1).arguments[0].preventDefault;
        assert.ok(
          calledWith(willThrowSpy, {
            message: error.toString(),
            url: "abc",
            line: 2,
            column: 3,
            originalError: error,
          }),
        );
      });

      // Chromium hands over no error object at all for one it could not
      // marshal, and every handler downstream — the notifications package
      // first — reads `originalError` without asking.
      it("stands an Error in when the browser reports none", () => {
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);
        assert.doesNotThrow(() => window.onerror("Uncaught Error: nope", "abc", 2, 3, null));

        const { originalError } = willThrowSpy.mock.calls.at(-1).arguments[0];
        assert.equal(originalError instanceof Error, true);
        assert.equal(originalError.message, "Uncaught Error: nope");
        // Reporting this file's own stack would read as a fault in core.
        assert.equal(originalError.stack, undefined);
      });

      it("passes on a thrown non-Error untouched", () => {
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);
        const thrown = { name: "BufferedProcessError" };
        window.onerror("Uncaught BufferedProcessError: nope", "abc", 2, 3, thrown);

        assert.equal(willThrowSpy.mock.calls.at(-1).arguments[0].originalError, thrown);
      });

      // A ResizeObserver that still had observations to deliver at the end of a
      // delivery cycle. The browser breaks the cycle itself and delivers the
      // rest next frame, so nothing was lost and there is nothing to act on —
      // and it arrives with no error, no position and no console output, so
      // reporting it opened the dev tools on an empty console. Any editor
      // holding block decorations raised it on every resize.
      it("ignores a ResizeObserver delivery notification", () => {
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);

        window.onerror(
          "ResizeObserver loop completed with undelivered notifications.",
          "abc",
          2,
          3,
          null,
        );
        window.onerror("ResizeObserver loop limit exceeded", "abc", 2, 3, null);

        assert.equal(willThrowSpy.mock.callCount(), 0);
        assert.equal(lumine.window.openDevTools.mock.callCount(), 0);
      });

      it("still reports an error that merely mentions a ResizeObserver", () => {
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);
        const error = new Error("Cannot read properties of undefined (reading 'ResizeObserver')");

        window.onerror(error.toString(), "abc", 2, 3, error);

        assert.ok(willThrowSpy.mock.callCount() > 0);
      });

      it("will not show the devtools when preventDefault() is called", () => {
        willThrowSpy.mock.mockImplementation((errorObject) => errorObject.preventDefault());
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);

        try {
          a + 1; // eslint-disable-line no-undef
        } catch (e) {
          window.onerror(e.toString(), "abc", 2, 3, e);
        }

        assert.ok(willThrowSpy.mock.callCount() > 0);
        assert.equal(lumine.window.openDevTools.mock.callCount(), 0);
        assert.equal(lumine.window.executeJavaScriptInDevTools.mock.callCount(), 0);
      });
    });

    describe("::onDidThrowError", () => {
      let didThrowSpy = null;
      let subscription = null;
      beforeEach((testContext) => (didThrowSpy = testContext.mock.fn()));
      afterEach(() => subscription?.dispose());

      it("is called when there is an error", () => {
        let error = null;
        subscription = lumine.runtime.onDidThrowError(didThrowSpy);
        try {
          a + 1; // eslint-disable-line no-undef
        } catch (e) {
          error = e;
          window.onerror(e.toString(), "abc", 2, 3, e);
        }
        assert.ok(
          calledWith(didThrowSpy, {
            message: error.toString(),
            url: "abc",
            line: 2,
            column: 3,
            originalError: error,
          }),
        );
      });
    });

    // A rejected promise carries no position of its own, so the report has to
    // be reconstructed from its stack.
    describe("unhandled promise rejections", () => {
      let willThrowSpy = null;
      let subscription = null;

      beforeEach((testContext) => {
        willThrowSpy = testContext.mock.fn();
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);
      });

      afterEach(() => subscription.dispose());

      const reject = (reason) => window.onunhandledrejection({ reason });

      it("reports one the same way as a thrown error", () => {
        const error = new Error("write EPIPE");
        error.stack = "Error: write EPIPE\n    at doWrite (C:\\app\\src\\writer.js:596:12)";
        reject(error);

        const event = willThrowSpy.mock.calls.at(-1).arguments[0];
        assert.equal(event.message, "Uncaught (in promise) Error: write EPIPE");
        assert.equal(event.originalError, error);
        assert.equal(event.url, "C:\\app\\src\\writer.js");
        assert.equal(event.line, 596);
        assert.equal(event.column, 12);
      });

      it("reads the frame of a stack whose first line is bare", () => {
        const error = new Error("nope");
        error.stack = "Error: nope\n    at /app/lib/thing.js:12:5";
        reject(error);

        const event = willThrowSpy.mock.calls.at(-1).arguments[0];
        assert.equal(event.url, "/app/lib/thing.js");
        assert.equal(event.line, 12);
      });

      it("wraps a rejection that carries no Error, and blames no file for it", () => {
        reject("just a string");

        const event = willThrowSpy.mock.calls.at(-1).arguments[0];
        assert.equal(
          event.message,
          "Uncaught (in promise) Error: Promise rejected with 'just a string'",
        );
        // Reporting this file's own stack would read as a fault in core.
        assert.equal(event.originalError.stack, undefined);
        assert.equal(event.url, undefined);
        assert.equal(event.line, undefined);
      });

      it("survives a rejection with no reason at all", () => {
        assert.doesNotThrow(() => reject(undefined));
        assert.ok(willThrowSpy.mock.calls.at(-1).arguments[0].message.includes("undefined"));
      });

      it("ignores a deliberately aborted operation", (testContext) => {
        const preventDefault = testContext.mock.fn();
        const error = new Error("The git operation was aborted");
        error.name = "AbortError";
        error.code = "ABORT_ERR";

        window.onunhandledrejection({ reason: error, preventDefault });

        assert.ok(preventDefault.mock.callCount() > 0);
        assert.equal(willThrowSpy.mock.callCount(), 0);
        assert.equal(lumine.window.openDevTools.mock.callCount(), 0);
      });

      // The reporter opens the dev tools through a promise. Left unhandled,
      // that promise's own rejection arrives back here and opens them again.
      it("does not feed itself when opening the dev tools fails", async () => {
        // The loop this guards runs on the event loop, not on microtasks.
        lumine.window.openDevTools.mock.mockImplementation(
          returns(Promise.reject(new Error("no dev tools"))),
        );
        reject(new Error("first"));
        await wait(100);
        assert.equal(lumine.window.openDevTools.mock.callCount(), 1);
      });

      it("opens the dev tools unless a handler prevents it", () => {
        reject(new Error("shown"));
        assert.ok(lumine.window.openDevTools.mock.callCount() > 0);

        lumine.window.openDevTools.mock.resetCalls();
        willThrowSpy.mock.mockImplementation((event) => event.preventDefault());
        reject(new Error("hidden"));
        assert.equal(lumine.window.openDevTools.mock.callCount(), 0);
      });
    });
  });
});
