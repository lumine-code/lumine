const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const ApplicationDelegate = require("../../src/application-delegate");

describe("ApplicationDelegate", function () {
  it("forwards applied zoom state and removes its IPC listener on disposal", (t) => {
    const { ipcRenderer } = require("electron");
    const delegate = new ApplicationDelegate();
    const callback = t.mock.fn();
    const existing = new Set(ipcRenderer.listeners("did-change-zoom-state"));
    const subscription = delegate.onDidChangeZoomState(callback);
    const listener = ipcRenderer
      .listeners("did-change-zoom-state")
      .find((candidate) => !existing.has(candidate));
    try {
      listener({}, { factor: 1.2, defaultFactor: 1.2 });
      assert.deepEqual(
        callback.mock.calls.map((call) => call.arguments),
        [[{ factor: 1.2, defaultFactor: 1.2 }]],
      );
      subscription.dispose();
      assert.ok(!ipcRenderer.listeners("did-change-zoom-state").includes(listener));
    } finally {
      subscription.dispose();
    }
  });

  it("forwards the applied zoom factor and removes its IPC listener on disposal", (t) => {
    const { ipcRenderer } = require("electron");
    const delegate = new ApplicationDelegate();
    const callback = t.mock.fn();
    const existing = new Set(ipcRenderer.listeners("did-change-zoom-factor"));
    const subscription = delegate.onDidChangeZoomFactor(callback);
    const listener = ipcRenderer
      .listeners("did-change-zoom-factor")
      .find((candidate) => !existing.has(candidate));
    try {
      listener({}, 1.25);
      assert.deepEqual(
        callback.mock.calls.map((call) => call.arguments),
        [[1.25]],
      );
      subscription.dispose();
      assert.ok(!ipcRenderer.listeners("did-change-zoom-factor").includes(listener));
    } finally {
      subscription.dispose();
    }
  });

  describe("shell failures", () => {
    it("reconstructs an Error while preserving the main-process code", async (t) => {
      const delegate = new ApplicationDelegate();
      t.mock.method(
        delegate,
        "invokeApp",
        ((value) => () => {
          return Promise.resolve(value);
        })({
          outcome: "failure",
          error: { message: "Path is unavailable", code: "ENOENT" },
        }),
      );

      let failure;
      try {
        await delegate.openPath("missing");
      } catch (error) {
        failure = error;
      }

      assert.equal(failure instanceof Error, true);
      assert.equal(failure.message, "Path is unavailable");
      assert.equal(failure.code, "ENOENT");
    });
  });

  describe("package resource lifecycle", () => {
    it("acknowledges resource publication before returning to package bootstrap", (t) => {
      const { ipcRenderer } = require("electron");
      const delegate = new ApplicationDelegate();
      const request = {
        action: "add",
        name: "resource-package",
        root: "/package",
        owner: "package-generation",
        generation: "renderer-generation",
      };
      const send = t.mock.method(
        ipcRenderer,
        "sendSync",
        ((value) => () => {
          return value;
        })({ ok: true }),
      );
      delegate.updatePackageResource(request);
      assert.deepEqual(
        send.mock.calls.map((call) => call.arguments),
        [["lumine:package-resource", request]],
      );
    });

    it("reports a rejected resource publication instead of starting an unroutable package", (t) => {
      const { ipcRenderer } = require("electron");
      const delegate = new ApplicationDelegate();
      t.mock.method(
        ipcRenderer,
        "sendSync",
        ((value) => () => {
          return value;
        })({
          error: { message: "Rejected package root" },
        }),
      );
      assert.throws(() => delegate.updatePackageResource({}), { message: "Rejected package root" });
    });
  });

  describe("window unload handshake", () => {
    it("forwards the unload request and identifies its completion reply", async (t) => {
      const { ipcRenderer } = require("electron");
      const delegate = new ApplicationDelegate();
      const request = { id: "unload-request", reason: "close" };
      const callback = t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })(true),
      );
      const existing = new Set(ipcRenderer.listeners("prepare-to-unload"));
      const subscription = delegate.onDidRequestUnload(callback);
      const listener = ipcRenderer
        .listeners("prepare-to-unload")
        .find((candidate) => !existing.has(candidate));
      const send = t.mock.method(ipcRenderer, "send", () => {});
      try {
        await listener({}, request);
        assert.deepEqual(
          callback.mock.calls.map((call) => call.arguments),
          [[request]],
        );
        assert.deepEqual(
          send.mock.calls
            .map((call) => call.arguments)
            .filter(([channel]) => channel === "did-prepare-to-unload"),
          [["did-prepare-to-unload", { id: request.id, approved: true }]],
        );
        subscription.dispose();
        assert.ok(!ipcRenderer.listeners("prepare-to-unload").includes(listener));
      } finally {
        subscription.dispose();
      }
    });

    it("refuses a failed preparation with the same request identity", async (t) => {
      const { ipcRenderer } = require("electron");
      const delegate = new ApplicationDelegate();
      const existing = new Set(ipcRenderer.listeners("prepare-to-unload"));
      const subscription = delegate.onDidRequestUnload(async () => {
        throw new Error("Preparation failed");
      });
      const listener = ipcRenderer
        .listeners("prepare-to-unload")
        .find((candidate) => !existing.has(candidate));
      const send = t.mock.method(ipcRenderer, "send", () => {});
      t.mock.method(console, "error", () => {});
      try {
        await listener({}, { id: "failed-request", reason: "reload" });
        assert.deepEqual(
          send.mock.calls
            .map((call) => call.arguments)
            .filter(([channel]) => channel === "did-prepare-to-unload"),
          [["did-prepare-to-unload", { id: "failed-request", approved: false }]],
        );
      } finally {
        subscription.dispose();
      }
    });

    it("commits the saved session through the fixed window action", async (t) => {
      const delegate = new ApplicationDelegate();
      const invoke = t.mock.method(delegate, "invokeWindow", async () => {});
      await delegate.commitWindowUnload("unload-request");
      assert.deepEqual(
        invoke.mock.calls.map((call) => call.arguments),
        [["commitUnload", "unload-request"]],
      );
    });
  });

  describe("onWillReloadWindow", function () {
    it("observes committed reloads and removes the listener on disposal", function (t) {
      const { ipcRenderer } = require("electron");
      const delegate = new ApplicationDelegate();
      const callback = t.mock.fn();
      const existingListeners = new Set(ipcRenderer.listeners("will-reload-window"));
      const subscription = delegate.onWillReloadWindow(callback);
      const listener = ipcRenderer
        .listeners("will-reload-window")
        .find((candidate) => !existingListeners.has(candidate));
      try {
        listener({});
        assert.equal(callback.mock.callCount(), 1);

        subscription.dispose();
        assert.ok(!ipcRenderer.listeners("will-reload-window").includes(listener));
      } finally {
        subscription.dispose();
      }
    });
  });

  describe("openApplication", function () {
    it("routes GUI launches through the fixed application action and unwraps the PID", async function (t) {
      const delegate = new ApplicationDelegate();
      t.mock.method(
        delegate,
        "invokeApp",
        ((value) => () => {
          return value;
        })(Promise.resolve({ outcome: "success", result: 123 })),
      );
      const args = ["a file.gra", "&literal"];
      const options = { cwd: "/project" };

      assert.equal(await delegate.openApplication("/applications/wingraf", args, options), 123);
      assert.ok(
        delegate.invokeApp.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [
            "openApplication",
            "/applications/wingraf",
            args,
            options,
          ]),
        ),
      );
      await delegate.openApplication("/applications/wingraf");
      assert.ok(
        delegate.invokeApp.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [
            "openApplication",
            "/applications/wingraf",
            [],
            {},
          ]),
        ),
      );
    });

    it("preserves the main-process startup error message and code", async function (t) {
      const delegate = new ApplicationDelegate();
      const error = { message: "Application does not exist", code: "ENOENT" };
      t.mock.method(
        delegate,
        "invokeApp",
        ((value) => () => {
          return value;
        })(Promise.resolve({ outcome: "failure", error })),
      );

      await assert.rejects(delegate.openApplication("/missing/application"), error);
    });
  });

  describe("setSheetOffset", function () {
    it("routes the offset through the fixed window action", async function (t) {
      const applicationDelegate = new ApplicationDelegate();
      t.mock.method(
        applicationDelegate,
        "invokeWindow",
        ((value) => () => {
          return value;
        })(Promise.resolve()),
      );

      await applicationDelegate.setSheetOffset(28);

      assert.ok(
        applicationDelegate.invokeWindow.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, ["setSheetOffset", 28]),
        ),
      );
    });
  });

  describe("project state adoption", function () {
    it("routes reservations and releases through fixed window actions", async function (t) {
      const applicationDelegate = new ApplicationDelegate();
      t.mock.method(
        applicationDelegate,
        "invokeWindow",
        ((value) => () => {
          return value;
        })(Promise.resolve()),
      );

      await applicationDelegate.reserveProjectStateAdoption(["/project"]);
      await applicationDelegate.releaseProjectStateAdoption("reservation-id");

      assert.deepEqual(
        applicationDelegate.invokeWindow.mock.calls.map((call) => call.arguments),
        [
          ["reserveProjectStateAdoption", ["/project"]],
          ["releaseProjectStateAdoption", "reservation-id"],
        ],
      );
    });
  });
});
