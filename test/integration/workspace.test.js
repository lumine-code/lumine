const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { isEqual } = require("@lumine-code/underscore-plus");
const { copyableElement } = require("../../spec/helpers/pane-item-fixtures");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();
const dedent = require("dedent");
const TextBuffer = require("../../src/text-buffer");
const TextEditor = require("../../src/text-editor");
const Workspace = require("../../src/workspace");
const Task = require("../../src/task");
const Project = require("../../src/project");
const RepositoryRegistry = require("../../src/repository-registry");
const GitRepositoryOperationProvider = require("../../src/git-repository-operation-provider");
const PaneItemTransferService = require("../../src/pane-item-transfer-service");
const platform = require("../../spec/helpers/platform");
const _ = require("@lumine-code/underscore-plus");
const fs = require("@lumine-code/fs-plus");
const Environment = require("../../src/environment");
const { conditionPromise, timeoutPromise } = require("../../spec/helpers/async-spec-helpers");
const { Emitter, Disposable } = require("@lumine-code/event-kit");

describe("Workspace", () => {
  let workspace;
  let setDocumentEdited;

  let fsGetSizeSyncSpy;
  let fsOpenSyncSpy;

  beforeEach(async (t) => {
    fsGetSizeSyncSpy = t.mock.method(fs, "getSizeSync");
    fsOpenSyncSpy = t.mock.method(fs, "openSync");

    workspace = lumine.workspace;
    t.mock.method(lumine.applicationDelegate, "confirm", () => {});
    setDocumentEdited = t.mock.method(
      lumine.applicationDelegate,
      "setWindowDocumentEdited",
      () => {},
    );
    lumine.project.setPaths([lumine.project.getDirectories()[0].resolve("dir")]);

    await lumine.workspace.itemLocationStore.clear();
  });

  afterEach(() => {
    try {
      temp.cleanupSync();
    } catch {
      // Do nothing
    }
  });

  async function simulateReload() {
    const workspaceState = workspace.serialize();
    const projectState = lumine.project.serialize({ isUnloading: true });
    lumine.paneItemTransfers.destroy();
    workspace.destroy();
    lumine.project.destroy();
    lumine.repositories.destroy();
    lumine.repositories = new RepositoryRegistry({
      config: lumine.config,
      notificationManager: lumine.notifications,
    });
    lumine.repositories.addOperationProvider(new GitRepositoryOperationProvider(), {
      fallback: true,
    });
    lumine.project = new Project({
      notificationManager: lumine.notifications,
      packageManager: lumine.packages,
      confirm: lumine.window.confirm.bind(lumine.window),
      applicationDelegate: lumine.applicationDelegate,
      grammarRegistry: lumine.grammars,
      repositoryRegistry: lumine.repositories,
    });

    await lumine.project.deserialize(projectState);

    workspace = lumine.workspace = new Workspace({
      config: lumine.config,
      project: lumine.project,
      packageManager: lumine.packages,
      grammarRegistry: lumine.grammars,
      styleManager: lumine.styles,
      deserializerManager: lumine.deserializers,
      notificationManager: lumine.notifications,
      commandRegistry: lumine.commands,
      keymapManager: lumine.keymaps,
      tooltipManager: lumine.tooltips,
      applicationDelegate: lumine.applicationDelegate,
      viewRegistry: lumine.views,
      assert: lumine.assert.bind(lumine),
      textEditorRegistry: lumine.textEditors,
      textEditorFactory: lumine.textEditorFactory,
    });
    workspace.initializeEditorWindows(lumine.window, window);
    workspace.editorWindowHost = lumine.auxiliaryWindowHost;
    workspace.initialize({ configDirPath: lumine.getConfigDirPath() });
    workspace.deserialize(workspaceState, lumine.deserializers);
    lumine.themes.workspace = workspace;
    lumine.repositories.attachWorkspace(workspace);
    lumine.workspaceDrops.workspace = workspace;
    workspace.workspaceDropManager = lumine.workspaceDrops;
    lumine.paneItemTransfers = new PaneItemTransferService({
      workspace,
      workspaceDrops: lumine.workspaceDrops,
      windowService: lumine.window,
      applicationDelegate: lumine.applicationDelegate,
    });
    workspace.paneItemTransferService = lumine.paneItemTransfers;
  }

  describe("Text Editor launcher provider", () => {
    let environment, providers, revoked, subscription;

    beforeEach(() => {
      environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
      providers = [];
      revoked = [];
      subscription = environment.packages.serviceHub.consume(
        "launcher.provider",
        "^1.0.0",
        (provider) => {
          providers.push(provider);
          return new Disposable(() => revoked.push(provider));
        },
      );
    });

    afterEach(() => {
      environment.destroy();
      subscription.dispose();
    });

    it("creates a new document without opening it or changing the active center pane", () => {
      assert.equal(providers.length, 1);
      const provider = providers[0];
      assert.equal(provider.id, "text-editor");
      assert.equal(provider.label, "Text Editor");
      const current = environment.workspace;
      const pane = current.getCenter().getActivePane();
      const before = current.getPaneItems();
      const editor = provider.create({ pane, window: current.getMainWindow() });
      try {
        assert.equal(editor instanceof TextEditor, true);
        assert.equal(editor.getPath(), undefined);
        assert.equal(editor.getText(), "");
        assert.equal(current.paneForItem(editor), undefined);
        assert.deepEqual(current.getPaneItems(), before);
        assert.equal(current.getCenter().getActivePane(), pane);
      } finally {
        editor.destroy();
      }
    });

    it("rejects cancellation before building a text editor", (t) => {
      const controller = new AbortController();
      controller.abort();
      const build = t.mock.method(environment.workspace, "buildTextEditor");
      assert.throws(() => providers[0].create({ signal: controller.signal }));
      assert.equal(build.mock.callCount(), 0);
    });

    it("replaces and invalidates the previous provider when the workspace resets", () => {
      const previous = providers[0];
      environment.workspace.reset(environment.packages);
      assert.equal(providers.length, 2);
      assert.ok(isEqual(revoked, [previous]));
      assert.throws(() => previous.create(), { message: /no longer active/ });
      const editor = providers[1].create();
      assert.equal(editor.isDestroyed(), false);
      editor.destroy();
    });

    it("unregisters and invalidates its provider when the workspace is destroyed", () => {
      const provider = providers[0];
      environment.workspace.destroy();
      assert.ok(isEqual(revoked, [provider]));
      assert.throws(() => provider.create(), { message: /no longer active/ });
      environment.workspace.destroy();
      assert.ok(isEqual(revoked, [provider]));
    });
  });

  describe("serialization", () => {
    it("only treats pane roots with saved items as holding a restorable layout", () => {
      const state = {
        paneContainers: { center: { main: { root: { deserializer: "Pane", items: [null] } } } },
      };
      assert.equal(workspace.hasPaneItemsToRestore(state), false);

      state.paneContainers.center.main.root.items.push({ deserializer: "TextEditor" });
      assert.equal(workspace.hasPaneItemsToRestore(state), true);
    });

    describe("when the workspace contains text editors", () => {
      it("registers every restored pane editor exactly once", async () => {
        await workspace.open("a");
        await workspace.open("b");
        const additions = [];
        const subscription = lumine.textEditors.observe((editor) => additions.push(editor));
        additions.length = 0;

        await simulateReload();

        assert.deepEqual(additions, workspace.getTextEditors());
        subscription.dispose();
      });

      it("constructs the view with the same panes", async () => {
        const pane1 = lumine.workspace.getActivePane();
        const pane2 = pane1.getActiveItem()
          ? (
              await workspace.copyPaneItem(pane1.getActiveItem(), {
                sourcePane: pane1,
                splitDirection: "right",
              })
            ).pane
          : pane1.splitRight();
        const pane3 = pane2.splitRight();
        let pane4 = null;

        await lumine.workspace.open(null).then((editor) => editor.setText("An untitled editor."));

        await lumine.workspace.open("b").then((editor) => pane2.activateItem(editor.copy()));

        await lumine.workspace.open("../sample.js").then((editor) => pane3.activateItem(editor));

        pane3.activeItem.setCursorScreenPosition([2, 4]);
        pane4 = pane2.splitDown();

        await lumine.workspace.open("../sample.txt").then((editor) => pane4.activateItem(editor));

        pane4.getActiveItem().setCursorScreenPosition([0, 2]);
        pane2.activate();

        await simulateReload();

        assert.equal(lumine.workspace.getTextEditors().length, 5);
        const [editor1, editor2, untitledEditor, editor3, editor4] =
          lumine.workspace.getTextEditors();
        const firstDirectory = lumine.project.getDirectories()[0];
        assert.notEqual(firstDirectory, undefined);
        assert.equal(editor1.getPath(), firstDirectory.resolve("b"));
        assert.equal(editor2.getPath(), firstDirectory.resolve("../sample.txt"));
        assert.ok(isEqual(editor2.getCursorScreenPosition(), [0, 2]));
        assert.equal(editor3.getPath(), firstDirectory.resolve("b"));
        assert.equal(editor4.getPath(), firstDirectory.resolve("../sample.js"));
        assert.ok(isEqual(editor4.getCursorScreenPosition(), [2, 4]));
        assert.equal(untitledEditor.getPath(), undefined);
        assert.equal(untitledEditor.getText(), "An untitled editor.");

        assert.equal(lumine.workspace.getActiveTextEditor().getPath(), editor3.getPath());
      });
    });

    describe("where there are no open panes or editors", () => {
      it("constructs the view with no open editors", async () => {
        lumine.workspace.getActivePane().destroy();
        assert.equal(lumine.workspace.getTextEditors().length, 0);
        await simulateReload();

        assert.equal(lumine.workspace.getTextEditors().length, 0);
      });
    });
  });

  describe("::open(itemOrURI, options)", () => {
    it("opens an untitled editor for an empty URI", async () => {
      const editor = await workspace.open("");
      assert.equal(editor, workspace.getActiveTextEditor());
      assert.equal(editor.getPath(), undefined);
    });

    it("allows a URI opener to build a text editor without file options", async () => {
      const filePath = lumine.project.resolvePath("a");
      const opener = workspace.addOpener((uri) => {
        if (uri === "lumine://workspace-file-options-spec") return workspace.openTextFile(filePath);
      });
      try {
        const editor = await workspace.open("lumine://workspace-file-options-spec");
        assert.equal(editor, workspace.getActiveTextEditor());
        assert.equal(editor.getPath(), filePath);
        assert.equal(editor.getText(), fs.readFileSync(filePath, "utf8"));
      } finally {
        opener.dispose();
      }
    });

    let openEvents = null;

    beforeEach((t) => {
      openEvents = [];
      workspace.onDidOpen((event) => openEvents.push(event));
      t.mock.method(workspace.getActivePane(), "activate");
    });

    describe("when the 'searchAllPanes' option is false (default)", () => {
      describe("when called without a uri or item", () => {
        it("adds and activates an empty editor on the active pane", async () => {
          let editor1;
          let editor2;

          editor1 = await workspace.open();

          assert.equal(editor1.getPath(), undefined);
          assert.ok(isEqual(workspace.getActivePane().items, [editor1]));
          assert.equal(workspace.getActivePaneItem(), editor1);
          assert.notEqual(workspace.getActivePane().activate.mock.callCount(), 0);
          assert.ok(
            isEqual(openEvents, [
              {
                uri: undefined,
                pane: workspace.getActivePane(),
                item: editor1,
                index: 0,
              },
            ]),
          );

          openEvents = [];
          editor2 = await workspace.open();

          assert.equal(editor2.getPath(), undefined);
          assert.ok(isEqual(workspace.getActivePane().items, [editor1, editor2]));
          assert.equal(workspace.getActivePaneItem(), editor2);
          assert.notEqual(workspace.getActivePane().activate.mock.callCount(), 0);
          assert.ok(
            isEqual(openEvents, [
              {
                uri: undefined,
                pane: workspace.getActivePane(),
                item: editor2,
                index: 1,
              },
            ]),
          );
        });
      });

      describe("when called with a uri", () => {
        describe("when the active pane already has an editor for the given uri", () => {
          it("activates the existing editor on the active pane", async () => {
            let editor;
            let editor1;
            let editor2;

            editor1 = await workspace.open("a");
            editor2 = await workspace.open("b");
            editor = await workspace.open("a");

            assert.equal(editor, editor1);
            assert.equal(workspace.getActivePaneItem(), editor);
            assert.notEqual(workspace.getActivePane().activate.mock.callCount(), 0);
            const firstDirectory = lumine.project.getDirectories()[0];
            assert.notEqual(firstDirectory, undefined);
            assert.ok(
              isEqual(openEvents, [
                {
                  uri: firstDirectory.resolve("a"),
                  item: editor1,
                  pane: lumine.workspace.getActivePane(),
                  index: 0,
                },
                {
                  uri: firstDirectory.resolve("b"),
                  item: editor2,
                  pane: lumine.workspace.getActivePane(),
                  index: 1,
                },
                {
                  uri: firstDirectory.resolve("a"),
                  item: editor1,
                  pane: lumine.workspace.getActivePane(),
                  index: 0,
                },
              ]),
            );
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
            t.mock.method(
              lumine.workspace.itemLocationStore,
              "load",
              _.constant(Promise.resolve("right")),
            );
            t.mock.method(lumine.workspace, "getOpeners", _.constant([opener]));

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
          beforeEach(() => {
            lumine.workspace.enablePersistence = true;
          });

          afterEach(async () => {
            await lumine.workspace.itemLocationStore.clear();
            lumine.workspace.enablePersistence = false;
          });

          it("adds and activates a new editor for the given path on the active pane", async () => {
            let editor = await workspace.open("a");

            const firstDirectory = lumine.project.getDirectories()[0];
            assert.notEqual(firstDirectory, undefined);
            assert.equal(editor.getURI(), firstDirectory.resolve("a"));
            assert.equal(workspace.getActivePaneItem(), editor);
            assert.ok(isEqual(workspace.getActivePane().items, [editor]));
            assert.notEqual(workspace.getActivePane().activate.mock.callCount(), 0);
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
            assert.ok(isEqual(workspace.getActivePane().items, [editor0]));
          });

          it("uses the location specified by the model's `getDefaultLocation()` method", async (t) => {
            const item = {
              canCopy: () => false,
              getDefaultLocation: t.mock.fn(() => "right"),
              getElement: () => document.createElement("div"),
            };
            const opener = t.mock.fn(() => item);
            const dock = lumine.workspace.getRightDock();
            t.mock.method(
              lumine.workspace.itemLocationStore,
              "load",
              _.constant(Promise.resolve()),
            );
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
            t.mock.method(lumine.workspace, "getOpeners", _.constant([opener]));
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
          assert.ok(isEqual(lumine.workspace.getPaneItems(), [item]));

          lumine.workspace.getActivePane().splitRight();
          lumine.workspace.getLeftDock().activate();
          const item2 = await lumine.workspace.open("a", {
            searchAllPanes: false,
          });
          assert.notEqual(item2, item);
          assert.equal(lumine.workspace.getActivePaneContainer().getLocation(), "center");
          assert.ok(isEqual(lumine.workspace.getPaneItems(), [item, item2]));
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
          assert.ok(isEqual(workspace.getActivePane().items, [editor0]));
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

          assert.ok(isEqual(workspace.getCenter().getPanes(), [anchorPane]));

          resolveItem(item);
          assert.equal(await opening, item);

          const openedPane = workspace.paneForItem(item);
          assert.notEqual(openedPane, anchorPane);
          assert.ok(isEqual(openedPane.getItems(), [item]));
          assert.ok(
            isEqual(workspace.getCenter().paneContainer.root.children, [anchorPane, openedPane]),
          );
        });
      });

      describe("when the 'split' option is 'left'", () => {
        it("opens the editor in a new pane to the left when the current pane has no row siblings", async () => {
          const pane1 = workspace.getActivePane();

          const editor = await workspace.open("a", { split: "left" });
          const pane2 = workspace.paneForItem(editor);

          assert.notEqual(pane2, pane1);
          assert.equal(workspace.getActivePane(), pane2);
          assert.ok(isEqual(workspace.getCenter().paneContainer.root.children, [pane2, pane1]));
        });

        it("opens the editor in the leftmost pane of the current pane axis", async () => {
          const pane1 = workspace.getActivePane();
          const pane2 = pane1.splitRight();
          assert.equal(workspace.getActivePane(), pane2);

          let editor = await workspace.open("a", { split: "left" });

          assert.equal(workspace.getActivePane(), pane1);
          assert.ok(isEqual(pane1.items, [editor]));
          assert.ok(isEqual(pane2.items, []));

          // Focus right pane and reopen the file on the left
          pane2.focus();
          editor = await workspace.open("a", { split: "left" });

          assert.equal(workspace.getActivePane(), pane1);
          assert.ok(isEqual(pane1.items, [editor]));
          assert.ok(isEqual(pane2.items, []));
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
          assert.ok(isEqual(pane1.items, []));
          assert.ok(isEqual(pane4.items, [editor]));
          assert.ok(
            isEqual(workspace.getCenter().paneContainer.root.children, [
              pane2.parent,
              pane4,
              pane1,
            ]),
          );
          assert.ok(isEqual(pane2.parent.children, [pane2, pane3]));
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
          assert.ok(isEqual(pane1.items, []));
          assert.ok(isEqual(pane2.items, [editor]));

          // Focus right pane and reopen the file on the right
          pane1.focus();
          editor = await workspace.open("a", { split: "right" });

          assert.equal(workspace.getActivePane(), pane2);
          assert.ok(isEqual(pane1.items, []));
          assert.ok(isEqual(pane2.items, [editor]));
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
            assert.ok(isEqual(pane4.items, [editor]));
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
          assert.ok(isEqual(workspace.getCenter().paneContainer.root.children, [pane2, pane1]));
        });

        it("opens the editor in the topmost pane of the current pane axis", async () => {
          const pane1 = workspace.getActivePane();
          const pane2 = pane1.splitDown();
          assert.equal(workspace.getActivePane(), pane2);

          let editor = await workspace.open("a", { split: "up" });

          assert.equal(workspace.getActivePane(), pane1);
          assert.ok(isEqual(pane1.items, [editor]));
          assert.ok(isEqual(pane2.items, []));

          // Focus bottom pane and reopen the file on the top
          pane2.focus();
          editor = await workspace.open("a", { split: "up" });

          assert.equal(workspace.getActivePane(), pane1);
          assert.ok(isEqual(pane1.items, [editor]));
          assert.ok(isEqual(pane2.items, []));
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
          assert.ok(isEqual(pane1.items, []));
          assert.ok(isEqual(pane4.items, [editor]));
          assert.ok(
            isEqual(workspace.getCenter().paneContainer.root.children, [
              pane2.parent,
              pane4,
              pane1,
            ]),
          );
          assert.ok(isEqual(pane2.parent.children, [pane2, pane3]));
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
          assert.ok(isEqual(pane1.items, []));
          assert.ok(isEqual(pane2.items, [editor]));

          // Focus bottom pane and reopen the file on the right
          pane1.focus();
          editor = await workspace.open("a", { split: "down" });

          assert.equal(workspace.getActivePane(), pane2);
          assert.ok(isEqual(pane1.items, []));
          assert.ok(isEqual(pane2.items, [editor]));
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
            assert.ok(isEqual(pane4.items, [editor]));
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
          assert.ok(isEqual(pane2.items, [editor]));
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
          assert.ok(isEqual(pane2.items, [editor]));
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
          assert.ok(isEqual(pane2.items, [editor]));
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
          assert.ok(isEqual(pane2.items, [editor]));
          assert.equal(workspace.getActivePane(), pane1);
        });
      });
    });

    describe("when an initialLine and initialColumn are specified", () => {
      it("moves the cursor to the indicated location", async () => {
        await workspace.open("a", { initialLine: 1, initialColumn: 5 });

        assert.ok(isEqual(workspace.getActiveTextEditor().getCursorBufferPosition(), [1, 5]));

        await workspace.open("a", { initialLine: 2, initialColumn: 4 });

        assert.ok(isEqual(workspace.getActiveTextEditor().getCursorBufferPosition(), [2, 4]));

        await workspace.open("a", { initialLine: 0, initialColumn: 0 });

        assert.ok(isEqual(workspace.getActiveTextEditor().getCursorBufferPosition(), [0, 0]));

        await workspace.open("a", { initialLine: NaN, initialColumn: 4 });

        assert.ok(isEqual(workspace.getActiveTextEditor().getCursorBufferPosition(), [0, 4]));

        await workspace.open("a", { initialLine: 2, initialColumn: NaN });

        assert.ok(isEqual(workspace.getActiveTextEditor().getCursorBufferPosition(), [2, 0]));

        await workspace.open("a", {
          initialLine: Infinity,
          initialColumn: Infinity,
        });

        assert.ok(isEqual(workspace.getActiveTextEditor().getCursorBufferPosition(), [2, 11]));

        await workspace.open("a", { initialLine: null, initialColumn: 4 });

        assert.ok(isEqual(workspace.getActiveTextEditor().getCursorBufferPosition(), [0, 4]));

        await workspace.open("a", { initialLine: 2, initialColumn: null });

        assert.ok(isEqual(workspace.getActiveTextEditor().getCursorBufferPosition(), [2, 0]));
      });

      it("does not throw when opened without position options", async () => {
        await workspace.open("a", {});
        await workspace.open("a", { initialLine: null, initialColumn: null });
        await workspace.open("a", {
          initialLine: undefined,
          initialColumn: undefined,
        });
      });

      it("does not throw when opening a file outside the project with null position options", async () => {
        // lumine-application.js parsePathToOpen() sets initialLine/initialColumn to null
        // for files opened without a line:column suffix (e.g. via recent files or drag-and-drop)
        const dir = temp.mkdirSync("outside-project");
        const filePath = path.join(dir, "outside.txt");
        fs.writeFileSync(filePath, "content outside project\n");

        await workspace.open(filePath, { initialLine: null, initialColumn: null });

        assert.ok(isEqual(workspace.getActiveTextEditor().getCursorBufferPosition(), [0, 0]));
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

    describe("when the file size is over the limit defined in `core.warnOnLargeFileLimit`", () => {
      const shouldPromptForFileOfSize = async (size, shouldPrompt) => {
        fsGetSizeSyncSpy.mock.mockImplementation(() => size * 1048577);

        let selectedButtonIndex = 1; // cancel
        lumine.applicationDelegate.confirm.mock.mockImplementation(() =>
          Promise.resolve(selectedButtonIndex),
        );

        let editor = await workspace.open("sample.js");
        if (shouldPrompt) {
          assert.equal(editor, undefined);
          assert.notEqual(lumine.applicationDelegate.confirm.mock.callCount(), 0);

          lumine.applicationDelegate.confirm.mock.resetCalls();
          selectedButtonIndex = 0; // open the file

          await workspace.open("sample.js");

          assert.notEqual(lumine.applicationDelegate.confirm.mock.callCount(), 0);
        } else {
          assert.notEqual(editor, undefined);
        }
      };

      it("prompts before opening the file", async () => {
        lumine.config.set("core.warnOnLargeFileLimit", 20);
        await shouldPromptForFileOfSize(20, true);
      });

      it("doesn't prompt on files below the limit", async () => {
        lumine.config.set("core.warnOnLargeFileLimit", 30);
        await shouldPromptForFileOfSize(20, false);
      });

      it("prompts for smaller files with a lower limit", async () => {
        lumine.config.set("core.warnOnLargeFileLimit", 5);
        await shouldPromptForFileOfSize(10, true);
      });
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

      const filePath = path.join(
        require("node:path").resolve(__dirname, "../../spec"),
        "fixtures",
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

        assert.ok(
          lumine.applicationDelegate.addRecentDocument.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [__filename]),
          ),
        );
      });
    }

    it("notifies ::onDidAddTextEditor observers", async (t) => {
      const absolutePath = require.resolve("../../spec/fixtures/dir/a");
      const newEditorHandler = t.mock.fn();
      workspace.onDidAddTextEditor(newEditorHandler);

      let editor = await workspace.open(absolutePath);

      assert.equal(newEditorHandler.mock.calls[0].arguments[0].textEditor, editor);
    });

    describe("when there is an error opening the file", () => {
      let notificationSpy = null;
      beforeEach((t) => {
        return lumine.notifications.onDidAddNotification((notificationSpy = t.mock.fn()));
      });

      describe("when a file does not exist", () => {
        it("creates an empty buffer for the specified path", async () => {
          await workspace.open("not-a-file.md");

          const editor = workspace.getActiveTextEditor();
          assert.equal(notificationSpy.mock.callCount(), 0);
          assert.ok(editor.getPath().includes("not-a-file.md"));
        });
      });

      describe("when the user does not have access to the file", () => {
        beforeEach(() => {
          fsOpenSyncSpy.mock.mockImplementation((path) => {
            const error = new Error(`EACCES, permission denied '${path}'`);
            error.path = path;
            error.code = "EACCES";
            throw error;
          });
        });

        it("creates a notification", async () => {
          await workspace.open("file1");

          assert.notEqual(notificationSpy.mock.callCount(), 0);
          const notification = notificationSpy.mock.calls.at(-1).arguments[0];
          assert.equal(notification.getType(), "warning");
          assert.equal(notification.getMessage(), "Unable to open file");
          assert.ok(notification.getDetail().includes("file1"));
        });
      });

      describe("when the the operation is not permitted", () => {
        beforeEach(() => {
          fsOpenSyncSpy.mock.mockImplementation((path) => {
            const error = new Error(`EPERM, operation not permitted '${path}'`);
            error.path = path;
            error.code = "EPERM";
            throw error;
          });
        });

        it("creates a notification", async () => {
          await workspace.open("file1");

          assert.notEqual(notificationSpy.mock.callCount(), 0);
          const notification = notificationSpy.mock.calls.at(-1).arguments[0];
          assert.equal(notification.getType(), "warning");
          assert.ok(notification.getMessage().includes("Unable to open"));
          assert.ok(notification.getDetail().includes("file1"));
        });
      });

      describe("when the the file is already open in windows", () => {
        beforeEach(() => {
          fsOpenSyncSpy.mock.mockImplementation((path) => {
            const error = new Error(`EBUSY, resource busy or locked '${path}'`);
            error.path = path;
            error.code = "EBUSY";
            throw error;
          });
        });

        it("creates a notification", async () => {
          await workspace.open("file1");

          assert.notEqual(notificationSpy.mock.callCount(), 0);
          const notification = notificationSpy.mock.calls.at(-1).arguments[0];
          assert.equal(notification.getType(), "warning");
          assert.ok(notification.getMessage().includes("Unable to open"));
          assert.ok(notification.getDetail().includes("file1"));
        });
      });

      describe("when there is an unhandled error", () => {
        beforeEach(() => {
          fsOpenSyncSpy.mock.mockImplementation((_path) => {
            throw new Error("I dont even know what is happening right now!!");
          });
        });

        it("rejects the promise", async () => {
          await assert.rejects(workspace.open("file1"), {
            message: "I dont even know what is happening right now!!",
          });
        });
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
        assert.ok(isEqual(pane.getItems(), [editor1, editor2]));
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
        assert.deepEqual(
          addError.mock.calls.map((call) => call.arguments),
          [
            [
              "Unable to close workspace item",
              {
                detail: error.message,
                stack: error.stack,
              },
            ],
          ],
        );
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
      assert.ok(isEqual(pane.getItems(), [persistent]));
      assert.equal(destroyItem.mock.callCount(), 0);
      assert.equal(persistent.destroy.mock.callCount(), 0);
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
        assert.ok(
          oldPane.destroyItem.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [outgoing, true]),
          ),
        );
        assert.equal(isolatedWorkspace.paneForItem(persistent), undefined);

        current = false;
        isolatedWorkspace.reset(environment.packages);
        const newPane = isolatedWorkspace.getCenter().getActivePane();
        const incoming = buildItem("New generation item");
        if (adoptPersistentItem) newPane.addItem(persistent);
        newPane.addItem(incoming);
        isolatedWorkspace.destroyedItemURIs = ["new-generation-history"];
        release(true);
        await rejected;

        assert.notEqual(newPane, oldPane);
        assert.equal(newPane.isDestroyed(), false);
        assert.ok(newPane.getItems().includes(incoming));
        assert.equal(incoming.destroy.mock.callCount(), 0);
        assert.ok(isEqual(isolatedWorkspace.destroyedItemURIs, ["new-generation-history"]));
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
      t.mock.method(pane, "destroyItem", _.constant(Promise.reject(error)));

      await assert.rejects(
        isolatedWorkspace.clear({ locations: ["center"] }),
        (thrown) => thrown === error,
      );

      assert.equal(isolatedWorkspace.paneForItem(persistent), pane);
      assert.equal(persistent.destroy.mock.callCount(), 0);
      assert.equal(pane.isDestroyed(), false);
    });

    for (const operation of ["clear", "deserialize"]) {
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
            isolatedWorkspace.destroyedItemURIs = ["new-generation-history"];
          });
          try {
            const failure = await runLayoutChange(operation).catch((error) => error);

            assert.equal(failure.code, "ABORT_ERR");
            assert.equal(newPane.isDestroyed(), false);
            assert.ok(newPane.getItems().includes(incoming));
            assert.equal(incoming.destroy.mock.callCount(), 0);
            assert.ok(isEqual(isolatedWorkspace.destroyedItemURIs, ["new-generation-history"]));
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
          assert.ok(isEqual(failure.errors, [primary, cleanup]));
          assert.equal(failure.cause, primary);
          assert.equal(first.destroy.mock.callCount(), 1);
          assert.equal(first.isDestroyed(), true);
          assert.equal(second.destroy.mock.callCount(), 1);
          assert.equal(newPane.isDestroyed(), false);
          assert.ok(isEqual(newPane.getItems(), [incoming]));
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
            assert.ok(isEqual(isolatedWorkspace.getPaneItems(), []));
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
      t.mock.method(environment.project, "bufferForPath", _.constant(Promise.resolve(buffer)));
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

    it("resolves to false when saving is cancelled", async () => {
      const editor = await workspace.open(temp.openSync().path);
      editor.shouldPromptToSave.mock.restore();
      lumine.config.set("core.promptOnCloseDirtyBuffer", true);
      editor.setText("Unsaved changes");
      lumine.applicationDelegate.confirm.mock.mockImplementation(_.constant(Promise.resolve(1)));

      assert.equal(editor.shouldPromptToSave(), true);
      assert.equal(await workspace.toggle(editor), false);
      assert.notEqual(lumine.applicationDelegate.confirm.mock.callCount(), 0);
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
      assert.ok(isEqual(activePaneContainers, [leftDock]));
      assert.ok(isEqual(activePanes, [leftPane2]));
      assert.ok(isEqual(activeItems, [leftItem3]));

      clearEvents();
      leftPane1.activate();
      leftPane1.activate();
      assert.equal(workspace.getActivePaneContainer(), leftDock);
      assert.equal(workspace.getActivePane(), leftPane1);
      assert.equal(workspace.getActivePaneItem(), leftItem1);
      assert.ok(isEqual(activePaneContainers, []));
      assert.ok(isEqual(activePanes, [leftPane1]));
      assert.ok(isEqual(activeItems, [leftItem1]));

      clearEvents();
      leftPane1.activateItem(leftItem2);
      leftPane1.activateItem(leftItem2);
      assert.equal(workspace.getActivePaneContainer(), leftDock);
      assert.equal(workspace.getActivePane(), leftPane1);
      assert.equal(workspace.getActivePaneItem(), leftItem2);
      assert.ok(isEqual(activePaneContainers, []));
      assert.ok(isEqual(activePanes, []));
      assert.ok(isEqual(activeItems, [leftItem2]));

      clearEvents();
      assert.equal(rightDock.getActivePane(), rightPane2);
      rightPane1.activate();
      rightPane1.activate();
      assert.equal(workspace.getActivePaneContainer(), rightDock);
      assert.equal(workspace.getActivePane(), rightPane1);
      assert.equal(workspace.getActivePaneItem(), rightItem1);
      assert.ok(isEqual(activePaneContainers, [rightDock]));
      assert.ok(isEqual(activePanes, [rightPane1]));
      assert.ok(isEqual(activeItems, [rightItem1]));

      clearEvents();
      rightPane1.activateItem(rightItem2);
      assert.equal(workspace.getActivePaneContainer(), rightDock);
      assert.equal(workspace.getActivePane(), rightPane1);
      assert.equal(workspace.getActivePaneItem(), rightItem2);
      assert.ok(isEqual(activePaneContainers, []));
      assert.ok(isEqual(activePanes, []));
      assert.ok(isEqual(activeItems, [rightItem2]));

      clearEvents();
      assert.equal(bottomDock.getActivePane(), bottomPane2);
      bottomPane2.activate();
      bottomPane2.activate();
      assert.equal(workspace.getActivePaneContainer(), bottomDock);
      assert.equal(workspace.getActivePane(), bottomPane2);
      assert.equal(workspace.getActivePaneItem(), bottomItem3);
      assert.ok(isEqual(activePaneContainers, [bottomDock]));
      assert.ok(isEqual(activePanes, [bottomPane2]));
      assert.ok(isEqual(activeItems, [bottomItem3]));

      clearEvents();
      center.activate();
      center.activate();
      assert.equal(workspace.getActivePaneContainer(), center);
      assert.equal(workspace.getActivePane(), centerPane2);
      assert.equal(workspace.getActivePaneItem(), centerItem3);
      assert.ok(isEqual(activePaneContainers, [center]));
      assert.ok(isEqual(activePanes, [centerPane2]));
      assert.ok(isEqual(activeItems, [centerItem3]));

      clearEvents();
      centerPane1.activate();
      centerPane1.activate();
      assert.equal(workspace.getActivePaneContainer(), center);
      assert.equal(workspace.getActivePane(), centerPane1);
      assert.equal(workspace.getActivePaneItem(), centerItem1);
      assert.ok(isEqual(activePaneContainers, []));
      assert.ok(isEqual(activePanes, [centerPane1]));
      assert.ok(isEqual(activeItems, [centerItem1]));
    });
  });

  describe("::onDidStopChangingActivePaneItem()", () => {
    it("invokes observers when the active item of the active pane stops changing", async () => {
      const pane1 = lumine.workspace.getCenter().getActivePane();
      const pane2 = pane1.splitRight({
        items: [copyableElement("div"), copyableElement("div")],
      });
      lumine.workspace
        .getLeftDock()
        .getActivePane()
        .addItem(copyableElement("div", ["left"]));

      const emittedItems = [];
      lumine.workspace.onDidStopChangingActivePaneItem((item) => emittedItems.push(item));

      pane2.activateNextItem();
      pane2.activateNextItem();
      pane1.activate();
      lumine.workspace.getLeftDock().activate();

      await timeoutPromise(100);
      assert.ok(isEqual(emittedItems, [lumine.workspace.getLeftDock().getActivePaneItem()]));
    });
  });

  describe("the pane-item-used and text-editor-used hooks", () => {
    it("emits the pane-item hook for a non-text pane item", (t) => {
      Promise.resolve();
      const paneItemUsed = t.mock.fn();
      const textEditorUsed = t.mock.fn();
      lumine.hooks.on("core:pane-item-used", paneItemUsed);
      lumine.hooks.on("core:text-editor-used", textEditorUsed);

      lumine.workspace.getActivePane().addItem(copyableElement("div"));

      assert.equal(paneItemUsed.mock.callCount(), 1);
      assert.equal(textEditorUsed.mock.callCount(), 0);
    });

    it("emits both hooks for NullGrammar without calling it a real grammar", async (t) => {
      Promise.resolve();
      const paneItemUsed = t.mock.fn();
      const textEditorUsed = t.mock.fn();
      const grammarUsed = t.mock.fn();
      lumine.hooks.on("core:pane-item-used", paneItemUsed);
      lumine.hooks.on("core:text-editor-used", textEditorUsed);
      lumine.hooks.on("core:grammar-used", grammarUsed);

      await lumine.workspace.open(null, { autoIndent: false });

      assert.equal(paneItemUsed.mock.callCount(), 1);
      assert.equal(textEditorUsed.mock.callCount(), 1);
      assert.equal(grammarUsed.mock.callCount(), 0);
    });

    it("does not treat a mini editor registered with a document role as a text surface", (t) => {
      Promise.resolve();
      const textEditorUsed = t.mock.fn();
      lumine.hooks.on("core:text-editor-used", textEditorUsed);
      const mini = lumine.workspace.buildTextEditor({ mini: true });

      const registration = lumine.textEditors.add(mini, { role: "viewer" });

      assert.equal(textEditorUsed.mock.callCount(), 0);
      registration.dispose();
      mini.destroy();
    });
  });

  describe("the grammar-used hook", () => {
    it("emits the core, root-scope, and package hooks in order and only once", async () => {
      await lumine.packages.activatePackage("language-javascript");

      Promise.resolve();
      const hooks = [];
      lumine.hooks.on("core:grammar-used", () => hooks.push("core"));
      lumine.hooks.on("source.js:root-scope-used", () => hooks.push("root"));
      lumine.hooks.on("language-javascript:grammar-used", () => hooks.push("package"));

      const editor = await lumine.workspace.open("sample.js", { autoIndent: false });
      assert.ok(isEqual(hooks, ["core", "root", "package"]));

      lumine.grammars.assignLanguageMode(editor, "source.js");
      assert.ok(isEqual(hooks, ["core", "root", "package"]));
    });

    it("does not emit grammar hooks for NullGrammar", async (t) => {
      Promise.resolve();
      const coreGrammarUsed = t.mock.fn();
      const nullRootScopeUsed = t.mock.fn();
      const missingPackageUsed = t.mock.fn();
      lumine.hooks.on("core:grammar-used", coreGrammarUsed);
      lumine.hooks.on("text.plain.null-grammar:root-scope-used", nullRootScopeUsed);
      lumine.hooks.on("undefined:grammar-used", missingPackageUsed);

      await lumine.workspace.open(null, { autoIndent: false });

      assert.equal(coreGrammarUsed.mock.callCount(), 0);
      assert.equal(nullRootScopeUsed.mock.callCount(), 0);
      assert.equal(missingPackageUsed.mock.callCount(), 0);
    });

    it("fires when opening a file or changing the grammar of an open file", async (t) => {
      await lumine.packages.activatePackage("language-javascript");
      await lumine.packages.activatePackage("language-python");

      const observeTextEditorsSpy = t.mock.fn();
      const javascriptGrammarUsed = t.mock.fn();
      const pythonGrammarUsed = t.mock.fn();

      Promise.resolve();
      lumine.hooks.on("language-javascript:grammar-used", () => {
        lumine.workspace.observeTextEditors(observeTextEditorsSpy);
        javascriptGrammarUsed();
      });
      lumine.hooks.on("language-python:grammar-used", pythonGrammarUsed);

      assert.equal(javascriptGrammarUsed.mock.callCount(), 0);
      assert.equal(observeTextEditorsSpy.mock.callCount(), 0);
      const editor = await lumine.workspace.open("sample.js", {
        autoIndent: false,
      });
      assert.notEqual(javascriptGrammarUsed.mock.callCount(), 0);
      assert.equal(observeTextEditorsSpy.mock.callCount(), 1);

      assert.equal(pythonGrammarUsed.mock.callCount(), 0);
      lumine.grammars.assignLanguageMode(editor, "source.python");
      assert.notEqual(pythonGrammarUsed.mock.callCount(), 0);
    });

    it("observes document, fragment, and viewer editors but not input editors", async (t) => {
      await Promise.all([
        lumine.packages.activatePackage("language-javascript"),
        lumine.packages.activatePackage("language-python"),
        lumine.packages.activatePackage("language-c"),
        lumine.packages.activatePackage("language-css"),
      ]);

      Promise.resolve();
      const documentGrammarUsed = t.mock.fn();
      const fragmentGrammarUsed = t.mock.fn();
      const viewerGrammarUsed = t.mock.fn();
      const inputGrammarUsed = t.mock.fn();
      lumine.hooks.on("language-c:grammar-used", documentGrammarUsed);
      lumine.hooks.on("language-javascript:grammar-used", fragmentGrammarUsed);
      lumine.hooks.on("language-python:grammar-used", viewerGrammarUsed);
      lumine.hooks.on("language-css:grammar-used", inputGrammarUsed);

      const documentEditor = workspace.buildTextEditor();
      const fragment = workspace.buildTextEditor();
      const viewer = workspace.buildTextEditor();
      const input = workspace.buildTextEditor({ mini: true });
      lumine.grammars.assignLanguageMode(documentEditor, "source.c");
      lumine.grammars.assignLanguageMode(fragment, "source.js");
      lumine.grammars.assignLanguageMode(viewer, "source.python");
      lumine.grammars.assignLanguageMode(input, "source.css");

      const documentRegistration = lumine.textEditors.add(documentEditor, { role: "document" });
      const fragmentRegistration = lumine.textEditors.add(fragment, { role: "fragment" });
      const viewerRegistration = lumine.textEditors.add(viewer, { role: "viewer" });
      const inputRegistration = lumine.textEditors.add(input, { role: "input" });

      assert.equal(documentGrammarUsed.mock.callCount(), 1);
      assert.equal(fragmentGrammarUsed.mock.callCount(), 1);
      assert.equal(viewerGrammarUsed.mock.callCount(), 1);
      assert.equal(inputGrammarUsed.mock.callCount(), 0);

      documentRegistration.dispose();
      fragmentRegistration.dispose();
      viewerRegistration.dispose();
      inputRegistration.dispose();
      documentEditor.destroy();
      fragment.destroy();
      viewer.destroy();
      input.destroy();
    });

    it("emits package hooks for real injection layers without root-scope hooks", async (t) => {
      await Promise.all([
        lumine.packages.activatePackage("language-html"),
        lumine.packages.activatePackage("language-javascript"),
      ]);

      Promise.resolve();
      const javascriptGrammarUsed = t.mock.fn();
      const javascriptRootScopeUsed = t.mock.fn();
      let editor;
      const usedGrammars = () => {
        const mode = editor.getBuffer().getLanguageMode();
        return mode.getUsedGrammars
          ? mode.getUsedGrammars()
          : mode.getAllInjectionLayers().map((layer) => layer.grammar);
      };
      lumine.hooks.on("language-javascript:grammar-used", () => {
        javascriptGrammarUsed();
        assert.equal(
          usedGrammars().some((grammar) => grammar.packageName === "language-javascript"),
          false,
        );
      });
      lumine.hooks.on("source.js:root-scope-used", javascriptRootScopeUsed);

      editor = await lumine.workspace.open(null, { autoIndent: false });
      editor.setText("<script>const answer = 42;</script>");
      lumine.grammars.assignLanguageMode(editor, "text.html.basic");
      await editor.getBuffer().getLanguageMode().ready;

      assert.equal(javascriptGrammarUsed.mock.callCount(), 1);
      assert.equal(javascriptRootScopeUsed.mock.callCount(), 0);
      assert.equal(
        usedGrammars().some((grammar) => grammar.packageName === "language-javascript"),
        true,
      );
    });
  });

  describe("the root-scope-used hook", () => {
    it("fires when opening a file or changing the grammar of an open file", async (t) => {
      await lumine.packages.activatePackage("language-javascript");
      await lumine.packages.activatePackage("language-python");

      const observeTextEditorsSpy = t.mock.fn();
      const javascriptGrammarUsed = t.mock.fn();
      const pythonGrammarUsed = t.mock.fn();

      Promise.resolve();
      lumine.hooks.on("source.js:root-scope-used", () => {
        lumine.workspace.observeTextEditors(observeTextEditorsSpy);
        javascriptGrammarUsed();
      });
      lumine.hooks.on("source.python:root-scope-used", pythonGrammarUsed);

      assert.equal(javascriptGrammarUsed.mock.callCount(), 0);
      assert.equal(observeTextEditorsSpy.mock.callCount(), 0);
      const editor = await lumine.workspace.open("sample.js", {
        autoIndent: false,
      });
      assert.notEqual(javascriptGrammarUsed.mock.callCount(), 0);
      assert.equal(observeTextEditorsSpy.mock.callCount(), 1);

      assert.equal(pythonGrammarUsed.mock.callCount(), 0);
      lumine.grammars.assignLanguageMode(editor, "source.python");
      assert.notEqual(pythonGrammarUsed.mock.callCount(), 0);
    });
  });

  describe("the file opened hook", () => {
    it("fires when opening a file", async (t) => {
      const packageUsed = t.mock.fn();

      Promise.resolve();
      lumine.hooks.on("sample.js:file-name-opened", packageUsed);

      assert.equal(packageUsed.mock.callCount(), 0);
      await lumine.workspace.open("sample.js", {
        autoIndent: false,
      });
      assert.notEqual(packageUsed.mock.callCount(), 0);
    });
  });

  describe("::reopenItem()", () => {
    it("opens the uri associated with the last closed pane that isn't currently open", async () => {
      const pane = workspace.getActivePane();

      await workspace.open("a");
      await workspace.open("b");
      await workspace.open("file1");
      await workspace.open();

      // does not reopen items with no uri
      assert.equal(workspace.getActivePaneItem().getURI(), undefined);
      pane.destroyActiveItem();

      await workspace.reopenItem();

      const firstDirectory = lumine.project.getDirectories()[0];
      assert.notEqual(firstDirectory, undefined);

      assert.notEqual(workspace.getActivePaneItem().getURI(), undefined);

      // destroy all items
      assert.equal(workspace.getActivePaneItem().getURI(), firstDirectory.resolve("file1"));
      pane.destroyActiveItem();
      assert.equal(workspace.getActivePaneItem().getURI(), firstDirectory.resolve("b"));
      pane.destroyActiveItem();
      assert.equal(workspace.getActivePaneItem().getURI(), firstDirectory.resolve("a"));
      pane.destroyActiveItem();

      // reopens items with uris
      assert.equal(workspace.getActivePaneItem(), undefined);

      await workspace.reopenItem();

      assert.equal(workspace.getActivePaneItem().getURI(), firstDirectory.resolve("a"));

      // does not reopen items that are already open
      await workspace.open("b");

      assert.equal(workspace.getActivePaneItem().getURI(), firstDirectory.resolve("b"));

      await workspace.reopenItem();

      assert.equal(workspace.getActivePaneItem().getURI(), firstDirectory.resolve("file1"));
    });
  });

  describe("::openLicense()", () => {
    it("opens the license as plain-text in a buffer", async () => {
      await workspace.openLicense();
      assert.match(workspace.getActivePaneItem().getText(), /Copyright/);
    });
  });

  describe("::openThirdPartyNotices()", () => {
    it("opens inherited terms separately from the editor's own license", async () => {
      const license = await workspace.openLicense();
      assert.doesNotMatch(license.getText(), /BEGIN THIRD-PARTY LICENSE/);
      const notices = await workspace.openThirdPartyNotices();
      assert.match(notices.getText(), /BEGIN THIRD-PARTY LICENSE/);
      assert.notEqual(notices.getPath(), license.getPath());
    });
  });

  describe("::isTextEditor(obj)", () => {
    it("returns true when the passed object is an instance of `TextEditor`", () => {
      assert.equal(workspace.isTextEditor(new TextEditor()), true);
      assert.equal(workspace.isTextEditor({ getText: () => null }), false);
      assert.equal(workspace.isTextEditor(null), false);
      assert.equal(workspace.isTextEditor(undefined), false);
    });
  });

  describe("::buildTextEditor()", () => {
    it("maintains automatic plain text for normal, mini, and supplied-buffer editors", async () => {
      await lumine.packages.activatePackage("language-text");
      const suppliedBuffer = new TextBuffer();
      const editors = [
        workspace.buildTextEditor(),
        workspace.buildTextEditor({ mini: true }),
        workspace.buildTextEditor({ buffer: suppliedBuffer }),
      ];

      for (const editor of editors) {
        assert.equal(editor.getGrammar().scopeName, "text.plain");
      }

      for (const editor of editors) editor.destroy();
    });

    it("shares maintenance for a supplied buffer and releases each editor's lease", async () => {
      await lumine.packages.activatePackage("language-text");
      const buffer = new TextBuffer();
      buffer.retain();
      const first = workspace.buildTextEditor({ buffer });
      const second = workspace.buildTextEditor({ buffer });

      first.destroy();
      assert.equal(buffer.isDestroyed(), false);
      assert.equal(lumine.grammars.grammarScoresByBuffer.has(buffer), true);

      second.destroy();
      assert.equal(buffer.isDestroyed(), false);
      assert.equal(lumine.grammars.grammarScoresByBuffer.has(buffer), false);

      buffer.release();
    });
  });

  describe("::getActiveTextEditor()", () => {
    describe("when the workspace center's active pane item is a text editor", () => {
      describe("when the workspace center has focus", () => {
        it("returns the text editor", () => {
          const workspaceCenter = workspace.getCenter();
          const editor = new TextEditor();
          workspaceCenter.getActivePane().activateItem(editor);
          workspaceCenter.activate();

          assert.equal(workspace.getActiveTextEditor(), editor);
        });
      });

      describe("when a dock has focus", () => {
        it("returns the text editor", () => {
          const workspaceCenter = workspace.getCenter();
          const editor = new TextEditor();
          workspaceCenter.getActivePane().activateItem(editor);
          workspace.getLeftDock().activate();

          assert.equal(workspace.getActiveTextEditor(), editor);
        });
      });
    });

    describe("when the workspace center's active pane item is not a text editor", () => {
      it("returns undefined", () => {
        const workspaceCenter = workspace.getCenter();
        const nonEditorItem = copyableElement("div");
        workspaceCenter.getActivePane().activateItem(nonEditorItem);

        assert.equal(workspace.getActiveTextEditor(), undefined);
      });
    });
  });

  describe("::getTextEditorForElement()", () => {
    it("resolves an unregistered editor structurally from a descendant", () => {
      const editor = workspace.buildTextEditor();
      const descendant = document.createElement("span");
      editor.getElement().appendChild(descendant);

      assert.equal(workspace.getTextEditorForElement(descendant), editor);
      assert.equal(workspace.getTextEditorForElement(document), null);
      assert.equal(workspace.getTextEditorForElement(null), null);
      editor.destroy();
    });

    it("can exclude mini editors", () => {
      const mini = workspace.buildTextEditor({ mini: true });
      assert.equal(workspace.getTextEditorForElement(mini.getElement()), mini);
      assert.equal(
        workspace.getTextEditorForElement(mini.getElement(), { includeMini: false }),
        null,
      );
      mini.destroy();
    });

    it("returns the innermost qualifying editor", () => {
      const outer = workspace.buildTextEditor();
      const inner = workspace.buildTextEditor();
      const target = document.createElement("span");
      inner.getElement().appendChild(target);
      outer.getElement().appendChild(inner.getElement());

      assert.equal(workspace.getTextEditorForElement(target), inner);
      inner.destroy();
      outer.destroy();
    });
  });

  describe("::getPaneItemForTarget()", () => {
    it("resolves a registered control without changing the active command context", async () => {
      globalThis.attachToDOM(workspace.getElement());
      const representedItem = await workspace.open();
      const activeItem = await workspace.open();
      const pane = workspace.paneForItem(representedItem);
      const control = document.createElement("div");
      const descendant = document.createElement("span");
      const frame = document.createElement("iframe");
      control.append(descendant, frame);
      pane.getElement().append(control);
      const registration = workspace.addPaneItemTarget(control, representedItem);

      try {
        assert.equal(workspace.getPaneItemForTarget(descendant), representedItem);
        const context = workspace.resolveCommandContext(descendant);
        assert.equal(context.pane, pane);
        assert.equal(context.item, activeItem);
        assert.equal(context.documentItem, activeItem);
        assert.equal(context.fileEditor, activeItem);

        const frameTarget = frame.contentDocument.body;
        assert.equal(workspace.getPaneItemForTarget(frameTarget), undefined);
        const frameContext = workspace.resolveCommandContext(frameTarget);
        assert.equal(frameContext.window, context.window);
        assert.equal(frameContext.pane, pane);
        assert.equal(frameContext.documentItem, activeItem);

        registration.dispose();
        assert.equal(workspace.getPaneItemForTarget(descendant), undefined);
        assert.equal(workspace.paneForItem(representedItem), pane);
      } finally {
        registration.dispose();
        control.remove();
      }
    });
  });

  describe("::resolveCommandContext()", () => {
    it("captures a directly targeted file editor and the backing editor of an embedded cell", async () => {
      globalThis.attachToDOM(workspace.getElement());
      const direct = await workspace.open();
      const backing = workspace.buildTextEditor();
      const cell = workspace.buildTextEditor();
      const element = document.createElement("div");
      element.append(cell.getElement());
      const notebook = {
        element,
        getTitle: () => "Notebook",
        getFileTextEditor: () => backing,
        getActiveEmbeddedTextEditor: () => cell,
        destroy() {
          cell.destroy();
          backing.destroy();
        },
      };
      await workspace.open(notebook);

      const directContext = workspace.resolveCommandContext(direct.getElement());
      assert.equal(directContext.documentItem, notebook);
      assert.equal(directContext.fileEditor, direct);
      const embeddedContext = workspace.resolveCommandContext(cell.getElement());
      assert.equal(embeddedContext.documentItem, notebook);
      assert.equal(embeddedContext.embeddedEditor, cell);
      assert.equal(embeddedContext.fileEditor, backing);
    });

    it("checks pane ownership without enumerating the workspace layout", (t) => {
      const active = workspace.getCenter().getActivePane();
      const split = active.splitRight({ activate: false });
      const splitElement = split.getElement();
      const parent = split.getParent();
      const unregisteredCenter = workspace.createCenter();
      const unregistered = unregisteredCenter.getActivePane().getElement();
      const enumerate = t.mock.method(workspace, "getPanes");

      try {
        assert.equal(workspace.resolveCommandContext(splitElement).pane, split);
        assert.equal(workspace.resolveCommandContext(unregistered).pane, active);
        assert.equal(enumerate.mock.callCount(), 0);

        split.destroy();
        assert.equal(split.getParent(), parent);
        enumerate.mock.resetCalls();
        assert.equal(workspace.resolveCommandContext(splitElement).pane, active);
        assert.equal(enumerate.mock.callCount(), 0);
      } finally {
        if (!split.isDestroyed()) split.destroy();
        unregisteredCenter.destroy();
      }
    });
  });

  describe("::getFocusedTextEditor()", () => {
    it("resolves DOM focus without materializing other registered editors", () => {
      const unrelated = workspace.buildTextEditor();
      lumine.textEditors.add(unrelated, { role: "viewer" });
      const focused = workspace.buildTextEditor({ mini: true });
      globalThis.attachToDOM(focused.getElement());
      focused.getElement().focus();

      assert.equal(workspace.getFocusedTextEditor(), focused);
      assert.equal(workspace.getFocusedTextEditor({ includeMini: false }), null);
      assert.equal(unrelated.component, undefined);
      focused.destroy();
      unrelated.destroy();
    });
  });

  describe("::observeTextEditors()", () => {
    it("invokes the observer with current and future text editors", async () => {
      const observed = [];

      await workspace.open();
      await workspace.open();
      await workspace.openLicense();

      workspace.observeTextEditors((editor) => observed.push(editor));

      await workspace.open();

      assert.deepEqual(observed, workspace.getTextEditors());
    });

    it("observes reentrant additions once and still observes a later reopening", async () => {
      const pane = workspace.getCenter().getActivePane();
      const first = workspace.buildTextEditor();
      const second = workspace.buildTextEditor();
      const added = workspace.buildTextEditor();
      pane.addItem(first);
      pane.addItem(second);

      const observed = [];
      const subscription = workspace.observeTextEditors((editor) => {
        observed.push(editor);
        if (editor === first) {
          pane.removeItem(second, false);
          pane.addItem(second);
          pane.addItem(added);
        }
      });
      try {
        assert.ok(isEqual(observed, [first, second, added]));

        pane.removeItem(added, false);
        pane.addItem(added);
        assert.ok(isEqual(observed, [first, second, added, added]));

        await workspace.movePaneItem(added, { sourcePane: pane, splitDirection: "right" });
        assert.ok(isEqual(observed, [first, second, added, added]));
      } finally {
        subscription.dispose();
      }
    });

    it("unsubscribes if an initial callback throws", (t) => {
      const pane = workspace.getCenter().getActivePane();
      const first = workspace.buildTextEditor();
      pane.addItem(first);
      const failure = new Error("Editor observation failed");
      const observe = t.mock.fn(() => {
        throw failure;
      });

      assert.throws(
        () => workspace.observeTextEditors(observe),
        (thrown) => thrown === failure,
      );
      pane.addItem(workspace.buildTextEditor());

      assert.ok(
        isEqual(
          observe.mock.calls.map((call) => call.arguments),
          [[first]],
        ),
      );
    });

    it("ignores a live notification copied before the observer is disposed", (t) => {
      const pane = workspace.getCenter().getActivePane();
      const observe = t.mock.fn();
      let observation;
      const stopBeforeDelivery = workspace.onDidAddTextEditor(() => observation.dispose());
      try {
        observation = workspace.observeTextEditors(observe);
        pane.addItem(workspace.buildTextEditor());
        assert.equal(observe.mock.callCount(), 0);
      } finally {
        stopBeforeDelivery.dispose();
        observation?.dispose();
      }
    });
  });

  describe("::observeActiveTextEditor()", () => {
    it("invokes the observer with current active text editor and each time a different text editor becomes active", () => {
      const pane = workspace.getCenter().getActivePane();
      const observed = [];

      const inactiveEditorBeforeRegisteringObserver = new TextEditor();
      const activeEditorBeforeRegisteringObserver = new TextEditor();
      pane.activateItem(inactiveEditorBeforeRegisteringObserver);
      pane.activateItem(activeEditorBeforeRegisteringObserver);

      workspace.observeActiveTextEditor((editor) => observed.push(editor));

      const editorAddedAfterRegisteringObserver = new TextEditor();
      pane.activateItem(editorAddedAfterRegisteringObserver);

      assert.ok(
        isEqual(observed, [
          activeEditorBeforeRegisteringObserver,
          editorAddedAfterRegisteringObserver,
        ]),
      );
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
      assert.ok(isEqual(containers, [destinationDock]));
      assert.ok(isEqual(observed, [movedItem]));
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
      assert.ok(isEqual(containers, [destinationDock]));
      assert.ok(isEqual(observed, [movedItem]));
      assert.ok(isEqual(sourceActivations, []));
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
      assert.ok(isEqual(containers, [destinationDock]));
      assert.ok(isEqual(observed, [movedItem]));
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

  describe("::onDidChangeActiveTextEditor()", () => {
    let center, pane, observed;

    beforeEach(() => {
      center = workspace.getCenter();
      pane = center.getActivePane();
      observed = [];
    });

    it("invokes the observer when a text editor becomes the workspace center's active pane item while a dock has focus", () => {
      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));

      const dock = workspace.getLeftDock();
      dock.activate();
      assert.equal(lumine.workspace.getActivePaneContainer(), dock);

      const editor = new TextEditor();
      center.getActivePane().activateItem(editor);
      assert.equal(lumine.workspace.getActivePaneContainer(), dock);

      assert.ok(isEqual(observed, [editor]));
    });

    it("publishes only the selected editor when selecting and focusing another pane", () => {
      const leftEditor = new TextEditor();
      const previousRightEditor = new TextEditor();
      const selectedRightEditor = new TextEditor();
      pane.activateItem(leftEditor);
      const rightPane = pane.splitRight({
        items: [previousRightEditor, selectedRightEditor],
        activate: false,
      });
      const activeItems = [];
      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));
      workspace.onDidChangeActivePaneItem((item) => activeItems.push(item));

      rightPane.activateItem(selectedRightEditor, { activatePane: true });

      assert.equal(workspace.getActiveTextEditor(), selectedRightEditor);
      assert.ok(isEqual(observed, [selectedRightEditor]));
      assert.ok(isEqual(activeItems, [selectedRightEditor]));
    });

    it("does not expose the source fallback editor when splitting its active item", async () => {
      const editor = new TextEditor();
      const fallbackEditor = new TextEditor();
      pane.addItems([editor, fallbackEditor]);
      const activeItems = [];
      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));
      workspace.onDidChangeActivePaneItem((item) => activeItems.push(item));

      const { pane: split } = await workspace.movePaneItem(editor, {
        sourcePane: pane,
        splitDirection: "right",
      });

      assert.equal(workspace.getActivePane(), split);
      assert.equal(pane.getActiveItem(), fallbackEditor);
      assert.ok(isEqual(observed, [editor]));
      assert.ok(isEqual(activeItems, [editor]));
    });

    it("does not expose an empty editor context when closing the last item of an active pane", () => {
      lumine.config.set("core.destroyEmptyPanes", true);
      const editor = new TextEditor();
      const survivorEditor = new TextEditor();
      pane.activateItem(editor);
      const survivor = pane.splitRight({ items: [survivorEditor], activate: false });
      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));

      pane.destroyItem(editor);

      assert.equal(workspace.getActivePane(), survivor);
      assert.ok(isEqual(observed, [survivorEditor]));
    });

    it("invokes the observer when the last text editor is closed", () => {
      const editor = new TextEditor();
      pane.activateItem(editor);

      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));
      pane.destroyItem(editor);
      assert.ok(isEqual(observed, [undefined]));
    });

    it("invokes the observer when the workspace center's active pane item changes from an editor item to a non-editor item", () => {
      const editor = new TextEditor();
      const nonEditorItem = copyableElement("div");
      pane.activateItem(editor);

      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));
      pane.activateItem(nonEditorItem);
      assert.ok(isEqual(observed, [undefined]));
    });

    it("does not invoke the observer when the workspace center's active pane item changes from a non-editor item to another non-editor item", () => {
      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));

      const nonEditorItem1 = copyableElement("div");
      const nonEditorItem2 = copyableElement("div");
      pane.activateItem(nonEditorItem1);
      pane.activateItem(nonEditorItem2);

      assert.ok(isEqual(observed, []));
    });

    it("invokes the observer when closing the one and only text editor after deserialization", async () => {
      pane.activateItem(new TextEditor());

      await simulateReload();

      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));
      workspace.closeActivePaneItemOrEmptyPaneOrWindow();
      assert.ok(isEqual(observed, [undefined]));
    });
  });

  describe("file and embedded text editor resolution", () => {
    let pane, fileEditor, cellEditorA, cellEditorB, activeEmbedded, changeCallbacks, item;

    beforeEach(() => {
      pane = workspace.getCenter().getActivePane();
      fileEditor = new TextEditor();
      cellEditorA = new TextEditor();
      cellEditorB = new TextEditor();
      activeEmbedded = cellEditorA;
      changeCallbacks = [];
      // The protocol shape a notebook-like item implements: a backing editor
      // holding the file, an embedded editor being edited, one change signal.
      item = {
        canCopy: () => false,
        getTitle: () => "Fake Notebook",
        getFileTextEditor: () => fileEditor,
        getActiveEmbeddedTextEditor: () => activeEmbedded,
        onDidChangeActiveTextEditors(callback) {
          changeCallbacks.push(callback);
          return {
            dispose: () => {
              changeCallbacks = changeCallbacks.filter((cb) => cb !== callback);
            },
          };
        },
      };
    });

    afterEach(() => {
      fileEditor.destroy();
      cellEditorA.destroy();
      cellEditorB.destroy();
    });

    it("resolves both editors through the active item's protocol methods", () => {
      const files = [];
      const embedded = [];
      workspace.onDidChangeActiveFileTextEditor((editor) => files.push(editor));
      workspace.onDidChangeActiveEmbeddedTextEditor((editor) => embedded.push(editor));

      pane.activateItem(item);

      assert.equal(workspace.getActiveTextEditor(), undefined);
      assert.equal(workspace.getActiveFileTextEditor(), fileEditor);
      assert.equal(workspace.getActiveEmbeddedTextEditor(), cellEditorA);
      assert.ok(isEqual(files, [fileEditor]));
      assert.ok(isEqual(embedded, [cellEditorA]));
    });

    it("follows the item's change signal and dedupes each resolution", () => {
      pane.activateItem(item);

      const files = [];
      const embedded = [];
      workspace.onDidChangeActiveFileTextEditor((editor) => files.push(editor));
      workspace.onDidChangeActiveEmbeddedTextEditor((editor) => embedded.push(editor));

      activeEmbedded = cellEditorB;
      changeCallbacks.forEach((callback) => callback());

      // The file editor did not change, so only the embedded event fired.
      assert.ok(isEqual(files, []));
      assert.ok(isEqual(embedded, [cellEditorB]));

      changeCallbacks.forEach((callback) => callback());
      assert.ok(isEqual(embedded, [cellEditorB]));
    });

    it("reports both a notebook's source grammar and its active cell grammar", async (t) => {
      await Promise.all([
        lumine.packages.activatePackage("language-json"),
        lumine.packages.activatePackage("language-python"),
      ]);
      lumine.grammars.assignLanguageMode(fileEditor, "source.json");
      lumine.grammars.assignLanguageMode(cellEditorA, "source.python");

      Promise.resolve();
      const sourceGrammarUsed = t.mock.fn();
      const cellGrammarUsed = t.mock.fn();
      lumine.hooks.on("language-json:grammar-used", sourceGrammarUsed);
      lumine.hooks.on("language-python:grammar-used", cellGrammarUsed);

      pane.activateItem(item);

      assert.equal(sourceGrammarUsed.mock.callCount(), 1);
      assert.equal(cellGrammarUsed.mock.callCount(), 1);
    });

    it("resolves a plain text editor to itself on both axes", () => {
      const editor = new TextEditor();
      const files = [];
      const embedded = [];
      workspace.onDidChangeActiveFileTextEditor((e) => files.push(e));
      workspace.onDidChangeActiveEmbeddedTextEditor((e) => embedded.push(e));

      pane.activateItem(editor);

      assert.equal(workspace.getActiveFileTextEditor(), editor);
      assert.equal(workspace.getActiveEmbeddedTextEditor(), editor);
      assert.ok(isEqual(files, [editor]));
      assert.ok(isEqual(embedded, [editor]));

      editor.destroy();
    });

    it("resolves to undefined for an item without the protocol and unsubscribes the previous item", () => {
      pane.activateItem(item);
      // Workspace and command-state observers may each resolve this protocol.
      // Every listener must still be released when the item stops being active.
      assert.ok(changeCallbacks.length > 0);

      const files = [];
      const embedded = [];
      workspace.onDidChangeActiveFileTextEditor((e) => files.push(e));
      workspace.onDidChangeActiveEmbeddedTextEditor((e) => embedded.push(e));

      pane.activateItem(copyableElement("div"));

      assert.equal(workspace.getActiveFileTextEditor(), undefined);
      assert.equal(workspace.getActiveEmbeddedTextEditor(), undefined);
      assert.ok(isEqual(files, [undefined]));
      assert.ok(isEqual(embedded, [undefined]));
      // The old item's signal is let go when it stops being active.
      assert.equal(changeCallbacks.length, 0);
    });
  });

  describe("when an editor is destroyed", () => {
    it("removes the editor", async () => {
      const editor = await workspace.open("a");
      assert.equal(workspace.getTextEditors().length, 1);
      editor.destroy();
      assert.equal(workspace.getTextEditors().length, 0);
    });
  });

  describe("when an editor is copied because its pane is split", () => {
    it("sets up the new editor to be configured by the text editor factory", async () => {
      await lumine.packages.activatePackage("language-javascript");

      const editor = await workspace.open("a");

      lumine.grammars.assignLanguageMode(editor, "source.js");
      assert.equal(editor.getGrammar().name, "JavaScript");

      await workspace.copyPaneItem(workspace.getActivePaneItem(), { splitDirection: "right" });
      const newEditor = workspace.getActiveTextEditor();
      assert.notEqual(newEditor, editor);
      assert.equal(newEditor.getGrammar().name, "JavaScript");
    });
  });

  it("stores the active grammars used by all the open editors", async () => {
    const workspaceTodo = path.resolve(
      require("node:path").resolve(__dirname, "../../spec"),
      "..",
      "..",
      "language-todo",
    );
    const todoPackage = fs.existsSync(workspaceTodo) ? workspaceTodo : "language-todo";
    await Promise.all([
      lumine.packages.activatePackage("language-javascript"),
      lumine.packages.activatePackage("language-python"),
      lumine.packages.activatePackage(todoPackage),
    ]);

    const sourceEditor = await lumine.workspace.open("sample.py");

    sourceEditor.setText(dedent`
      i = /test/; #FIXME\
    `);
    await sourceEditor.getBuffer().getLanguageMode().atTransactionEnd();

    const lumine2 = new Environment({
      applicationDelegate: lumine.applicationDelegate,
    });
    lumine2.initialize({
      window: document.createElement("div"),
      document: Object.assign(document.createElement("div"), {
        body: document.createElement("div"),
        head: document.createElement("div"),
      }),
    });

    lumine2.packages.loadPackage("language-javascript");
    lumine2.packages.loadPackage("language-python");
    lumine2.packages.loadPackage(todoPackage);
    await lumine2.project.deserialize(lumine.project.serialize());
    lumine2.workspace.deserialize(lumine.workspace.serialize(), lumine2.deserializers);

    let grammars = lumine2.grammars.getGrammars();

    let grammarScopes = grammars.map((grammar) => grammar.scopeName).sort();

    // The grammars a restored environment registers are the root and injected
    // Tree-sitter grammars its deserialized editors actually use, not everything
    // its loaded packages could provide. JavaScript contributes nothing here
    // because no open editor references source.js; the FIXME comment activates
    // the TODO injection.
    assert.ok(isEqual(grammarScopes, ["source.python", "text.todo"]));

    lumine2.destroy();
  });

  describe("document.title", () => {
    it("is not changed by workspace activity", async () => {
      document.title = "Lumine";

      await lumine.workspace.open("b");
      lumine.project.setPaths([]);
      lumine.workspace.getActiveTextEditor().buffer.setPath(path.join(temp.dir, "renamed"));

      assert.equal(document.title, "Lumine");
    });
  });

  describe("document edited status", () => {
    let item1;
    let item2;

    beforeEach(async () => {
      await lumine.workspace.open("a");
      await lumine.workspace.open("b");

      [item1, item2] = lumine.workspace.getPaneItems();
    });

    it("calls setDocumentEdited when the active item changes", () => {
      assert.equal(lumine.workspace.getActivePaneItem(), item2);
      item1.insertText("a");
      assert.equal(item1.getFileState(), "modified");
      lumine.workspace.getActivePane().activateNextItem();

      assert.ok(
        setDocumentEdited.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [true])),
      );
    });

    it("calls lumine.setDocumentEdited when the active item's modified status changes", async () => {
      assert.equal(lumine.workspace.getActivePaneItem(), item2);
      item2.insertText("a");
      await timeoutPromise(item2.getBuffer().getStoppedChangingDelay());

      assert.equal(item2.getFileState(), "modified");
      assert.ok(
        setDocumentEdited.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [true])),
      );

      item2.undo();
      await timeoutPromise(item2.getBuffer().getStoppedChangingDelay());

      assert.equal(item2.getFileState(), "unmodified");
      assert.ok(
        setDocumentEdited.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [false])),
      );
    });

    it("does not mark a read-only removed item as document-edited", () => {
      const item = {
        getFileState: () => "removed",
        canCopy: () => false,
        onDidChangeFileState: () => ({ dispose() {} }),
      };
      lumine.workspace.getActivePane().addItem(item);
      lumine.workspace.getActivePane().activateItem(item);

      assert.ok(
        setDocumentEdited.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [false])),
      );
    });
  });

  describe("core.closeDeletedFileTabs", () => {
    function addFileBackedItem(initialState) {
      const emitter = new Emitter();
      const item = {
        canCopy: () => false,
        fileState: initialState,
        destroyed: false,
        getFileState() {
          return this.fileState;
        },
        onDidChangeFileState(callback) {
          return emitter.on("did-change-file-state", callback);
        },
        setFileState(fileState) {
          this.fileState = fileState;
          emitter.emit("did-change-file-state", fileState);
        },
        destroy() {
          this.destroyed = true;
        },
      };
      lumine.workspace.getActivePane().addItem(item);
      return item;
    }

    it("closes any file-backed item on an unmodified to removed transition", async () => {
      lumine.config.set("core.closeDeletedFileTabs", true);
      const item = addFileBackedItem("unmodified");

      item.setFileState("removed");
      await conditionPromise(() => item.destroyed);

      assert.equal(lumine.workspace.paneForItem(item), undefined);
    });

    it("does not close an item that was dirty before removal", async () => {
      lumine.config.set("core.closeDeletedFileTabs", true);
      const item = addFileBackedItem("modified");

      item.setFileState("removed");
      await timeoutPromise(20);

      assert.equal(item.destroyed, false);
      assert.notEqual(lumine.workspace.paneForItem(item), undefined);
    });
  });

  describe("adding panels", () => {
    class TestItem {
      canCopy() {
        return false;
      }
    }

    // Don't use ES6 classes because then we'll have to call `super()` which we
    // can't do with HTMLElement
    function TestItemElement() {
      this.constructor = TestItemElement;
    }
    function Ctor() {
      this.constructor = TestItemElement;
    }
    Ctor.prototype = HTMLElement.prototype;
    TestItemElement.prototype = new Ctor();
    TestItemElement.__super__ = HTMLElement.prototype;
    TestItemElement.prototype.initialize = function (model) {
      this.model = model;
      return this;
    };
    TestItemElement.prototype.getModel = function () {
      return this.model;
    };

    beforeEach(() => {
      return lumine.views.addViewProvider(TestItem, (model) =>
        new TestItemElement().initialize(model),
      );
    });

    describe("::addLeftPanel(model)", () => {
      it("adds a panel to the correct panel container", (t) => {
        let addPanelSpy;
        assert.equal(lumine.workspace.getLeftPanels().length, 0);
        lumine.workspace.panelContainers.left.onDidAddPanel((addPanelSpy = t.mock.fn()));

        const model = new TestItem();
        const panel = lumine.workspace.addLeftPanel({ item: model });

        assert.notEqual(panel, undefined);
        assert.ok(
          addPanelSpy.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [{ panel, index: 0 }]),
          ),
        );

        const itemView = lumine.views.getView(lumine.workspace.getLeftPanels()[0].getItem());
        assert.equal(itemView instanceof TestItemElement, true);
        assert.equal(itemView.getModel(), model);
      });
    });

    describe("::addRightPanel(model)", () => {
      it("adds a panel to the correct panel container", (t) => {
        let addPanelSpy;
        assert.equal(lumine.workspace.getRightPanels().length, 0);
        lumine.workspace.panelContainers.right.onDidAddPanel((addPanelSpy = t.mock.fn()));

        const model = new TestItem();
        const panel = lumine.workspace.addRightPanel({ item: model });

        assert.notEqual(panel, undefined);
        assert.ok(
          addPanelSpy.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [{ panel, index: 0 }]),
          ),
        );

        const itemView = lumine.views.getView(lumine.workspace.getRightPanels()[0].getItem());
        assert.equal(itemView instanceof TestItemElement, true);
        assert.equal(itemView.getModel(), model);
      });
    });

    describe("::addTopPanel(model)", () => {
      it("adds a panel to the correct panel container", (t) => {
        let addPanelSpy;
        assert.equal(lumine.workspace.getTopPanels().length, 0);
        lumine.workspace.panelContainers.top.onDidAddPanel((addPanelSpy = t.mock.fn()));

        const model = new TestItem();
        const panel = lumine.workspace.addTopPanel({ item: model });

        assert.notEqual(panel, undefined);
        assert.ok(
          addPanelSpy.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [{ panel, index: 0 }]),
          ),
        );

        const itemView = lumine.views.getView(lumine.workspace.getTopPanels()[0].getItem());
        assert.equal(itemView instanceof TestItemElement, true);
        assert.equal(itemView.getModel(), model);
      });
    });

    describe("::addBottomPanel(model)", () => {
      it("adds a panel to the correct panel container", (t) => {
        let addPanelSpy;
        assert.equal(lumine.workspace.getBottomPanels().length, 0);
        lumine.workspace.panelContainers.bottom.onDidAddPanel((addPanelSpy = t.mock.fn()));

        const model = new TestItem();
        const panel = lumine.workspace.addBottomPanel({ item: model });

        assert.notEqual(panel, undefined);
        assert.ok(
          addPanelSpy.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [{ panel, index: 0 }]),
          ),
        );

        const itemView = lumine.views.getView(lumine.workspace.getBottomPanels()[0].getItem());
        assert.equal(itemView instanceof TestItemElement, true);
        assert.equal(itemView.getModel(), model);
      });
    });

    describe("::addHeaderPanel(model)", () => {
      it("adds a panel to the correct panel container", (t) => {
        let addPanelSpy;
        assert.equal(lumine.workspace.getHeaderPanels().length, 0);
        lumine.workspace.panelContainers.header.onDidAddPanel((addPanelSpy = t.mock.fn()));

        const model = new TestItem();
        const panel = lumine.workspace.addHeaderPanel({ item: model });

        assert.notEqual(panel, undefined);
        assert.ok(
          addPanelSpy.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [{ panel, index: 0 }]),
          ),
        );

        const itemView = lumine.views.getView(lumine.workspace.getHeaderPanels()[0].getItem());
        assert.equal(itemView instanceof TestItemElement, true);
        assert.equal(itemView.getModel(), model);
      });
    });

    describe("::addFooterPanel(model)", () => {
      it("adds a panel to the correct panel container", (t) => {
        let addPanelSpy;
        assert.equal(lumine.workspace.getFooterPanels().length, 0);
        lumine.workspace.panelContainers.footer.onDidAddPanel((addPanelSpy = t.mock.fn()));

        const model = new TestItem();
        const panel = lumine.workspace.addFooterPanel({ item: model });

        assert.notEqual(panel, undefined);
        assert.ok(
          addPanelSpy.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [{ panel, index: 0 }]),
          ),
        );

        const itemView = lumine.views.getView(lumine.workspace.getFooterPanels()[0].getItem());
        assert.equal(itemView instanceof TestItemElement, true);
        assert.equal(itemView.getModel(), model);
      });
    });

    describe("::addModalPanel(model)", () => {
      it("adds a panel to the correct panel container", (t) => {
        let addPanelSpy;
        assert.equal(lumine.workspace.getModalPanels().length, 0);
        lumine.workspace.panelContainers.modal.onDidAddPanel((addPanelSpy = t.mock.fn()));

        const model = new TestItem();
        const panel = lumine.workspace.addModalPanel({ item: model });

        assert.notEqual(panel, undefined);
        assert.ok(
          addPanelSpy.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [{ panel, index: 0 }]),
          ),
        );

        const itemView = lumine.views.getView(lumine.workspace.getModalPanels()[0].getItem());
        assert.equal(itemView instanceof TestItemElement, true);
        assert.equal(itemView.getModel(), model);
      });
    });

    describe("::panelForItem(item)", () => {
      it("returns the panel associated with the item", () => {
        const item = new TestItem();
        const panel = lumine.workspace.addLeftPanel({ item });

        const itemWithNoPanel = new TestItem();

        assert.equal(lumine.workspace.panelForItem(item), panel);
        assert.equal(lumine.workspace.panelForItem(itemWithNoPanel), null);
      });
    });
  });

  describe("::buildSelectList(options)", () => {
    let lists;

    beforeEach(() => {
      lists = [];
    });

    afterEach(() => {
      for (const list of lists) list.destroy();
    });

    function build(props = {}) {
      const list = lumine.workspace.buildSelectList({
        items: ["alpha", "beta"],
        renderItem: (item) => {
          const li = document.createElement("li");
          li.textContent = item;
          return li;
        },
        ...props,
      });
      lists.push(list);
      return list;
    }

    it("returns a detached model without registering a modal panel", () => {
      const panelCount = lumine.workspace.getModalPanels().length;
      const list = build();

      assert.equal(lumine.workspace.getModalPanels().length, panelCount);
      assert.equal(list.getElement().isConnected, false);
      assert.equal(list.getElement().classList.contains("select-list"), true);
      assert.ok(
        isEqual(
          Array.from(list.getElement().querySelectorAll("li"), (li) => li.textContent),
          ["alpha", "beta"],
        ),
      );
      assert.equal(list.getSelectedItem(), "alpha");
      assert.equal(lumine.workspace.getModalPanels().length, panelCount);
    });

    it("gives every caller its own model", () => {
      const first = build();
      const second = build();

      assert.notEqual(first, second);
      assert.notEqual(first.getQueryEditor(), second.getQueryEditor());
    });

    it("hands renderItem a highlight function bound to the item", async () => {
      const list = build({
        renderItem: (item, { highlight }) => {
          const li = document.createElement("li");
          li.appendChild(highlight(item));
          return li;
        },
      });
      const element = list.getElement();

      await list.setQuery("al");

      const matches = element.querySelectorAll(".character-match");
      assert.ok(
        isEqual(
          Array.from(matches, (m) => m.textContent),
          ["al"],
        ),
      );
    });

    it("builds a two-line row when renderItem returns a descriptor", () => {
      const list = build({
        renderItem: (item) => ({ primary: item, secondary: "detail" }),
      });

      const li = list.getElement().querySelector("li");
      assert.equal(li.classList.contains("two-lines"), true);
      assert.equal(li.querySelector(".primary-line").textContent, "alpha");
      assert.equal(li.querySelector(".secondary-line").textContent, "detail");
    });
  });

  describe("::addSelectList(modelOrOptions, hostOptions)", () => {
    let hosts;
    let lists;

    beforeEach(() => {
      hosts = [];
      lists = [];
    });

    afterEach(async () => {
      await Promise.all(hosts.map((host) => host.destroy()));
      await Promise.all(lists.map((list) => list.destroy()));
    });

    function listOptions() {
      return {
        items: ["alpha", "beta"],
        renderItem: (item) => ({ primary: item }),
      };
    }

    function build() {
      const list = lumine.workspace.buildSelectList(listOptions());
      lists.push(list);
      return list;
    }

    function add(modelOrOptions, hostOptions) {
      const host = lumine.workspace.addSelectList(modelOrOptions, hostOptions);
      hosts.push(host);
      return host;
    }

    it("returns a lazy host for a detached model", async () => {
      const panelCount = lumine.workspace.getModalPanels().length;
      const list = build();
      const host = add(list);

      assert.equal(host.getModel(), list);
      assert.equal(lumine.workspace.getModalPanels().length, panelCount);

      await host.show();

      assert.ok(lumine.workspace.getModalPanels().includes(host.getPanel()));
      assert.equal(host.getPanel().getItem(), list);
      assert.equal(host.isVisible(), true);
    });

    it("does not own a model supplied by the caller", async () => {
      const list = build();
      const host = add(list);

      await host.destroy();

      assert.equal(host.isDestroyed(), true);
      assert.equal(list.isDestroyed(), false);
    });

    it("owns a model built from options", async () => {
      const host = add(listOptions());
      const list = host.getModel();
      lists.push(list);

      await host.destroy();

      assert.equal(host.isDestroyed(), true);
      assert.equal(list.isDestroyed(), true);
    });

    it("allows only one live host for a model", () => {
      const list = build();
      add(list);

      assert.throws(() => lumine.workspace.addSelectList(list), {
        message: "This dialog model already has a modal host.",
      });
    });

    it("rejects an input-dialog model instead of treating it as list options", async () => {
      const dialog = lumine.workspace.buildInputDialog();
      try {
        assert.throws(
          () => lumine.workspace.addSelectList(dialog),
          (error) =>
            error instanceof TypeError && /requires a SelectList model/.test(error.message),
        );
      } finally {
        await dialog.destroy();
      }
    });

    it("allows a borrowed model to be hosted again after its host is destroyed", async () => {
      const list = build();
      const first = add(list);
      await first.destroy();

      const second = add(list);
      await second.show();

      assert.equal(second.getModel(), list);
      assert.equal(second.isVisible(), true);
    });

    it("destroys the live host when its model is destroyed directly", async () => {
      const list = build();
      const host = add(list);
      const panel = host.getPanel();

      await list.destroy();

      assert.equal(host.isDestroyed(), true);
      assert.ok(!lumine.workspace.getModalPanels().includes(panel));
    });

    it("destroys an owned model when its panel is destroyed directly", async () => {
      const host = add(listOptions());
      const list = host.getModel();
      lists.push(list);

      host.getPanel().destroy();
      await conditionPromise(() => host.isDestroyed() && list.isDestroyed());

      assert.equal(host.isDestroyed(), true);
      assert.equal(list.isDestroyed(), true);
    });

    it("chains hosts into the modal breadcrumb trail via show({crumb})", () => {
      globalThis.attachToDOM(lumine.workspace.getElement());
      let cancelled = false;
      const root = add(listOptions(), { crumb: "Root" });
      const step = add(listOptions());
      root.onDidCancel(() => (cancelled = true));

      root.show();
      step.show({ crumb: "Step" });

      assert.equal(cancelled, false);
      assert.equal(root.isVisible(), false);
      assert.equal(step.isVisible(), true);
      assert.ok(isEqual(lumine.workspace.getModalTrail(), ["Root", "Step"]));

      assert.equal(lumine.workspace.popModal(), true);
      assert.equal(root.isVisible(), true);
      assert.ok(isEqual(lumine.workspace.getModalTrail(), ["Root"]));
    });
  });

  describe("::buildInputDialog(options)", () => {
    let dialogs;

    beforeEach(() => {
      dialogs = [];
    });

    afterEach(() => {
      for (const dialog of dialogs) dialog.destroy();
    });

    function build(props = {}) {
      const dialog = lumine.workspace.buildInputDialog(props);
      dialogs.push(dialog);
      return dialog;
    }

    it("returns a detached dialog model with a query editor and no list", () => {
      const panelCount = lumine.workspace.getModalPanels().length;
      const dialog = build({ placeholderText: "Name" });

      assert.equal(lumine.workspace.getModalPanels().length, panelCount);
      assert.equal(dialog.getElement().isConnected, false);
      assert.equal(dialog.getElement().classList.contains("input-dialog"), true);
      assert.equal(dialog.getElement().classList.contains("select-list"), false);
      assert.equal(dialog.getElement().querySelector("ol.list-group"), null);
      assert.equal(dialog.getQuery(), "");
      assert.equal(lumine.workspace.getModalPanels().length, panelCount);
    });

    it("reports the typed query through onDidConfirm", () => {
      let confirmed = null;
      const dialog = build();
      dialog.onDidConfirm(({ query }) => (confirmed = query));

      dialog.getQueryEditor().setText("a-name");
      dialog.confirm();

      assert.equal(confirmed, "a-name");
    });

    it("gives every caller its own dialog model", () => {
      const first = build();
      const second = build();

      assert.notEqual(first, second);
      assert.notEqual(first.getQueryEditor(), second.getQueryEditor());
    });
  });

  describe("::addInputDialog(modelOrOptions, hostOptions)", () => {
    let hosts;
    let dialogs;

    beforeEach(() => {
      hosts = [];
      dialogs = [];
    });

    afterEach(async () => {
      await Promise.all(hosts.map((host) => host.destroy()));
      await Promise.all(dialogs.map((dialog) => dialog.destroy()));
    });

    function build() {
      const dialog = lumine.workspace.buildInputDialog({ placeholderText: "Name" });
      dialogs.push(dialog);
      return dialog;
    }

    function add(modelOrOptions, hostOptions) {
      const host = lumine.workspace.addInputDialog(modelOrOptions, hostOptions);
      hosts.push(host);
      return host;
    }

    it("returns a lazy host for a detached model", async () => {
      const panelCount = lumine.workspace.getModalPanels().length;
      const dialog = build();
      const host = add(dialog);

      assert.equal(host.getModel(), dialog);
      assert.equal(lumine.workspace.getModalPanels().length, panelCount);

      await host.show({ query: "a-name" });

      assert.equal(host.getPanel().getItem(), dialog);
      assert.equal(host.isVisible(), true);
      assert.equal(dialog.getQuery(), "a-name");
    });

    it("does not own a model supplied by the caller", async () => {
      const dialog = build();
      const host = add(dialog);

      await host.destroy();

      assert.equal(host.isDestroyed(), true);
      assert.equal(dialog.isDestroyed(), false);
    });

    it("owns a model built from options", async () => {
      const host = add({ placeholderText: "Name" });
      const dialog = host.getModel();
      dialogs.push(dialog);

      await host.destroy();

      assert.equal(host.isDestroyed(), true);
      assert.equal(dialog.isDestroyed(), true);
    });

    it("allows only one live host for a model", () => {
      const dialog = build();
      add(dialog);

      assert.throws(() => lumine.workspace.addInputDialog(dialog), {
        message: "This dialog model already has a modal host.",
      });
    });

    it("rejects a select-list model instead of treating it as dialog options", async () => {
      const list = lumine.workspace.buildSelectList({ items: [] });
      try {
        assert.throws(
          () => lumine.workspace.addInputDialog(list),
          (error) =>
            error instanceof TypeError && /requires an InputDialog model/.test(error.message),
        );
      } finally {
        await list.destroy();
      }
    });

    it("defers visible: true until explicit panel materialization", () => {
      const panelCount = lumine.workspace.getModalPanels().length;
      const host = add({ placeholderText: "Name" }, { visible: true });

      assert.equal(lumine.workspace.getModalPanels().length, panelCount);
      assert.equal(host.getModel().component, null);
      assert.equal(host.isVisible(), false);

      assert.equal(host.getPanel().isVisible(), true);
      assert.equal(host.isVisible(), true);
    });

    it("does not destroy a borrowed model when its panel is destroyed directly", async () => {
      const dialog = build();
      const host = add(dialog);

      host.getPanel().destroy();
      await conditionPromise(() => host.isDestroyed());

      assert.equal(host.isDestroyed(), true);
      assert.equal(dialog.isDestroyed(), false);
    });
  });

  // ripgrep is the only built-in searcher; the loop is retained so the
  // ripgrep-specific branch below stays scoped to `ripgrep === true`.
  for (const ripgrep of [true]) {
    describe(`::scan(regex, options, callback)`, () => {
      function scan(regex, options, iterator) {
        return lumine.workspace.scan(regex, { ...options, ripgrep }, iterator);
      }

      async function removeTemporaryProject(projectPath) {
        const watcherPromise = lumine.project.getWatcherPromise(projectPath).catch(() => null);
        const buffers = lumine.project
          .getBuffers()
          .filter((buffer) => buffer.getPath()?.startsWith(projectPath + path.sep));

        for (const buffer of buffers) buffer.destroy();
        lumine.project.setPaths([]);

        const watcher = await watcherPromise;
        await Promise.all([
          watcher?.getStopPromise?.(),
          ...buffers.map((buffer) => buffer.fileWatcherTeardownPromise),
        ]);

        if (fs.existsSync(projectPath)) fs.removeSync(projectPath);
      }

      describe("when called with a regex", () => {
        it("calls the callback with all regex results in all files in the project", async () => {
          const results = [];
          await scan(
            /(a)+/,
            { leadingContextLineCount: 1, trailingContextLineCount: 1 },
            (result) => results.push(result),
          );

          results.sort((a, b) => a.filePath.localeCompare(b.filePath));

          assert.ok(results.length > 0);
          assert.equal(results[0].filePath, lumine.project.getDirectories()[0].resolve("a"));
          assert.equal(results[0].matches.length, 3);
          assert.ok(
            isEqual(results[0].matches[0], {
              matchText: "aaa",
              lineText: "aaa bbb",
              lineTextOffset: 0,
              range: [
                [0, 0],
                [0, 3],
              ],
              leadingContextLines: [],
              trailingContextLines: ["cc aa cc"],
            }),
          );
        });

        it("works with with escaped literals (like $ and ^)", async () => {
          const results = [];
          await scan(
            /\$\w+/,
            { leadingContextLineCount: 1, trailingContextLineCount: 1 },
            (result) => results.push(result),
          );

          assert.equal(results.length, 1);
          const { filePath, matches } = results[0];
          assert.equal(filePath, lumine.project.getDirectories()[0].resolve("a"));
          assert.equal(matches.length, 1);
          assert.ok(
            isEqual(matches[0], {
              matchText: "$bill",
              lineText: "dollar$bill",
              lineTextOffset: 0,
              range: [
                [2, 6],
                [2, 11],
              ],
              leadingContextLines: ["cc aa cc"],
              trailingContextLines: [],
            }),
          );
        });

        it("works on evil filenames", async () => {
          lumine.config.set("core.excludeVcsIgnoredPaths", false);
          platform.generateEvilFiles();
          lumine.project.setPaths([
            path.join(
              require("node:path").resolve(__dirname, "../../spec"),
              "fixtures",
              "evil-files",
            ),
          ]);
          const paths = [];
          let matches = [];

          await scan(/evil/, {}, (result) => {
            paths.push(result.filePath);
            matches = matches.concat(result.matches);
          });

          // Sort the paths to make the test deterministic.
          paths.sort();

          _.each(matches, (m) => assert.deepEqual(m.matchText, "evil"));

          if (platform.isWindows()) {
            assert.equal(paths.length, 3);
            assert.match(paths[0], /a_file_with_utf8.txt$/);
            assert.match(paths[1], /file with spaces.txt$/);
            assert.equal(path.basename(paths[2]), "utfa\u0306.md");
          } else {
            assert.equal(paths.length, 5);
            assert.match(paths[0], /a_file_with_utf8.txt$/);
            assert.match(paths[1], /file with spaces.txt$/);
            assert.match(paths[2], /goddam\nnewlines$/m);
            assert.match(paths[3], /quote".txt$/m);
            assert.equal(path.basename(paths[4]), "utfa\u0306.md");
          }
        });

        it("ignores case if the regex includes the `i` flag", async () => {
          const results = [];
          await scan(/DOLLAR/i, {}, (result) => results.push(result));

          assert.equal(results.length, 1);
        });

        it("decodes multibyte matches split across ripgrep output chunks", async () => {
          // A single line far larger than the OS pipe buffer forces ripgrep's JSON
          // output to arrive in multiple stdout chunks; a 3-byte character guarantees a
          // ~64 KB read boundary lands mid-character, which a naive Buffer->string
          // concatenation would decode into U+FFFD.
          const euro = "€"; // 3 bytes in UTF-8
          const line = euro.repeat(100000);
          const dir = temp.mkdirSync("ripgrep-utf8-");
          fs.writeFileSync(path.join(dir, "big-utf8.txt"), line + "\n");
          lumine.project.setPaths([dir]);

          const results = [];
          await scan(new RegExp(euro + "+"), {}, (result) => results.push(result));

          assert.equal(results.length, 1);
          const { matches } = results[0];
          assert.equal(matches.length, 1);
          assert.ok(!matches[0].matchText.includes("�"));
          assert.ok(!matches[0].lineText.includes("�"));
          assert.equal(matches[0].matchText.length, line.length);
          assert.equal(matches[0].lineText.length, line.length);
        });

        it("matches end-anchored regexes on CRLF files without leaking `\\r`", async () => {
          const dir = temp.mkdirSync("ripgrep-crlf-");
          fs.writeFileSync(path.join(dir, "crlf.txt"), "alpha\r\naaa bbb\r\ngamma\r\n");
          lumine.project.setPaths([dir]);

          const results = [];
          // `$` only matches the CRLF line boundary when ripgrep runs with `--crlf`.
          await scan(
            /bbb$/,
            { leadingContextLineCount: 1, trailingContextLineCount: 1 },
            (result) => results.push(result),
          );

          assert.equal(results.length, 1);
          const { matches } = results[0];
          assert.equal(matches.length, 1);
          assert.equal(matches[0].matchText, "bbb");
          assert.equal(matches[0].lineText, "aaa bbb");
          assert.ok(isEqual(matches[0].leadingContextLines, ["alpha"]));
          assert.ok(isEqual(matches[0].trailingContextLines, ["gamma"]));
          for (const line of [
            matches[0].lineText,
            ...matches[0].leadingContextLines,
            ...matches[0].trailingContextLines,
          ]) {
            assert.ok(!line.includes("\r"));
          }
        });

        it("strips `\\r` from internal rows of multiline CRLF matches", async () => {
          const dir = temp.mkdirSync("ripgrep-crlf-multiline-");
          fs.writeFileSync(path.join(dir, "crlf-multi.txt"), "one\r\ntwo\r\nthree\r\n");
          lumine.project.setPaths([dir]);

          const results = [];
          await scan(/one\r?\ntwo/, {}, (result) => results.push(result));

          assert.equal(results.length, 1);
          const { matches } = results[0];
          assert.equal(matches.length, 1);
          assert.equal(matches[0].lineText, "one\ntwo");
          assert.ok(!matches[0].lineText.includes("\r"));
        });

        if (ripgrep) {
          it("returns empty text matches", async () => {
            const results = [];
            await scan(
              /^\s{0}/,
              {
                paths: [`oh-git`],
              },
              (result) => results.push(result),
            );

            assert.equal(results.length, 1);
            const { filePath, matches } = results[0];
            assert.equal(
              filePath,
              lumine.project.getDirectories()[0].resolve(path.join("a-dir", "oh-git")),
            );
            assert.equal(matches.length, 1);
            assert.ok(
              isEqual(matches[0], {
                matchText: "",
                lineText: "bbb aaaa",
                lineTextOffset: 0,
                range: [
                  [0, 0],
                  [0, 0],
                ],
                leadingContextLines: [],
                trailingContextLines: [],
              }),
            );
          });

          describe("newlines on regexps", () => {
            it("returns multiline results from regexps", async () => {
              const results = [];

              await scan(/first\nsecond/, {}, (result) => results.push(result));

              assert.equal(results.length, 1);
              const { filePath, matches } = results[0];
              assert.equal(
                filePath,
                lumine.project.getDirectories()[0].resolve("file-with-newline-literal"),
              );
              assert.equal(matches.length, 1);
              assert.ok(
                isEqual(matches[0], {
                  matchText: "first\nsecond",
                  lineText: "first\nsecond\\nthird",
                  lineTextOffset: 0,
                  range: [
                    [3, 0],
                    [4, 6],
                  ],
                  leadingContextLines: [],
                  trailingContextLines: [],
                }),
              );
            });

            it("returns correctly the context lines", async () => {
              const results = [];

              await scan(
                /first\nsecond/,
                {
                  leadingContextLineCount: 2,
                  trailingContextLineCount: 2,
                },
                (result) => results.push(result),
              );

              assert.equal(results.length, 1);
              const { filePath, matches } = results[0];
              assert.equal(
                filePath,
                lumine.project.getDirectories()[0].resolve("file-with-newline-literal"),
              );
              assert.equal(matches.length, 1);
              assert.ok(
                isEqual(matches[0], {
                  matchText: "first\nsecond",
                  lineText: "first\nsecond\\nthird",
                  lineTextOffset: 0,
                  range: [
                    [3, 0],
                    [4, 6],
                  ],
                  leadingContextLines: ["newline2", "newline3"],
                  trailingContextLines: ["newline4", "newline5"],
                }),
              );
            });

            it("returns multiple results from the same line", async () => {
              const results = [];

              await scan(/line\d\nne/, {}, (result) => results.push(result));

              results.sort((a, b) => a.filePath.localeCompare(b.filePath));

              assert.equal(results.length, 1);

              const { filePath, matches } = results[0];
              assert.equal(
                filePath,
                lumine.project.getDirectories()[0].resolve("file-with-newline-literal"),
              );
              assert.equal(matches.length, 3);
              assert.ok(
                isEqual(matches[0], {
                  matchText: "line1\nne",
                  lineText: "newline1\nnewline2",
                  lineTextOffset: 0,
                  range: [
                    [0, 3],
                    [1, 2],
                  ],
                  leadingContextLines: [],
                  trailingContextLines: [],
                }),
              );
              assert.ok(
                isEqual(matches[1], {
                  matchText: "line2\nne",
                  lineText: "newline2\nnewline3",
                  lineTextOffset: 0,
                  range: [
                    [1, 3],
                    [2, 2],
                  ],
                  leadingContextLines: [],
                  trailingContextLines: [],
                }),
              );
              assert.ok(
                isEqual(matches[2], {
                  matchText: "line4\nne",
                  lineText: "newline4\nnewline5",
                  lineTextOffset: 0,
                  range: [
                    [5, 3],
                    [6, 2],
                  ],
                  leadingContextLines: [],
                  trailingContextLines: [],
                }),
              );
            });

            it("works with escaped newlines", async () => {
              const results = [];

              await scan(/second\\nthird/, {}, (result) => results.push(result));
              assert.equal(results.length, 1);
              const { filePath, matches } = results[0];
              assert.equal(
                filePath,
                lumine.project.getDirectories()[0].resolve("file-with-newline-literal"),
              );
              assert.equal(matches.length, 1);
              assert.ok(
                isEqual(matches[0], {
                  matchText: "second\\nthird",
                  lineText: "second\\nthird",
                  lineTextOffset: 0,
                  range: [
                    [4, 0],
                    [4, 13],
                  ],
                  leadingContextLines: [],
                  trailingContextLines: [],
                }),
              );
            });

            it("matches a regexp ending with a newline", async () => {
              const results = [];

              await scan(/newline3\n/, {}, (result) => results.push(result));
              assert.equal(results.length, 1);
              const { filePath, matches } = results[0];
              assert.equal(
                filePath,
                lumine.project.getDirectories()[0].resolve("file-with-newline-literal"),
              );
              assert.equal(matches.length, 1);
              assert.ok(
                isEqual(matches[0], {
                  matchText: "newline3\n",
                  lineText: "newline3",
                  lineTextOffset: 0,
                  range: [
                    [2, 0],
                    [3, 0],
                  ],
                  leadingContextLines: [],
                  trailingContextLines: [],
                }),
              );
            });
          });
          describe("pcre2 enabled", () => {
            it("supports lookbehind searches", async () => {
              const results = [];

              await scan(/(?<!a)aa\b/, { PCRE2: true }, (result) => results.push(result));

              assert.equal(results.length, 1);
              const { filePath, matches } = results[0];
              assert.equal(filePath, lumine.project.getDirectories()[0].resolve("a"));
              assert.equal(matches.length, 1);
              assert.ok(
                isEqual(matches[0], {
                  matchText: "aa",
                  lineText: "cc aa cc",
                  lineTextOffset: 0,
                  range: [
                    [1, 3],
                    [1, 5],
                  ],
                  leadingContextLines: [],
                  trailingContextLines: [],
                }),
              );
            });
          });
        }

        it("returns results on lines with unicode strings", async () => {
          const results = [];

          await scan(/line with unico/, {}, (result) => results.push(result));
          assert.equal(results.length, 1);
          const { filePath, matches } = results[0];
          assert.equal(filePath, lumine.project.getDirectories()[0].resolve("file-with-unicode"));
          assert.equal(matches.length, 1);
          assert.ok(
            isEqual(matches[0], {
              matchText: "line with unico",
              lineText: "ДДДДДДДДДДДДДДДДДД line with unicode",
              lineTextOffset: 0,
              range: [
                [0, 19],
                [0, 34],
              ],
              leadingContextLines: [],
              trailingContextLines: [],
            }),
          );
        });

        it("returns results on files detected as binary", async () => {
          const results = [];

          await scan(
            /asciiProperty=Foo/,
            {
              trailingContextLineCount: 2,
            },
            (result) => results.push(result),
          );
          assert.equal(results.length, 1);
          const { filePath, matches } = results[0];
          assert.equal(
            filePath,
            lumine.project.getDirectories()[0].resolve("file-detected-as-binary"),
          );
          assert.equal(matches.length, 1);
          assert.ok(
            isEqual(matches[0], {
              matchText: "asciiProperty=Foo",
              lineText: "asciiProperty=Foo",
              lineTextOffset: 0,
              range: [
                [0, 0],
                [0, 17],
              ],
              leadingContextLines: [],
              trailingContextLines: ["utf8Property=Fòò", "latin1Property=F��"],
            }),
          );
        });

        describe("when the core.excludeVcsIgnoredPaths config is used", () => {
          let projectPath;
          let ignoredPath;

          beforeEach(async () => {
            const sourceProjectPath = path.join(
              require("node:path").resolve(__dirname, "../../spec"),
              "fixtures",
              "git",
              "working-dir",
            );
            projectPath = path.join(temp.mkdirSync("lumine"));

            fs.cpSync(sourceProjectPath, projectPath, { recursive: true });

            fs.renameSync(path.join(projectPath, "git.git"), path.join(projectPath, ".git"));
            ignoredPath = path.join(projectPath, "ignored.txt");
            fs.writeFileSync(ignoredPath, "this match should not be included");
          });

          afterEach(async () => {
            return removeTemporaryProject(projectPath);
          });

          it("excludes ignored files when core.excludeVcsIgnoredPaths is true", async (t) => {
            lumine.project.setPaths([projectPath]);
            lumine.config.set("core.excludeVcsIgnoredPaths", true);
            const editor = await lumine.workspace.open(ignoredPath);
            editor.setText("modified match remains ignored");
            const resultHandler = t.mock.fn();

            await scan(/match/, {}, ({ filePath }) => resultHandler(filePath));

            assert.equal(editor.getFileState(), "modified");
            assert.equal(resultHandler.mock.callCount(), 0);
          });

          it("does not exclude ignored files when core.excludeVcsIgnoredPaths is false", async (t) => {
            lumine.project.setPaths([projectPath]);
            lumine.config.set("core.excludeVcsIgnoredPaths", false);
            const editor = await lumine.workspace.open(ignoredPath);
            editor.setText("modified buffer without the search term");
            const resultHandler = t.mock.fn();

            await scan(/match/, {}, ({ filePath }) => resultHandler(filePath));

            assert.equal(editor.getFileState(), "modified");
            assert.ok(
              resultHandler.mock.calls.some((call) =>
                isDeepStrictEqual(call.arguments, [path.join(projectPath, "ignored.txt")]),
              ),
            );
          });

          it("includes ignored files when excludeVcsIgnoredPaths is false", async (t) => {
            lumine.project.setPaths([projectPath]);
            lumine.config.set("core.excludeVcsIgnoredPaths", true);
            const editor = await lumine.workspace.open(ignoredPath);
            editor.setText("modified buffer without the search term");
            const resultHandler = t.mock.fn();

            await scan(/match/, { excludeVcsIgnoredPaths: false }, ({ filePath }) =>
              resultHandler(filePath),
            );

            assert.equal(editor.getFileState(), "modified");
            assert.ok(
              resultHandler.mock.calls.some((call) =>
                isDeepStrictEqual(call.arguments, [path.join(projectPath, "ignored.txt")]),
              ),
            );
          });

          it("does not exclude files when searching on an ignored folder even when core.excludeVcsIgnoredPaths is true", async (t) => {
            fs.mkdirSync(path.join(projectPath, "poop"));
            ignoredPath = path.join(path.join(projectPath, "poop", "whatever.txt"));
            fs.writeFileSync(ignoredPath, "this match should be included");

            lumine.project.setPaths([projectPath]);
            lumine.config.set("core.excludeVcsIgnoredPaths", true);
            const resultHandler = t.mock.fn();

            await scan(/match/, { paths: ["poop"] }, ({ filePath }) => resultHandler(filePath));

            assert.ok(
              resultHandler.mock.calls.some((call) =>
                isDeepStrictEqual(call.arguments, [ignoredPath]),
              ),
            );
          });
        });

        describe("when the core.followSymlinks config is used", () => {
          let projectPath;

          beforeEach(async () => {
            const sourceProjectPath = path.join(
              require("node:path").resolve(__dirname, "../../spec"),
              "fixtures",
              "dir",
              "a-dir",
            );
            projectPath = path.join(temp.mkdirSync("lumine"));

            fs.cpSync(sourceProjectPath, projectPath, { recursive: true });

            fs.symlinkSync(
              path.join(
                require("node:path").resolve(__dirname, "../../spec"),
                "fixtures",
                "dir",
                "b",
              ),
              path.join(projectPath, "symlink"),
            );
          });

          afterEach(async () => {
            return removeTemporaryProject(projectPath);
          });

          it("follows symlinks when core.followSymlinks is true", async (t) => {
            lumine.project.setPaths([projectPath]);
            lumine.config.set("core.followSymlinks", true);
            const resultHandler = t.mock.fn();

            await scan(/ccc/, {}, ({ filePath }) => resultHandler(filePath));

            assert.ok(
              resultHandler.mock.calls.some((call) =>
                isDeepStrictEqual(call.arguments, [path.join(projectPath, "symlink")]),
              ),
            );
          });

          it("does not follow symlinks when core.followSymlinks is false", async (t) => {
            lumine.project.setPaths([projectPath]);
            lumine.config.set("core.followSymlinks", false);
            const resultHandler = t.mock.fn();

            await scan(/ccc/, {}, ({ filePath }) => resultHandler(filePath));

            assert.equal(resultHandler.mock.callCount(), 0);
          });
        });

        describe("when there are hidden files", () => {
          let projectPath;

          beforeEach(async () => {
            const sourceProjectPath = path.join(
              require("node:path").resolve(__dirname, "../../spec"),
              "fixtures",
              "dir",
              "a-dir",
            );
            projectPath = path.join(temp.mkdirSync("lumine"));

            fs.cpSync(sourceProjectPath, projectPath, { recursive: true });

            // Note: This won't create a hidden file on Windows, in order to more
            // accurately test this behaviour there, we should either use a package
            // like `fswin` or manually spawn an `ATTRIB` command.
            fs.writeFileSync(path.join(projectPath, ".hidden"), "ccc");
          });

          afterEach(async () => {
            return removeTemporaryProject(projectPath);
          });

          it("searches on hidden files", async (t) => {
            lumine.project.setPaths([projectPath]);
            const resultHandler = t.mock.fn();

            await scan(/ccc/, {}, ({ filePath }) => resultHandler(filePath));

            assert.ok(
              resultHandler.mock.calls.some((call) =>
                isDeepStrictEqual(call.arguments, [path.join(projectPath, ".hidden")]),
              ),
            );
          });
        });

        it("includes only files when a directory filter is specified", async () => {
          const projectPath = path.join(
            path.join(require("node:path").resolve(__dirname, "../../spec"), "fixtures", "dir"),
          );
          lumine.project.setPaths([projectPath]);

          const filePath = path.join(projectPath, "a-dir", "oh-git");

          const paths = [];
          let matches = [];

          await scan(/aaa/, { paths: [`a-dir${path.sep}`] }, (result) => {
            paths.push(result.filePath);
            matches = matches.concat(result.matches);
          });

          assert.equal(paths.length, 1);
          assert.equal(paths[0], filePath);
          assert.equal(matches.length, 1);
        });

        it("applies path globs only to files on disk when matching buffers are modified", async () => {
          const projectPath = path.join(
            require("node:path").resolve(__dirname, "../../spec"),
            "fixtures",
            "workspace-scan",
          );
          lumine.project.setPaths([projectPath]);

          const aSample1Editor = await lumine.workspace.open(
            path.join(projectPath, "a-dir", "sample1.js"),
          );
          aSample1Editor.setText(`${aSample1Editor.getText()} smapdi`);
          const bSample1Editor = await lumine.workspace.open(
            path.join(projectPath, "b-dir", "sample1.js"),
          );
          bSample1Editor.setText(`${bSample1Editor.getText()} smapdi`);

          const positiveGlobs = ["b-dir", "b-dir/*.js", "b-dir/**/*.js"];
          const negativeGlobs = ["!b-dir", "!b-dir/*.js", "!b-dir/**/*.js"];

          for (let glob of positiveGlobs) {
            const paths = [];
            await scan(/\bsmapdi\b/, { paths: [glob] }, (result) => {
              paths.push(lumine.project.relativize(result.filePath).replace(/\\/g, "/"));
            });

            assert.ok(isEqual(paths, ["b-dir/sample2.js"]), glob);
          }

          for (let glob of negativeGlobs) {
            const paths = [];
            await scan(/\bsmapdi\b/, { paths: [glob] }, (result) => {
              paths.push(lumine.project.relativize(result.filePath).replace(/\\/g, "/"));
            });

            assert.ok(isEqual(paths, []), glob);
          }
        });

        it("includes files and folders that begin with a '.'", async () => {
          const projectPath = temp.mkdirSync("lumine-spec-workspace");
          const filePath = path.join(projectPath, ".text");
          fs.writeFileSync(filePath, "match this");
          lumine.project.setPaths([projectPath]);
          const paths = [];
          let matches = [];

          await scan(/match this/, {}, (result) => {
            paths.push(result.filePath);
            matches = matches.concat(result.matches);
          });

          assert.equal(paths.length, 1);
          assert.equal(paths[0], filePath);
          assert.equal(matches.length, 1);
        });

        it("excludes values in core.ignoredNames", async (t) => {
          const ignoredNames = lumine.config.get("core.ignoredNames");
          ignoredNames.push("a");
          lumine.config.set("core.ignoredNames", ignoredNames);
          const editor = await lumine.workspace.open("a");
          editor.setText("dollar in a modified ignored buffer");

          const resultHandler = t.mock.fn();
          await scan(/dollar/, {}, () => resultHandler());

          assert.equal(editor.getFileState(), "modified");
          assert.equal(resultHandler.mock.callCount(), 0);
        });

        it("can bypass core.ignoredNames for one search", async (t) => {
          lumine.config.set("core.ignoredNames", ["a"]);
          const resultHandler = t.mock.fn();

          await scan(/dollar/, { useCoreIgnoredNames: false }, ({ filePath }) =>
            resultHandler(filePath),
          );

          assert.notEqual(resultHandler.mock.callCount(), 0);
        });

        it("adds options.ignoredNames to the core list", async (t) => {
          const resultHandler = t.mock.fn();

          await scan(/dollar/, { ignoredNames: ["a"] }, () => resultHandler());

          assert.equal(resultHandler.mock.callCount(), 0);
        });

        it("uses the same ignored-name semantics for matching, crawling, and searching", async () => {
          const projectPath = temp.mkdirSync("ignored-names-differential");
          const relativePaths = [
            "visible.txt",
            "cache/hidden.txt",
            "build/output/bundle.txt",
            "a/build/output/other.txt",
            "node_modules/dep.txt",
          ];
          for (const relativePath of relativePaths) {
            const filePath = path.join(projectPath, relativePath);
            fs.makeTreeSync(path.dirname(filePath));
            fs.writeFileSync(filePath, "ignored names differential\n");
          }
          lumine.project.setPaths([projectPath]);
          lumine.config.set("core.ignoredNames", ["Cache"]);

          const options = {
            // A name equal to the project basename still refers to a component
            // below the root; it must not be treated like a UI path inclusion.
            ignoredNames: ["build/output", path.basename(projectPath)],
            excludeVcsIgnoredPaths: false,
          };
          const matcher = lumine.project.compileIgnoredNames(options.ignoredNames);
          const expected = relativePaths.filter((relativePath) => !matcher.matches(relativePath));

          const crawled = [];
          await lumine.project.crawl({
            ...options,
            didFindPaths: (paths) => crawled.push(...paths),
          });
          const searched = [];
          await scan(/ignored names differential/, options, ({ filePath }) =>
            searched.push(filePath),
          );
          const relative = (paths) =>
            paths
              .map((filePath) => path.relative(projectPath, filePath).replace(/\\/g, "/"))
              .sort();

          assert.deepEqual(relative(crawled), expected.sort());
          assert.deepEqual(relative(searched), expected.sort());
        });

        it("searches the file on disk instead of its modified buffer", async () => {
          const results = [];
          const editor = await lumine.workspace.open("a");

          editor.setText("Elephant");

          await scan(/dollar|Elephant/, {}, (result) => results.push(result));

          const resultForA = _.find(results, ({ filePath }) => path.basename(filePath) === "a");
          assert.equal(resultForA.matches.length, 1);
          assert.equal(resultForA.matches[0].matchText, "dollar");
          assert.equal(editor.getText(), "Elephant");
        });

        it("ignores buffers outside the project", async () => {
          const results = [];
          const editor = await lumine.workspace.open(temp.openSync().path);

          editor.setText("Elephant");

          await scan(/Elephant/, {}, (result) => results.push(result));

          assert.equal(results.length, 0);
        });

        describe("when the project has multiple root directories", () => {
          let dir1;
          let dir2;
          let file1;
          let file2;
          let extraRootBasename;

          beforeEach(() => {
            dir1 = lumine.project.getPaths()[0];
            file1 = path.join(dir1, "a-dir", "oh-git");

            dir2 = temp.mkdirSync("a-second-dir");
            const aDir2 = path.join(dir2, "a-dir");
            file2 = path.join(aDir2, "a-file");
            fs.mkdirSync(aDir2);
            fs.writeFileSync(file2, "ccc aaaa");

            lumine.project.addPath(dir2);
            extraRootBasename = path.basename(dir2);
          });

          it("searches matching files in all of the project's root directories", async () => {
            const resultPaths = [];

            await scan(/aaaa/, {}, ({ filePath }) => resultPaths.push(filePath));

            assert.ok(isEqual(resultPaths.sort(), [file1, file2].sort()));
          });

          it("adds progress from roots handled by the same built-in searcher", async (t) => {
            const resultPaths = [];
            const onPathsSearched = t.mock.fn();

            await scan(/aaaa/, { onPathsSearched }, ({ filePath }) => resultPaths.push(filePath));

            assert.ok(isEqual(resultPaths.sort(), [file1, file2].sort()));
            assert.equal(onPathsSearched.mock.callCount(), 2);
            assert.ok(
              isEqual(
                onPathsSearched.mock.calls.map((call) => call.arguments).map(([count]) => count),
                [1, 2],
              ),
            );
          });

          describe("when an inclusion path starts with the basename of a root directory", () => {
            it("interprets the inclusion path as starting from that directory", async () => {
              let resultPaths = [];
              await scan(/aaaa/, { paths: ["dir"] }, ({ filePath }) => {
                if (!resultPaths.includes(filePath)) {
                  resultPaths.push(filePath);
                }
              });

              assert.ok(isEqual(resultPaths, [file1]));

              resultPaths = [];
              await scan(/aaaa/, { paths: [path.join("dir", "a-dir")] }, ({ filePath }) => {
                if (!resultPaths.includes(filePath)) {
                  resultPaths.push(filePath);
                }
              });

              assert.ok(isEqual(resultPaths, [file1]));

              resultPaths = [];
              await scan(/aaaa/, { paths: [path.basename(dir2)] }, ({ filePath }) => {
                if (!resultPaths.includes(filePath)) {
                  resultPaths.push(filePath);
                }
              });

              assert.ok(isEqual(resultPaths, [file2]));

              resultPaths = [];
              await scan(
                /aaaa/,
                { paths: [path.join(path.basename(dir2), "a-dir")] },
                ({ filePath }) => {
                  if (!resultPaths.includes(filePath)) {
                    resultPaths.push(filePath);
                  }
                },
              );

              assert.ok(isEqual(resultPaths, [file2]));
            });
          });

          describe("when an exclusion path starts with the basename of a root directory", () => {
            it("interprets the exclusion as applying only to that root", async () => {
              let resultPaths = [];
              await scan(/aaaa/, { paths: [`!${extraRootBasename}`] }, ({ filePath }) => {
                if (!resultPaths.includes(filePath)) {
                  resultPaths.push(filePath);
                }
              });

              assert.ok(isEqual(resultPaths, [file1]));
            });
          });

          describe("when inclusion paths mix inclusions and exclusions", () => {
            it("filters out a wholesale exclusion of another root", async () => {
              let resultPaths = [];
              await scan(/aaaa/, { paths: ["dir", `!${extraRootBasename}`] }, ({ filePath }) => {
                if (!resultPaths.includes(filePath)) {
                  resultPaths.push(filePath);
                }
              });

              assert.ok(isEqual(resultPaths, [file1]));
            });

            it("does not apply an exclusion that targets a different root", async () => {
              let resultPaths = [];
              await scan(
                /aaaa/,
                { paths: ["dir", `!${extraRootBasename}/**/*`] },
                ({ filePath }) => {
                  if (!resultPaths.includes(filePath)) {
                    resultPaths.push(filePath);
                  }
                },
              );

              assert.ok(isEqual(resultPaths, [file1]));
            });
          });

          describe("when a custom directory searcher is registered", () => {
            let fakeSearch = null;
            let providerRegistration;
            // Function that is invoked once all of the fields on fakeSearch are set.
            let onFakeSearchCreated = null;

            class FakeSearch {
              constructor(options) {
                // Note that hoisting resolve and reject in this way is generally frowned upon.
                this.options = options;
                this.promise = new Promise((resolve, reject) => {
                  this.hoistedResolve = resolve;
                  this.hoistedReject = reject;
                  if (typeof onFakeSearchCreated === "function") {
                    onFakeSearchCreated(this);
                  }
                });
              }
              then(...args) {
                return this.promise.then.apply(this.promise, args);
              }
              cancel() {
                this.cancelled = true;
                // According to the spec for a DirectorySearcher, invoking `cancel()` should
                // resolve the thenable rather than reject it.
                this.hoistedResolve();
              }
            }

            beforeEach(() => {
              fakeSearch = null;
              onFakeSearchCreated = null;
              providerRegistration = lumine.packages.serviceHub.provide(
                "workspace.search-provider",
                "1.0.0",
                {
                  canSearchDirectory(directory) {
                    return directory.getPath() === dir1;
                  },
                  search(directory, regex, options) {
                    fakeSearch = new FakeSearch(options);
                    return fakeSearch;
                  },
                },
              );
            });

            afterEach(() => {
              return providerRegistration.dispose();
            });

            it("can override the built-in directory searcher on a per-directory basis", async (t) => {
              const foreignFilePath = "ssh://foreign-directory:8080/hello.txt";
              const numPathsSearchedInDir2 = 1;
              const numPathsToPretendToSearchInCustomDirectorySearcher = 10;
              const searchResult = {
                filePath: foreignFilePath,
                matches: [
                  {
                    lineText: "Hello world",
                    lineTextOffset: 0,
                    matchText: "Hello",
                    range: [
                      [0, 0],
                      [0, 5],
                    ],
                  },
                ],
              };
              onFakeSearchCreated = (fakeSearch) => {
                fakeSearch.options.didMatch(searchResult);
                fakeSearch.options.didSearchPaths(
                  numPathsToPretendToSearchInCustomDirectorySearcher,
                );
                fakeSearch.hoistedResolve();
              };

              const resultPaths = [];
              const onPathsSearched = t.mock.fn();

              await scan(/aaaa/, { onPathsSearched }, ({ filePath }) => resultPaths.push(filePath));

              assert.ok(isEqual(resultPaths.sort(), [foreignFilePath, file2].sort()));
              // onPathsSearched should be called once by each DirectorySearcher. The order is not
              // guaranteed, so we can only verify the total number of paths searched is correct
              // after the second call.
              assert.equal(onPathsSearched.mock.callCount(), 2);
              assert.equal(
                onPathsSearched.mock.calls.at(-1).arguments[0],
                numPathsToPretendToSearchInCustomDirectorySearcher + numPathsSearchedInDir2,
              );
            });

            it("can be cancelled when the object returned by scan() has its cancel() method invoked", async () => {
              const thenable = scan(/aaaa/, {}, () => {});
              let resultOfPromiseSearch;

              assert.equal(fakeSearch.cancelled, undefined);
              thenable.cancel();
              assert.equal(fakeSearch.cancelled, true);

              resultOfPromiseSearch = await thenable;

              assert.equal(resultOfPromiseSearch, "cancelled");
            });

            it("uses the earlier same-directory provider once the most recent one is removed", async (t) => {
              onFakeSearchCreated = (search) => search.hoistedResolve();
              const search = t.mock.fn((_dirs, _regex, options) => new FakeSearch(options));
              const preferred = lumine.packages.serviceHub.provide(
                "workspace.search-provider",
                "1.0.0",
                {
                  canSearchDirectory: (directory) => directory.getPath() === dir1,
                  search,
                },
              );
              try {
                await scan(/aaaa/, {}, () => {});
                assert.equal(search.mock.callCount(), 1);
                assert.equal(fakeSearch, null);
              } finally {
                preferred.dispose();
              }

              await scan(/aaaa/, {}, () => {});
              assert.equal(search.mock.callCount(), 1);
              assert.notEqual(fakeSearch, null);
            });

            it("will have the side-effect of failing the overall search if it fails", async (t) => {
              // This provider's search should be cancelled when the first provider fails
              let cancelableSearch;
              let fakeSearch2 = null;
              lumine.packages.serviceHub.provide("workspace.search-provider", "1.0.0", {
                canSearchDirectory(directory) {
                  return directory.getPath() === dir2;
                },
                search(directory, regex, options) {
                  fakeSearch2 = new FakeSearch(options);
                  return fakeSearch2;
                },
              });

              let cancelableSearchCatchSpy = t.mock.fn();
              cancelableSearch = scan(/aaaa/, () => {});

              fakeSearch.hoistedReject();

              await cancelableSearch.catch(cancelableSearchCatchSpy);

              await new Promise((resolve) => {
                cancelableSearch.then(null, resolve);
              });

              assert.notEqual(cancelableSearchCatchSpy.mock.callCount(), 0);
              assert.equal(fakeSearch2.cancelled, true);
            });
          });
        });
      });

      describe("leadingContextLineCount and trailingContextLineCount options", () => {
        async function search({ leadingContextLineCount, trailingContextLineCount }) {
          const results = [];
          await scan(/result/, { leadingContextLineCount, trailingContextLineCount }, (result) =>
            results.push(result),
          );

          return {
            leadingContext: results[0].matches.map((result) => result.leadingContextLines),
            trailingContext: results[0].matches.map((result) => result.trailingContextLines),
          };
        }

        const expectedLeadingContext = [
          ["line 1", "line 2", "line 3", "line 4", "line 5"],
          ["line 6", "line 7", "line 8", "line 9", "line 10"],
          ["line 7", "line 8", "line 9", "line 10", "result 2"],
          ["line 10", "result 2", "result 3", "line 11", "line 12"],
        ];
        const expectedTrailingContext = [
          ["line 6", "line 7", "line 8", "line 9", "line 10"],
          ["result 3", "line 11", "line 12", "result 4", "line 13"],
          ["line 11", "line 12", "result 4", "line 13", "line 14"],
          ["line 13", "line 14", "line 15"],
        ];

        it("returns valid contexts no matter how many lines are requested", async () => {
          assert.ok(
            isEqual(await search({}), {
              leadingContext: [[], [], [], []],
              trailingContext: [[], [], [], []],
            }),
          );

          assert.ok(
            isEqual(
              await search({
                leadingContextLineCount: 1,
                trailingContextLineCount: 1,
              }),
              {
                leadingContext: expectedLeadingContext.map((result) => result.slice(-1)),
                trailingContext: expectedTrailingContext.map((result) => result.slice(0, 1)),
              },
            ),
          );

          assert.ok(
            isEqual(
              await search({
                leadingContextLineCount: 2,
                trailingContextLineCount: 2,
              }),
              {
                leadingContext: expectedLeadingContext.map((result) => result.slice(-2)),
                trailingContext: expectedTrailingContext.map((result) => result.slice(0, 2)),
              },
            ),
          );

          assert.ok(
            isEqual(
              await search({
                leadingContextLineCount: 5,
                trailingContextLineCount: 5,
              }),
              {
                leadingContext: expectedLeadingContext.map((result) => result.slice(-5)),
                trailingContext: expectedTrailingContext.map((result) => result.slice(0, 5)),
              },
            ),
          );

          assert.ok(
            isEqual(
              await search({
                leadingContextLineCount: 2,
                trailingContextLineCount: 3,
              }),
              {
                leadingContext: expectedLeadingContext.map((result) => result.slice(-2)),
                trailingContext: expectedTrailingContext.map((result) => result.slice(0, 3)),
              },
            ),
          );
        });
      });

      describe("with multiple project roots", () => {
        let projectDir1, projectDir2;
        let projectRoot1, projectRoot2;

        beforeEach(() => {
          projectDir1 = temp.mkdirSync("lumine");
          projectDir2 = temp.mkdirSync("lumine");

          // Within each of these two directories, create another directory so
          // we can control the exact basename.
          projectRoot1 = path.resolve(projectDir1, "alpha");
          projectRoot2 = path.resolve(projectDir2, "beta");
          fs.mkdirSync(projectRoot1);
          fs.mkdirSync(projectRoot2);

          let fixturesDirA = path.resolve(
            require("node:path").resolve(__dirname, "../../spec"),
            "fixtures",
            "workspace-scan",
            "a-dir",
          );
          let fixturesDirB = path.resolve(
            require("node:path").resolve(__dirname, "../../spec"),
            "fixtures",
            "workspace-scan",
            "b-dir",
          );

          fs.cpSync(fixturesDirA, projectRoot1, { recursive: true });
          fs.cpSync(fixturesDirB, projectRoot2, { recursive: true });

          lumine.project.setPaths([projectRoot1, projectRoot2]);
        });

        it("should search both roots when no paths are given", async () => {
          let results = [];
          await scan(
            /ipsum/,
            {
              leadingContextLineCount: 1,
              trailingContextLineCount: 1,
            },
            (result) => results.push(result.filePath),
          );

          results.sort((a, b) => a.localeCompare(b));

          let sortedExpectedFilePaths = [
            path.join(projectRoot1, "sample1.js"),
            path.join(projectRoot2, "sample1.js"),
          ].sort();

          assert.deepEqual(results, sortedExpectedFilePaths);
        });
      });
    }); // Cancels other ongoing searches
  }

  describe("::replace(regex, replacementText, paths, iterator)", () => {
    let fixturesDir, projectDir;

    beforeEach(() => {
      fixturesDir = path.dirname(lumine.project.getPaths()[0]);
      projectDir = temp.mkdirSync("lumine");
      lumine.project.setPaths([projectDir]);
    });

    it("does not start a worker when no paths are requested", async (t) => {
      t.mock.method(Task, "once");

      await lumine.workspace.replace(/items/g, "replacement", [], () => {});

      assert.equal(Task.once.mock.callCount(), 0);
    });

    describe("when a file doesn't exist", () => {
      it("calls back with an error", async () => {
        const errors = [];
        const missingPath = path.resolve("/not-a-file.js");
        assert.ok(!fs.existsSync(missingPath));

        await lumine.workspace.replace(/items/gi, "items", [missingPath], (result, error) =>
          errors.push(error),
        );

        assert.equal(errors.length, 1);
        assert.equal(errors[0].path, missingPath);
      });
    });

    describe("when called with unopened files", () => {
      it("replaces properly", async () => {
        const filePath = path.join(projectDir, "sample.js");
        fs.copyFileSync(path.join(fixturesDir, "sample.js"), filePath);

        const results = [];
        await lumine.workspace.replace(/items/gi, "items", [filePath], (result) => {
          results.push(result);
        });

        assert.equal(results.length, 1);
        assert.equal(results[0].filePath, filePath);
        assert.equal(results[0].replacements, 6);
      });

      it("does not discard the multiline flag", async () => {
        const filePath = path.join(projectDir, "sample.js");
        fs.copyFileSync(path.join(fixturesDir, "sample.js"), filePath);

        const results = [];
        await lumine.workspace.replace(/;$/gim, "items", [filePath], (result) => {
          results.push(result);
        });

        assert.equal(results.length, 1);
        assert.equal(results[0].filePath, filePath);
        assert.equal(results[0].replacements, 8);
      });

      it("preserves the unicode flag", async () => {
        const filePath = path.join(projectDir, "unicode.txt");
        fs.writeFileSync(filePath, "😀 😀");
        const results = [];

        await lumine.workspace.replace(/[😀]/gu, "X", [filePath], (result) => {
          results.push(result);
        });

        assert.ok(isEqual(results, [{ filePath, replacements: 2 }]));
        assert.equal(fs.readFileSync(filePath, "utf8"), "X X");
      });
    });

    describe("when a buffer is already open", () => {
      async function openFile(fileName, contents) {
        const filePath = path.join(projectDir, fileName);
        fs.writeFileSync(filePath, contents);
        const editor = await lumine.workspace.open(filePath);
        await editor.buffer.getFileWatchStartPromise();
        return { filePath, editor };
      }

      it("synchronizes an unmodified buffer before reporting the disk replacement", async (t) => {
        const filePath = path.join(projectDir, "sample.js");
        fs.copyFileSync(path.join(fixturesDir, "sample.js"), path.join(projectDir, "sample.js"));
        const results = [];
        const editor = await lumine.workspace.open("sample.js");
        await editor.buffer.getFileWatchStartPromise();
        t.mock.method(editor.buffer, "save");

        assert.equal(editor.getFileState(), "unmodified");

        await lumine.workspace.replace(/items/gi, "okthen", [filePath], (result) => {
          results.push(result);
          assert.equal(editor.getFileState(), "unmodified");
          assert.equal(editor.getText(), fs.readFileSync(filePath, "utf8"));
        });

        assert.equal(results.length, 1);
        assert.equal(results[0].filePath, filePath);
        assert.equal(results[0].replacements, 6);
        assert.equal(editor.buffer.save.mock.callCount(), 0);
        assert.equal(editor.getFileState(), "unmodified");
        assert.ok(editor.getText().includes("okthen"));
        assert.ok(fs.readFileSync(filePath, "utf8").includes("okthen"));
      });

      it("produces the same capture replacements for open and unopened files", async () => {
        const openPath = path.join(projectDir, "open.txt");
        const closedPath = path.join(projectDir, "closed.txt");
        fs.writeFileSync(openPath, "alpha beta");
        fs.writeFileSync(closedPath, "alpha beta");
        const editor = await lumine.workspace.open(openPath);
        await editor.buffer.getFileWatchStartPromise();
        const results = [];

        await lumine.workspace.replace(
          /(alpha|beta)/g,
          "<$1>",
          [openPath, closedPath],
          (result) => {
            results.push(result);
          },
        );

        results.sort((a, b) => a.filePath.localeCompare(b.filePath));
        assert.ok(
          isEqual(
            results,
            [
              { filePath: openPath, replacements: 2 },
              { filePath: closedPath, replacements: 2 },
            ].sort((a, b) => a.filePath.localeCompare(b.filePath)),
          ),
        );
        assert.equal(editor.getText(), "<alpha> <beta>");
        assert.equal(fs.readFileSync(openPath, "utf8"), "<alpha> <beta>");
        assert.equal(fs.readFileSync(closedPath, "utf8"), "<alpha> <beta>");
      });

      it("does not replace when the path is not specified", async () => {
        const filePath = path.join(projectDir, "sample.js");
        const commentFilePath = path.join(projectDir, "sample-with-comments.js");
        fs.copyFileSync(path.join(fixturesDir, "sample.js"), filePath);
        fs.copyFileSync(
          path.join(fixturesDir, "sample-with-comments.js"),
          path.join(projectDir, "sample-with-comments.js"),
        );
        const results = [];

        await lumine.workspace.open("sample-with-comments.js");

        await lumine.workspace.replace(/items/gi, "items", [commentFilePath], (result) =>
          results.push(result),
        );

        assert.equal(results.length, 1);
        assert.equal(results[0].filePath, commentFilePath);
      });

      it("merges disk replacements with unrelated unsaved edits before reporting them", async (t) => {
        const { filePath, editor } = await openFile(
          "modified.txt",
          "header\nitems on disk\nfooter\n",
        );
        editor.buffer.insert([0, 0], "local heading\n");
        t.mock.method(editor.buffer, "save");
        const results = [];

        assert.equal(editor.getFileState(), "modified");

        await lumine.workspace.replace(/items/gi, "okthen", [filePath], (result) => {
          results.push(result);
          assert.equal(editor.getText(), "local heading\nheader\nokthen on disk\nfooter\n");
          assert.equal(editor.getFileState(), "modified");
        });

        assert.ok(isEqual(results, [{ filePath, replacements: 1 }]));
        assert.equal(editor.buffer.save.mock.callCount(), 0);
        assert.equal(editor.getText(), "local heading\nheader\nokthen on disk\nfooter\n");
        assert.equal(editor.getFileState(), "modified");
        assert.equal(fs.readFileSync(filePath, "utf8"), "header\nokthen on disk\nfooter\n");

        await editor.buffer.save();

        assert.equal(fs.readFileSync(filePath, "utf8"), editor.getText());
        assert.equal(editor.getFileState(), "unmodified");
      });

      it("undoes the project replacement without undoing earlier unsaved edits", async () => {
        const { filePath, editor } = await openFile("undo.txt", "header\nitems\nfooter\n");
        const localText = "local heading\nheader\nitems\nfooter\n";
        editor.buffer.insert([0, 0], "local heading\n");

        await lumine.workspace.replace(/items/g, "replacement", [filePath], () => {});

        editor.undo();
        assert.equal(editor.getText(), localText);
        assert.equal(editor.getFileState(), "modified");
        assert.equal(fs.readFileSync(filePath, "utf8"), "header\nreplacement\nfooter\n");

        editor.redo();
        assert.equal(editor.getText(), "local heading\nheader\nreplacement\nfooter\n");
        assert.equal(editor.getFileState(), "modified");
      });

      it("does not search newly inserted buffer text or persist unsaved edits", async () => {
        const { filePath, editor } = await openFile(
          "disk-scope.txt",
          "header\nitems on disk\nfooter\n",
        );
        editor.buffer.insert([0, 0], "items only in buffer\n");
        const results = [];

        await lumine.workspace.replace(/items/g, "replacement", [filePath], (result) =>
          results.push(result),
        );

        assert.ok(isEqual(results, [{ filePath, replacements: 1 }]));
        assert.equal(
          editor.getText(),
          "items only in buffer\nheader\nreplacement on disk\nfooter\n",
        );
        assert.equal(editor.getFileState(), "modified");
        assert.equal(fs.readFileSync(filePath, "utf8"), "header\nreplacement on disk\nfooter\n");
      });

      it("leaves buffer-only matches unchanged when the disk has no matches", async () => {
        const contents = "header\nfooter\n";
        const { filePath, editor } = await openFile("buffer-only.txt", contents);
        editor.buffer.append("items only in buffer\n");
        const results = [];

        await lumine.workspace.replace(/items/g, "replacement", [filePath], (result) =>
          results.push(result),
        );

        assert.ok(isEqual(results, []));
        assert.equal(editor.getText(), contents + "items only in buffer\n");
        assert.equal(editor.getFileState(), "modified");
        assert.equal(fs.readFileSync(filePath, "utf8"), contents);
      });

      it("preserves overlapping local edits, applies other replacements and reports a conflict", async () => {
        const { filePath, editor } = await openFile(
          "overlap.txt",
          "header\nitems one\nitems two\nfooter\n",
        );
        editor.buffer.setTextInRange(
          [
            [1, 0],
            [1, 5],
          ],
          "local",
        );
        const results = [];

        await lumine.workspace.replace(/items/g, "replacement", [filePath], (result) => {
          results.push(result);
          assert.equal(editor.getFileState(), "conflicted");
        });

        assert.ok(isEqual(results, [{ filePath, replacements: 2 }]));
        assert.equal(editor.getText(), "header\nlocal one\nreplacement two\nfooter\n");
        assert.equal(editor.getFileState(), "conflicted");
        assert.equal(
          fs.readFileSync(filePath, "utf8"),
          "header\nreplacement one\nreplacement two\nfooter\n",
        );
      });

      for (const { name, contents, regex, replacement } of [
        {
          name: "capture and literal dollar substitutions",
          contents: "header\nalpha beta\nfooter\n",
          regex: /(alpha) (beta)/g,
          replacement: "[$2] $1 $& $$",
        },
        {
          name: "prefix and suffix substitutions",
          contents: "header\nalpha beta\nfooter\n",
          regex: /alpha/g,
          replacement: "$`<$&>$'",
        },
        {
          name: "multiline matches and replacements",
          contents: "header\nalpha\nbeta\nfooter\n",
          regex: /^alpha\nbeta$/gm,
          replacement: "delta\nepsilon",
        },
        {
          name: "unicode matches",
          contents: "header\n😀 😀\nfooter\n",
          regex: /[😀]/gu,
          replacement: "X",
        },
        {
          name: "CRLF matches and replacements",
          contents: "header\r\nalpha\r\nbeta\r\nfooter\r\n",
          regex: /alpha\r\nbeta/g,
          replacement: "delta\r\nepsilon",
        },
      ]) {
        it(`uses disk replacement semantics for ${name} in a modified buffer`, async () => {
          const { filePath, editor } = await openFile("substitutions.txt", contents);
          const closedPath = path.join(projectDir, "closed-substitutions.txt");
          fs.writeFileSync(closedPath, contents);
          const localSuffix = contents.includes("\r\n") ? "local only\r\n" : "local only\n";
          editor.buffer.append(localSuffix);
          const expectedDiskText = contents.replace(regex, replacement);

          await lumine.workspace.replace(regex, replacement, [filePath, closedPath], () => {});

          assert.equal(fs.readFileSync(filePath, "utf8"), expectedDiskText);
          assert.equal(fs.readFileSync(closedPath, "utf8"), expectedDiskText);
          assert.equal(editor.getText(), expectedDiskText + localSuffix);
          assert.equal(editor.getFileState(), "modified");
        });
      }

      it("replaces a repeated path only once", async () => {
        const { filePath, editor } = await openFile("duplicate.txt", "header\nitems\nfooter\n");
        editor.buffer.append("local only\n");
        const results = [];

        await lumine.workspace.replace(
          /items/g,
          "items items",
          [filePath, filePath, filePath],
          (result) => results.push(result),
        );

        assert.ok(isEqual(results, [{ filePath, replacements: 1 }]));
        assert.equal(fs.readFileSync(filePath, "utf8"), "header\nitems items\nfooter\n");
        assert.equal(editor.getText(), "header\nitems items\nfooter\nlocal only\n");
        assert.equal(editor.getFileState(), "modified");
      });

      it("merges disk edits into each target buffer without suspending unrelated documents", async (t) => {
        const { filePath, editor } = await openFile("shared-target.txt", "items\n");
        const other = await openFile("unrelated.txt", "items\n");
        const hidden = (await TextBuffer.load(filePath)).retain();
        lumine.project.addBuffer(hidden);
        try {
          await hidden.getFileWatchStartPromise();
          hidden.append("hidden edit\n");
          editor.getBuffer().append("visible edit\n");
          // Other editor observers may read paths while the worker runs.
          // Check the replacement's own lookup and file-operation boundary.
          const lookup = t.mock.method(lumine.project, "findBuffersForPaths");
          const unrelated = t.mock.method(other.editor.getBuffer(), "beginFileOperation");
          const apply = t.mock.method(other.editor.getBuffer(), "applyFileChanges");
          const result = [];
          await workspace.replace(/items/g, "new", [filePath, filePath], (change) =>
            result.push(change),
          );
          assert.ok(isEqual(result, [{ filePath, replacements: 1 }]));
          assert.deepEqual(
            lookup.mock.calls.map((call) => call.arguments),
            [[[filePath]]],
          );
          assert.equal(unrelated.mock.callCount(), 0);
          assert.equal(apply.mock.callCount(), 0);
          assert.equal(editor.getText(), "new\nvisible edit\n");
          assert.equal(hidden.getText(), "new\nhidden edit\n");
          assert.equal(other.editor.getText(), "items\n");
        } finally {
          hidden.release();
        }
      });

      it("does not add an undo step when the replacement leaves disk text unchanged", async () => {
        const contents = "header\nitems\nfooter\n";
        const { filePath, editor } = await openFile("unchanged.txt", contents);
        editor.buffer.append("local only\n");
        const results = [];

        await lumine.workspace.replace(/items/g, "items", [filePath], (result) =>
          results.push(result),
        );

        assert.ok(isEqual(results, [{ filePath, replacements: 1 }]));
        assert.equal(editor.getText(), contents + "local only\n");
        assert.equal(editor.getFileState(), "modified");
        editor.undo();
        assert.equal(editor.getText(), contents);
        assert.equal(editor.getFileState(), "unmodified");
      });

      it("retains edits made after the replacement worker starts", async (t) => {
        const { filePath, editor } = await openFile("during-worker.txt", "header\nitems\nfooter\n");
        const taskOnce = Task.once;
        t.mock.method(Task, "once", (...args) => {
          const task = taskOnce(...args);
          if (args[0] === require.resolve("../../src/replace-handler")) {
            editor.buffer.insert([0, 0], "items inserted during replace\n");
          }
          return task;
        });

        await lumine.workspace.replace(/items/g, "replacement", [filePath], () => {});

        assert.notEqual(Task.once.mock.callCount(), 0);
        assert.equal(fs.readFileSync(filePath, "utf8"), "header\nreplacement\nfooter\n");
        assert.equal(
          editor.getText(),
          "items inserted during replace\nheader\nreplacement\nfooter\n",
        );
        assert.equal(editor.getFileState(), "modified");
      });

      it("does not apply the result to a buffer whose path changed during replacement", async (t) => {
        const contents = "header\nitems\nfooter\n";
        const { filePath, editor } = await openFile("retargeted.txt", contents);
        const newPath = path.join(projectDir, "new-path.txt");
        fs.writeFileSync(newPath, contents);
        editor.buffer.append("local only\n");
        const taskOnce = Task.once;
        t.mock.method(Task, "once", (...args) => {
          const task = taskOnce(...args);
          if (args[0] === require.resolve("../../src/replace-handler")) {
            editor.buffer.setPath(newPath);
          }
          return task;
        });

        await lumine.workspace.replace(/items/g, "replacement", [filePath], () => {});

        assert.equal(fs.readFileSync(filePath, "utf8"), "header\nreplacement\nfooter\n");
        assert.equal(fs.readFileSync(newPath, "utf8"), contents);
        assert.equal(editor.getPath(), newPath);
        assert.equal(editor.getText(), contents + "local only\n");
      });

      it("finishes replacing the file when its buffer is destroyed during replacement", async (t) => {
        const { filePath, editor } = await openFile("destroyed.txt", "header\nitems\nfooter\n");
        const buffer = editor.buffer;
        const taskOnce = Task.once;
        t.mock.method(Task, "once", (...args) => {
          const task = taskOnce(...args);
          if (args[0] === require.resolve("../../src/replace-handler")) buffer.destroy();
          return task;
        });
        const results = [];

        await lumine.workspace.replace(/items/g, "replacement", [filePath], (result) =>
          results.push(result),
        );

        assert.ok(isEqual(results, [{ filePath, replacements: 1 }]));
        assert.equal(buffer.isDestroyed(), true);
        assert.equal(fs.readFileSync(filePath, "utf8"), "header\nreplacement\nfooter\n");
      });
    });
  });

  describe("::saveActivePaneItem()", () => {
    let editor, notificationSpy;

    beforeEach(async (t) => {
      editor = await lumine.workspace.open("sample.js");

      notificationSpy = t.mock.fn();
      lumine.notifications.onDidAddNotification(notificationSpy);
    });

    describe("when there is an error", () => {
      it("emits a warning when a filesystem-style save error has no code", async (t) => {
        t.mock.method(editor, "save", () => {
          throw new Error("'/some/file' is a directory");
        });

        await lumine.workspace.saveActivePaneItem();

        assert.notEqual(notificationSpy.mock.callCount(), 0);
        assert.equal(notificationSpy.mock.calls.at(-1).arguments[0].getType(), "warning");
        assert.ok(
          notificationSpy.mock.calls.at(-1).arguments[0].getMessage().includes("Unable to save"),
        );
      });

      it("emits a warning notification when the directory cannot be written to", async (t) => {
        t.mock.method(editor, "save", () => {
          throw new Error("ENOTDIR, not a directory '/Some/dir/and-a-file.js'");
        });

        await lumine.workspace.saveActivePaneItem();

        assert.notEqual(notificationSpy.mock.callCount(), 0);
        assert.equal(notificationSpy.mock.calls.at(-1).arguments[0].getType(), "warning");
        assert.ok(
          notificationSpy.mock.calls.at(-1).arguments[0].getMessage().includes("Unable to save"),
        );
      });

      it("emits a warning notification when the user does not have permission", async (t) => {
        t.mock.method(editor, "save", () => {
          const error = new Error("EACCES, permission denied '/Some/dir/and-a-file.js'");
          error.code = "EACCES";
          error.path = "/Some/dir/and-a-file.js";
          throw error;
        });

        await lumine.workspace.saveActivePaneItem();

        assert.notEqual(notificationSpy.mock.callCount(), 0);
        assert.equal(notificationSpy.mock.calls.at(-1).arguments[0].getType(), "warning");
        assert.ok(
          notificationSpy.mock.calls.at(-1).arguments[0].getMessage().includes("Unable to save"),
        );
      });

      it("emits a warning notification when the operation is not permitted", async (t) => {
        t.mock.method(editor, "save", () => {
          const error = new Error("EPERM, operation not permitted '/Some/dir/and-a-file.js'");
          error.code = "EPERM";
          error.path = "/Some/dir/and-a-file.js";
          throw error;
        });

        await lumine.workspace.saveActivePaneItem();

        assert.notEqual(notificationSpy.mock.callCount(), 0);
        assert.equal(notificationSpy.mock.calls.at(-1).arguments[0].getType(), "warning");
        assert.ok(
          notificationSpy.mock.calls.at(-1).arguments[0].getMessage().includes("Unable to save"),
        );
      });

      it("emits a warning notification when the file is already open by another app", async (t) => {
        t.mock.method(editor, "save", () => {
          const error = new Error("EBUSY, resource busy or locked '/Some/dir/and-a-file.js'");
          error.code = "EBUSY";
          error.path = "/Some/dir/and-a-file.js";
          throw error;
        });

        await lumine.workspace.saveActivePaneItem();

        assert.notEqual(notificationSpy.mock.callCount(), 0);
        assert.equal(notificationSpy.mock.calls.at(-1).arguments[0].getType(), "warning");
        assert.ok(
          notificationSpy.mock.calls.at(-1).arguments[0].getMessage().includes("Unable to save"),
        );
      });

      it("emits a warning notification when the file system is read-only", async (t) => {
        t.mock.method(editor, "save", () => {
          const error = new Error("EROFS, read-only file system '/Some/dir/and-a-file.js'");
          error.code = "EROFS";
          error.path = "/Some/dir/and-a-file.js";
          throw error;
        });

        await lumine.workspace.saveActivePaneItem();

        assert.notEqual(notificationSpy.mock.callCount(), 0);
        assert.equal(notificationSpy.mock.calls.at(-1).arguments[0].getType(), "warning");
        assert.ok(
          notificationSpy.mock.calls.at(-1).arguments[0].getMessage().includes("Unable to save"),
        );
      });

      it("rejects when the save error is not recognized", async (t) => {
        t.mock.method(editor, "save", () => {
          throw new Error("no one knows");
        });

        const catchSpy = t.mock.fn();
        await lumine.workspace.saveActivePaneItem().catch(catchSpy);

        assert.notEqual(catchSpy.mock.callCount(), 0);
      });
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

  describe("::activateNextPane", () => {
    describe("when the active workspace pane is inside a dock", () => {
      it("activates the next pane in the dock", () => {
        const dock = lumine.workspace.getLeftDock();
        const dockPane1 = dock.getPanes()[0];
        const dockPane2 = dockPane1.splitRight();

        dockPane2.focus();
        assert.equal(lumine.workspace.getActivePane(), dockPane2);
        lumine.workspace.activateNextPane();
        assert.equal(lumine.workspace.getActivePane(), dockPane1);
      });
    });

    describe("when the active workspace pane is inside the workspace center", () => {
      it("activates the next pane in the workspace center", () => {
        const center = lumine.workspace.getCenter();
        const centerPane1 = center.getPanes()[0];
        const centerPane2 = centerPane1.splitRight();

        centerPane2.focus();
        assert.equal(lumine.workspace.getActivePane(), centerPane2);
        lumine.workspace.activateNextPane();
        assert.equal(lumine.workspace.getActivePane(), centerPane1);
      });
    });
  });

  describe("::activatePreviousPane", () => {
    describe("when the active workspace pane is inside a dock", () => {
      it("activates the previous pane in the dock", () => {
        const dock = lumine.workspace.getLeftDock();
        const dockPane1 = dock.getPanes()[0];
        const dockPane2 = dockPane1.splitRight();

        dockPane1.focus();
        assert.equal(lumine.workspace.getActivePane(), dockPane1);
        lumine.workspace.activatePreviousPane();
        assert.equal(lumine.workspace.getActivePane(), dockPane2);
      });
    });

    describe("when the active workspace pane is inside the workspace center", () => {
      it("activates the previous pane in the workspace center", () => {
        const center = lumine.workspace.getCenter();
        const centerPane1 = center.getPanes()[0];
        const centerPane2 = centerPane1.splitRight();

        centerPane1.focus();
        assert.equal(lumine.workspace.getActivePane(), centerPane1);
        lumine.workspace.activatePreviousPane();
        assert.equal(lumine.workspace.getActivePane(), centerPane2);
      });
    });
  });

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
      assert.ok(isEqual(workspace.getVisiblePaneContainers(), [center]));

      leftDock.show();
      assert.ok(isEqual(workspace.getVisiblePaneContainers().sort(), [center, leftDock]));

      rightDock.show();
      assert.ok(
        isEqual(workspace.getVisiblePaneContainers().sort(), [center, leftDock, rightDock]),
      );

      bottomDock.show();
      assert.ok(
        isEqual(workspace.getVisiblePaneContainers().sort(), [
          center,
          leftDock,
          rightDock,
          bottomDock,
        ]),
      );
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

  describe("grammar activation", () => {
    it("notifies the workspace of which grammar is used", async (t) => {
      Promise.resolve();

      const javascriptGrammarUsed = t.mock.fn();
      const pythonGrammarUsed = t.mock.fn();
      const cGrammarUsed = t.mock.fn();

      lumine.hooks.on("language-javascript:grammar-used", javascriptGrammarUsed);
      lumine.hooks.on("language-python:grammar-used", pythonGrammarUsed);
      lumine.hooks.on("language-c:grammar-used", cGrammarUsed);

      await lumine.packages.activatePackage("language-python");
      await lumine.packages.activatePackage("language-javascript");
      await lumine.packages.activatePackage("language-c");
      await lumine.workspace.open("sample-with-comments.js");

      // Hooks are triggered when opening new editors
      assert.notEqual(javascriptGrammarUsed.mock.callCount(), 0);

      // Hooks are triggered when changing existing editors grammars
      lumine.grammars.assignLanguageMode(lumine.workspace.getActiveTextEditor(), "source.c");
      assert.notEqual(cGrammarUsed.mock.callCount(), 0);

      // Hooks are triggered when editors are added in other ways.
      await workspace.copyPaneItem(workspace.getActivePaneItem(), { splitDirection: "right" });
      lumine.grammars.assignLanguageMode(lumine.workspace.getActiveTextEditor(), "source.python");
      assert.notEqual(pythonGrammarUsed.mock.callCount(), 0);
    });
  });

  describe(".checkoutHeadRevision()", () => {
    it("reverts to the version of its file checked into the project repository", async () => {
      lumine.config.set("git.confirmCheckoutHeadRevision", false);
      const directory = temp.mkdirSync("workspace-git-restore");
      const repository = await lumine.repositories.initialize(directory, {
        initialBranch: "spec-restore",
      });
      try {
        const operations = repository.getOperations();
        await operations.setConfig("user.name", "Workspace Specs");
        await operations.setConfig("user.email", "specs@lumine.invalid");
        const filePath = path.join(directory, "sample.js");
        fs.writeFileSync(filePath, "\n// Committed source\n");
        await operations.stageFiles(["sample.js"]);
        await operations.commit("Track the restore fixture");
        lumine.project.setPaths([directory]);
        const editor = await lumine.workspace.open(filePath);
        editor.setCursorBufferPosition([0, 0]);
        editor.insertText("---\n");
        assert.equal(editor.lineTextForBufferRow(0), "---");

        await lumine.workspace.checkoutHeadRevision(editor);
        assert.equal(editor.lineTextForBufferRow(0), "");
      } finally {
        lumine.repositories.forget(repository);
      }
    });

    it("leaves an untitled editor unchanged", async () => {
      const editor = await workspace.open();
      editor.setText("stuff");
      await workspace.checkoutHeadRevision(editor);
      assert.equal(editor.getText(), "stuff");
    });
  });

  describe("when an item is moved", () => {
    beforeEach(() => {
      lumine.workspace.enablePersistence = true;
    });

    afterEach(async () => {
      await lumine.workspace.itemLocationStore.clear();
      lumine.workspace.enablePersistence = false;
    });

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
      assert.ok(
        workspace.itemLocationStore.save.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [ITEM_URI, "right"]),
        ),
      );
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
      assert.ok(
        workspace.itemLocationStore.delete.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [ITEM_URI]),
        ),
      );
      assert.equal(workspace.itemLocationStore.save.mock.callCount(), 0);
    });
  });
});
