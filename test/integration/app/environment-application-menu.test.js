const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const { returns } = require("../../helpers/environment");

describe("Environment application menu", () => {
  describe("native application menu tooltip suppression", () => {
    let suspension;
    const emitVisibility = (visible, windowId) =>
      lumine.applicationDelegate
        .ipcMessageEmitter()
        .emit("did-change-application-menu-visibility", { visible, windowId });

    beforeEach((testContext) => {
      emitVisibility(false);
      suspension = { dispose: testContext.mock.fn() };
      testContext.mock.method(lumine.tooltips, "suspend", returns(suspension));
    });

    afterEach(() => emitVisibility(false));

    it("suspends the focused presentation once and releases that same suspension", (testContext) => {
      const focusedDocument = document.implementation.createHTMLDocument();
      testContext.mock.method(
        lumine.workspace,
        "getFocusedWindow",
        returns({
          getDocument: () => focusedDocument,
        }),
      );
      emitVisibility(true);
      emitVisibility(true);
      assert.deepEqual(globalThis.callArgs(lumine.tooltips.suspend), [[focusedDocument]]);

      lumine.workspace.getFocusedWindow.mock.mockImplementation(() => null);
      emitVisibility(false);
      emitVisibility(false);
      assert.equal(suspension.dispose.mock.callCount(), 1);
    });

    it("uses the main document when the native menu has taken document focus", (testContext) => {
      testContext.mock.method(lumine.workspace, "getFocusedWindow", () => null);
      emitVisibility(true);
      assert.deepEqual(globalThis.callArgs(lumine.tooltips.suspend), [[lumine.document]]);
    });

    it("uses the addressed auxiliary document even when no document has focus", (testContext) => {
      const focusedDocument = document.implementation.createHTMLDocument();
      testContext.mock.method(lumine.workspace, "getFocusedWindow", () => null);
      const presentations = testContext.mock.method(
        lumine.workspace,
        "getWindows",
        returns([{ getId: () => -23, getDocument: () => focusedDocument }]),
      );
      try {
        emitVisibility(true, -23);
        assert.deepEqual(globalThis.callArgs(lumine.tooltips.suspend), [[focusedDocument]]);
      } finally {
        presentations.mock.restore();
      }
    });
  });

  describe("native application menu command targets", () => {
    let original, other, registration, dispatched;
    const visibility = (visible) =>
      lumine.applicationDelegate
        .ipcMessageEmitter()
        .emit("did-change-application-menu-visibility", {
          visible,
          windowId: lumine.workspace.getMainWindow().getId(),
        });

    beforeEach((testContext) => {
      original = document.createElement("button");
      original.className = "native-menu-command-target";
      other = document.createElement("button");
      document.body.append(original, other);
      dispatched = testContext.mock.fn();
      registration = lumine.commands.add(
        ".native-menu-command-target",
        "native-menu-spec:run",
        dispatched,
      );
      original.focus();
    });

    afterEach(() => {
      visibility(false);
      registration.dispose();
      lumine.dispatchApplicationMenuCommand("native-menu-spec:run", null, {
        applicationMenu: true,
      });
      original.remove();
      other.remove();
    });

    it("dispatches at the opening target after menu focus changes and close notification", () => {
      visibility(true);
      other.focus();
      visibility(false);
      const detail = { source: "native-menu" };
      lumine.dispatchApplicationMenuCommand("native-menu-spec:run", detail, {
        applicationMenu: true,
        scope: ".native-menu-command-target",
      });
      assert.equal(dispatched.mock.callCount(), 1);
      const [event] = dispatched.mock.calls.at(-1).arguments;
      assert.equal(event.target, original);
      assert.equal(event.detail, detail);
    });

    it("revalidates scope and registration on that same target before dispatch", () => {
      visibility(true);
      original.className = "changed-context";
      other.focus();
      lumine.dispatchApplicationMenuCommand("native-menu-spec:run", null, {
        applicationMenu: true,
        scope: ".native-menu-command-target",
      });
      assert.equal(dispatched.mock.callCount(), 0);

      original.className = "native-menu-command-target";
      original.focus();
      visibility(false);
      visibility(true);
      registration.dispose();
      lumine.dispatchApplicationMenuCommand("native-menu-spec:run", null, {
        applicationMenu: true,
      });
      assert.equal(dispatched.mock.callCount(), 0);
    });

    it("keeps the addressed document even if another presentation becomes focused", (testContext) => {
      visibility(true);
      const otherDocument = document.implementation.createHTMLDocument();
      testContext.mock.method(
        lumine.workspace,
        "getFocusedWindow",
        returns({
          getDocument: () => otherDocument,
        }),
      );
      lumine.dispatchApplicationMenuCommand("native-menu-spec:run", null, {
        applicationMenu: true,
      });
      assert.equal(dispatched.mock.callCount(), 1);
      assert.equal(dispatched.mock.calls.at(-1).arguments[0].target, original);
    });
  });
});
