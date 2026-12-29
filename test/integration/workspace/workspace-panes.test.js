const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const TextEditor = require("../../../src/editor/text-editor");
const Environment = require("../../../src/app/renderer/environment");
const { useStoredLocations, temporaryFile } = require("../../helpers/workspace");

describe("Workspace", () => {
  let workspace;
  beforeEach(() => {
    workspace = lumine.workspace;
  });

  describe("finding items in the workspace", () => {
    it("can identify the pane and pane container for a given item or URI", () => {
      const uri = "lumine://test-pane-for-item";
      const item = {
        canCopy: () => false,
        getAllowedLocations: () => ["center", "left"],
        element: document.createElement("div"),
        getURI() {
          return uri;
        },
      };

      lumine.workspace.getActivePane().activateItem(item);
      assert.equal(
        lumine.workspace.paneForItem(item),
        lumine.workspace.getCenter().getActivePane(),
      );
      assert.equal(lumine.workspace.paneContainerForItem(item), lumine.workspace.getCenter());
      assert.equal(lumine.workspace.paneForURI(uri), lumine.workspace.getCenter().getActivePane());
      assert.equal(lumine.workspace.paneContainerForURI(uri), lumine.workspace.getCenter());

      lumine.workspace.getActivePane().destroyActiveItem();
      lumine.workspace.getLeftDock().getActivePane().activateItem(item);
      assert.equal(
        lumine.workspace.paneForItem(item),
        lumine.workspace.getLeftDock().getActivePane(),
      );
      assert.equal(lumine.workspace.paneContainerForItem(item), lumine.workspace.getLeftDock());
      assert.equal(
        lumine.workspace.paneForURI(uri),
        lumine.workspace.getLeftDock().getActivePane(),
      );
      assert.equal(lumine.workspace.paneContainerForURI(uri), lumine.workspace.getLeftDock());
    });
  });

  describe("::hide(uri)", () => {
    let item;
    const URI = "lumine://hide-test";

    beforeEach(() => {
      const el = document.createElement("div");
      item = {
        canCopy: () => false,
        getTitle: () => "Item",
        getElement: () => el,
        getURI: () => URI,
        getAllowedLocations: () => ["center", "left"],
      };
    });

    it("keeps its Boolean result and reports asynchronous close failures", async (t) => {
      workspace.getActivePane().addItem(item);
      const error = new Error("close hook failed");
      const addError = t.mock.method(lumine.notifications, "addError", () => {});
      const subscription = workspace.onWillDestroyPaneItem(() => Promise.reject(error));
      try {
        assert.equal(workspace.hide(item), true);
        await new Promise((resolve) => setImmediate(resolve));

        assert.notEqual(workspace.paneForItem(item), undefined);
        assert.deepEqual(globalThis.callArgs(addError), [
          [
            "Unable to close workspace item",
            {
              detail: error.message,
              stack: error.stack,
            },
          ],
        ]);
      } finally {
        subscription.dispose();
      }
    });

    describe("when called with a URI", () => {
      it("if the item for the given URI is in the center, removes it", () => {
        const pane = lumine.workspace.getActivePane();
        pane.addItem(item);
        lumine.workspace.hide(URI);
        assert.equal(pane.getItems().length, 0);
      });

      it("if the item for the given URI is in a dock, hides the dock", () => {
        const dock = lumine.workspace.getLeftDock();
        const pane = dock.getActivePane();
        pane.addItem(item);
        dock.activate();
        assert.equal(dock.isVisible(), true);
        const itemFound = lumine.workspace.hide(URI);
        assert.equal(itemFound, true);
        assert.equal(dock.isVisible(), false);
      });
    });

    describe("when called with an item", () => {
      it("if the item is in the center, removes it", () => {
        const pane = lumine.workspace.getActivePane();
        pane.addItem(item);
        lumine.workspace.hide(item);
        assert.equal(pane.getItems().length, 0);
      });

      it("if the item is in a dock, hides the dock", () => {
        const dock = lumine.workspace.getLeftDock();
        const pane = dock.getActivePane();
        pane.addItem(item);
        dock.activate();
        assert.equal(dock.isVisible(), true);
        const itemFound = lumine.workspace.hide(item);
        assert.equal(itemFound, true);
        assert.equal(dock.isVisible(), false);
      });
    });
  });

  describe("persistent items during layout changes", () => {
    let environment, isolatedWorkspace;

    beforeEach(() => {
      environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
      isolatedWorkspace = environment.workspace;
    });

    afterEach(() => {
      return environment.destroy();
    });

    const buildItem = (title, persistent = false) => {
      let destroyed = false;
      return {
        canCopy: () => false,
        element: document.createElement("div"),
        getTitle: () => title,
        isPersistentDockItem: () => persistent,
        isDestroyed: () => destroyed,
        destroy: mock.fn(() => (destroyed = true)),
      };
    };

    const runLayoutChange = (operation) => {
      if (operation === "clear") return isolatedWorkspace.clear({ locations: ["center"] });
      if (operation === "prepared clear") {
        return isolatedWorkspace
          .prepareToClear({ locations: ["center"] })
          .then((plan) => plan.clear());
      }
      const state = isolatedWorkspace.serialize();
      return Promise.resolve().then(() =>
        isolatedWorkspace.deserialize(state, environment.deserializers, { locations: ["center"] }),
      );
    };

    it("checks the transition guard before detaching or destroying any item", async (t) => {
      const pane = isolatedWorkspace.getCenter().getActivePane();
      const persistent = buildItem("Persistent item", true);
      pane.addItem(persistent);
      const destroyItem = t.mock.method(pane, "destroyItem");
      const cancelled = Object.assign(new Error("Transition cancelled"), { code: "ABORT_ERR" });

      await assert.rejects(
        isolatedWorkspace.clear({ locations: ["center"] }, () => {
          throw cancelled;
        }),
        (thrown) => thrown === cancelled,
      );

      assert.equal(pane.isDestroyed(), false);
      const items = pane.getItems();
      assert.equal(items.length, 1);
      assert.equal(items[0], persistent);
      assert.equal(destroyItem.mock.callCount(), 0);
      assert.equal(persistent.destroy.mock.callCount(), 0);
    });

    it("keeps an item if an async close listener cancels the layout change", async () => {
      const pane = isolatedWorkspace.getCenter().getActivePane();
      const item = buildItem("Still open");
      pane.addItem(item);
      const controller = new AbortController();
      const subscription = pane.onWillDestroyItem(async () => {
        await Promise.resolve();
        controller.abort();
      });
      try {
        await assert.rejects(
          isolatedWorkspace.clear({ locations: ["center"] }, () =>
            controller.signal.throwIfAborted(),
          ),
          (error) => error === controller.signal.reason,
        );
        assert.equal(item.destroy.mock.callCount(), 0);
        assert.equal(isolatedWorkspace.paneForItem(item), pane);
      } finally {
        subscription.dispose();
      }
    });

    it("retires pending closes when another close fails and the layout recovers", async (t) => {
      const pane = isolatedWorkspace.getCenter().getActivePane();
      const persistent = buildItem("Persistent", true);
      const failing = buildItem("Failing");
      const late = buildItem("Pending");
      for (const item of [persistent, failing, late]) pane.addItem(item);
      const closing = t.mock.method(pane, "destroyItem");
      const pending = Promise.withResolvers();
      const error = new Error("Cannot close");
      const subscription = pane.onWillDestroyItem(({ item }) => {
        if (item === failing) throw error;
        if (item === late) return pending.promise;
      });
      try {
        await assert.rejects(
          isolatedWorkspace.clear({ locations: ["center"] }),
          (e) => e === error,
        );
        assert.equal(isolatedWorkspace.paneForItem(persistent), pane);
        pending.resolve();
        const lateClose = closing.mock.calls.find((call) => call.arguments[0] === late);
        assert.equal(await lateClose.result, false);
        assert.equal(isolatedWorkspace.paneForItem(late), pane);
        assert.equal(late.destroy.mock.callCount(), 0);
      } finally {
        pending.resolve();
        subscription.dispose();
      }
    });

    it("stops a synchronous restore when the first outgoing item cancels it", () => {
      const pane = isolatedWorkspace.getCenter().getActivePane();
      const first = buildItem("First");
      const second = buildItem("Second");
      const controller = new AbortController();
      first.destroy = mock.fn(() => controller.abort());
      pane.addItem(first);
      pane.addItem(second);
      const state = isolatedWorkspace.serialize();
      assert.throws(
        () =>
          isolatedWorkspace.deserialize(
            state,
            environment.deserializers,
            { locations: ["center"] },
            () => controller.signal.throwIfAborted(),
          ),
        (error) => error === controller.signal.reason,
      );
      assert.equal(first.destroy.mock.callCount(), 1);
      assert.equal(second.destroy.mock.callCount(), 0);
      assert.equal(isolatedWorkspace.paneForItem(second), pane);
    });

    it("rejects a stale prepared clear before detaching persistent items", async () => {
      const pane = isolatedWorkspace.getCenter().getActivePane();
      const persistent = buildItem("Persistent", true);
      const outgoing = buildItem("Outgoing");
      pane.addItem(persistent);
      pane.addItem(outgoing);
      const plan = await isolatedWorkspace.prepareToClear({ locations: ["center"] });
      plan.assertReady();
      const incoming = buildItem("Incoming");
      pane.addItem(incoming);
      const before = pane.getItems();
      assert.throws(plan.assertReady, /workspace changed/);
      assert.throws(plan.clear, /workspace changed/);
      assert.deepEqual(pane.getItems(), before);
      for (const item of pane.getItems()) assert.equal(item.destroy.mock.callCount(), 0);
    });

    for (const adoptPersistentItem of [false, true]) {
      it(`preserves the replacement pane and ${adoptPersistentItem ? "its adopted persistent item" : "disposes detached old items"} after cancellation during clear`, async (t) => {
        const oldPane = isolatedWorkspace.getCenter().getActivePane();
        const persistent = buildItem("Persistent item", true);
        const outgoing = buildItem("Outgoing item");
        oldPane.addItem(persistent);
        oldPane.addItem(outgoing);
        let release;
        const destroying = new Promise((resolve) => (release = resolve));
        t.mock.method(oldPane, "destroyItem", () => destroying);
        const cancelled = Object.assign(new Error("Transition cancelled"), { code: "ABORT_ERR" });
        let current = true;
        const assertCurrent = () => {
          if (!current) throw cancelled;
        };
        const clearing = isolatedWorkspace.clear({ locations: ["center"] }, assertCurrent);
        const rejected = assert.rejects(clearing, (thrown) => thrown === cancelled);
        const { canDestroy } = oldPane.destroyItem.mock.calls[0].arguments[2];
        globalThis.assertCalledWith(oldPane.destroyItem, outgoing, true, { canDestroy });
        assert.equal(canDestroy(), true);
        assert.equal(isolatedWorkspace.paneForItem(persistent), undefined);

        current = false;
        assert.throws(canDestroy, (error) => error === cancelled);
        isolatedWorkspace.reset(environment.packages);
        const newPane = isolatedWorkspace.getCenter().getActivePane();
        const incoming = buildItem("New generation item");
        if (adoptPersistentItem) newPane.addItem(persistent);
        newPane.addItem(incoming);
        isolatedWorkspace.closedItems.restore(["new-generation-history"]);
        release(true);
        await rejected;

        assert.notEqual(newPane, oldPane);
        assert.equal(newPane.isDestroyed(), false);
        assert.ok(newPane.getItems().includes(incoming));
        assert.equal(incoming.destroy.mock.callCount(), 0);
        assert.deepEqual(isolatedWorkspace.closedItems.serialize(), ["new-generation-history"]);
        if (adoptPersistentItem) {
          assert.equal(isolatedWorkspace.paneForItem(persistent), newPane);
          assert.equal(persistent.destroy.mock.callCount(), 0);
        } else {
          assert.equal(isolatedWorkspace.paneForItem(persistent), undefined);
          assert.equal(persistent.destroy.mock.callCount(), 1);
        }
      });
    }

    it("reattaches persistent items when destruction fails in the current generation", async (t) => {
      const pane = isolatedWorkspace.getCenter().getActivePane();
      const persistent = buildItem("Persistent item", true);
      const outgoing = buildItem("Outgoing item");
      pane.addItem(persistent);
      pane.addItem(outgoing);
      const error = new Error("Item destruction failed");
      const destruction = Promise.reject(error);
      t.mock.method(pane, "destroyItem", () => destruction);

      await assert.rejects(
        isolatedWorkspace.clear({ locations: ["center"] }),
        (thrown) => thrown === error,
      );

      assert.equal(isolatedWorkspace.paneForItem(persistent), pane);
      assert.equal(persistent.destroy.mock.callCount(), 0);
      assert.equal(pane.isDestroyed(), false);
    });

    for (const operation of ["clear", "prepared clear", "deserialize"]) {
      it(`recovers partially detached items when a ${operation} removal observer throws`, async () => {
        const pane = isolatedWorkspace.getCenter().getActivePane();
        const first = buildItem("First persistent item", true);
        const second = buildItem("Second persistent item", true);
        pane.addItem(first);
        pane.addItem(second);
        const failure = Object.freeze(new Error("Removal observer failed"));
        const subscription = pane.onWillRemoveItem(({ item }) => {
          if (item === second) throw failure;
        });
        try {
          await assert.rejects(runLayoutChange(operation), (thrown) => thrown === failure);

          assert.ok(isolatedWorkspace.getPaneItems().includes(first));
          assert.ok(isolatedWorkspace.getPaneItems().includes(second));
          assert.equal(first.destroy.mock.callCount(), 0);
          assert.equal(second.destroy.mock.callCount(), 0);
          assert.equal(pane.isDestroyed(), false);
        } finally {
          subscription.dispose();
        }
      });

      for (const adoptFirst of [false, true]) {
        it(`cancels ${operation} after reset during detachment and ${adoptFirst ? "preserves an adopted item" : "disposes its detached orphan"}`, async () => {
          const oldPane = isolatedWorkspace.getCenter().getActivePane();
          const first = buildItem("First persistent item", true);
          const second = buildItem("Second persistent item", true);
          oldPane.addItem(first);
          oldPane.addItem(second);
          const incoming = buildItem("New generation item");
          let newPane;
          const subscription = oldPane.onWillRemoveItem(({ item }) => {
            if (item !== second) return;
            isolatedWorkspace.reset(environment.packages);
            newPane = isolatedWorkspace.getCenter().getActivePane();
            if (adoptFirst) newPane.addItem(first);
            newPane.addItem(incoming);
            isolatedWorkspace.closedItems.restore(["new-generation-history"]);
          });
          try {
            const failure = await runLayoutChange(operation).catch((error) => error);

            assert.equal(failure.code, "ABORT_ERR");
            assert.equal(newPane.isDestroyed(), false);
            assert.ok(newPane.getItems().includes(incoming));
            assert.equal(incoming.destroy.mock.callCount(), 0);
            assert.deepEqual(isolatedWorkspace.closedItems.serialize(), ["new-generation-history"]);
            if (adoptFirst) {
              assert.equal(isolatedWorkspace.paneForItem(first), newPane);
              assert.equal(first.destroy.mock.callCount(), 0);
            } else {
              assert.equal(isolatedWorkspace.paneForItem(first), undefined);
              assert.equal(first.destroy.mock.callCount(), 1);
            }
            assert.equal(second.destroy.mock.callCount(), 1);
          } finally {
            subscription.dispose();
          }
        });
      }

      it(`preserves ${operation} removal and orphan cleanup failures in order`, async (t) => {
        const oldPane = isolatedWorkspace.getCenter().getActivePane();
        const first = buildItem("First persistent item", true);
        const second = buildItem("Second persistent item", true);
        oldPane.addItem(first);
        oldPane.addItem(second);
        const primary = Object.freeze(new Error("Removal observer failed"));
        const cleanup = new Error("Orphan disposal failed");
        const destroyFirst = first.destroy;
        first.destroy = t.mock.fn(() => {
          destroyFirst();
          throw cleanup;
        });
        const incoming = buildItem("New generation item");
        let newPane;
        const subscription = oldPane.onWillRemoveItem(({ item }) => {
          if (item !== second) return;
          isolatedWorkspace.reset(environment.packages);
          newPane = isolatedWorkspace.getCenter().getActivePane();
          newPane.addItem(incoming);
          throw primary;
        });
        try {
          const failure = await runLayoutChange(operation).catch((error) => error);

          assert.equal(failure instanceof AggregateError, true);
          assert.equal(failure.errors.length, 2);
          assert.equal(failure.errors[0], primary);
          assert.equal(failure.errors[1], cleanup);
          assert.equal(failure.cause, primary);
          assert.equal(first.destroy.mock.callCount(), 1);
          assert.equal(first.isDestroyed(), true);
          assert.equal(second.destroy.mock.callCount(), 1);
          assert.equal(newPane.isDestroyed(), false);
          const items = newPane.getItems();
          assert.equal(items.length, 1);
          assert.equal(items[0], incoming);
          assert.equal(incoming.destroy.mock.callCount(), 0);
        } finally {
          subscription.dispose();
        }
      });
    }

    for (const transition of ["reset", "destroy"]) {
      it(`does not build an editor from a shared buffer after workspace ${transition}`, async (t) => {
        const buffer = new TextBuffer({
          text: "Shared buffer",
          fileWatchClient: environment.fileWatchClient,
        });
        buffer.retain();
        environment.project.addBuffer(buffer);
        const destroy = t.mock.method(buffer, "destroy");
        const build = t.mock.method(environment.textEditorFactory, "build");
        let resolveBuffer, started;
        const entered = new Promise((resolve) => (started = resolve));
        const loading = new Promise((resolve) => (resolveBuffer = resolve));
        t.mock.method(environment.project, "bufferForPath", () => {
          started();
          return loading;
        });
        const opening = isolatedWorkspace.open(__filename);
        await entered;
        if (transition === "destroy") environment.destroy();
        else isolatedWorkspace.reset(environment.packages);
        const destructionCount = destroy.mock.callCount();
        resolveBuffer(buffer);
        try {
          assert.equal(await opening, undefined);
          assert.equal(build.mock.callCount(), 0);
          assert.equal(destroy.mock.callCount(), destructionCount);
          if (transition === "reset") {
            assert.equal(buffer.isDestroyed(), false);
            assert.ok(environment.project.getBuffers().includes(buffer));
            assert.deepEqual(isolatedWorkspace.getPaneItems(), []);
          }
        } finally {
          buffer.release();
        }
      });
    }

    it("preserves an editor factory failure for a live open without destroying its shared buffer", async (t) => {
      const buffer = new TextBuffer({
        text: "Shared buffer",
        fileWatchClient: environment.fileWatchClient,
      });
      buffer.retain();
      environment.project.addBuffer(buffer);
      const failure = Object.freeze(new Error("Editor construction failed"));
      const build = t.mock.method(environment.textEditorFactory, "build", () => {
        throw failure;
      });
      const destroy = t.mock.method(buffer, "destroy");
      const loadedBuffer = Promise.resolve(buffer);
      t.mock.method(environment.project, "bufferForPath", () => loadedBuffer);
      try {
        await assert.rejects(isolatedWorkspace.open(__filename), (thrown) => thrown === failure);

        assert.equal(build.mock.callCount(), 1);
        assert.equal(buffer.isDestroyed(), false);
        assert.equal(destroy.mock.callCount(), 0);
      } finally {
        buffer.release();
      }
    });
  });

  describe("::toggle(itemOrUri)", () => {
    it("waits for an asynchronous center-item close hook", async () => {
      const editor = await workspace.open();
      let release;
      const closingGate = new Promise((resolve) => (release = resolve));
      const subscription = workspace.onWillDestroyPaneItem(() => closingGate);
      try {
        let settled = false;
        const closing = workspace.toggle(editor).then(() => (settled = true));
        await Promise.resolve();

        assert.equal(settled, false);
        assert.notEqual(workspace.paneForItem(editor), undefined);
        release();
        await closing;
        assert.equal(editor.isDestroyed(), true);
      } finally {
        release();
        subscription.dispose();
      }
    });

    it("resolves to false when a center-item close is prevented", async () => {
      const editor = await workspace.open();
      const subscription = workspace.onWillDestroyPaneItem((event) => event.prevent());
      try {
        assert.equal(await workspace.toggle(editor), false);
        assert.notEqual(workspace.paneForItem(editor), undefined);
        assert.equal(editor.isDestroyed(), false);
      } finally {
        subscription.dispose();
      }
    });

    it("resolves to false when saving is cancelled", async (t) => {
      const editor = await workspace.open(temporaryFile(t));
      editor.shouldPromptToSave.mock.restore();
      lumine.config.set("core.promptOnCloseDirtyBuffer", true);
      editor.setText("Unsaved changes");
      const confirm = t.mock.method(lumine.applicationDelegate, "confirm", async () => 1);

      assert.equal(editor.shouldPromptToSave(), true);
      assert.equal(await workspace.toggle(editor), false);
      assert.notEqual(confirm.mock.callCount(), 0);
      assert.notEqual(workspace.paneForItem(editor), undefined);
      assert.equal(editor.isDestroyed(), false);
    });

    it("rejects when a center-item close hook fails", async () => {
      const editor = await workspace.open();
      const error = new Error("close hook failed");
      const subscription = workspace.onWillDestroyPaneItem(() => Promise.reject(error));
      try {
        await assert.rejects(workspace.toggle(editor), (thrown) => thrown === error);
        assert.notEqual(workspace.paneForItem(editor), undefined);
      } finally {
        subscription.dispose();
      }
    });

    describe("when the location resolves to a dock", () => {
      it("adds or shows the item and its dock if it is not currently visible, and otherwise hides the containing dock", async () => {
        const item1 = {
          canCopy: () => false,
          getDefaultLocation() {
            return "left";
          },
          getElement() {
            return (this.element = document.createElement("div"));
          },
        };

        const item2 = {
          canCopy: () => false,
          getDefaultLocation() {
            return "left";
          },
          getElement() {
            return (this.element = document.createElement("div"));
          },
        };

        const dock = workspace.getLeftDock();
        assert.equal(dock.isVisible(), false);

        await workspace.toggle(item1);
        assert.equal(dock.isVisible(), true);
        assert.equal(dock.getActivePaneItem(), item1);

        await workspace.toggle(item2);
        assert.equal(dock.isVisible(), true);
        assert.equal(dock.getActivePaneItem(), item2);

        await workspace.toggle(item1);
        assert.equal(dock.isVisible(), true);
        assert.equal(dock.getActivePaneItem(), item1);

        await workspace.toggle(item1);
        assert.equal(dock.isVisible(), false);
        assert.equal(dock.getActivePaneItem(), item1);

        await workspace.toggle(item2);
        assert.equal(dock.isVisible(), true);
        assert.equal(dock.getActivePaneItem(), item2);
      });
    });

    describe("when the location resolves to the center", () => {
      it("adds or shows the item if it is not currently the active pane item, and otherwise removes the item", async () => {
        const item1 = {
          canCopy: () => false,
          getDefaultLocation() {
            return "center";
          },
          getElement() {
            return (this.element = document.createElement("div"));
          },
        };

        const item2 = {
          canCopy: () => false,
          getDefaultLocation() {
            return "center";
          },
          getElement() {
            return (this.element = document.createElement("div"));
          },
        };

        assert.equal(workspace.getActivePaneItem(), undefined);
        await workspace.toggle(item1);
        assert.equal(workspace.getActivePaneItem(), item1);
        await workspace.toggle(item2);
        assert.equal(workspace.getActivePaneItem(), item2);
        await workspace.toggle(item1);
        assert.equal(workspace.getActivePaneItem(), item1);
        await workspace.toggle(item1);
        assert.equal(workspace.paneForItem(item1), undefined);
        assert.equal(workspace.getActivePaneItem(), item2);
      });
    });
  });

  describe("active pane containers", () => {
    it("maintains the active pane and item globally across active pane containers", () => {
      const leftDock = workspace.getLeftDock();
      const leftItem1 = {
        getAllowedLocations: () => ["left"],
        canCopy: () => false,
        element: document.createElement("div"),
      };
      const leftItem2 = {
        getAllowedLocations: () => ["left"],
        canCopy: () => false,
        element: document.createElement("div"),
      };
      const leftItem3 = {
        getAllowedLocations: () => ["left"],
        canCopy: () => false,
        element: document.createElement("div"),
      };
      const leftPane1 = leftDock.getActivePane();
      leftPane1.addItems([leftItem1, leftItem2]);
      const leftPane2 = leftPane1.splitDown({ items: [leftItem3] });

      const rightDock = workspace.getRightDock();
      const rightItem1 = {
        getAllowedLocations: () => ["right"],
        canCopy: () => false,
        element: document.createElement("div"),
      };
      const rightItem2 = {
        getAllowedLocations: () => ["right"],
        canCopy: () => false,
        element: document.createElement("div"),
      };
      const rightItem3 = {
        getAllowedLocations: () => ["right"],
        canCopy: () => false,
        element: document.createElement("div"),
      };
      const rightPane1 = rightDock.getActivePane();
      rightPane1.addItems([rightItem1, rightItem2]);
      const rightPane2 = rightPane1.splitDown({ items: [rightItem3] });

      const bottomDock = workspace.getBottomDock();
      const bottomItem1 = {
        getAllowedLocations: () => ["bottom"],
        canCopy: () => false,
        element: document.createElement("div"),
      };
      const bottomItem2 = {
        getAllowedLocations: () => ["bottom"],
        canCopy: () => false,
        element: document.createElement("div"),
      };
      const bottomItem3 = {
        getAllowedLocations: () => ["bottom"],
        canCopy: () => false,
        element: document.createElement("div"),
      };
      const bottomPane1 = bottomDock.getActivePane();
      bottomPane1.addItems([bottomItem1, bottomItem2]);
      const bottomPane2 = bottomPane1.splitDown({ items: [bottomItem3] });

      const center = workspace.getCenter();
      const centerItem1 = { canCopy: () => false, element: document.createElement("div") };
      const centerItem2 = { canCopy: () => false, element: document.createElement("div") };
      const centerItem3 = { canCopy: () => false, element: document.createElement("div") };
      const centerPane1 = center.getActivePane();
      centerPane1.addItems([centerItem1, centerItem2]);
      const centerPane2 = centerPane1.splitDown({ items: [centerItem3] });

      const activePaneContainers = [];
      const activePanes = [];
      const activeItems = [];
      workspace.onDidChangeActivePaneContainer((container) => activePaneContainers.push(container));
      workspace.onDidChangeActivePane((pane) => activePanes.push(pane));
      workspace.onDidChangeActivePaneItem((item) => activeItems.push(item));
      function clearEvents() {
        activePaneContainers.length = 0;
        activePanes.length = 0;
        activeItems.length = 0;
      }

      assert.equal(workspace.getActivePaneContainer(), center);
      assert.equal(workspace.getActivePane(), centerPane2);
      assert.equal(workspace.getActivePaneItem(), centerItem3);

      leftDock.activate();
      assert.equal(workspace.getActivePaneContainer(), leftDock);
      assert.equal(workspace.getActivePane(), leftPane2);
      assert.equal(workspace.getActivePaneItem(), leftItem3);
      assert.equal(activePaneContainers.length, 1);
      assert.equal(activePaneContainers[0], leftDock);
      assert.equal(activePanes.length, 1);
      assert.equal(activePanes[0], leftPane2);
      assert.equal(activeItems.length, 1);
      assert.equal(activeItems[0], leftItem3);

      clearEvents();
      leftPane1.activate();
      leftPane1.activate();
      assert.equal(workspace.getActivePaneContainer(), leftDock);
      assert.equal(workspace.getActivePane(), leftPane1);
      assert.equal(workspace.getActivePaneItem(), leftItem1);
      assert.deepEqual(activePaneContainers, []);
      assert.equal(activePanes.length, 1);
      assert.equal(activePanes[0], leftPane1);
      assert.equal(activeItems.length, 1);
      assert.equal(activeItems[0], leftItem1);

      clearEvents();
      leftPane1.activateItem(leftItem2);
      leftPane1.activateItem(leftItem2);
      assert.equal(workspace.getActivePaneContainer(), leftDock);
      assert.equal(workspace.getActivePane(), leftPane1);
      assert.equal(workspace.getActivePaneItem(), leftItem2);
      assert.deepEqual(activePaneContainers, []);
      assert.deepEqual(activePanes, []);
      assert.equal(activeItems.length, 1);
      assert.equal(activeItems[0], leftItem2);

      clearEvents();
      assert.equal(rightDock.getActivePane(), rightPane2);
      rightPane1.activate();
      rightPane1.activate();
      assert.equal(workspace.getActivePaneContainer(), rightDock);
      assert.equal(workspace.getActivePane(), rightPane1);
      assert.equal(workspace.getActivePaneItem(), rightItem1);
      assert.equal(activePaneContainers.length, 1);
      assert.equal(activePaneContainers[0], rightDock);
      assert.equal(activePanes.length, 1);
      assert.equal(activePanes[0], rightPane1);
      assert.equal(activeItems.length, 1);
      assert.equal(activeItems[0], rightItem1);

      clearEvents();
      rightPane1.activateItem(rightItem2);
      assert.equal(workspace.getActivePaneContainer(), rightDock);
      assert.equal(workspace.getActivePane(), rightPane1);
      assert.equal(workspace.getActivePaneItem(), rightItem2);
      assert.deepEqual(activePaneContainers, []);
      assert.deepEqual(activePanes, []);
      assert.equal(activeItems.length, 1);
      assert.equal(activeItems[0], rightItem2);

      clearEvents();
      assert.equal(bottomDock.getActivePane(), bottomPane2);
      bottomPane2.activate();
      bottomPane2.activate();
      assert.equal(workspace.getActivePaneContainer(), bottomDock);
      assert.equal(workspace.getActivePane(), bottomPane2);
      assert.equal(workspace.getActivePaneItem(), bottomItem3);
      assert.equal(activePaneContainers.length, 1);
      assert.equal(activePaneContainers[0], bottomDock);
      assert.equal(activePanes.length, 1);
      assert.equal(activePanes[0], bottomPane2);
      assert.equal(activeItems.length, 1);
      assert.equal(activeItems[0], bottomItem3);

      clearEvents();
      center.activate();
      center.activate();
      assert.equal(workspace.getActivePaneContainer(), center);
      assert.equal(workspace.getActivePane(), centerPane2);
      assert.equal(workspace.getActivePaneItem(), centerItem3);
      assert.equal(activePaneContainers.length, 1);
      assert.equal(activePaneContainers[0], center);
      assert.equal(activePanes.length, 1);
      assert.equal(activePanes[0], centerPane2);
      assert.equal(activeItems.length, 1);
      assert.equal(activeItems[0], centerItem3);

      clearEvents();
      centerPane1.activate();
      centerPane1.activate();
      assert.equal(workspace.getActivePaneContainer(), center);
      assert.equal(workspace.getActivePane(), centerPane1);
      assert.equal(workspace.getActivePaneItem(), centerItem1);
      assert.deepEqual(activePaneContainers, []);
      assert.equal(activePanes.length, 1);
      assert.equal(activePanes[0], centerPane1);
      assert.equal(activeItems.length, 1);
      assert.equal(activeItems[0], centerItem1);
    });
  });

  describe("synchronous pane changes across docks", () => {
    let sourceDock, destinationDock, sourcePane, destinationPane, movedItem, observed, containers;

    const focusableItem = () => {
      const element = document.createElement("div");
      element.tabIndex = -1;
      return {
        canCopy: () => false,
        element,
        getAllowedLocations: () => ["center", "left", "right", "bottom"],
      };
    };

    beforeEach(() => {
      globalThis.attachToDOM(workspace.getElement());
      sourceDock = workspace.getLeftDock();
      destinationDock = workspace.getRightDock();
      sourcePane = sourceDock.getActivePane();
      destinationPane = destinationDock.getActivePane();
      movedItem = focusableItem();
      sourcePane.addItem(movedItem);
      destinationPane.addItem(focusableItem());
      sourcePane.activate();
      observed = [];
      containers = [];
      workspace.onDidChangeActivePaneItem((item) => observed.push(item));
      workspace.onDidChangeActivePaneContainer((container) => containers.push(container));
    });

    function moveAndActivate() {
      return sourcePane.transactActiveState(() =>
        destinationPane.transactActiveState(() => {
          sourcePane.moveItemToPane(movedItem, destinationPane);
          destinationPane.activateItem(movedItem, { activatePane: true });
          return movedItem;
        }),
      );
    }

    it("moves a sole dock item and publishes only the destination container and item", () => {
      assert.equal(moveAndActivate(), movedItem);

      assert.equal(sourceDock.isVisible(), false);
      assert.equal(destinationDock.isVisible(), true);
      assert.equal(workspace.getActivePaneContainer(), destinationDock);
      assert.equal(workspace.getActivePaneItem(), movedItem);
      assert.equal(containers.length, 1);
      assert.equal(containers[0], destinationDock);
      assert.equal(observed.length, 1);
      assert.equal(observed[0], movedItem);
    });

    it("does not replay the source sibling's earlier activation after the destination", () => {
      const siblingItem = focusableItem();
      const sibling = sourcePane.splitRight({ items: [siblingItem], activate: false });
      const sourceActivations = [];
      sourcePane.getContainer().onDidActivatePane((pane) => sourceActivations.push(pane));

      moveAndActivate();

      assert.equal(sourcePane.isDestroyed(), true);
      assert.equal(sourceDock.getActivePane(), sibling);
      assert.equal(sourceDock.getActivePaneItem(), siblingItem);
      assert.equal(workspace.getActivePaneContainer(), destinationDock);
      assert.equal(workspace.getActivePaneItem(), movedItem);
      assert.equal(containers.length, 1);
      assert.equal(containers[0], destinationDock);
      assert.equal(observed.length, 1);
      assert.equal(observed[0], movedItem);
      assert.deepEqual(sourceActivations, []);
    });

    it("avoids a center fallback while atomically moving the focused dock item", (t) => {
      const centerPane = workspace.getCenter().getActivePane();
      centerPane.addItem(new TextEditor());
      movedItem.element.focus();
      assert.equal(sourceDock.getElement().contains(document.activeElement), true);
      const centerActivation = t.mock.method(centerPane, "activate");

      moveAndActivate();

      assert.equal(centerActivation.mock.callCount(), 0);
      assert.equal(workspace.getActivePaneContainer(), destinationDock);
      assert.equal(workspace.getActivePaneItem(), movedItem);
      assert.equal(containers.length, 1);
      assert.equal(containers[0], destinationDock);
      assert.equal(observed.length, 1);
      assert.equal(observed[0], movedItem);
      assert.equal(destinationPane.getElement().hasFocus(), true);
    });

    it("reveals a hidden destination before its local activation focuses the item", () => {
      destinationDock.getElement().style.display = "none";
      destinationDock.onDidChangeVisible((visible) => {
        if (visible) destinationDock.getElement().style.display = "";
      });
      let focusedWhileSelecting;
      destinationPane.onDidActivate(() => {
        focusedWhileSelecting = destinationPane.getElement().hasFocus();
      });

      moveAndActivate();

      assert.equal(focusedWhileSelecting, true);
      assert.equal(destinationPane.getElement().hasFocus(), true);
      assert.equal(workspace.getActivePaneContainer(), destinationDock);
    });
  });

  describe("::closeActivePaneItemOrEmptyPaneOrWindow", () => {
    beforeEach(async (t) => {
      t.mock.method(lumine.window, "close", () => {});
      await lumine.workspace.open();
    });

    it("closes the active center pane item, or the active center pane if it is empty, or the current window if there is only the empty root pane in the center", async () => {
      lumine.config.set("core.destroyEmptyPanes", false);
      lumine.config.set("core.closeEmptyWindows", true);

      const pane1 = lumine.workspace.getActivePane();
      const pane2 = pane1.getActiveItem()
        ? (
            await workspace.copyPaneItem(pane1.getActiveItem(), {
              sourcePane: pane1,
              splitDirection: "right",
            })
          ).pane
        : pane1.splitRight();

      assert.equal(lumine.workspace.getCenter().getPanes().length, 2);
      assert.equal(pane2.getItems().length, 1);
      lumine.workspace.closeActivePaneItemOrEmptyPaneOrWindow();

      assert.equal(lumine.workspace.getCenter().getPanes().length, 2);
      assert.equal(pane2.getItems().length, 0);

      lumine.workspace.closeActivePaneItemOrEmptyPaneOrWindow();

      assert.equal(lumine.workspace.getCenter().getPanes().length, 1);
      assert.equal(pane1.getItems().length, 1);

      lumine.workspace.closeActivePaneItemOrEmptyPaneOrWindow();
      assert.equal(lumine.workspace.getCenter().getPanes().length, 1);
      assert.equal(pane1.getItems().length, 0);
      assert.equal(lumine.workspace.getCenter().getPanes().length, 1);

      // The dock items should not be closed
      await lumine.workspace.open({
        canCopy: () => false,
        getTitle: () => "Permanent Dock Item",
        element: document.createElement("div"),
        getDefaultLocation: () => "left",
        isPermanentDockItem: () => true,
      });
      await lumine.workspace.open({
        canCopy: () => false,
        getTitle: () => "Impermanent Dock Item",
        element: document.createElement("div"),
        getDefaultLocation: () => "left",
      });

      assert.equal(lumine.workspace.getLeftDock().getPaneItems().length, 2);
      lumine.workspace.closeActivePaneItemOrEmptyPaneOrWindow();
      assert.notEqual(lumine.window.close.mock.callCount(), 0);
    });
  });

  for (const direction of ["Next", "Previous"]) {
    const method = "activate" + direction + "Pane";
    for (const location of ["LeftDock", "Center"]) {
      it(method + " cycles within the " + location, () => {
        const container = lumine.workspace["get" + location]();
        const first = container.getPanes()[0];
        const second = first.splitRight();
        const [from, to] = direction === "Next" ? [second, first] : [first, second];
        from.focus();
        assert.equal(lumine.workspace.getActivePane(), from);
        lumine.workspace[method]();
        assert.equal(lumine.workspace.getActivePane(), to);
      });
    }
  }

  describe("::getVisiblePanes", () => {
    it("returns all panes in visible pane containers", () => {
      const center = workspace.getCenter();
      const leftDock = workspace.getLeftDock();
      const rightDock = workspace.getRightDock();
      const bottomDock = workspace.getBottomDock();

      const centerPane = center.getPanes()[0];
      const leftDockPane = leftDock.getPanes()[0];
      const rightDockPane = rightDock.getPanes()[0];
      const bottomDockPane = bottomDock.getPanes()[0];

      leftDock.hide();
      rightDock.hide();
      bottomDock.hide();
      assert.ok(workspace.getVisiblePanes().includes(centerPane));
      assert.ok(!workspace.getVisiblePanes().includes(leftDockPane));
      assert.ok(!workspace.getVisiblePanes().includes(rightDockPane));
      assert.ok(!workspace.getVisiblePanes().includes(bottomDockPane));

      leftDock.show();
      assert.ok(workspace.getVisiblePanes().includes(centerPane));
      assert.ok(workspace.getVisiblePanes().includes(leftDockPane));
      assert.ok(!workspace.getVisiblePanes().includes(rightDockPane));
      assert.ok(!workspace.getVisiblePanes().includes(bottomDockPane));

      rightDock.show();
      assert.ok(workspace.getVisiblePanes().includes(centerPane));
      assert.ok(workspace.getVisiblePanes().includes(leftDockPane));
      assert.ok(workspace.getVisiblePanes().includes(rightDockPane));
      assert.ok(!workspace.getVisiblePanes().includes(bottomDockPane));

      bottomDock.show();
      assert.ok(workspace.getVisiblePanes().includes(centerPane));
      assert.ok(workspace.getVisiblePanes().includes(leftDockPane));
      assert.ok(workspace.getVisiblePanes().includes(rightDockPane));
      assert.ok(workspace.getVisiblePanes().includes(bottomDockPane));
    });
  });

  describe("::getVisiblePaneContainers", () => {
    it("returns all visible pane containers", () => {
      const center = workspace.getCenter();
      const leftDock = workspace.getLeftDock();
      const rightDock = workspace.getRightDock();
      const bottomDock = workspace.getBottomDock();

      leftDock.hide();
      rightDock.hide();
      bottomDock.hide();
      const centerOnly = workspace.getVisiblePaneContainers();
      assert.equal(centerOnly.length, 1);
      assert.equal(centerOnly[0], center);

      leftDock.show();
      const withLeft = workspace.getVisiblePaneContainers().sort();
      assert.equal(withLeft.length, 2);
      assert.equal(withLeft[0], center);
      assert.equal(withLeft[1], leftDock);

      rightDock.show();
      const withRight = workspace.getVisiblePaneContainers().sort();
      assert.equal(withRight.length, 3);
      assert.equal(withRight[0], center);
      assert.equal(withRight[1], leftDock);
      assert.equal(withRight[2], rightDock);

      bottomDock.show();
      const withBottom = workspace.getVisiblePaneContainers().sort();
      assert.equal(withBottom.length, 4);
      assert.equal(withBottom[0], center);
      assert.equal(withBottom[1], leftDock);
      assert.equal(withBottom[2], rightDock);
      assert.equal(withBottom[3], bottomDock);
    });
  });

  describe("when an item is moved", () => {
    useStoredLocations();

    it("stores the new location if it's not the default", (t) => {
      const ITEM_URI = "lumine://test";
      const item = {
        canCopy: () => false,
        getURI: () => ITEM_URI,
        getDefaultLocation: () => "left",
        getAllowedLocations: () => ["center", "left", "right"],
        getElement: () => document.createElement("div"),
      };
      const centerPane = workspace.getActivePane();
      centerPane.addItem(item);
      const dockPane = lumine.workspace.getRightDock().getActivePane();
      t.mock.method(workspace.itemLocationStore, "save", () => {});
      centerPane.moveItemToPane(item, dockPane);
      globalThis.assertCalledWith(workspace.itemLocationStore.save, ITEM_URI, "right");
    });

    it("clears the location if it's the default", (t) => {
      const ITEM_URI = "lumine://test";
      const item = {
        canCopy: () => false,
        getURI: () => ITEM_URI,
        getDefaultLocation: () => "right",
        getAllowedLocations: () => ["center", "right"],
        getElement: () => document.createElement("div"),
      };
      const centerPane = workspace.getActivePane();
      centerPane.addItem(item);
      const dockPane = lumine.workspace.getRightDock().getActivePane();
      t.mock.method(workspace.itemLocationStore, "save", () => {});
      t.mock.method(workspace.itemLocationStore, "delete", () => {});
      centerPane.moveItemToPane(item, dockPane);
      globalThis.assertCalledWith(workspace.itemLocationStore.delete, ITEM_URI);
      assert.equal(workspace.itemLocationStore.save.mock.callCount(), 0);
    });
  });
});
