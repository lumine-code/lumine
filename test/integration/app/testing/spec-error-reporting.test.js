const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter } = require("@lumine-code/event-kit");
const installSpecErrorReporting = require("../../../../spec/helpers/spec-error-reporting");

describe("Spec error reporting", () => {
  let emitter, environment, reporting, log;

  beforeEach((t) => {
    emitter = new Emitter();
    environment = {
      runtime: { onWillThrowError: (callback) => emitter.on("will-throw-error", callback) },
      window: Object.create({
        openDevTools: t.mock.fn(),
        executeJavaScriptInDevTools: t.mock.fn(),
      }),
    };
    log = t.mock.fn();
  });

  afterEach(() => {
    reporting?.dispose();
    emitter.dispose();
  });

  it("logs headless errors without preventing their delivery", async (t) => {
    reporting = installSpecErrorReporting(environment, { headless: true, log });
    const listener = t.mock.fn();
    emitter.on("will-throw-error", listener);
    const error = new Error("broken renderer");
    const event = {
      message: error.message,
      url: "source.js",
      line: 12,
      column: 3,
      originalError: error,
      preventDefault: t.mock.fn(),
    };

    emitter.emit("will-throw-error", event);

    globalThis.assertCalledWith(log, "Uncaught error during spec run: broken renderer");
    globalThis.assertCalledWith(log, "  at source.js:12:3");
    globalThis.assertCalledWith(log, error.stack);
    globalThis.assertCalledWith(listener, event);
    assert.equal(event.preventDefault.mock.callCount(), 0);
    await assert.doesNotReject(environment.window.openDevTools());
    await assert.doesNotReject(environment.window.executeJavaScriptInDevTools("console"));
    assert.equal(Object.getPrototypeOf(environment.window).openDevTools.mock.callCount(), 0);
    assert.equal(
      Object.getPrototypeOf(environment.window).executeJavaScriptInDevTools.mock.callCount(),
      0,
    );
  });

  it("keeps DevTools available in GUI runs and handles errors without a stack", () => {
    reporting = installSpecErrorReporting(environment, { headless: false, log });
    emitter.emit("will-throw-error", { message: "unknown fault" });
    environment.window.openDevTools();
    environment.window.executeJavaScriptInDevTools("console");

    assert.deepEqual(globalThis.callArgs(log), [
      ["Uncaught error during spec run: unknown fault"],
      ["  at unknown location"],
    ]);
    assert.notEqual(Object.getPrototypeOf(environment.window).openDevTools.mock.callCount(), 0);
    globalThis.assertCalledWith(
      Object.getPrototypeOf(environment.window).executeJavaScriptInDevTools,
      "console",
    );
  });

  it("restores own and inherited methods and removes its observer on disposal", (t) => {
    environment.window.executeJavaScriptInDevTools = t.mock.fn();
    const descriptor = Object.getOwnPropertyDescriptor(
      environment.window,
      "executeJavaScriptInDevTools",
    );
    reporting = installSpecErrorReporting(environment, { headless: true, log });
    reporting.dispose();

    assert.equal(Object.hasOwn(environment.window, "openDevTools"), false);
    assert.deepEqual(
      Object.getOwnPropertyDescriptor(environment.window, "executeJavaScriptInDevTools"),
      descriptor,
    );
    emitter.emit("will-throw-error", { message: "after cleanup" });
    assert.equal(log.mock.callCount(), 0);
  });
});
