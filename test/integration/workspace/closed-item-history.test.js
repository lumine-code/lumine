"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { copyableElement } = require("../../../spec/helpers/pane-item-fixtures");

function itemFor(uri) {
  const item = copyableElement();
  item.getURI = () => uri;
  return item;
}

describe("Closed item history", () => {
  it("uses a private copy even when the session snapshot is frozen", async () => {
    const { workspace } = lumine;
    const uri = "history://saved";
    const saved = Object.freeze([uri]);
    const opener = workspace.addOpener((requested) =>
      requested === uri ? itemFor(uri) : undefined,
    );
    try {
      workspace.deserialize({ destroyedItemURIs: saved });
      const opened = await workspace.reopenItem();
      assert.equal(opened.getURI(), uri);
      assert.deepEqual(saved, [uri]);
      assert.deepEqual(workspace.serialize().destroyedItemURIs, []);
    } finally {
      opener.dispose();
    }
  });

  it("does not append outgoing tabs to the incoming layout or its snapshot", () => {
    const { workspace } = lumine;
    const state = workspace.serialize();
    state.destroyedItemURIs = ["history://incoming"];
    workspace.getCenter().getActivePane().addItem(itemFor("history://outgoing"));
    workspace.deserialize(state, lumine.deserializers, { locations: ["center"] });
    assert.deepEqual(workspace.serialize().destroyedItemURIs, ["history://incoming"]);
    assert.deepEqual(state.destroyedItemURIs, ["history://incoming"]);
  });

  it("keeps the active history if a removal listener refuses a replacement layout", () => {
    const { workspace } = lumine;
    const state = workspace.serialize();
    state.destroyedItemURIs = ["history://incoming"];
    workspace.deserialize({ destroyedItemURIs: ["history://current"] });
    const pane = workspace.getCenter().getActivePane();
    pane.addItem(itemFor("history://outgoing"));
    const failure = new Error("Cannot detach");
    const stop = pane.onWillRemoveItem(() => {
      throw failure;
    });
    try {
      assert.throws(
        () => workspace.deserialize(state, lumine.deserializers, { locations: ["center"] }),
        (error) => error === failure,
      );
      assert.deepEqual(workspace.serialize().destroyedItemURIs, ["history://current"]);
    } finally {
      stop.dispose();
    }
  });

  for (const guarded of [true, false]) {
    it(`does not overwrite a nested restore ${guarded ? "with" : "without"} a caller guard`, () => {
      const { workspace } = lumine;
      const state = workspace.serialize();
      state.destroyedItemURIs = ["history://obsolete"];
      const item = itemFor("history://outgoing");
      let retired = false;
      item.destroy = () => {
        retired = true;
        workspace.deserialize({ destroyedItemURIs: ["history://new"] });
      };
      workspace.getCenter().getActivePane().addItem(item);
      const failure = new Error("Superseded");
      const guard = guarded
        ? () => {
            if (retired) throw failure;
          }
        : undefined;
      assert.throws(
        () => workspace.deserialize(state, lumine.deserializers, { locations: ["center"] }, guard),
        (error) => (guarded ? error === failure : error.code === "ABORT_ERR"),
      );
      assert.deepEqual(workspace.serialize().destroyedItemURIs, ["history://new"]);
      assert.deepEqual(state.destroyedItemURIs, ["history://obsolete"]);
    });
  }

  it("retains a URI while a project switch prevents opening it", async () => {
    const { workspace } = lumine;
    const target = "history://deferred";
    workspace.deserialize({ destroyedItemURIs: [target] });
    const lock = workspace.beginProjectStateChange();
    try {
      assert.ok((await workspace.reopenItem()) === undefined, "opening is blocked");
      assert.deepEqual(workspace.serialize().destroyedItemURIs, [target]);
    } finally {
      lock.dispose();
    }
  });

  it("skips a previously reopened URI when an older session had duplicate entries", async () => {
    const { workspace } = lumine;
    const first = "history://first";
    const second = "history://second";
    const opener = workspace.addOpener((uri) =>
      uri.startsWith("history://") ? itemFor(uri) : undefined,
    );
    try {
      workspace.deserialize({ destroyedItemURIs: [first, second, second] });
      await workspace.open(second);
      const reopened = await workspace.reopenItem();
      assert.equal(reopened.getURI(), first);
    } finally {
      opener.dispose();
    }
  });
});
