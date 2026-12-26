const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { copyableElement } = require("../../../spec/helpers/pane-item-fixtures");
const path = require("node:path");
const TextBuffer = require("../../../src/buffer/text-buffer");
const TextEditor = require("../../../src/editor/text-editor");
const TextFileProbe = require("../../../src/workspace/items/text-file-probe");
const fs = require("@lumine-code/fs-plus");
const { conditionPromise } = require("../../../spec/helpers/async-spec-helpers");
const {
  openFixtureDirectory,
  useStoredLocations,
  temporaryDirectory,
} = require("../../helpers/workspace");

describe("Workspace", () => {
  beforeEach(openFixtureDirectory);
  let workspace;
  beforeEach(() => {
    workspace = lumine.workspace;
  });

  describe("::open(itemOrURI, options)", () => {
    it("opens an untitled editor for an empty URI", async () => {
      const editor = await workspace.open("");
      assert.equal(editor, workspace.getActiveTextEditor());
      assert.equal(editor.getPath(), undefined);
    });

    it("allows a URI opener to build a text editor without file options", async (t) => {
      const filePath = lumine.project.resolvePath("a");
      const opener = workspace.addOpener((uri) => {
        if (uri === "lumine://workspace-file-options-spec") return workspace.openTextFile(filePath);
      });
      t.after(() => opener.dispose());
      const editor = await workspace.open("lumine://workspace-file-options-spec");
      assert.equal(editor, workspace.getActiveTextEditor());
      assert.equal(editor.getPath(), filePath);
      assert.equal(editor.getText(), fs.readFileSync(filePath, "utf8"));
    });

    function assertOpenEvent(event, item, uri, index) {
      const pane = workspace.getActivePane();
      assert.equal(event.item, item);
      assert.equal(event.pane, pane);
      assert.deepEqual(event, { item, pane, uri, index });
    }

    function observeOpen(t) {
      const openEvents = [];
      const subscription = workspace.onDidOpen((event) => openEvents.push(event));
      t.after(() => subscription.dispose());
      const activate = t.mock.method(workspace.getActivePane(), "activate");
      return { openEvents, activate };
    }

    describe("when the 'searchAllPanes' option is false (default)", () => {
      describe("when called without a uri or item", () => {
        it("adds and activates an empty editor on the active pane", async (t) => {
          const { openEvents, activate } = observeOpen(t);
          let editor1;
          let editor2;

          editor1 = await workspace.open();

          assert.equal(editor1.getPath(), undefined);
          const firstItems = workspace.getActivePane().items;
          assert.equal(firstItems.length, 1);
          assert.equal(firstItems[0], editor1);
          assert.equal(workspace.getActivePaneItem(), editor1);
          assert.notEqual(activate.mock.callCount(), 0);
          assert.equal(openEvents.length, 1);
          assertOpenEvent(openEvents[0], editor1, undefined, 0);

          openEvents.length = 0;
          activate.mock.resetCalls();
          editor2 = await workspace.open();

          assert.equal(editor2.getPath(), undefined);
          const bothItems = workspace.getActivePane().items;
          assert.equal(bothItems.length, 2);
          assert.equal(bothItems[0], editor1);
          assert.equal(bothItems[1], editor2);
          assert.equal(workspace.getActivePaneItem(), editor2);
          assert.notEqual(activate.mock.callCount(), 0);
          assert.equal(openEvents.length, 1);
          assertOpenEvent(openEvents[0], editor2, undefined, 1);
        });
      });

      describe("when called with a uri", () => {
        describe("when the active pane already has an editor for the given uri", () => {
          it("activates the existing editor on the active pane", async (t) => {
            const { openEvents, activate } = observeOpen(t);
            let editor;
            let editor1;
            let editor2;

            editor1 = await workspace.open("a");
            editor2 = await workspace.open("b");
            editor = await workspace.open("a");

            assert.equal(editor, editor1);
            assert.equal(workspace.getActivePaneItem(), editor);
            assert.notEqual(activate.mock.callCount(), 0);
            const firstDirectory = lumine.project.getDirectories()[0];
            assert.notEqual(firstDirectory, undefined);
            assert.equal(openEvents.length, 3);
            assertOpenEvent(openEvents[0], editor1, firstDirectory.resolve("a"), 0);
            assertOpenEvent(openEvents[1], editor2, firstDirectory.resolve("b"), 1);
            assertOpenEvent(openEvents[2], editor1, firstDirectory.resolve("a"), 0);
          });

          it("finds items in docks", async () => {
            const dock = lumine.workspace.getRightDock();
            const ITEM_URI = "lumine://test";
            const item = {
              canCopy: () => false,
              getURI: () => ITEM_URI,
              getDefaultLocation: () => "left",
              getAllowedLocations: () => ["left", "right"],
              getElement: () => document.createElement("div"),
            };
            dock.getActivePane().addItem(item);
            assert.equal(dock.getPaneItems().length, 1);

            await lumine.workspace.open(ITEM_URI, { searchAllPanes: true });

            assert.equal(lumine.workspace.getPaneItems().length, 1);
            assert.equal(dock.getPaneItems().length, 1);
            assert.equal(dock.getPaneItems()[0], item);
          });

          it("rejects a saved location outside an item's implicit default", async (t) => {
            const ITEM_URI = "lumine://implicit-location-test";
            const item = {
              canCopy: () => false,
              getURI: () => ITEM_URI,
              getDefaultLocation: () => "left",
              getElement: () => document.createElement("div"),
            };
            const opener = (uri) => (uri === ITEM_URI ? item : null);
            const storedLocation = Promise.resolve("right");
            t.mock.method(lumine.workspace.itemLocationStore, "load", () => storedLocation);
            const openers = [opener];
            t.mock.method(lumine.workspace, "getOpeners", () => openers);

            await lumine.workspace.open(ITEM_URI);

            assert.ok(lumine.workspace.getLeftDock().getPaneItems().includes(item));
            assert.ok(!lumine.workspace.getRightDock().getPaneItems().includes(item));
          });

          it("keeps an item without location hooks in the center", async () => {
            const item = copyableElement("div");

            await lumine.workspace.open(item, { location: "bottom" });

            assert.ok(lumine.workspace.getCenter().getPaneItems().includes(item));
            assert.ok(!lumine.workspace.getBottomDock().getPaneItems().includes(item));
          });
        });

        describe("when the 'activateItem' option is false", () => {
          it("adds the item to the workspace", async () => {
            let editor;

            await workspace.open("a");
            editor = await workspace.open("b", { activateItem: false });

            assert.ok(workspace.getPaneItems().includes(editor));
            assert.notEqual(workspace.getActivePaneItem(), editor);
          });
        });

        describe("when the active pane does not have an editor for the given uri", () => {
          useStoredLocations();

          it("adds and activates a new editor for the given path on the active pane", async (t) => {
            const activate = t.mock.method(workspace.getActivePane(), "activate");
            let editor = await workspace.open("a");

            const firstDirectory = lumine.project.getDirectories()[0];
            assert.notEqual(firstDirectory, undefined);
            assert.equal(editor.getURI(), firstDirectory.resolve("a"));
            assert.equal(workspace.getActivePaneItem(), editor);
            const items = workspace.getActivePane().items;
            assert.equal(items.length, 1);
            assert.equal(items[0], editor);
            assert.notEqual(activate.mock.callCount(), 0);
          });

          it("discovers existing editors that are still opening", async () => {
            let editor0 = null;
            let editor1 = null;

            await Promise.all([
              workspace.open("spartacus.txt").then((o0) => {
                editor0 = o0;
              }),
              workspace.open("spartacus.txt").then((o1) => {
                editor1 = o1;
              }),
            ]);

            assert.deepEqual(editor0, editor1);
            const items = workspace.getActivePane().items;
            assert.equal(items.length, 1);
            assert.equal(items[0], editor0);
          });

          it("uses the location specified by the model's `getDefaultLocation()` method", async (t) => {
            const item = {
              canCopy: () => false,
              getDefaultLocation: t.mock.fn(() => "right"),
              getElement: () => document.createElement("div"),
            };
            const opener = t.mock.fn(() => item);
            const dock = lumine.workspace.getRightDock();
            const storedLocation = Promise.resolve();
            t.mock.method(lumine.workspace.itemLocationStore, "load", () => storedLocation);
            lumine.workspace.addPathOpener({
              id: "implicit-right-view",
              label: "Right View",
              canOpen: (uri) => uri === lumine.project.resolvePath("a"),
              open: opener,
            });
            assert.equal(dock.getPaneItems().length, 0);

            await lumine.workspace.open("a");

            assert.equal(dock.getPaneItems().length, 1);
            assert.notEqual(opener.mock.callCount(), 0);
            assert.notEqual(item.getDefaultLocation.mock.callCount(), 0);
          });

          it("prefers the last location the user used for that item", async (t) => {
            const ITEM_URI = "lumine://test";
            const item = {
              canCopy: () => false,
              getURI: () => ITEM_URI,
              getDefaultLocation: () => "left",
              getAllowedLocations: () => ["left", "right"],
              getElement: () => document.createElement("div"),
            };
            const opener = (uri) => (uri === ITEM_URI ? item : null);
            const dock = lumine.workspace.getRightDock();
            t.mock.method(lumine.workspace.itemLocationStore, "load", (uri) =>
              uri === "lumine://test" ? Promise.resolve("right") : Promise.resolve(),
            );
            const openers = [opener];
            t.mock.method(lumine.workspace, "getOpeners", () => openers);
            assert.equal(dock.getPaneItems().length, 0);

            await lumine.workspace.open(ITEM_URI);

            assert.equal(dock.getPaneItems().length, 1);
            assert.equal(dock.getPaneItems()[0], item);
          });
        });
      });

      describe("when an item with the given uri exists in an inactive pane container", () => {
        it("activates that item if it is in that container's active pane", async () => {
          const item = await lumine.workspace.open("a");
          lumine.workspace.getLeftDock().activate();
          assert.equal(await lumine.workspace.open("a", { searchAllPanes: false }), item);
          assert.equal(lumine.workspace.getActivePaneContainer().getLocation(), "center");
          const initialItems = lumine.workspace.getPaneItems();
          assert.equal(initialItems.length, 1);
          assert.equal(initialItems[0], item);

          lumine.workspace.getActivePane().splitRight();
          lumine.workspace.getLeftDock().activate();
          const item2 = await lumine.workspace.open("a", {
            searchAllPanes: false,
          });
          assert.notEqual(item2, item);
          assert.equal(lumine.workspace.getActivePaneContainer().getLocation(), "center");
          const bothItems = lumine.workspace.getPaneItems();
          assert.equal(bothItems.length, 2);
          assert.equal(bothItems[0], item);
          assert.equal(bothItems[1], item2);
        });
      });
    });

    describe("when the 'searchAllPanes' option is true", () => {
      describe("when an editor for the given uri is already open on an inactive pane", () => {
        it("activates the existing editor on the inactive pane, then activates that pane", async () => {
          let editor1;
          let editor2;
          const pane1 = workspace.getActivePane();
          const pane2 = workspace.getActivePane().splitRight();

          pane1.activate();
          editor1 = await workspace.open("a");

          pane2.activate();
          editor2 = await workspace.open("b");

          assert.equal(workspace.getActivePaneItem(), editor2);

          await workspace.open("a", { searchAllPanes: true });

          assert.equal(workspace.getActivePane(), pane1);
          assert.equal(workspace.getActivePaneItem(), editor1);
        });

        it("discovers existing editors that are still opening in an inactive pane", async () => {
          let editor0 = null;
          let editor1 = null;
          const pane0 = workspace.getActivePane();
          const pane1 = workspace.getActivePane().splitRight();

          pane0.activate();
          const promise0 = workspace.open("spartacus.txt", { searchAllPanes: true }).then((o0) => {
            editor0 = o0;
          });
          pane1.activate();
          const promise1 = workspace.open("spartacus.txt", { searchAllPanes: true }).then((o1) => {
            editor1 = o1;
          });

          await Promise.all([promise0, promise1]);

          assert.notEqual(editor0, undefined);
          assert.notEqual(editor1, undefined);

          assert.deepEqual(editor0, editor1);
          const items = workspace.getActivePane().items;
          assert.equal(items.length, 1);
          assert.equal(items[0], editor0);
        });

        it("activates the pane in the dock with the matching item", async (t) => {
          const dock = lumine.workspace.getRightDock();
          const ITEM_URI = "lumine://test";
          const item = {
            canCopy: () => false,
            getURI: () => ITEM_URI,
            getDefaultLocation: t.mock.fn(() => "left"),
            getAllowedLocations: () => ["left", "right"],
            getElement: () => document.createElement("div"),
          };
          dock.getActivePane().addItem(item);
          t.mock.method(dock.paneForItem(item), "activate", () => {});

          await lumine.workspace.open(ITEM_URI, { searchAllPanes: true });

          assert.notEqual(dock.paneForItem(item).activate.mock.callCount(), 0);
        });
      });

      describe("when no editor for the given uri is open in any pane", () => {
        it("opens an editor for the given uri in the active pane", async () => {
          let editor = await workspace.open("a", { searchAllPanes: true });

          assert.equal(workspace.getActivePaneItem(), editor);
        });
      });
    });

    describe("when attempting to open an editor in a dock", () => {
      it("opens the editor in the workspace center", async () => {
        await lumine.workspace.open("sample.txt", { location: "right" });
        assert.deepEqual(
          lumine.workspace.getCenter().getActivePaneItem().getFileName(),
          "sample.txt",
        );
      });
    });

    describe("when called with an item rather than a URI", () => {
      it("adds the item itself to the workspace", async () => {
        const item = copyableElement("div");
        await lumine.workspace.open(item);
        assert.equal(lumine.workspace.getActivePaneItem(), item);
      });

      describe("when the active pane already contains the item", () => {
        it("activates the item", async () => {
          const item = copyableElement("div");

          await lumine.workspace.open(item);
          await lumine.workspace.open();
          assert.notEqual(lumine.workspace.getActivePaneItem(), item);
          assert.equal(lumine.workspace.getActivePane().getItems().length, 2);

          await lumine.workspace.open(item);
          assert.equal(lumine.workspace.getActivePaneItem(), item);
          assert.equal(lumine.workspace.getActivePane().getItems().length, 2);
        });
      });

      describe("when the item already exists in another pane", () => {
        it("activates the item in the pane that already contains it", async () => {
          const item = copyableElement("div");

          await lumine.workspace.open(item);
          const originalPane = lumine.workspace.getActivePane();
          await lumine.workspace.open(null, { split: "right" });
          assert.notEqual(lumine.workspace.getActivePaneItem(), item);
          assert.equal(lumine.workspace.getActivePane().getItems().length, 1);

          await lumine.workspace.open(item);
          assert.equal(lumine.workspace.getActivePane(), originalPane);
          assert.equal(lumine.workspace.getActivePaneItem(), item);
          assert.equal(originalPane.getItems().length, 1);
        });
      });
    });

    describe("when the 'split' option is set", () => {
      describe("with an explicit pane", () => {
        it("does not materialize the split until the item is ready", async (t) => {
          const anchorPane = workspace.getActivePane();
          const anchorItem = copyableElement("div");
          anchorPane.addItem(anchorItem);
          const item = copyableElement("div");
          let resolveItem;
          const itemPromise = new Promise((resolve) => (resolveItem = resolve));
          const createItem = t.mock.method(workspace, "createItemForURI", () => itemPromise);

          const opening = workspace.open("deferred.txt", {
            pane: anchorPane,
            split: "right",
            activatePane: false,
          });
          await conditionPromise(() => createItem.mock.callCount() === 1);

          const panes = workspace.getCenter().getPanes();
          assert.equal(panes.length, 1);
          assert.equal(panes[0], anchorPane);

          resolveItem(item);
          assert.equal(await opening, item);

          const openedPane = workspace.paneForItem(item);
          assert.notEqual(openedPane, anchorPane);
          const items = openedPane.getItems();
          assert.equal(items.length, 1);
          assert.equal(items[0], item);
          const children = workspace.getCenter().paneContainer.root.children;
          assert.equal(children.length, 2);
          assert.equal(children[0], anchorPane);
          assert.equal(children[1], openedPane);
        });
      });

      describe("when the 'split' option is 'left'", () => {
        it("opens the editor in a new pane to the left when the current pane has no row siblings", async () => {
          const pane1 = workspace.getActivePane();

          const editor = await workspace.open("a", { split: "left" });
          const pane2 = workspace.paneForItem(editor);

          assert.notEqual(pane2, pane1);
          assert.equal(workspace.getActivePane(), pane2);
          const children = workspace.getCenter().paneContainer.root.children;
          assert.equal(children.length, 2);
          assert.equal(children[0], pane2);
          assert.equal(children[1], pane1);
        });

        it("opens the editor in the leftmost pane of the current pane axis", async () => {
          const pane1 = workspace.getActivePane();
          const pane2 = pane1.splitRight();
          assert.equal(workspace.getActivePane(), pane2);

          let editor = await workspace.open("a", { split: "left" });

          assert.equal(workspace.getActivePane(), pane1);
          assert.equal(pane1.items.length, 1);
          assert.equal(pane1.items[0], editor);
          assert.deepEqual(pane2.items, []);

          // Focus right pane and reopen the file on the left
          pane2.focus();
          editor = await workspace.open("a", { split: "left" });

          assert.equal(workspace.getActivePane(), pane1);
          assert.equal(pane1.items.length, 1);
          assert.equal(pane1.items[0], editor);
          assert.deepEqual(pane2.items, []);
        });
      });

      describe("when a pane axis is the leftmost sibling of the current pane", () => {
        it("opens the new item in a new pane split to the left of the current pane", async () => {
          const pane1 = workspace.getActivePane();
          const pane2 = pane1.splitLeft();
          const pane3 = pane2.splitDown();
          pane1.activate();
          assert.equal(workspace.getActivePane(), pane1);

          const editor = await workspace.open("a", { split: "left" });
          const pane4 = workspace.paneForItem(editor);

          assert.equal(workspace.getActivePane(), pane4);
          assert.deepEqual(pane1.items, []);
          assert.equal(pane4.items.length, 1);
          assert.equal(pane4.items[0], editor);
          const children = workspace.getCenter().paneContainer.root.children;
          assert.equal(children.length, 3);
          assert.equal(children[0], pane2.parent);
          assert.equal(children[1], pane4);
          assert.equal(children[2], pane1);
          assert.equal(pane2.parent.children.length, 2);
          assert.equal(pane2.parent.children[0], pane2);
          assert.equal(pane2.parent.children[1], pane3);
        });
      });

      describe("when the 'split' option is 'right'", () => {
        it("opens the editor in the rightmost pane of the current pane axis", async () => {
          let editor;
          const pane1 = workspace.getActivePane();
          let pane2;

          editor = await workspace.open("a", { split: "right" });

          pane2 = workspace.getPanes().filter((p) => p !== pane1)[0];
          assert.equal(workspace.getActivePane(), pane2);
          assert.deepEqual(pane1.items, []);
          assert.equal(pane2.items.length, 1);
          assert.equal(pane2.items[0], editor);

          // Focus right pane and reopen the file on the right
          pane1.focus();
          editor = await workspace.open("a", { split: "right" });

          assert.equal(workspace.getActivePane(), pane2);
          assert.deepEqual(pane1.items, []);
          assert.equal(pane2.items.length, 1);
          assert.equal(pane2.items[0], editor);
        });

        describe("when a pane axis is the rightmost sibling of the current pane", () => {
          it("opens the new item in a new pane split to the right of the current pane", async () => {
            let editor;
            const pane1 = workspace.getActivePane();
            const pane2 = pane1.splitRight();
            pane2.splitDown();
            pane1.activate();
            assert.equal(workspace.getActivePane(), pane1);
            let pane4;

            editor = await workspace.open("a", { split: "right" });

            pane4 = workspace.getPanes().filter((p) => p !== pane1)[0];
            assert.equal(workspace.getActivePane(), pane4);
            assert.equal(pane4.items.length, 1);
            assert.equal(pane4.items[0], editor);
            assert.equal(workspace.getCenter().paneContainer.root.children[0], pane1);
            assert.equal(workspace.getCenter().paneContainer.root.children[1], pane4);
          });
        });
      });

      describe("when the 'split' option is 'up'", () => {
        it("opens the editor in a new pane above when the current pane has no column siblings", async () => {
          const pane1 = workspace.getActivePane();

          const editor = await workspace.open("a", { split: "up" });
          const pane2 = workspace.paneForItem(editor);

          assert.notEqual(pane2, pane1);
          assert.equal(workspace.getActivePane(), pane2);
          const children = workspace.getCenter().paneContainer.root.children;
          assert.equal(children.length, 2);
          assert.equal(children[0], pane2);
          assert.equal(children[1], pane1);
        });

        it("opens the editor in the topmost pane of the current pane axis", async () => {
          const pane1 = workspace.getActivePane();
          const pane2 = pane1.splitDown();
          assert.equal(workspace.getActivePane(), pane2);

          let editor = await workspace.open("a", { split: "up" });

          assert.equal(workspace.getActivePane(), pane1);
          assert.equal(pane1.items.length, 1);
          assert.equal(pane1.items[0], editor);
          assert.deepEqual(pane2.items, []);

          // Focus bottom pane and reopen the file on the top
          pane2.focus();
          editor = await workspace.open("a", { split: "up" });

          assert.equal(workspace.getActivePane(), pane1);
          assert.equal(pane1.items.length, 1);
          assert.equal(pane1.items[0], editor);
          assert.deepEqual(pane2.items, []);
        });
      });

      describe("when a pane axis is the topmost sibling of the current pane", () => {
        it("opens the new item in a new pane split above the current pane", async () => {
          const pane1 = workspace.getActivePane();
          const pane2 = pane1.splitUp();
          const pane3 = pane2.splitRight();
          pane1.activate();
          assert.equal(workspace.getActivePane(), pane1);

          const editor = await workspace.open("a", { split: "up" });
          const pane4 = workspace.paneForItem(editor);

          assert.equal(workspace.getActivePane(), pane4);
          assert.deepEqual(pane1.items, []);
          assert.equal(pane4.items.length, 1);
          assert.equal(pane4.items[0], editor);
          const children = workspace.getCenter().paneContainer.root.children;
          assert.equal(children.length, 3);
          assert.equal(children[0], pane2.parent);
          assert.equal(children[1], pane4);
          assert.equal(children[2], pane1);
          assert.equal(pane2.parent.children.length, 2);
          assert.equal(pane2.parent.children[0], pane2);
          assert.equal(pane2.parent.children[1], pane3);
        });
      });

      describe("when the 'split' option is 'down'", () => {
        it("opens the editor in the bottommost pane of the current pane axis", async () => {
          let editor;
          const pane1 = workspace.getActivePane();
          let pane2;

          editor = await workspace.open("a", { split: "down" });

          pane2 = workspace.getPanes().filter((p) => p !== pane1)[0];
          assert.equal(workspace.getActivePane(), pane2);
          assert.deepEqual(pane1.items, []);
          assert.equal(pane2.items.length, 1);
          assert.equal(pane2.items[0], editor);

          // Focus bottom pane and reopen the file on the right
          pane1.focus();
          editor = await workspace.open("a", { split: "down" });

          assert.equal(workspace.getActivePane(), pane2);
          assert.deepEqual(pane1.items, []);
          assert.equal(pane2.items.length, 1);
          assert.equal(pane2.items[0], editor);
        });

        describe("when a pane axis is the bottommost sibling of the current pane", () => {
          it("opens the new item in a new pane split to the bottom of the current pane", async () => {
            let editor;
            const pane1 = workspace.getActivePane();
            const pane2 = pane1.splitDown();
            pane1.activate();
            assert.equal(workspace.getActivePane(), pane1);
            let pane4;

            editor = await workspace.open("a", { split: "down" });

            pane4 = workspace.getPanes().filter((p) => p !== pane1)[0];
            assert.equal(workspace.getActivePane(), pane4);
            assert.equal(pane4.items.length, 1);
            assert.equal(pane4.items[0], editor);
            assert.equal(workspace.getCenter().paneContainer.root.children[0], pane1);
            assert.equal(workspace.getCenter().paneContainer.root.children[1], pane2);
          });
        });
      });

      describe("when 'activatePane' is false and the split creates a new pane", () => {
        it("leaves the original pane active when splitting left", async () => {
          const pane1 = workspace.getActivePane();

          const editor = await workspace.open("a", {
            split: "left",
            activatePane: false,
          });

          const pane2 = workspace.paneForItem(editor);
          assert.notEqual(pane2, pane1);
          assert.equal(pane2.items.length, 1);
          assert.equal(pane2.items[0], editor);
          assert.equal(workspace.getActivePane(), pane1);
        });

        it("leaves the original pane active when splitting right", async () => {
          const pane1 = workspace.getActivePane();

          const editor = await workspace.open("a", {
            split: "right",
            activatePane: false,
          });

          const pane2 = workspace.getPanes().filter((p) => p !== pane1)[0];
          assert.notEqual(pane2, undefined);
          assert.equal(pane2.items.length, 1);
          assert.equal(pane2.items[0], editor);
          assert.equal(workspace.getActivePane(), pane1);
        });

        it("leaves the original pane active when splitting down", async () => {
          const pane1 = workspace.getActivePane();

          const editor = await workspace.open("a", {
            split: "down",
            activatePane: false,
          });

          const pane2 = workspace.getPanes().filter((p) => p !== pane1)[0];
          assert.notEqual(pane2, undefined);
          assert.equal(pane2.items.length, 1);
          assert.equal(pane2.items[0], editor);
          assert.equal(workspace.getActivePane(), pane1);
        });

        it("leaves the original pane active when splitting up", async () => {
          const pane1 = workspace.getActivePane();

          const editor = await workspace.open("a", {
            split: "up",
            activatePane: false,
          });

          const pane2 = workspace.paneForItem(editor);
          assert.notEqual(pane2, pane1);
          assert.equal(pane2.items.length, 1);
          assert.equal(pane2.items[0], editor);
          assert.equal(workspace.getActivePane(), pane1);
        });
      });
    });

    describe("when an initialLine and initialColumn are specified", () => {
      it("moves the cursor to the indicated location", async () => {
        await workspace.open("a", { initialLine: 1, initialColumn: 5 });

        assert.deepEqual(
          workspace.getActiveTextEditor().getCursorBufferPosition().serialize(),
          [1, 5],
        );

        await workspace.open("a", { initialLine: 2, initialColumn: 4 });

        assert.deepEqual(
          workspace.getActiveTextEditor().getCursorBufferPosition().serialize(),
          [2, 4],
        );

        await workspace.open("a", { initialLine: 0, initialColumn: 0 });

        assert.deepEqual(
          workspace.getActiveTextEditor().getCursorBufferPosition().serialize(),
          [0, 0],
        );

        await workspace.open("a", { initialLine: NaN, initialColumn: 4 });

        assert.deepEqual(
          workspace.getActiveTextEditor().getCursorBufferPosition().serialize(),
          [0, 4],
        );

        await workspace.open("a", { initialLine: 2, initialColumn: NaN });

        assert.deepEqual(
          workspace.getActiveTextEditor().getCursorBufferPosition().serialize(),
          [2, 0],
        );

        await workspace.open("a", {
          initialLine: Infinity,
          initialColumn: Infinity,
        });

        assert.deepEqual(
          workspace.getActiveTextEditor().getCursorBufferPosition().serialize(),
          [2, 11],
        );

        await workspace.open("a", { initialLine: null, initialColumn: 4 });

        assert.deepEqual(
          workspace.getActiveTextEditor().getCursorBufferPosition().serialize(),
          [0, 4],
        );

        await workspace.open("a", { initialLine: 2, initialColumn: null });

        assert.deepEqual(
          workspace.getActiveTextEditor().getCursorBufferPosition().serialize(),
          [2, 0],
        );
      });

      it("does not throw when opened without position options", async () => {
        await workspace.open("a", {});
        await workspace.open("a", { initialLine: null, initialColumn: null });
        await workspace.open("a", {
          initialLine: undefined,
          initialColumn: undefined,
        });
      });

      it("does not throw when opening a file outside the project with null position options", async (t) => {
        // lumine-application.js parsePathToOpen() sets initialLine/initialColumn to null
        // for files opened without a line:column suffix (e.g. via recent files or drag-and-drop)
        const dir = temporaryDirectory(t, "outside-project");
        const filePath = path.join(dir, "outside.txt");
        fs.writeFileSync(filePath, "content outside project\n");

        await workspace.open(filePath, { initialLine: null, initialColumn: null });

        assert.deepEqual(
          workspace.getActiveTextEditor().getCursorBufferPosition().serialize(),
          [0, 0],
        );
      });

      it("unfolds the fold containing the line", async () => {
        let editor;

        await lumine.packages.activatePackage("language-javascript");
        await workspace.open("../sample-with-many-folds.js");
        editor = workspace.getActiveTextEditor();
        await editor.getBuffer().getLanguageMode().ready;
        await editor.foldBufferRow(2);
        assert.equal(editor.isFoldedAtBufferRow(2), true);
        assert.equal(editor.isFoldedAtBufferRow(3), true);

        await workspace.open("../sample-with-many-folds.js", {
          initialLine: 2,
        });
        assert.equal(editor.isFoldedAtBufferRow(2), false);
        assert.equal(editor.isFoldedAtBufferRow(3), false);
      });
    });

    describe("core.warnOnLargeFileLimit", () => {
      it("does not prompt or create a buffer when an open is cancelled during the file check", async (t) => {
        const started = Promise.withResolvers();
        const size = Promise.withResolvers();
        const controller = new AbortController();
        const confirm = t.mock.method(lumine.applicationDelegate, "confirm", async () => 0);
        const load = t.mock.method(lumine.project, "bufferForPath");
        t.mock.method(TextFileProbe.prototype, "size", () => {
          started.resolve();
          return size.promise;
        });
        const opening = workspace.open("sample.js", { signal: controller.signal });
        await started.promise;
        controller.abort();
        assert.equal(await opening, undefined);
        size.resolve(80 * 1048576);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(confirm.mock.callCount(), 0);
        assert.equal(load.mock.callCount(), 0);
        assert.equal(workspace.getActivePaneItem(), undefined);
      });

      for (const [title, limit, size, prompt] of [
        ["prompts before opening the file", 20, 20, true],
        ["doesn't prompt on files below the limit", 30, 20, false],
        ["prompts for smaller files with a lower limit", 5, 10, true],
      ]) {
        it(title, async (t) => {
          lumine.config.set("core.warnOnLargeFileLimit", limit);
          t.mock.method(TextFileProbe.prototype, "size", async () => size * 1024 * 1024 + 1);
          const confirm = t.mock.method(lumine.applicationDelegate, "confirm", async () => 0);
          confirm.mock.mockImplementationOnce(async () => 1);
          const opened = await workspace.open("sample.js");
          if (prompt) {
            assert.equal(opened, undefined);
            assert.equal(confirm.mock.callCount(), 1);
            assert.ok(await workspace.open("sample.js"));
            assert.equal(confirm.mock.callCount(), 2);
          } else {
            assert.ok(opened);
            assert.equal(confirm.mock.callCount(), 0);
          }
        });
      }
    });

    describe("when `core.maxTextEditors` editors are already open", () => {
      beforeEach((t) => {
        // The limit stands down in spec mode, since suites open far more files
        // than any sane limit; these specs are the ones that want it.
        t.mock.method(lumine.window, "isSpecMode", () => false);
      });

      it("refuses the open, resolving with nothing", async () => {
        await workspace.open("sample.js");
        lumine.config.set("core.maxTextEditors", 1);

        const editor = await workspace.open("sample.txt");

        assert.equal(editor, undefined);
        assert.equal(workspace.getTextEditors().length, 1);
      });

      it("says so once, with a button that opens it anyway", async (t) => {
        await workspace.open("sample.js");
        lumine.config.set("core.maxTextEditors", 1);
        t.mock.method(workspace.notificationManager, "addWarning");

        await workspace.open("sample.txt");
        await workspace.open("sample.txt");

        assert.equal(workspace.notificationManager.addWarning.mock.callCount(), 2);
        const [message, options] =
          workspace.notificationManager.addWarning.mock.calls.at(-1).arguments;
        assert.equal(message, "Too many editors are open");
        assert.ok(options.description.includes("core.maxTextEditors"));

        await options.buttons[0].onDidClick();
        assert.equal(workspace.getTextEditors().length, 2);
      });

      it("never refuses an item that is already open", async () => {
        const first = await workspace.open("sample.js");
        lumine.config.set("core.maxTextEditors", 1);

        assert.equal(await workspace.open("sample.js"), first);
        assert.equal(workspace.getTextEditors().length, 1);
      });

      // Only editors carry the cost the limit exists for, and refusing the
      // views a package opens could block reaching the setting itself.
      it("never refuses an item that is not an editor", async () => {
        await workspace.open("sample.js");
        lumine.config.set("core.maxTextEditors", 1);
        workspace.addOpener((uri) =>
          uri === "lumine://a-view"
            ? {
                canCopy: () => false,
                getTitle: () => "A view",
                element: document.createElement("div"),
              }
            : undefined,
        );

        assert.notEqual(await workspace.open("lumine://a-view"), undefined);
        assert.equal(workspace.getCenter().getPaneItems().length, 2);
      });

      it("does not count a preview against the limit when one is already pending", async () => {
        await workspace.open("sample.js", { pending: true });
        lumine.config.set("core.maxTextEditors", 1);

        const editor = await workspace.open("sample.txt", { pending: true });

        assert.notEqual(editor, undefined);
        assert.equal(workspace.getTextEditors().length, 1);
      });

      it("does not limit anything when set to 0", async () => {
        await workspace.open("sample.js");
        lumine.config.set("core.maxTextEditors", 0);

        assert.notEqual(await workspace.open("sample.txt"), undefined);
      });
    });

    describe("when passed a path that matches a custom opener", () => {
      it("returns the resource returned by the custom opener", async () => {
        const fooOpener = (pathToOpen, options) => {
          if (pathToOpen != null ? pathToOpen.match(/\.foo/) : undefined) {
            return { canCopy: () => false, foo: pathToOpen, options };
          }
        };
        const barOpener = (pathToOpen) => {
          if (pathToOpen != null ? pathToOpen.match(/^bar:\/\//) : undefined) {
            return { canCopy: () => false, bar: pathToOpen };
          }
        };
        workspace.addPathOpener({
          id: "foo-view",
          label: "Foo View",
          canOpen: (uri) => /\.foo/.test(uri),
          open: fooOpener,
        });
        workspace.addOpener(barOpener);

        const pathToOpen = lumine.project.getDirectories()[0].resolve("a.foo");
        assert.partialDeepStrictEqual(await workspace.open(pathToOpen, { hey: "there" }), {
          foo: pathToOpen,
          options: { hey: "there" },
        });

        assert.partialDeepStrictEqual(await workspace.open("bar://baz"), { bar: "bar://baz" });
      });
    });

    it("skips implicit text fallback when requested and still opens handled URIs", async (t) => {
      const uri = "lumine://workspace-opener-spec/settings";
      const openTextFile = t.mock.method(workspace, "openTextFile", async () => undefined);
      assert.equal(await workspace.open(uri, { fallbackToTextEditor: false }), undefined);
      assert.equal(openTextFile.mock.callCount(), 0);

      await workspace.open(uri);
      assert.equal(openTextFile.mock.callCount(), 1);

      const filePath = path.resolve(
        __dirname,
        "../../../spec/fixtures",
        "explicit-text-editor.txt",
      );
      await workspace.open(filePath, { fallbackToTextEditor: false });
      assert.equal(openTextFile.mock.callCount(), 1);
      await workspace.open(filePath, { opener: "text-editor", fallbackToTextEditor: false });
      assert.equal(openTextFile.mock.callCount(), 2);

      const item = document.createElement("div");
      item.getURI = () => uri;
      const opener = workspace.addOpener((candidate) => (candidate === uri ? item : undefined));
      try {
        assert.equal(await workspace.open(uri, { fallbackToTextEditor: false }), item);
        assert.equal(openTextFile.mock.callCount(), 2);
      } finally {
        opener.dispose();
        await workspace.paneForItem(item)?.destroyItem(item);
      }
    });

    if (process.platform === "darwin") {
      it("adds the file to the application's recent documents list", async (t) => {
        t.mock.method(lumine.applicationDelegate, "addRecentDocument", () => {});
        await workspace.open();

        assert.equal(lumine.applicationDelegate.addRecentDocument.mock.callCount(), 0);

        await workspace.open("something://a/url");

        assert.equal(lumine.applicationDelegate.addRecentDocument.mock.callCount(), 0);

        await workspace.open(__filename);

        globalThis.assertCalledWith(lumine.applicationDelegate.addRecentDocument, __filename);
      });
    }

    it("notifies ::onDidAddTextEditor observers", async (t) => {
      const absolutePath = require.resolve("../../../spec/fixtures/dir/a");
      const newEditorHandler = t.mock.fn();
      workspace.onDidAddTextEditor(newEditorHandler);

      let editor = await workspace.open(absolutePath);

      assert.equal(newEditorHandler.mock.calls[0].arguments[0].textEditor, editor);
    });

    describe("when there is an error opening the file", () => {
      function observeNotifications(t) {
        const notifications = [];
        const subscription = lumine.notifications.onDidAddNotification((note) =>
          notifications.push(note),
        );
        t.after(() => subscription.dispose());
        return notifications;
      }

      it("creates an empty buffer for a missing file", async (t) => {
        const notifications = observeNotifications(t);
        await workspace.open("not-a-file.md");
        const editor = workspace.getActiveTextEditor();
        assert.equal(notifications.length, 0);
        assert.ok(editor.getPath().includes("not-a-file.md"));
        assert.equal(editor.getText(), "");
      });

      for (const [code, reason] of [
        ["EACCES", "permission denied"],
        ["EPERM", "operation not permitted"],
        ["EBUSY", "resource busy or locked"],
      ]) {
        it("warns when opening a file fails with " + code, async (t) => {
          const notifications = observeNotifications(t);
          t.mock.method(TextFileProbe.prototype, "size", async (file) => {
            throw Object.assign(new Error(code + ", " + reason + " '" + file + "'"), {
              path: file,
              code,
            });
          });
          await workspace.open("file1");
          const note = notifications.at(-1);
          assert.equal(note.getType(), "warning");
          if (code === "EACCES") assert.equal(note.getMessage(), "Unable to open file");
          else assert.ok(note.getMessage().includes("Unable to open"));
          assert.ok(note.getDetail().includes("file1"));
        });
      }
      it("rejects unrecognized errors", async (t) => {
        const error = new Error("Unexpected open failure");
        t.mock.method(TextFileProbe.prototype, "size", async () => {
          throw error;
        });
        await assert.rejects(workspace.open("file1"), error);
      });
    });

    describe("when the file is already open in pending state", () => {
      it("should terminate the pending state", async () => {
        let editor;
        let pane;

        editor = await lumine.workspace.open("sample.js", { pending: true });
        pane = lumine.workspace.getActivePane();

        assert.deepEqual(pane.getPendingItem(), editor);

        await lumine.workspace.open("sample.js");

        assert.equal(pane.getPendingItem(), null);
      });
    });

    describe("when opening will switch from a pending tab to a permanent tab", () => {
      it("keeps the pending tab open", async () => {
        let editor1;
        let editor2;

        editor1 = await lumine.workspace.open("sample.txt");
        editor2 = await lumine.workspace.open("sample2.txt", { pending: true });

        const pane = lumine.workspace.getActivePane();
        pane.activateItem(editor1);
        assert.equal(pane.getItems().length, 2);
        const items = pane.getItems();
        assert.equal(items.length, 2);
        assert.equal(items[0], editor1);
        assert.equal(items[1], editor2);
      });
    });

    describe("when replacing a pending item which is the last item in a second pane", () => {
      it("does not destroy the pane even if core.destroyEmptyPanes is on", async (t) => {
        lumine.config.set("core.destroyEmptyPanes", true);
        let editor1;
        let editor2;
        const leftPane = lumine.workspace.getActivePane();
        let rightPane;

        editor1 = await lumine.workspace.open("sample.js", { pending: true, split: "right" });
        rightPane = lumine.workspace.getActivePane();
        t.mock.method(rightPane, "destroy");

        assert.notEqual(leftPane, rightPane);
        assert.equal(lumine.workspace.getActivePane(), rightPane);
        assert.equal(lumine.workspace.getActivePane().getItems().length, 1);
        assert.equal(rightPane.getPendingItem(), editor1);

        editor2 = await lumine.workspace.open("sample.txt", { pending: true });

        assert.equal(rightPane.getPendingItem(), editor2);
        assert.equal(rightPane.destroy.mock.callCount(), 0);
      });
    });

    describe("when opening an editor with a buffer that isn't part of the project", () => {
      it("adds the buffer to the project", async () => {
        const buffer = new TextBuffer();
        const editor = new TextEditor({ buffer });

        await lumine.workspace.open(editor);

        assert.ok(
          lumine.project
            .getBuffers()
            .map((buffer) => buffer.id)
            .includes(buffer.id),
        );
        assert.equal(buffer.getLanguageMode().getLanguageId(), "text.plain.null-grammar");
      });
    });
  });

  describe("when the core.allowPendingPaneItems option is falsy", () => {
    it("does not open item with `pending: true` option as pending", async () => {
      let pane;
      lumine.config.set("core.allowPendingPaneItems", false);

      await lumine.workspace.open("sample.js", { pending: true });
      pane = lumine.workspace.getActivePane();

      assert.ok(!pane.getPendingItem());
    });
  });
});
