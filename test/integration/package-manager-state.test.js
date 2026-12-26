const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { constant } = require("@lumine-code/underscore-plus");
const { PieceTree } = require("../../src/text/model/text-model");
const { portableSessionSnapshot } = require("../../src/buffer/serialized-text");

describe("PackageManager", () => {
  describe("::restoreDocumentStates", () => {
    it("hydrates initialized document owners and replaces detached inactive recovery data", async (t) => {
      const pack = await lumine.packages.activatePackage("package-with-serialization");
      const inactive = lumine.packages.loadPackage("package-with-deactivate");
      inactive.initializeForExternalUse("spec");
      t.mock.method(pack.mainModule, "restoreSessionState");
      t.mock.method(inactive, "restoreSessionState");
      const activate = t.mock.method(lumine.packages, "activatePackage");
      const serialize = t.mock.method(pack, "serializeSessionState");
      lumine.packages.documentStates = { absent: { value: "outgoing" } };
      const incoming = {
        [pack.name]: { someNumber: 42 },
        [inactive.name]: { someNumber: 99 },
        unloaded: { nested: ["incoming"] },
      };
      assert.equal(lumine.packages.restoreDocumentStates(incoming), undefined);
      assert.ok(
        pack.mainModule.restoreSessionState.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [incoming[pack.name]]),
        ),
      );
      assert.equal(pack.mainModule.someNumber, 42);
      assert.deepEqual(globalThis.callArgs(inactive.restoreSessionState), [
        [incoming[inactive.name]],
      ]);
      assert.equal(activate.mock.callCount(), 0);
      assert.equal(serialize.mock.callCount(), 0);
      assert.notEqual(lumine.packages.documentStates, incoming);
      assert.equal(lumine.packages.getDocumentState("absent"), undefined);
      incoming.unloaded.nested.push("mutated");
      assert.deepEqual(lumine.packages.getDocumentState("unloaded"), { nested: ["incoming"] });
      assert.equal(lumine.packages.getActivePackage(pack.name), pack);
    });

    it("resets omitted namespaces and propagates failures to the restoration caller", async (t) => {
      const pack = await lumine.packages.activatePackage("package-with-serialization");
      t.mock.method(pack.mainModule, "restoreSessionState");
      lumine.packages.restoreDocumentStates({ [pack.name]: null });
      globalThis.assertCalledWith(pack.mainModule.restoreSessionState, {});
      pack.mainModule.restoreSessionState.mock.mockImplementation(() => {
        throw new Error("Restore failed");
      });
      assert.throws(() => lumine.packages.restoreDocumentStates({}), { message: "Restore failed" });
    });

    it("rejects asynchronous document hydration instead of allowing a partial restore", async (t) => {
      const pack = await lumine.packages.activatePackage("package-with-serialization");
      t.mock.method(pack.mainModule, "restoreSessionState", async () => undefined);
      assert.throws(
        () => lumine.packages.restoreDocumentStates({}),
        (error) => error instanceof TypeError && /must be synchronous/.test(error.message),
      );
    });

    it("skips uninitialized packages while replacing the state they will receive", (t) => {
      const pack = lumine.packages.loadPackage("package-with-serialization");
      t.mock.method(pack, "restoreSessionState");
      lumine.packages.restoreDocumentStates({ [pack.name]: { someNumber: 99 } });
      assert.equal(pack.restoreSessionState.mock.callCount(), 0);
      pack.initializeForExternalUse("spec");
      assert.equal(pack.mainModule.someNumber, 99);
    });

    it("skips a package generation withdrawn by an earlier recovery hook", async (t) => {
      const first = await lumine.packages.activatePackage("package-with-serialization");
      const second = await lumine.packages.activatePackage("package-with-deactivate");
      let withdrawn = false;
      const getLoadedPackage = lumine.packages.getLoadedPackage.bind(lumine.packages);
      t.mock.method(lumine.packages, "getLoadedPackage", (name) =>
        withdrawn && name === second.name ? undefined : getLoadedPackage(name),
      );
      t.mock.method(first.mainModule, "restoreSessionState", () => {
        withdrawn = true;
      });
      t.mock.method(second, "restoreSessionState");
      lumine.packages.restoreDocumentStates({});
      assert.notEqual(first.mainModule.restoreSessionState.mock.callCount(), 0);
      assert.equal(second.restoreSessionState.mock.callCount(), 0);
      withdrawn = false;
    });
  });

  describe("::serializeSessionState", () => {
    it("does not serialize packages that threw an error during activation", async (t) => {
      t.mock.method(lumine.window, "isSpecMode", () => false);
      t.mock.method(console, "warn", () => {});

      const badPack = lumine.packages.loadPackage("package-that-throws-on-activate");
      await assert.rejects(lumine.packages.activatePackage("package-that-throws-on-activate"));
      t.mock.method(badPack.mainModule, "serializeSessionState");

      lumine.packages.serializeSessionState();
      assert.equal(badPack.mainModule.serializeSessionState.mock.callCount(), 0);
    });

    it("rejects an incomplete snapshot when a package cannot serialize", async (t) => {
      const broken = await lumine.packages.activatePackage("package-with-serialize-error");
      await lumine.packages.activatePackage("package-with-serialization");
      assert.throws(() => lumine.packages.serializeSessionState());
      assert.equal(lumine.packages.documentStates["package-with-serialize-error"], undefined);
      t.mock.method(broken.mainModule, "serializeSessionState", constant({ recovered: true }));
      lumine.packages.serializeSessionState();
      assert.deepEqual(lumine.packages.documentStates["package-with-serialization"], {
        someNumber: 1,
      });
    });

    it("captures initialized inactive owners and detaches earlier snapshots", () => {
      const pack = lumine.packages.loadPackage("package-with-serialization");
      pack.initializeForExternalUse("spec");
      pack.mainModule.someNumber = 7;
      lumine.packages.setDocumentState("unloaded", { nested: ["saved"] });
      const outgoing = lumine.packages.serializeSessionState();
      assert.deepEqual(outgoing[pack.name], { someNumber: 7 });
      pack.mainModule.someNumber = 9;
      lumine.packages.getDocumentState("unloaded").nested.push("later");
      const current = lumine.packages.serializeSessionState();
      assert.deepEqual(current[pack.name], { someNumber: 9 });
      assert.deepEqual(outgoing[pack.name], { someNumber: 7 });
      assert.deepEqual(outgoing.unloaded, { nested: ["saved"] });
      assert.notEqual(outgoing, lumine.packages.documentStates);
    });

    it("keeps package document text roots through capture and portable restoration", (t) => {
      const pack = lumine.packages.loadPackage("package-with-serialization");
      pack.initializeForExternalUse("spec");
      const content = "unsaved notebook source\r\n".repeat(2000);
      const text = new PieceTree(content);
      const state = { cells: [{ sourceSnapshot: text }] };
      t.mock.method(pack, "serializeSessionState", () => state);

      const outgoing = lumine.packages.serializeSessionState();
      assert.notEqual(outgoing[pack.name], state);
      assert.equal(outgoing[pack.name].cells[0].sourceSnapshot, text);

      const portable = JSON.parse(JSON.stringify(portableSessionSnapshot(outgoing)));
      assert.equal(portable[pack.name].cells[0].sourceSnapshot.type, "LumineText");
      const restore = t.mock.method(pack, "restoreSessionState", () => {});
      lumine.packages.restoreDocumentStates(portable);

      const [restored] = restore.mock.calls[0].arguments;
      const restoredText = restored.cells[0].sourceSnapshot;
      assert.equal(restoredText instanceof PieceTree, true);
      assert.equal(restoredText.toString(), content);
      assert.equal(lumine.packages.getDocumentState(pack.name), restored);
    });
  });

  describe("::deactivatePackage() serialization", () => {
    it("honors the public serialize option", async (t) => {
      const pack = await lumine.packages.activatePackage("package-with-serialization");
      t.mock.method(pack.mainModule, "serializeSessionState");

      await lumine.packages.deactivatePackage(pack.name, { serialize: false });

      assert.equal(pack.mainModule.serializeSessionState.mock.callCount(), 0);
    });
  });
});
