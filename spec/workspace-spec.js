const { copyableElement } = require("./helpers/pane-item-fixtures");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();
const dedent = require("dedent");
const TextBuffer = require("../src/text-buffer");
const TextEditor = require("../src/text-editor");
const Workspace = require("../src/workspace");
const Task = require("../src/task");
const Project = require("../src/project");
const RepositoryRegistry = require("../src/repository-registry");
const GitRepositoryOperationProvider = require("../src/git-repository-operation-provider");
const PaneItemTransferService = require("../src/pane-item-transfer-service");
const platform = require("./helpers/platform");
const _ = require("@lumine-code/underscore-plus");
const fs = require("@lumine-code/fs-plus");
const Environment = require("../src/environment");
const { conditionPromise, timeoutPromise } = require("./helpers/async-spec-helpers");
const { Emitter, Disposable } = require("@lumine-code/event-kit");

describe("Workspace", () => {
  let workspace;
  let setDocumentEdited;

  let fsGetSizeSyncSpy;
  let fsOpenSyncSpy;

  beforeEach(async () => {
    jasmine.useRealClock();
    fsGetSizeSyncSpy = spyOn(fs, "getSizeSync").and.callThrough();
    fsOpenSyncSpy = spyOn(fs, "openSync").and.callThrough();

    workspace = lumine.workspace;
    spyOn(lumine.applicationDelegate, "confirm");
    setDocumentEdited = spyOn(lumine.applicationDelegate, "setWindowDocumentEdited");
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
      expect(providers.length).toBe(1);
      const provider = providers[0];
      expect(provider.id).toBe("text-editor");
      expect(provider.label).toBe("Text Editor");
      const current = environment.workspace;
      const pane = current.getCenter().getActivePane();
      const before = current.getPaneItems();
      const editor = provider.create({ pane, window: current.getMainWindow() });
      try {
        expect(editor instanceof TextEditor).toBe(true);
        expect(editor.getPath()).toBeUndefined();
        expect(editor.getText()).toBe("");
        expect(current.paneForItem(editor)).toBeUndefined();
        expect(current.getPaneItems()).toEqual(before);
        expect(current.getCenter().getActivePane()).toBe(pane);
      } finally {
        editor.destroy();
      }
    });

    it("rejects cancellation before building a text editor", () => {
      const controller = new AbortController();
      controller.abort();
      const build = spyOn(environment.workspace, "buildTextEditor").and.callThrough();
      expect(() => providers[0].create({ signal: controller.signal })).toThrow();
      expect(build).not.toHaveBeenCalled();
    });

    it("replaces and invalidates the previous provider when the workspace resets", () => {
      const previous = providers[0];
      environment.workspace.reset(environment.packages);
      expect(providers.length).toBe(2);
      expect(revoked).toEqual([previous]);
      expect(() => previous.create()).toThrowError(/no longer active/);
      const editor = providers[1].create();
      expect(editor.isDestroyed()).toBe(false);
      editor.destroy();
    });

    it("unregisters and invalidates its provider when the workspace is destroyed", () => {
      const provider = providers[0];
      environment.workspace.destroy();
      expect(revoked).toEqual([provider]);
      expect(() => provider.create()).toThrowError(/no longer active/);
      environment.workspace.destroy();
      expect(revoked).toEqual([provider]);
    });
  });

  describe("serialization", () => {
    it("only treats pane roots with saved items as holding a restorable layout", () => {
      const state = {
        paneContainers: { center: { main: { root: { deserializer: "Pane", items: [null] } } } },
      };
      expect(workspace.hasPaneItemsToRestore(state)).toBe(false);

      state.paneContainers.center.main.root.items.push({ deserializer: "TextEditor" });
      expect(workspace.hasPaneItemsToRestore(state)).toBe(true);
    });

    describe("when the workspace contains text editors", () => {
      it("registers every restored pane editor exactly once", async () => {
        await workspace.open("a");
        await workspace.open("b");
        const additions = [];
        const subscription = lumine.textEditors.observe((editor) => additions.push(editor));
        additions.length = 0;

        await simulateReload();

        expect(additions).toEqual(workspace.getTextEditors());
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

        expect(lumine.workspace.getTextEditors().length).toBe(5);
        const [editor1, editor2, untitledEditor, editor3, editor4] =
          lumine.workspace.getTextEditors();
        const firstDirectory = lumine.project.getDirectories()[0];
        expect(firstDirectory).toBeDefined();
        expect(editor1.getPath()).toBe(firstDirectory.resolve("b"));
        expect(editor2.getPath()).toBe(firstDirectory.resolve("../sample.txt"));
        expect(editor2.getCursorScreenPosition()).toEqual([0, 2]);
        expect(editor3.getPath()).toBe(firstDirectory.resolve("b"));
        expect(editor4.getPath()).toBe(firstDirectory.resolve("../sample.js"));
        expect(editor4.getCursorScreenPosition()).toEqual([2, 4]);
        expect(untitledEditor.getPath()).toBeUndefined();
        expect(untitledEditor.getText()).toBe("An untitled editor.");

        expect(lumine.workspace.getActiveTextEditor().getPath()).toBe(editor3.getPath());
      });
    });

    describe("where there are no open panes or editors", () => {
      it("constructs the view with no open editors", async () => {
        lumine.workspace.getActivePane().destroy();
        expect(lumine.workspace.getTextEditors().length).toBe(0);
        await simulateReload();

        expect(lumine.workspace.getTextEditors().length).toBe(0);
      });
    });
  });

  describe("::open(itemOrURI, options)", () => {
    it("opens an untitled editor for an empty URI", async () => {
      const editor = await workspace.open("");
      expect(editor).toBe(workspace.getActiveTextEditor());
      expect(editor.getPath()).toBeUndefined();
    });

    it("allows a URI opener to build a text editor without file options", async () => {
      const filePath = lumine.project.resolvePath("a");
      const opener = workspace.addOpener((uri) => {
        if (uri === "lumine://workspace-file-options-spec") return workspace.openTextFile(filePath);
      });
      try {
        const editor = await workspace.open("lumine://workspace-file-options-spec");
        expect(editor).toBe(workspace.getActiveTextEditor());
        expect(editor.getPath()).toBe(filePath);
        expect(editor.getText()).toBe(fs.readFileSync(filePath, "utf8"));
      } finally {
        opener.dispose();
      }
    });

    let openEvents = null;

    beforeEach(() => {
      openEvents = [];
      workspace.onDidOpen((event) => openEvents.push(event));
      spyOn(workspace.getActivePane(), "activate").and.callThrough();
    });

    describe("when the 'searchAllPanes' option is false (default)", () => {
      describe("when called without a uri or item", () => {
        it("adds and activates an empty editor on the active pane", async () => {
          let editor1;
          let editor2;

          editor1 = await workspace.open();

          expect(editor1.getPath()).toBeUndefined();
          expect(workspace.getActivePane().items).toEqual([editor1]);
          expect(workspace.getActivePaneItem()).toBe(editor1);
          expect(workspace.getActivePane().activate).toHaveBeenCalled();
          expect(openEvents).toEqual([
            {
              uri: undefined,
              pane: workspace.getActivePane(),
              item: editor1,
              index: 0,
            },
          ]);

          openEvents = [];
          editor2 = await workspace.open();

          expect(editor2.getPath()).toBeUndefined();
          expect(workspace.getActivePane().items).toEqual([editor1, editor2]);
          expect(workspace.getActivePaneItem()).toBe(editor2);
          expect(workspace.getActivePane().activate).toHaveBeenCalled();
          expect(openEvents).toEqual([
            {
              uri: undefined,
              pane: workspace.getActivePane(),
              item: editor2,
              index: 1,
            },
          ]);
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

            expect(editor).toBe(editor1);
            expect(workspace.getActivePaneItem()).toBe(editor);
            expect(workspace.getActivePane().activate).toHaveBeenCalled();
            const firstDirectory = lumine.project.getDirectories()[0];
            expect(firstDirectory).toBeDefined();
            expect(openEvents).toEqual([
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
            ]);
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
            expect(dock.getPaneItems()).toHaveLength(1);

            await lumine.workspace.open(ITEM_URI, { searchAllPanes: true });

            expect(lumine.workspace.getPaneItems()).toHaveLength(1);
            expect(dock.getPaneItems()).toHaveLength(1);
            expect(dock.getPaneItems()[0]).toBe(item);
          });

          it("rejects a saved location outside an item's implicit default", async () => {
            const ITEM_URI = "lumine://implicit-location-test";
            const item = {
              canCopy: () => false,
              getURI: () => ITEM_URI,
              getDefaultLocation: () => "left",
              getElement: () => document.createElement("div"),
            };
            const opener = (uri) => (uri === ITEM_URI ? item : null);
            spyOn(lumine.workspace.itemLocationStore, "load").and.returnValue(
              Promise.resolve("right"),
            );
            spyOn(lumine.workspace, "getOpeners").and.returnValue([opener]);

            await lumine.workspace.open(ITEM_URI);

            expect(lumine.workspace.getLeftDock().getPaneItems()).toContain(item);
            expect(lumine.workspace.getRightDock().getPaneItems()).not.toContain(item);
          });

          it("keeps an item without location hooks in the center", async () => {
            const item = copyableElement("div");

            await lumine.workspace.open(item, { location: "bottom" });

            expect(lumine.workspace.getCenter().getPaneItems()).toContain(item);
            expect(lumine.workspace.getBottomDock().getPaneItems()).not.toContain(item);
          });
        });

        describe("when the 'activateItem' option is false", () => {
          it("adds the item to the workspace", async () => {
            let editor;

            await workspace.open("a");
            editor = await workspace.open("b", { activateItem: false });

            expect(workspace.getPaneItems()).toContain(editor);
            expect(workspace.getActivePaneItem()).not.toBe(editor);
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
            expect(firstDirectory).toBeDefined();
            expect(editor.getURI()).toBe(firstDirectory.resolve("a"));
            expect(workspace.getActivePaneItem()).toBe(editor);
            expect(workspace.getActivePane().items).toEqual([editor]);
            expect(workspace.getActivePane().activate).toHaveBeenCalled();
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

            expect(editor0).toEqual(editor1);
            expect(workspace.getActivePane().items).toEqual([editor0]);
          });

          it("uses the location specified by the model's `getDefaultLocation()` method", async () => {
            const item = {
              canCopy: () => false,
              getDefaultLocation: jasmine.createSpy().and.returnValue("right"),
              getElement: () => document.createElement("div"),
            };
            const opener = jasmine.createSpy().and.returnValue(item);
            const dock = lumine.workspace.getRightDock();
            spyOn(lumine.workspace.itemLocationStore, "load").and.returnValue(Promise.resolve());
            lumine.workspace.addPathOpener({
              id: "implicit-right-view",
              label: "Right View",
              canOpen: (uri) => uri === lumine.project.resolvePath("a"),
              open: opener,
            });
            expect(dock.getPaneItems()).toHaveLength(0);

            await lumine.workspace.open("a");

            expect(dock.getPaneItems()).toHaveLength(1);
            expect(opener).toHaveBeenCalled();
            expect(item.getDefaultLocation).toHaveBeenCalled();
          });

          it("prefers the last location the user used for that item", async () => {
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
            spyOn(lumine.workspace.itemLocationStore, "load").and.callFake((uri) =>
              uri === "lumine://test" ? Promise.resolve("right") : Promise.resolve(),
            );
            spyOn(lumine.workspace, "getOpeners").and.returnValue([opener]);
            expect(dock.getPaneItems()).toHaveLength(0);

            await lumine.workspace.open(ITEM_URI);

            expect(dock.getPaneItems()).toHaveLength(1);
            expect(dock.getPaneItems()[0]).toBe(item);
          });
        });
      });

      describe("when an item with the given uri exists in an inactive pane container", () => {
        it("activates that item if it is in that container's active pane", async () => {
          const item = await lumine.workspace.open("a");
          lumine.workspace.getLeftDock().activate();
          expect(await lumine.workspace.open("a", { searchAllPanes: false })).toBe(item);
          expect(lumine.workspace.getActivePaneContainer().getLocation()).toBe("center");
          expect(lumine.workspace.getPaneItems()).toEqual([item]);

          lumine.workspace.getActivePane().splitRight();
          lumine.workspace.getLeftDock().activate();
          const item2 = await lumine.workspace.open("a", {
            searchAllPanes: false,
          });
          expect(item2).not.toBe(item);
          expect(lumine.workspace.getActivePaneContainer().getLocation()).toBe("center");
          expect(lumine.workspace.getPaneItems()).toEqual([item, item2]);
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

          expect(workspace.getActivePaneItem()).toBe(editor2);

          await workspace.open("a", { searchAllPanes: true });

          expect(workspace.getActivePane()).toBe(pane1);
          expect(workspace.getActivePaneItem()).toBe(editor1);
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

          expect(editor0).toBeDefined();
          expect(editor1).toBeDefined();

          expect(editor0).toEqual(editor1);
          expect(workspace.getActivePane().items).toEqual([editor0]);
        });

        it("activates the pane in the dock with the matching item", async () => {
          const dock = lumine.workspace.getRightDock();
          const ITEM_URI = "lumine://test";
          const item = {
            canCopy: () => false,
            getURI: () => ITEM_URI,
            getDefaultLocation: jasmine.createSpy().and.returnValue("left"),
            getAllowedLocations: () => ["left", "right"],
            getElement: () => document.createElement("div"),
          };
          dock.getActivePane().addItem(item);
          spyOn(dock.paneForItem(item), "activate");

          await lumine.workspace.open(ITEM_URI, { searchAllPanes: true });

          expect(dock.paneForItem(item).activate).toHaveBeenCalled();
        });
      });

      describe("when no editor for the given uri is open in any pane", () => {
        it("opens an editor for the given uri in the active pane", async () => {
          let editor = await workspace.open("a", { searchAllPanes: true });

          expect(workspace.getActivePaneItem()).toBe(editor);
        });
      });
    });

    describe("when attempting to open an editor in a dock", () => {
      it("opens the editor in the workspace center", async () => {
        await lumine.workspace.open("sample.txt", { location: "right" });
        expect(lumine.workspace.getCenter().getActivePaneItem().getFileName()).toEqual(
          "sample.txt",
        );
      });
    });

    describe("when called with an item rather than a URI", () => {
      it("adds the item itself to the workspace", async () => {
        const item = copyableElement("div");
        await lumine.workspace.open(item);
        expect(lumine.workspace.getActivePaneItem()).toBe(item);
      });

      describe("when the active pane already contains the item", () => {
        it("activates the item", async () => {
          const item = copyableElement("div");

          await lumine.workspace.open(item);
          await lumine.workspace.open();
          expect(lumine.workspace.getActivePaneItem()).not.toBe(item);
          expect(lumine.workspace.getActivePane().getItems().length).toBe(2);

          await lumine.workspace.open(item);
          expect(lumine.workspace.getActivePaneItem()).toBe(item);
          expect(lumine.workspace.getActivePane().getItems().length).toBe(2);
        });
      });

      describe("when the item already exists in another pane", () => {
        it("activates the item in the pane that already contains it", async () => {
          const item = copyableElement("div");

          await lumine.workspace.open(item);
          const originalPane = lumine.workspace.getActivePane();
          await lumine.workspace.open(null, { split: "right" });
          expect(lumine.workspace.getActivePaneItem()).not.toBe(item);
          expect(lumine.workspace.getActivePane().getItems().length).toBe(1);

          await lumine.workspace.open(item);
          expect(lumine.workspace.getActivePane()).toBe(originalPane);
          expect(lumine.workspace.getActivePaneItem()).toBe(item);
          expect(originalPane.getItems().length).toBe(1);
        });
      });
    });

    describe("when the 'split' option is set", () => {
      describe("with an explicit pane", () => {
        it("does not materialize the split until the item is ready", async () => {
          const anchorPane = workspace.getActivePane();
          const anchorItem = copyableElement("div");
          anchorPane.addItem(anchorItem);
          const item = copyableElement("div");
          let resolveItem;
          const itemPromise = new Promise((resolve) => (resolveItem = resolve));
          const createItem = spyOn(workspace, "createItemForURI").and.returnValue(itemPromise);

          const opening = workspace.open("deferred.txt", {
            pane: anchorPane,
            split: "right",
            activatePane: false,
          });
          await conditionPromise(() => createItem.calls.count() === 1);

          expect(workspace.getCenter().getPanes()).toEqual([anchorPane]);

          resolveItem(item);
          expect(await opening).toBe(item);

          const openedPane = workspace.paneForItem(item);
          expect(openedPane).not.toBe(anchorPane);
          expect(openedPane.getItems()).toEqual([item]);
          expect(workspace.getCenter().paneContainer.root.children).toEqual([
            anchorPane,
            openedPane,
          ]);
        });
      });

      describe("when the 'split' option is 'left'", () => {
        it("opens the editor in a new pane to the left when the current pane has no row siblings", async () => {
          const pane1 = workspace.getActivePane();

          const editor = await workspace.open("a", { split: "left" });
          const pane2 = workspace.paneForItem(editor);

          expect(pane2).not.toBe(pane1);
          expect(workspace.getActivePane()).toBe(pane2);
          expect(workspace.getCenter().paneContainer.root.children).toEqual([pane2, pane1]);
        });

        it("opens the editor in the leftmost pane of the current pane axis", async () => {
          const pane1 = workspace.getActivePane();
          const pane2 = pane1.splitRight();
          expect(workspace.getActivePane()).toBe(pane2);

          let editor = await workspace.open("a", { split: "left" });

          expect(workspace.getActivePane()).toBe(pane1);
          expect(pane1.items).toEqual([editor]);
          expect(pane2.items).toEqual([]);

          // Focus right pane and reopen the file on the left
          pane2.focus();
          editor = await workspace.open("a", { split: "left" });

          expect(workspace.getActivePane()).toBe(pane1);
          expect(pane1.items).toEqual([editor]);
          expect(pane2.items).toEqual([]);
        });
      });

      describe("when a pane axis is the leftmost sibling of the current pane", () => {
        it("opens the new item in a new pane split to the left of the current pane", async () => {
          const pane1 = workspace.getActivePane();
          const pane2 = pane1.splitLeft();
          const pane3 = pane2.splitDown();
          pane1.activate();
          expect(workspace.getActivePane()).toBe(pane1);

          const editor = await workspace.open("a", { split: "left" });
          const pane4 = workspace.paneForItem(editor);

          expect(workspace.getActivePane()).toBe(pane4);
          expect(pane1.items).toEqual([]);
          expect(pane4.items).toEqual([editor]);
          expect(workspace.getCenter().paneContainer.root.children).toEqual([
            pane2.parent,
            pane4,
            pane1,
          ]);
          expect(pane2.parent.children).toEqual([pane2, pane3]);
        });
      });

      describe("when the 'split' option is 'right'", () => {
        it("opens the editor in the rightmost pane of the current pane axis", async () => {
          let editor;
          const pane1 = workspace.getActivePane();
          let pane2;

          editor = await workspace.open("a", { split: "right" });

          pane2 = workspace.getPanes().filter((p) => p !== pane1)[0];
          expect(workspace.getActivePane()).toBe(pane2);
          expect(pane1.items).toEqual([]);
          expect(pane2.items).toEqual([editor]);

          // Focus right pane and reopen the file on the right
          pane1.focus();
          editor = await workspace.open("a", { split: "right" });

          expect(workspace.getActivePane()).toBe(pane2);
          expect(pane1.items).toEqual([]);
          expect(pane2.items).toEqual([editor]);
        });

        describe("when a pane axis is the rightmost sibling of the current pane", () => {
          it("opens the new item in a new pane split to the right of the current pane", async () => {
            let editor;
            const pane1 = workspace.getActivePane();
            const pane2 = pane1.splitRight();
            pane2.splitDown();
            pane1.activate();
            expect(workspace.getActivePane()).toBe(pane1);
            let pane4;

            editor = await workspace.open("a", { split: "right" });

            pane4 = workspace.getPanes().filter((p) => p !== pane1)[0];
            expect(workspace.getActivePane()).toBe(pane4);
            expect(pane4.items).toEqual([editor]);
            expect(workspace.getCenter().paneContainer.root.children[0]).toBe(pane1);
            expect(workspace.getCenter().paneContainer.root.children[1]).toBe(pane4);
          });
        });
      });

      describe("when the 'split' option is 'up'", () => {
        it("opens the editor in a new pane above when the current pane has no column siblings", async () => {
          const pane1 = workspace.getActivePane();

          const editor = await workspace.open("a", { split: "up" });
          const pane2 = workspace.paneForItem(editor);

          expect(pane2).not.toBe(pane1);
          expect(workspace.getActivePane()).toBe(pane2);
          expect(workspace.getCenter().paneContainer.root.children).toEqual([pane2, pane1]);
        });

        it("opens the editor in the topmost pane of the current pane axis", async () => {
          const pane1 = workspace.getActivePane();
          const pane2 = pane1.splitDown();
          expect(workspace.getActivePane()).toBe(pane2);

          let editor = await workspace.open("a", { split: "up" });

          expect(workspace.getActivePane()).toBe(pane1);
          expect(pane1.items).toEqual([editor]);
          expect(pane2.items).toEqual([]);

          // Focus bottom pane and reopen the file on the top
          pane2.focus();
          editor = await workspace.open("a", { split: "up" });

          expect(workspace.getActivePane()).toBe(pane1);
          expect(pane1.items).toEqual([editor]);
          expect(pane2.items).toEqual([]);
        });
      });

      describe("when a pane axis is the topmost sibling of the current pane", () => {
        it("opens the new item in a new pane split above the current pane", async () => {
          const pane1 = workspace.getActivePane();
          const pane2 = pane1.splitUp();
          const pane3 = pane2.splitRight();
          pane1.activate();
          expect(workspace.getActivePane()).toBe(pane1);

          const editor = await workspace.open("a", { split: "up" });
          const pane4 = workspace.paneForItem(editor);

          expect(workspace.getActivePane()).toBe(pane4);
          expect(pane1.items).toEqual([]);
          expect(pane4.items).toEqual([editor]);
          expect(workspace.getCenter().paneContainer.root.children).toEqual([
            pane2.parent,
            pane4,
            pane1,
          ]);
          expect(pane2.parent.children).toEqual([pane2, pane3]);
        });
      });

      describe("when the 'split' option is 'down'", () => {
        it("opens the editor in the bottommost pane of the current pane axis", async () => {
          let editor;
          const pane1 = workspace.getActivePane();
          let pane2;

          editor = await workspace.open("a", { split: "down" });

          pane2 = workspace.getPanes().filter((p) => p !== pane1)[0];
          expect(workspace.getActivePane()).toBe(pane2);
          expect(pane1.items).toEqual([]);
          expect(pane2.items).toEqual([editor]);

          // Focus bottom pane and reopen the file on the right
          pane1.focus();
          editor = await workspace.open("a", { split: "down" });

          expect(workspace.getActivePane()).toBe(pane2);
          expect(pane1.items).toEqual([]);
          expect(pane2.items).toEqual([editor]);
        });

        describe("when a pane axis is the bottommost sibling of the current pane", () => {
          it("opens the new item in a new pane split to the bottom of the current pane", async () => {
            let editor;
            const pane1 = workspace.getActivePane();
            const pane2 = pane1.splitDown();
            pane1.activate();
            expect(workspace.getActivePane()).toBe(pane1);
            let pane4;

            editor = await workspace.open("a", { split: "down" });

            pane4 = workspace.getPanes().filter((p) => p !== pane1)[0];
            expect(workspace.getActivePane()).toBe(pane4);
            expect(pane4.items).toEqual([editor]);
            expect(workspace.getCenter().paneContainer.root.children[0]).toBe(pane1);
            expect(workspace.getCenter().paneContainer.root.children[1]).toBe(pane2);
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
          expect(pane2).not.toBe(pane1);
          expect(pane2.items).toEqual([editor]);
          expect(workspace.getActivePane()).toBe(pane1);
        });

        it("leaves the original pane active when splitting right", async () => {
          const pane1 = workspace.getActivePane();

          const editor = await workspace.open("a", {
            split: "right",
            activatePane: false,
          });

          const pane2 = workspace.getPanes().filter((p) => p !== pane1)[0];
          expect(pane2).toBeDefined();
          expect(pane2.items).toEqual([editor]);
          expect(workspace.getActivePane()).toBe(pane1);
        });

        it("leaves the original pane active when splitting down", async () => {
          const pane1 = workspace.getActivePane();

          const editor = await workspace.open("a", {
            split: "down",
            activatePane: false,
          });

          const pane2 = workspace.getPanes().filter((p) => p !== pane1)[0];
          expect(pane2).toBeDefined();
          expect(pane2.items).toEqual([editor]);
          expect(workspace.getActivePane()).toBe(pane1);
        });

        it("leaves the original pane active when splitting up", async () => {
          const pane1 = workspace.getActivePane();

          const editor = await workspace.open("a", {
            split: "up",
            activatePane: false,
          });

          const pane2 = workspace.paneForItem(editor);
          expect(pane2).not.toBe(pane1);
          expect(pane2.items).toEqual([editor]);
          expect(workspace.getActivePane()).toBe(pane1);
        });
      });
    });

    describe("when an initialLine and initialColumn are specified", () => {
      it("moves the cursor to the indicated location", async () => {
        await workspace.open("a", { initialLine: 1, initialColumn: 5 });

        expect(workspace.getActiveTextEditor().getCursorBufferPosition()).toEqual([1, 5]);

        await workspace.open("a", { initialLine: 2, initialColumn: 4 });

        expect(workspace.getActiveTextEditor().getCursorBufferPosition()).toEqual([2, 4]);

        await workspace.open("a", { initialLine: 0, initialColumn: 0 });

        expect(workspace.getActiveTextEditor().getCursorBufferPosition()).toEqual([0, 0]);

        await workspace.open("a", { initialLine: NaN, initialColumn: 4 });

        expect(workspace.getActiveTextEditor().getCursorBufferPosition()).toEqual([0, 4]);

        await workspace.open("a", { initialLine: 2, initialColumn: NaN });

        expect(workspace.getActiveTextEditor().getCursorBufferPosition()).toEqual([2, 0]);

        await workspace.open("a", {
          initialLine: Infinity,
          initialColumn: Infinity,
        });

        expect(workspace.getActiveTextEditor().getCursorBufferPosition()).toEqual([2, 11]);

        await workspace.open("a", { initialLine: null, initialColumn: 4 });

        expect(workspace.getActiveTextEditor().getCursorBufferPosition()).toEqual([0, 4]);

        await workspace.open("a", { initialLine: 2, initialColumn: null });

        expect(workspace.getActiveTextEditor().getCursorBufferPosition()).toEqual([2, 0]);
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

        expect(workspace.getActiveTextEditor().getCursorBufferPosition()).toEqual([0, 0]);
      });

      it("unfolds the fold containing the line", async () => {
        let editor;

        await lumine.packages.activatePackage("language-javascript");
        await workspace.open("../sample-with-many-folds.js");
        editor = workspace.getActiveTextEditor();
        await editor.getBuffer().getLanguageMode().ready;
        await editor.foldBufferRow(2);
        expect(editor.isFoldedAtBufferRow(2)).toBe(true);
        expect(editor.isFoldedAtBufferRow(3)).toBe(true);

        await workspace.open("../sample-with-many-folds.js", {
          initialLine: 2,
        });
        expect(editor.isFoldedAtBufferRow(2)).toBe(false);
        expect(editor.isFoldedAtBufferRow(3)).toBe(false);
      });
    });

    describe("when the file size is over the limit defined in `core.warnOnLargeFileLimit`", () => {
      const shouldPromptForFileOfSize = async (size, shouldPrompt) => {
        fsGetSizeSyncSpy.and.returnValue(size * 1048577);

        let selectedButtonIndex = 1; // cancel
        lumine.applicationDelegate.confirm.and.callFake(() => Promise.resolve(selectedButtonIndex));

        let editor = await workspace.open("sample.js");
        if (shouldPrompt) {
          expect(editor).toBeUndefined();
          expect(lumine.applicationDelegate.confirm).toHaveBeenCalled();

          lumine.applicationDelegate.confirm.calls.reset();
          selectedButtonIndex = 0; // open the file

          await workspace.open("sample.js");

          expect(lumine.applicationDelegate.confirm).toHaveBeenCalled();
        } else {
          expect(editor).not.toBeUndefined();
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
      beforeEach(() => {
        // The limit stands down in spec mode, since suites open far more files
        // than any sane limit; these specs are the ones that want it.
        spyOn(lumine.window, "isSpecMode").and.returnValue(false);
      });

      it("refuses the open, resolving with nothing", async () => {
        await workspace.open("sample.js");
        lumine.config.set("core.maxTextEditors", 1);

        const editor = await workspace.open("sample.txt");

        expect(editor).toBeUndefined();
        expect(workspace.getTextEditors().length).toBe(1);
      });

      it("says so once, with a button that opens it anyway", async () => {
        await workspace.open("sample.js");
        lumine.config.set("core.maxTextEditors", 1);
        spyOn(workspace.notificationManager, "addWarning").and.callThrough();

        await workspace.open("sample.txt");
        await workspace.open("sample.txt");

        expect(workspace.notificationManager.addWarning.calls.count()).toBe(2);
        const [message, options] = workspace.notificationManager.addWarning.calls.mostRecent().args;
        expect(message).toBe("Too many editors are open");
        expect(options.description).toContain("core.maxTextEditors");

        await options.buttons[0].onDidClick();
        expect(workspace.getTextEditors().length).toBe(2);
      });

      it("never refuses an item that is already open", async () => {
        const first = await workspace.open("sample.js");
        lumine.config.set("core.maxTextEditors", 1);

        expect(await workspace.open("sample.js")).toBe(first);
        expect(workspace.getTextEditors().length).toBe(1);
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

        expect(await workspace.open("lumine://a-view")).not.toBeUndefined();
        expect(workspace.getCenter().getPaneItems().length).toBe(2);
      });

      it("does not count a preview against the limit when one is already pending", async () => {
        await workspace.open("sample.js", { pending: true });
        lumine.config.set("core.maxTextEditors", 1);

        const editor = await workspace.open("sample.txt", { pending: true });

        expect(editor).not.toBeUndefined();
        expect(workspace.getTextEditors().length).toBe(1);
      });

      it("does not limit anything when set to 0", async () => {
        await workspace.open("sample.js");
        lumine.config.set("core.maxTextEditors", 0);

        expect(await workspace.open("sample.txt")).not.toBeUndefined();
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
        expect(await workspace.open(pathToOpen, { hey: "there" })).toEqual(
          jasmine.objectContaining({
            foo: pathToOpen,
            options: { hey: "there" },
          }),
        );

        expect(await workspace.open("bar://baz")).toEqual(
          jasmine.objectContaining({ bar: "bar://baz" }),
        );
      });
    });

    it("skips implicit text fallback when requested and still opens handled URIs", async () => {
      const uri = "lumine://workspace-opener-spec/settings";
      const openTextFile = spyOn(workspace, "openTextFile").and.resolveTo();
      expect(await workspace.open(uri, { fallbackToTextEditor: false })).toBeUndefined();
      expect(openTextFile).not.toHaveBeenCalled();

      await workspace.open(uri);
      expect(openTextFile).toHaveBeenCalledTimes(1);

      const filePath = path.join(__dirname, "fixtures", "explicit-text-editor.txt");
      await workspace.open(filePath, { fallbackToTextEditor: false });
      expect(openTextFile).toHaveBeenCalledTimes(1);
      await workspace.open(filePath, { opener: "text-editor", fallbackToTextEditor: false });
      expect(openTextFile).toHaveBeenCalledTimes(2);

      const item = document.createElement("div");
      item.getURI = () => uri;
      const opener = workspace.addOpener((candidate) => (candidate === uri ? item : undefined));
      try {
        expect(await workspace.open(uri, { fallbackToTextEditor: false })).toBe(item);
        expect(openTextFile).toHaveBeenCalledTimes(2);
      } finally {
        opener.dispose();
        await workspace.paneForItem(item)?.destroyItem(item);
      }
    });

    if (process.platform === "darwin") {
      it("adds the file to the application's recent documents list", async () => {
        spyOn(lumine.applicationDelegate, "addRecentDocument");
        await workspace.open();

        expect(lumine.applicationDelegate.addRecentDocument).not.toHaveBeenCalled();

        await workspace.open("something://a/url");

        expect(lumine.applicationDelegate.addRecentDocument).not.toHaveBeenCalled();

        await workspace.open(__filename);

        expect(lumine.applicationDelegate.addRecentDocument).toHaveBeenCalledWith(__filename);
      });
    }

    it("notifies ::onDidAddTextEditor observers", async () => {
      const absolutePath = require.resolve("./fixtures/dir/a");
      const newEditorHandler = jasmine.createSpy("newEditorHandler");
      workspace.onDidAddTextEditor(newEditorHandler);

      let editor = await workspace.open(absolutePath);

      expect(newEditorHandler.calls.argsFor(0)[0].textEditor).toBe(editor);
    });

    describe("when there is an error opening the file", () => {
      let notificationSpy = null;
      beforeEach(() =>
        lumine.notifications.onDidAddNotification((notificationSpy = jasmine.createSpy())),
      );

      describe("when a file does not exist", () => {
        it("creates an empty buffer for the specified path", async () => {
          await workspace.open("not-a-file.md");

          const editor = workspace.getActiveTextEditor();
          expect(notificationSpy).not.toHaveBeenCalled();
          expect(editor.getPath()).toContain("not-a-file.md");
        });
      });

      describe("when the user does not have access to the file", () => {
        beforeEach(() => {
          fsOpenSyncSpy.and.callFake((path) => {
            const error = new Error(`EACCES, permission denied '${path}'`);
            error.path = path;
            error.code = "EACCES";
            throw error;
          });
        });

        it("creates a notification", async () => {
          await workspace.open("file1");

          expect(notificationSpy).toHaveBeenCalled();
          const notification = notificationSpy.calls.mostRecent().args[0];
          expect(notification.getType()).toBe("warning");
          expect(notification.getMessage()).toBe("Unable to open file");
          expect(notification.getDetail()).toContain("file1");
        });
      });

      describe("when the the operation is not permitted", () => {
        beforeEach(() => {
          fsOpenSyncSpy.and.callFake((path) => {
            const error = new Error(`EPERM, operation not permitted '${path}'`);
            error.path = path;
            error.code = "EPERM";
            throw error;
          });
        });

        it("creates a notification", async () => {
          await workspace.open("file1");

          expect(notificationSpy).toHaveBeenCalled();
          const notification = notificationSpy.calls.mostRecent().args[0];
          expect(notification.getType()).toBe("warning");
          expect(notification.getMessage()).toContain("Unable to open");
          expect(notification.getDetail()).toContain("file1");
        });
      });

      describe("when the the file is already open in windows", () => {
        beforeEach(() => {
          fsOpenSyncSpy.and.callFake((path) => {
            const error = new Error(`EBUSY, resource busy or locked '${path}'`);
            error.path = path;
            error.code = "EBUSY";
            throw error;
          });
        });

        it("creates a notification", async () => {
          await workspace.open("file1");

          expect(notificationSpy).toHaveBeenCalled();
          const notification = notificationSpy.calls.mostRecent().args[0];
          expect(notification.getType()).toBe("warning");
          expect(notification.getMessage()).toContain("Unable to open");
          expect(notification.getDetail()).toContain("file1");
        });
      });

      describe("when there is an unhandled error", () => {
        beforeEach(() => {
          fsOpenSyncSpy.and.callFake((_path) => {
            throw new Error("I dont even know what is happening right now!!");
          });
        });

        it("rejects the promise", (done) => {
          workspace.open("file1").catch((error) => {
            expect(error.message).toBe("I dont even know what is happening right now!!");
            done();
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

        expect(pane.getPendingItem()).toEqual(editor);

        await lumine.workspace.open("sample.js");

        expect(pane.getPendingItem()).toBeNull();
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
        expect(pane.getItems().length).toBe(2);
        expect(pane.getItems()).toEqual([editor1, editor2]);
      });
    });

    describe("when replacing a pending item which is the last item in a second pane", () => {
      it("does not destroy the pane even if core.destroyEmptyPanes is on", async () => {
        lumine.config.set("core.destroyEmptyPanes", true);
        let editor1;
        let editor2;
        const leftPane = lumine.workspace.getActivePane();
        let rightPane;

        editor1 = await lumine.workspace.open("sample.js", { pending: true, split: "right" });
        rightPane = lumine.workspace.getActivePane();
        spyOn(rightPane, "destroy").and.callThrough();

        expect(leftPane).not.toBe(rightPane);
        expect(lumine.workspace.getActivePane()).toBe(rightPane);
        expect(lumine.workspace.getActivePane().getItems().length).toBe(1);
        expect(rightPane.getPendingItem()).toBe(editor1);

        editor2 = await lumine.workspace.open("sample.txt", { pending: true });

        expect(rightPane.getPendingItem()).toBe(editor2);
        expect(rightPane.destroy.calls.count()).toBe(0);
      });
    });

    describe("when opening an editor with a buffer that isn't part of the project", () => {
      it("adds the buffer to the project", async () => {
        const buffer = new TextBuffer();
        const editor = new TextEditor({ buffer });

        await lumine.workspace.open(editor);

        expect(lumine.project.getBuffers().map((buffer) => buffer.id)).toContain(buffer.id);
        expect(buffer.getLanguageMode().getLanguageId()).toBe("text.plain.null-grammar");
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
      expect(lumine.workspace.paneForItem(item)).toBe(lumine.workspace.getCenter().getActivePane());
      expect(lumine.workspace.paneContainerForItem(item)).toBe(lumine.workspace.getCenter());
      expect(lumine.workspace.paneForURI(uri)).toBe(lumine.workspace.getCenter().getActivePane());
      expect(lumine.workspace.paneContainerForURI(uri)).toBe(lumine.workspace.getCenter());

      lumine.workspace.getActivePane().destroyActiveItem();
      lumine.workspace.getLeftDock().getActivePane().activateItem(item);
      expect(lumine.workspace.paneForItem(item)).toBe(
        lumine.workspace.getLeftDock().getActivePane(),
      );
      expect(lumine.workspace.paneContainerForItem(item)).toBe(lumine.workspace.getLeftDock());
      expect(lumine.workspace.paneForURI(uri)).toBe(lumine.workspace.getLeftDock().getActivePane());
      expect(lumine.workspace.paneContainerForURI(uri)).toBe(lumine.workspace.getLeftDock());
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

    it("keeps its Boolean result and reports asynchronous close failures", async () => {
      workspace.getActivePane().addItem(item);
      const error = new Error("close hook failed");
      const addError = spyOn(lumine.notifications, "addError");
      const subscription = workspace.onWillDestroyPaneItem(() => Promise.reject(error));
      try {
        expect(workspace.hide(item)).toBe(true);
        await new Promise((resolve) => setImmediate(resolve));

        expect(workspace.paneForItem(item)).toBeDefined();
        expect(addError).toHaveBeenCalledOnceWith("Unable to close workspace item", {
          detail: error.message,
          stack: error.stack,
        });
      } finally {
        subscription.dispose();
      }
    });

    describe("when called with a URI", () => {
      it("if the item for the given URI is in the center, removes it", () => {
        const pane = lumine.workspace.getActivePane();
        pane.addItem(item);
        lumine.workspace.hide(URI);
        expect(pane.getItems().length).toBe(0);
      });

      it("if the item for the given URI is in a dock, hides the dock", () => {
        const dock = lumine.workspace.getLeftDock();
        const pane = dock.getActivePane();
        pane.addItem(item);
        dock.activate();
        expect(dock.isVisible()).toBe(true);
        const itemFound = lumine.workspace.hide(URI);
        expect(itemFound).toBe(true);
        expect(dock.isVisible()).toBe(false);
      });
    });

    describe("when called with an item", () => {
      it("if the item is in the center, removes it", () => {
        const pane = lumine.workspace.getActivePane();
        pane.addItem(item);
        lumine.workspace.hide(item);
        expect(pane.getItems().length).toBe(0);
      });

      it("if the item is in a dock, hides the dock", () => {
        const dock = lumine.workspace.getLeftDock();
        const pane = dock.getActivePane();
        pane.addItem(item);
        dock.activate();
        expect(dock.isVisible()).toBe(true);
        const itemFound = lumine.workspace.hide(item);
        expect(itemFound).toBe(true);
        expect(dock.isVisible()).toBe(false);
      });
    });
  });

  describe("persistent items during layout changes", () => {
    let environment, isolatedWorkspace;

    beforeEach(() => {
      environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
      isolatedWorkspace = environment.workspace;
    });

    afterEach(() => environment.destroy());

    const buildItem = (title, persistent = false) => {
      let destroyed = false;
      return {
        canCopy: () => false,
        element: document.createElement("div"),
        getTitle: () => title,
        isPersistentDockItem: () => persistent,
        isDestroyed: () => destroyed,
        destroy: jasmine.createSpy(`${title} destroy`).and.callFake(() => (destroyed = true)),
      };
    };

    const runLayoutChange = (operation) => {
      if (operation === "clear") return isolatedWorkspace.clear({ locations: ["center"] });
      const state = isolatedWorkspace.serialize();
      return Promise.resolve().then(() =>
        isolatedWorkspace.deserialize(state, environment.deserializers, { locations: ["center"] }),
      );
    };

    it("checks the transition guard before detaching or destroying any item", async () => {
      const pane = isolatedWorkspace.getCenter().getActivePane();
      const persistent = buildItem("Persistent item", true);
      pane.addItem(persistent);
      const destroyItem = spyOn(pane, "destroyItem").and.callThrough();
      const cancelled = Object.assign(new Error("Transition cancelled"), { code: "ABORT_ERR" });

      await expectAsync(
        isolatedWorkspace.clear({ locations: ["center"] }, () => {
          throw cancelled;
        }),
      ).toBeRejectedWith(cancelled);

      expect(pane.isDestroyed()).toBe(false);
      expect(pane.getItems()).toEqual([persistent]);
      expect(destroyItem).not.toHaveBeenCalled();
      expect(persistent.destroy).not.toHaveBeenCalled();
    });

    for (const adoptPersistentItem of [false, true]) {
      it(`preserves the replacement pane and ${adoptPersistentItem ? "its adopted persistent item" : "disposes detached old items"} after cancellation during clear`, async () => {
        const oldPane = isolatedWorkspace.getCenter().getActivePane();
        const persistent = buildItem("Persistent item", true);
        const outgoing = buildItem("Outgoing item");
        oldPane.addItem(persistent);
        oldPane.addItem(outgoing);
        let release;
        const destroying = new Promise((resolve) => (release = resolve));
        spyOn(oldPane, "destroyItem").and.returnValue(destroying);
        const cancelled = Object.assign(new Error("Transition cancelled"), { code: "ABORT_ERR" });
        let current = true;
        const assertCurrent = () => {
          if (!current) throw cancelled;
        };
        const clearing = isolatedWorkspace.clear({ locations: ["center"] }, assertCurrent);
        const rejected = expectAsync(clearing).toBeRejectedWith(cancelled);
        expect(oldPane.destroyItem).toHaveBeenCalledWith(outgoing, true);
        expect(isolatedWorkspace.paneForItem(persistent)).toBeUndefined();

        current = false;
        isolatedWorkspace.reset(environment.packages);
        const newPane = isolatedWorkspace.getCenter().getActivePane();
        const incoming = buildItem("New generation item");
        if (adoptPersistentItem) newPane.addItem(persistent);
        newPane.addItem(incoming);
        isolatedWorkspace.destroyedItemURIs = ["new-generation-history"];
        release(true);
        await rejected;

        expect(newPane).not.toBe(oldPane);
        expect(newPane.isDestroyed()).toBe(false);
        expect(newPane.getItems()).toContain(incoming);
        expect(incoming.destroy).not.toHaveBeenCalled();
        expect(isolatedWorkspace.destroyedItemURIs).toEqual(["new-generation-history"]);
        if (adoptPersistentItem) {
          expect(isolatedWorkspace.paneForItem(persistent)).toBe(newPane);
          expect(persistent.destroy).not.toHaveBeenCalled();
        } else {
          expect(isolatedWorkspace.paneForItem(persistent)).toBeUndefined();
          expect(persistent.destroy).toHaveBeenCalledTimes(1);
        }
      });
    }

    it("reattaches persistent items when destruction fails in the current generation", async () => {
      const pane = isolatedWorkspace.getCenter().getActivePane();
      const persistent = buildItem("Persistent item", true);
      const outgoing = buildItem("Outgoing item");
      pane.addItem(persistent);
      pane.addItem(outgoing);
      const error = new Error("Item destruction failed");
      spyOn(pane, "destroyItem").and.returnValue(Promise.reject(error));

      await expectAsync(isolatedWorkspace.clear({ locations: ["center"] })).toBeRejectedWith(error);

      expect(isolatedWorkspace.paneForItem(persistent)).toBe(pane);
      expect(persistent.destroy).not.toHaveBeenCalled();
      expect(pane.isDestroyed()).toBe(false);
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
          await expectAsync(runLayoutChange(operation)).toBeRejectedWith(failure);

          expect(isolatedWorkspace.getPaneItems()).toContain(first);
          expect(isolatedWorkspace.getPaneItems()).toContain(second);
          expect(first.destroy).not.toHaveBeenCalled();
          expect(second.destroy).not.toHaveBeenCalled();
          expect(pane.isDestroyed()).toBe(false);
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

            expect(failure.code).toBe("ABORT_ERR");
            expect(newPane.isDestroyed()).toBe(false);
            expect(newPane.getItems()).toContain(incoming);
            expect(incoming.destroy).not.toHaveBeenCalled();
            expect(isolatedWorkspace.destroyedItemURIs).toEqual(["new-generation-history"]);
            if (adoptFirst) {
              expect(isolatedWorkspace.paneForItem(first)).toBe(newPane);
              expect(first.destroy).not.toHaveBeenCalled();
            } else {
              expect(isolatedWorkspace.paneForItem(first)).toBeUndefined();
              expect(first.destroy).toHaveBeenCalledTimes(1);
            }
            expect(second.destroy).toHaveBeenCalledTimes(1);
          } finally {
            subscription.dispose();
          }
        });
      }

      it(`preserves ${operation} removal and orphan cleanup failures in order`, async () => {
        const oldPane = isolatedWorkspace.getCenter().getActivePane();
        const first = buildItem("First persistent item", true);
        const second = buildItem("Second persistent item", true);
        oldPane.addItem(first);
        oldPane.addItem(second);
        const primary = Object.freeze(new Error("Removal observer failed"));
        const cleanup = new Error("Orphan disposal failed");
        const destroyFirst = first.destroy;
        first.destroy = jasmine.createSpy("dispose orphan with a failure").and.callFake(() => {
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

          expect(failure instanceof AggregateError).toBe(true);
          expect(failure.errors).toEqual([primary, cleanup]);
          expect(failure.cause).toBe(primary);
          expect(first.destroy).toHaveBeenCalledTimes(1);
          expect(first.isDestroyed()).toBe(true);
          expect(second.destroy).toHaveBeenCalledTimes(1);
          expect(newPane.isDestroyed()).toBe(false);
          expect(newPane.getItems()).toEqual([incoming]);
          expect(incoming.destroy).not.toHaveBeenCalled();
        } finally {
          subscription.dispose();
        }
      });
    }

    for (const transition of ["reset", "destroy"]) {
      it(`does not build an editor from a shared buffer after workspace ${transition}`, async () => {
        const buffer = new TextBuffer({
          text: "Shared buffer",
          fileWatchClient: environment.fileWatchClient,
        });
        buffer.retain();
        environment.project.addBuffer(buffer);
        const destroy = spyOn(buffer, "destroy").and.callThrough();
        const build = spyOn(environment.textEditorFactory, "build").and.callThrough();
        let resolveBuffer, started;
        const entered = new Promise((resolve) => (started = resolve));
        const loading = new Promise((resolve) => (resolveBuffer = resolve));
        spyOn(environment.project, "bufferForPath").and.callFake(() => {
          started();
          return loading;
        });
        const opening = isolatedWorkspace.open(__filename);
        await entered;
        if (transition === "destroy") environment.destroy();
        else isolatedWorkspace.reset(environment.packages);
        const destructionCount = destroy.calls.count();
        resolveBuffer(buffer);
        try {
          expect(await opening).toBeUndefined();
          expect(build).not.toHaveBeenCalled();
          expect(destroy.calls.count()).toBe(destructionCount);
          if (transition === "reset") {
            expect(buffer.isDestroyed()).toBe(false);
            expect(environment.project.getBuffers()).toContain(buffer);
            expect(isolatedWorkspace.getPaneItems()).toEqual([]);
          }
        } finally {
          buffer.release();
        }
      });
    }

    it("preserves an editor factory failure for a live open without destroying its shared buffer", async () => {
      const buffer = new TextBuffer({
        text: "Shared buffer",
        fileWatchClient: environment.fileWatchClient,
      });
      buffer.retain();
      environment.project.addBuffer(buffer);
      const failure = Object.freeze(new Error("Editor construction failed"));
      const build = spyOn(environment.textEditorFactory, "build").and.throwError(failure);
      const destroy = spyOn(buffer, "destroy").and.callThrough();
      spyOn(environment.project, "bufferForPath").and.returnValue(Promise.resolve(buffer));
      try {
        await expectAsync(isolatedWorkspace.open(__filename)).toBeRejectedWith(failure);

        expect(build).toHaveBeenCalledTimes(1);
        expect(buffer.isDestroyed()).toBe(false);
        expect(destroy).not.toHaveBeenCalled();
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

        expect(settled).toBe(false);
        expect(workspace.paneForItem(editor)).toBeDefined();
        release();
        await closing;
        expect(editor.isDestroyed()).toBe(true);
      } finally {
        release();
        subscription.dispose();
      }
    });

    it("resolves to false when a center-item close is prevented", async () => {
      const editor = await workspace.open();
      const subscription = workspace.onWillDestroyPaneItem((event) => event.prevent());
      try {
        expect(await workspace.toggle(editor)).toBe(false);
        expect(workspace.paneForItem(editor)).toBeDefined();
        expect(editor.isDestroyed()).toBe(false);
      } finally {
        subscription.dispose();
      }
    });

    it("resolves to false when saving is cancelled", async () => {
      const editor = await workspace.open(temp.openSync().path);
      jasmine.unspy(editor, "shouldPromptToSave");
      lumine.config.set("core.promptOnCloseDirtyBuffer", true);
      editor.setText("Unsaved changes");
      lumine.applicationDelegate.confirm.and.returnValue(Promise.resolve(1));

      expect(editor.shouldPromptToSave()).toBe(true);
      expect(await workspace.toggle(editor)).toBe(false);
      expect(lumine.applicationDelegate.confirm).toHaveBeenCalled();
      expect(workspace.paneForItem(editor)).toBeDefined();
      expect(editor.isDestroyed()).toBe(false);
    });

    it("rejects when a center-item close hook fails", async () => {
      const editor = await workspace.open();
      const error = new Error("close hook failed");
      const subscription = workspace.onWillDestroyPaneItem(() => Promise.reject(error));
      try {
        await expectAsync(workspace.toggle(editor)).toBeRejectedWith(error);
        expect(workspace.paneForItem(editor)).toBeDefined();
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
        expect(dock.isVisible()).toBe(false);

        await workspace.toggle(item1);
        expect(dock.isVisible()).toBe(true);
        expect(dock.getActivePaneItem()).toBe(item1);

        await workspace.toggle(item2);
        expect(dock.isVisible()).toBe(true);
        expect(dock.getActivePaneItem()).toBe(item2);

        await workspace.toggle(item1);
        expect(dock.isVisible()).toBe(true);
        expect(dock.getActivePaneItem()).toBe(item1);

        await workspace.toggle(item1);
        expect(dock.isVisible()).toBe(false);
        expect(dock.getActivePaneItem()).toBe(item1);

        await workspace.toggle(item2);
        expect(dock.isVisible()).toBe(true);
        expect(dock.getActivePaneItem()).toBe(item2);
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

        expect(workspace.getActivePaneItem()).toBeUndefined();
        await workspace.toggle(item1);
        expect(workspace.getActivePaneItem()).toBe(item1);
        await workspace.toggle(item2);
        expect(workspace.getActivePaneItem()).toBe(item2);
        await workspace.toggle(item1);
        expect(workspace.getActivePaneItem()).toBe(item1);
        await workspace.toggle(item1);
        expect(workspace.paneForItem(item1)).toBeUndefined();
        expect(workspace.getActivePaneItem()).toBe(item2);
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

      expect(workspace.getActivePaneContainer()).toBe(center);
      expect(workspace.getActivePane()).toBe(centerPane2);
      expect(workspace.getActivePaneItem()).toBe(centerItem3);

      leftDock.activate();
      expect(workspace.getActivePaneContainer()).toBe(leftDock);
      expect(workspace.getActivePane()).toBe(leftPane2);
      expect(workspace.getActivePaneItem()).toBe(leftItem3);
      expect(activePaneContainers).toEqual([leftDock]);
      expect(activePanes).toEqual([leftPane2]);
      expect(activeItems).toEqual([leftItem3]);

      clearEvents();
      leftPane1.activate();
      leftPane1.activate();
      expect(workspace.getActivePaneContainer()).toBe(leftDock);
      expect(workspace.getActivePane()).toBe(leftPane1);
      expect(workspace.getActivePaneItem()).toBe(leftItem1);
      expect(activePaneContainers).toEqual([]);
      expect(activePanes).toEqual([leftPane1]);
      expect(activeItems).toEqual([leftItem1]);

      clearEvents();
      leftPane1.activateItem(leftItem2);
      leftPane1.activateItem(leftItem2);
      expect(workspace.getActivePaneContainer()).toBe(leftDock);
      expect(workspace.getActivePane()).toBe(leftPane1);
      expect(workspace.getActivePaneItem()).toBe(leftItem2);
      expect(activePaneContainers).toEqual([]);
      expect(activePanes).toEqual([]);
      expect(activeItems).toEqual([leftItem2]);

      clearEvents();
      expect(rightDock.getActivePane()).toBe(rightPane2);
      rightPane1.activate();
      rightPane1.activate();
      expect(workspace.getActivePaneContainer()).toBe(rightDock);
      expect(workspace.getActivePane()).toBe(rightPane1);
      expect(workspace.getActivePaneItem()).toBe(rightItem1);
      expect(activePaneContainers).toEqual([rightDock]);
      expect(activePanes).toEqual([rightPane1]);
      expect(activeItems).toEqual([rightItem1]);

      clearEvents();
      rightPane1.activateItem(rightItem2);
      expect(workspace.getActivePaneContainer()).toBe(rightDock);
      expect(workspace.getActivePane()).toBe(rightPane1);
      expect(workspace.getActivePaneItem()).toBe(rightItem2);
      expect(activePaneContainers).toEqual([]);
      expect(activePanes).toEqual([]);
      expect(activeItems).toEqual([rightItem2]);

      clearEvents();
      expect(bottomDock.getActivePane()).toBe(bottomPane2);
      bottomPane2.activate();
      bottomPane2.activate();
      expect(workspace.getActivePaneContainer()).toBe(bottomDock);
      expect(workspace.getActivePane()).toBe(bottomPane2);
      expect(workspace.getActivePaneItem()).toBe(bottomItem3);
      expect(activePaneContainers).toEqual([bottomDock]);
      expect(activePanes).toEqual([bottomPane2]);
      expect(activeItems).toEqual([bottomItem3]);

      clearEvents();
      center.activate();
      center.activate();
      expect(workspace.getActivePaneContainer()).toBe(center);
      expect(workspace.getActivePane()).toBe(centerPane2);
      expect(workspace.getActivePaneItem()).toBe(centerItem3);
      expect(activePaneContainers).toEqual([center]);
      expect(activePanes).toEqual([centerPane2]);
      expect(activeItems).toEqual([centerItem3]);

      clearEvents();
      centerPane1.activate();
      centerPane1.activate();
      expect(workspace.getActivePaneContainer()).toBe(center);
      expect(workspace.getActivePane()).toBe(centerPane1);
      expect(workspace.getActivePaneItem()).toBe(centerItem1);
      expect(activePaneContainers).toEqual([]);
      expect(activePanes).toEqual([centerPane1]);
      expect(activeItems).toEqual([centerItem1]);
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
      expect(emittedItems).toEqual([lumine.workspace.getLeftDock().getActivePaneItem()]);
    });
  });

  describe("the pane-item-used and text-editor-used hooks", () => {
    it("emits the pane-item hook for a non-text pane item", () => {
      Promise.resolve();
      const paneItemUsed = jasmine.createSpy("pane item used");
      const textEditorUsed = jasmine.createSpy("text editor used");
      lumine.hooks.on("core:pane-item-used", paneItemUsed);
      lumine.hooks.on("core:text-editor-used", textEditorUsed);

      lumine.workspace.getActivePane().addItem(copyableElement("div"));

      expect(paneItemUsed.calls.count()).toBe(1);
      expect(textEditorUsed).not.toHaveBeenCalled();
    });

    it("emits both hooks for NullGrammar without calling it a real grammar", async () => {
      Promise.resolve();
      const paneItemUsed = jasmine.createSpy("pane item used");
      const textEditorUsed = jasmine.createSpy("text editor used");
      const grammarUsed = jasmine.createSpy("grammar used");
      lumine.hooks.on("core:pane-item-used", paneItemUsed);
      lumine.hooks.on("core:text-editor-used", textEditorUsed);
      lumine.hooks.on("core:grammar-used", grammarUsed);

      await lumine.workspace.open(null, { autoIndent: false });

      expect(paneItemUsed.calls.count()).toBe(1);
      expect(textEditorUsed.calls.count()).toBe(1);
      expect(grammarUsed).not.toHaveBeenCalled();
    });

    it("does not treat a mini editor registered with a document role as a text surface", () => {
      Promise.resolve();
      const textEditorUsed = jasmine.createSpy("text editor used");
      lumine.hooks.on("core:text-editor-used", textEditorUsed);
      const mini = lumine.workspace.buildTextEditor({ mini: true });

      const registration = lumine.textEditors.add(mini, { role: "viewer" });

      expect(textEditorUsed).not.toHaveBeenCalled();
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
      expect(hooks).toEqual(["core", "root", "package"]);

      lumine.grammars.assignLanguageMode(editor, "source.js");
      expect(hooks).toEqual(["core", "root", "package"]);
    });

    it("does not emit grammar hooks for NullGrammar", async () => {
      Promise.resolve();
      const coreGrammarUsed = jasmine.createSpy("core grammar used");
      const nullRootScopeUsed = jasmine.createSpy("null root scope used");
      const missingPackageUsed = jasmine.createSpy("missing package used");
      lumine.hooks.on("core:grammar-used", coreGrammarUsed);
      lumine.hooks.on("text.plain.null-grammar:root-scope-used", nullRootScopeUsed);
      lumine.hooks.on("undefined:grammar-used", missingPackageUsed);

      await lumine.workspace.open(null, { autoIndent: false });

      expect(coreGrammarUsed).not.toHaveBeenCalled();
      expect(nullRootScopeUsed).not.toHaveBeenCalled();
      expect(missingPackageUsed).not.toHaveBeenCalled();
    });

    it("fires when opening a file or changing the grammar of an open file", async () => {
      await lumine.packages.activatePackage("language-javascript");
      await lumine.packages.activatePackage("language-python");

      const observeTextEditorsSpy = jasmine.createSpy("observeTextEditors");
      const javascriptGrammarUsed = jasmine.createSpy("javascript");
      const pythonGrammarUsed = jasmine.createSpy("python");

      Promise.resolve();
      lumine.hooks.on("language-javascript:grammar-used", () => {
        lumine.workspace.observeTextEditors(observeTextEditorsSpy);
        javascriptGrammarUsed();
      });
      lumine.hooks.on("language-python:grammar-used", pythonGrammarUsed);

      expect(javascriptGrammarUsed).not.toHaveBeenCalled();
      expect(observeTextEditorsSpy).not.toHaveBeenCalled();
      const editor = await lumine.workspace.open("sample.js", {
        autoIndent: false,
      });
      expect(javascriptGrammarUsed).toHaveBeenCalled();
      expect(observeTextEditorsSpy.calls.count()).toBe(1);

      expect(pythonGrammarUsed).not.toHaveBeenCalled();
      lumine.grammars.assignLanguageMode(editor, "source.python");
      expect(pythonGrammarUsed).toHaveBeenCalled();
    });

    it("observes document, fragment, and viewer editors but not input editors", async () => {
      await Promise.all([
        lumine.packages.activatePackage("language-javascript"),
        lumine.packages.activatePackage("language-python"),
        lumine.packages.activatePackage("language-c"),
        lumine.packages.activatePackage("language-css"),
      ]);

      Promise.resolve();
      const documentGrammarUsed = jasmine.createSpy("document grammar used");
      const fragmentGrammarUsed = jasmine.createSpy("fragment grammar used");
      const viewerGrammarUsed = jasmine.createSpy("viewer grammar used");
      const inputGrammarUsed = jasmine.createSpy("input grammar used");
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

      expect(documentGrammarUsed.calls.count()).toBe(1);
      expect(fragmentGrammarUsed.calls.count()).toBe(1);
      expect(viewerGrammarUsed.calls.count()).toBe(1);
      expect(inputGrammarUsed).not.toHaveBeenCalled();

      documentRegistration.dispose();
      fragmentRegistration.dispose();
      viewerRegistration.dispose();
      inputRegistration.dispose();
      documentEditor.destroy();
      fragment.destroy();
      viewer.destroy();
      input.destroy();
    });

    it("emits package hooks for real injection layers without root-scope hooks", async () => {
      await Promise.all([
        lumine.packages.activatePackage("language-html"),
        lumine.packages.activatePackage("language-javascript"),
      ]);

      Promise.resolve();
      const javascriptGrammarUsed = jasmine.createSpy("javascript injection");
      const javascriptRootScopeUsed = jasmine.createSpy("javascript root scope");
      let editor;
      const usedGrammars = () => {
        const mode = editor.getBuffer().getLanguageMode();
        return mode.getUsedGrammars
          ? mode.getUsedGrammars()
          : mode.getAllInjectionLayers().map((layer) => layer.grammar);
      };
      lumine.hooks.on("language-javascript:grammar-used", () => {
        javascriptGrammarUsed();
        expect(
          usedGrammars().some((grammar) => grammar.packageName === "language-javascript"),
        ).toBe(false);
      });
      lumine.hooks.on("source.js:root-scope-used", javascriptRootScopeUsed);

      editor = await lumine.workspace.open(null, { autoIndent: false });
      editor.setText("<script>const answer = 42;</script>");
      lumine.grammars.assignLanguageMode(editor, "text.html.basic");
      await editor.getBuffer().getLanguageMode().ready;

      expect(javascriptGrammarUsed.calls.count()).toBe(1);
      expect(javascriptRootScopeUsed).not.toHaveBeenCalled();
      expect(usedGrammars().some((grammar) => grammar.packageName === "language-javascript")).toBe(
        true,
      );
    });
  });

  describe("the root-scope-used hook", () => {
    it("fires when opening a file or changing the grammar of an open file", async () => {
      await lumine.packages.activatePackage("language-javascript");
      await lumine.packages.activatePackage("language-python");

      const observeTextEditorsSpy = jasmine.createSpy("observeTextEditors");
      const javascriptGrammarUsed = jasmine.createSpy("javascript");
      const pythonGrammarUsed = jasmine.createSpy("python");

      Promise.resolve();
      lumine.hooks.on("source.js:root-scope-used", () => {
        lumine.workspace.observeTextEditors(observeTextEditorsSpy);
        javascriptGrammarUsed();
      });
      lumine.hooks.on("source.python:root-scope-used", pythonGrammarUsed);

      expect(javascriptGrammarUsed).not.toHaveBeenCalled();
      expect(observeTextEditorsSpy).not.toHaveBeenCalled();
      const editor = await lumine.workspace.open("sample.js", {
        autoIndent: false,
      });
      expect(javascriptGrammarUsed).toHaveBeenCalled();
      expect(observeTextEditorsSpy.calls.count()).toBe(1);

      expect(pythonGrammarUsed).not.toHaveBeenCalled();
      lumine.grammars.assignLanguageMode(editor, "source.python");
      expect(pythonGrammarUsed).toHaveBeenCalled();
    });
  });

  describe("the file opened hook", () => {
    it("fires when opening a file", async () => {
      const packageUsed = jasmine.createSpy("my-fake-package");

      Promise.resolve();
      lumine.hooks.on("sample.js:file-name-opened", packageUsed);

      expect(packageUsed).not.toHaveBeenCalled();
      await lumine.workspace.open("sample.js", {
        autoIndent: false,
      });
      expect(packageUsed).toHaveBeenCalled();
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
      expect(workspace.getActivePaneItem().getURI()).toBeUndefined();
      pane.destroyActiveItem();

      await workspace.reopenItem();

      const firstDirectory = lumine.project.getDirectories()[0];
      expect(firstDirectory).toBeDefined();

      expect(workspace.getActivePaneItem().getURI()).not.toBeUndefined();

      // destroy all items
      expect(workspace.getActivePaneItem().getURI()).toBe(firstDirectory.resolve("file1"));
      pane.destroyActiveItem();
      expect(workspace.getActivePaneItem().getURI()).toBe(firstDirectory.resolve("b"));
      pane.destroyActiveItem();
      expect(workspace.getActivePaneItem().getURI()).toBe(firstDirectory.resolve("a"));
      pane.destroyActiveItem();

      // reopens items with uris
      expect(workspace.getActivePaneItem()).toBeUndefined();

      await workspace.reopenItem();

      expect(workspace.getActivePaneItem().getURI()).toBe(firstDirectory.resolve("a"));

      // does not reopen items that are already open
      await workspace.open("b");

      expect(workspace.getActivePaneItem().getURI()).toBe(firstDirectory.resolve("b"));

      await workspace.reopenItem();

      expect(workspace.getActivePaneItem().getURI()).toBe(firstDirectory.resolve("file1"));
    });
  });

  describe("::openLicense()", () => {
    it("opens the license as plain-text in a buffer", async () => {
      await workspace.openLicense();
      expect(workspace.getActivePaneItem().getText()).toMatch(/Copyright/);
    });
  });

  describe("::openThirdPartyNotices()", () => {
    it("opens inherited terms separately from the editor's own license", async () => {
      const license = await workspace.openLicense();
      expect(license.getText()).not.toMatch(/BEGIN THIRD-PARTY LICENSE/);
      const notices = await workspace.openThirdPartyNotices();
      expect(notices.getText()).toMatch(/BEGIN THIRD-PARTY LICENSE/);
      expect(notices.getPath()).not.toBe(license.getPath());
    });
  });

  describe("::isTextEditor(obj)", () => {
    it("returns true when the passed object is an instance of `TextEditor`", () => {
      expect(workspace.isTextEditor(new TextEditor())).toBe(true);
      expect(workspace.isTextEditor({ getText: () => null })).toBe(false);
      expect(workspace.isTextEditor(null)).toBe(false);
      expect(workspace.isTextEditor(undefined)).toBe(false);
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
        expect(editor.getGrammar().scopeName).toBe("text.plain");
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
      expect(buffer.isDestroyed()).toBe(false);
      expect(lumine.grammars.grammarScoresByBuffer.has(buffer)).toBe(true);

      second.destroy();
      expect(buffer.isDestroyed()).toBe(false);
      expect(lumine.grammars.grammarScoresByBuffer.has(buffer)).toBe(false);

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

          expect(workspace.getActiveTextEditor()).toBe(editor);
        });
      });

      describe("when a dock has focus", () => {
        it("returns the text editor", () => {
          const workspaceCenter = workspace.getCenter();
          const editor = new TextEditor();
          workspaceCenter.getActivePane().activateItem(editor);
          workspace.getLeftDock().activate();

          expect(workspace.getActiveTextEditor()).toBe(editor);
        });
      });
    });

    describe("when the workspace center's active pane item is not a text editor", () => {
      it("returns undefined", () => {
        const workspaceCenter = workspace.getCenter();
        const nonEditorItem = copyableElement("div");
        workspaceCenter.getActivePane().activateItem(nonEditorItem);

        expect(workspace.getActiveTextEditor()).toBeUndefined();
      });
    });
  });

  describe("::getTextEditorForElement()", () => {
    it("resolves an unregistered editor structurally from a descendant", () => {
      const editor = workspace.buildTextEditor();
      const descendant = document.createElement("span");
      editor.getElement().appendChild(descendant);

      expect(workspace.getTextEditorForElement(descendant)).toBe(editor);
      expect(workspace.getTextEditorForElement(document)).toBeNull();
      expect(workspace.getTextEditorForElement(null)).toBeNull();
      editor.destroy();
    });

    it("can exclude mini editors", () => {
      const mini = workspace.buildTextEditor({ mini: true });
      expect(workspace.getTextEditorForElement(mini.getElement())).toBe(mini);
      expect(
        workspace.getTextEditorForElement(mini.getElement(), { includeMini: false }),
      ).toBeNull();
      mini.destroy();
    });

    it("returns the innermost qualifying editor", () => {
      const outer = workspace.buildTextEditor();
      const inner = workspace.buildTextEditor();
      const target = document.createElement("span");
      inner.getElement().appendChild(target);
      outer.getElement().appendChild(inner.getElement());

      expect(workspace.getTextEditorForElement(target)).toBe(inner);
      inner.destroy();
      outer.destroy();
    });
  });

  describe("::getPaneItemForTarget()", () => {
    it("resolves a registered control without changing the active command context", async () => {
      jasmine.attachToDOM(workspace.getElement());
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
        expect(workspace.getPaneItemForTarget(descendant)).toBe(representedItem);
        const context = workspace.resolveCommandContext(descendant);
        expect(context.pane).toBe(pane);
        expect(context.item).toBe(activeItem);
        expect(context.documentItem).toBe(activeItem);
        expect(context.fileEditor).toBe(activeItem);

        const frameTarget = frame.contentDocument.body;
        expect(workspace.getPaneItemForTarget(frameTarget)).toBeUndefined();
        const frameContext = workspace.resolveCommandContext(frameTarget);
        expect(frameContext.window).toBe(context.window);
        expect(frameContext.pane).toBe(pane);
        expect(frameContext.documentItem).toBe(activeItem);

        registration.dispose();
        expect(workspace.getPaneItemForTarget(descendant)).toBeUndefined();
        expect(workspace.paneForItem(representedItem)).toBe(pane);
      } finally {
        registration.dispose();
        control.remove();
      }
    });
  });

  describe("::resolveCommandContext()", () => {
    it("captures a directly targeted file editor and the backing editor of an embedded cell", async () => {
      jasmine.attachToDOM(workspace.getElement());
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
      expect(directContext.documentItem).toBe(notebook);
      expect(directContext.fileEditor).toBe(direct);
      const embeddedContext = workspace.resolveCommandContext(cell.getElement());
      expect(embeddedContext.documentItem).toBe(notebook);
      expect(embeddedContext.embeddedEditor).toBe(cell);
      expect(embeddedContext.fileEditor).toBe(backing);
    });

    it("checks pane ownership without enumerating the workspace layout", () => {
      const active = workspace.getCenter().getActivePane();
      const split = active.splitRight({ activate: false });
      const splitElement = split.getElement();
      const parent = split.getParent();
      const unregisteredCenter = workspace.createCenter();
      const unregistered = unregisteredCenter.getActivePane().getElement();
      const enumerate = spyOn(workspace, "getPanes").and.callThrough();

      try {
        expect(workspace.resolveCommandContext(splitElement).pane).toBe(split);
        expect(workspace.resolveCommandContext(unregistered).pane).toBe(active);
        expect(enumerate).not.toHaveBeenCalled();

        split.destroy();
        expect(split.getParent()).toBe(parent);
        enumerate.calls.reset();
        expect(workspace.resolveCommandContext(splitElement).pane).toBe(active);
        expect(enumerate).not.toHaveBeenCalled();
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
      jasmine.attachToDOM(focused.getElement());
      focused.getElement().focus();

      expect(workspace.getFocusedTextEditor()).toBe(focused);
      expect(workspace.getFocusedTextEditor({ includeMini: false })).toBeNull();
      expect(unrelated.component).toBeUndefined();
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

      expect(observed).toEqual(workspace.getTextEditors());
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
        expect(observed).toEqual([first, second, added]);

        pane.removeItem(added, false);
        pane.addItem(added);
        expect(observed).toEqual([first, second, added, added]);

        await workspace.movePaneItem(added, { sourcePane: pane, splitDirection: "right" });
        expect(observed).toEqual([first, second, added, added]);
      } finally {
        subscription.dispose();
      }
    });

    it("unsubscribes if an initial callback throws", () => {
      const pane = workspace.getCenter().getActivePane();
      const first = workspace.buildTextEditor();
      pane.addItem(first);
      const failure = new Error("Editor observation failed");
      const observe = jasmine.createSpy("observe").and.throwError(failure);

      expect(() => workspace.observeTextEditors(observe)).toThrow(failure);
      pane.addItem(workspace.buildTextEditor());

      expect(observe.calls.allArgs()).toEqual([[first]]);
    });

    it("ignores a live notification copied before the observer is disposed", () => {
      const pane = workspace.getCenter().getActivePane();
      const observe = jasmine.createSpy("observe");
      let observation;
      const stopBeforeDelivery = workspace.onDidAddTextEditor(() => observation.dispose());
      try {
        observation = workspace.observeTextEditors(observe);
        pane.addItem(workspace.buildTextEditor());
        expect(observe).not.toHaveBeenCalled();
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

      expect(observed).toEqual([
        activeEditorBeforeRegisteringObserver,
        editorAddedAfterRegisteringObserver,
      ]);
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
      jasmine.attachToDOM(workspace.getElement());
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
      expect(moveAndActivate()).toBe(movedItem);

      expect(sourceDock.isVisible()).toBe(false);
      expect(destinationDock.isVisible()).toBe(true);
      expect(workspace.getActivePaneContainer()).toBe(destinationDock);
      expect(workspace.getActivePaneItem()).toBe(movedItem);
      expect(containers).toEqual([destinationDock]);
      expect(observed).toEqual([movedItem]);
    });

    it("does not replay the source sibling's earlier activation after the destination", () => {
      const siblingItem = focusableItem();
      const sibling = sourcePane.splitRight({ items: [siblingItem], activate: false });
      const sourceActivations = [];
      sourcePane.getContainer().onDidActivatePane((pane) => sourceActivations.push(pane));

      moveAndActivate();

      expect(sourcePane.isDestroyed()).toBe(true);
      expect(sourceDock.getActivePane()).toBe(sibling);
      expect(sourceDock.getActivePaneItem()).toBe(siblingItem);
      expect(workspace.getActivePaneContainer()).toBe(destinationDock);
      expect(workspace.getActivePaneItem()).toBe(movedItem);
      expect(containers).toEqual([destinationDock]);
      expect(observed).toEqual([movedItem]);
      expect(sourceActivations).toEqual([]);
    });

    it("avoids a center fallback while atomically moving the focused dock item", () => {
      const centerPane = workspace.getCenter().getActivePane();
      centerPane.addItem(new TextEditor());
      movedItem.element.focus();
      expect(sourceDock.getElement().contains(document.activeElement)).toBe(true);
      const centerActivation = spyOn(centerPane, "activate").and.callThrough();

      moveAndActivate();

      expect(centerActivation).not.toHaveBeenCalled();
      expect(workspace.getActivePaneContainer()).toBe(destinationDock);
      expect(workspace.getActivePaneItem()).toBe(movedItem);
      expect(containers).toEqual([destinationDock]);
      expect(observed).toEqual([movedItem]);
      expect(destinationPane.getElement().hasFocus()).toBe(true);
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

      expect(focusedWhileSelecting).toBe(true);
      expect(destinationPane.getElement().hasFocus()).toBe(true);
      expect(workspace.getActivePaneContainer()).toBe(destinationDock);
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
      expect(lumine.workspace.getActivePaneContainer()).toBe(dock);

      const editor = new TextEditor();
      center.getActivePane().activateItem(editor);
      expect(lumine.workspace.getActivePaneContainer()).toBe(dock);

      expect(observed).toEqual([editor]);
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

      expect(workspace.getActiveTextEditor()).toBe(selectedRightEditor);
      expect(observed).toEqual([selectedRightEditor]);
      expect(activeItems).toEqual([selectedRightEditor]);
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

      expect(workspace.getActivePane()).toBe(split);
      expect(pane.getActiveItem()).toBe(fallbackEditor);
      expect(observed).toEqual([editor]);
      expect(activeItems).toEqual([editor]);
    });

    it("does not expose an empty editor context when closing the last item of an active pane", () => {
      lumine.config.set("core.destroyEmptyPanes", true);
      const editor = new TextEditor();
      const survivorEditor = new TextEditor();
      pane.activateItem(editor);
      const survivor = pane.splitRight({ items: [survivorEditor], activate: false });
      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));

      pane.destroyItem(editor);

      expect(workspace.getActivePane()).toBe(survivor);
      expect(observed).toEqual([survivorEditor]);
    });

    it("invokes the observer when the last text editor is closed", () => {
      const editor = new TextEditor();
      pane.activateItem(editor);

      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));
      pane.destroyItem(editor);
      expect(observed).toEqual([undefined]);
    });

    it("invokes the observer when the workspace center's active pane item changes from an editor item to a non-editor item", () => {
      const editor = new TextEditor();
      const nonEditorItem = copyableElement("div");
      pane.activateItem(editor);

      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));
      pane.activateItem(nonEditorItem);
      expect(observed).toEqual([undefined]);
    });

    it("does not invoke the observer when the workspace center's active pane item changes from a non-editor item to another non-editor item", () => {
      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));

      const nonEditorItem1 = copyableElement("div");
      const nonEditorItem2 = copyableElement("div");
      pane.activateItem(nonEditorItem1);
      pane.activateItem(nonEditorItem2);

      expect(observed).toEqual([]);
    });

    it("invokes the observer when closing the one and only text editor after deserialization", async () => {
      pane.activateItem(new TextEditor());

      await simulateReload();

      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));
      workspace.closeActivePaneItemOrEmptyPaneOrWindow();
      expect(observed).toEqual([undefined]);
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

      expect(workspace.getActiveTextEditor()).toBeUndefined();
      expect(workspace.getActiveFileTextEditor()).toBe(fileEditor);
      expect(workspace.getActiveEmbeddedTextEditor()).toBe(cellEditorA);
      expect(files).toEqual([fileEditor]);
      expect(embedded).toEqual([cellEditorA]);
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
      expect(files).toEqual([]);
      expect(embedded).toEqual([cellEditorB]);

      changeCallbacks.forEach((callback) => callback());
      expect(embedded).toEqual([cellEditorB]);
    });

    it("reports both a notebook's source grammar and its active cell grammar", async () => {
      await Promise.all([
        lumine.packages.activatePackage("language-json"),
        lumine.packages.activatePackage("language-python"),
      ]);
      lumine.grammars.assignLanguageMode(fileEditor, "source.json");
      lumine.grammars.assignLanguageMode(cellEditorA, "source.python");

      Promise.resolve();
      const sourceGrammarUsed = jasmine.createSpy("notebook source grammar");
      const cellGrammarUsed = jasmine.createSpy("notebook cell grammar");
      lumine.hooks.on("language-json:grammar-used", sourceGrammarUsed);
      lumine.hooks.on("language-python:grammar-used", cellGrammarUsed);

      pane.activateItem(item);

      expect(sourceGrammarUsed.calls.count()).toBe(1);
      expect(cellGrammarUsed.calls.count()).toBe(1);
    });

    it("resolves a plain text editor to itself on both axes", () => {
      const editor = new TextEditor();
      const files = [];
      const embedded = [];
      workspace.onDidChangeActiveFileTextEditor((e) => files.push(e));
      workspace.onDidChangeActiveEmbeddedTextEditor((e) => embedded.push(e));

      pane.activateItem(editor);

      expect(workspace.getActiveFileTextEditor()).toBe(editor);
      expect(workspace.getActiveEmbeddedTextEditor()).toBe(editor);
      expect(files).toEqual([editor]);
      expect(embedded).toEqual([editor]);

      editor.destroy();
    });

    it("resolves to undefined for an item without the protocol and unsubscribes the previous item", () => {
      pane.activateItem(item);
      // Workspace and command-state observers may each resolve this protocol.
      // Every listener must still be released when the item stops being active.
      expect(changeCallbacks.length).toBeGreaterThan(0);

      const files = [];
      const embedded = [];
      workspace.onDidChangeActiveFileTextEditor((e) => files.push(e));
      workspace.onDidChangeActiveEmbeddedTextEditor((e) => embedded.push(e));

      pane.activateItem(copyableElement("div"));

      expect(workspace.getActiveFileTextEditor()).toBeUndefined();
      expect(workspace.getActiveEmbeddedTextEditor()).toBeUndefined();
      expect(files).toEqual([undefined]);
      expect(embedded).toEqual([undefined]);
      // The old item's signal is let go when it stops being active.
      expect(changeCallbacks.length).toBe(0);
    });
  });

  describe("when an editor is destroyed", () => {
    it("removes the editor", async () => {
      const editor = await workspace.open("a");
      expect(workspace.getTextEditors()).toHaveLength(1);
      editor.destroy();
      expect(workspace.getTextEditors()).toHaveLength(0);
    });
  });

  describe("when an editor is copied because its pane is split", () => {
    it("sets up the new editor to be configured by the text editor factory", async () => {
      await lumine.packages.activatePackage("language-javascript");

      const editor = await workspace.open("a");

      lumine.grammars.assignLanguageMode(editor, "source.js");
      expect(editor.getGrammar().name).toBe("JavaScript");

      await workspace.copyPaneItem(workspace.getActivePaneItem(), { splitDirection: "right" });
      const newEditor = workspace.getActiveTextEditor();
      expect(newEditor).not.toBe(editor);
      expect(newEditor.getGrammar().name).toBe("JavaScript");
    });
  });

  it("stores the active grammars used by all the open editors", async () => {
    const workspaceTodo = path.resolve(__dirname, "..", "..", "language-todo");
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
    expect(grammarScopes).toEqual(["source.python", "text.todo"]);

    lumine2.destroy();
  });

  describe("document.title", () => {
    it("is not changed by workspace activity", async () => {
      document.title = "Lumine";

      await lumine.workspace.open("b");
      lumine.project.setPaths([]);
      lumine.workspace.getActiveTextEditor().buffer.setPath(path.join(temp.dir, "renamed"));

      expect(document.title).toBe("Lumine");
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
      expect(lumine.workspace.getActivePaneItem()).toBe(item2);
      item1.insertText("a");
      expect(item1.getFileState()).toBe("modified");
      lumine.workspace.getActivePane().activateNextItem();

      expect(setDocumentEdited).toHaveBeenCalledWith(true);
    });

    it("calls lumine.setDocumentEdited when the active item's modified status changes", async () => {
      expect(lumine.workspace.getActivePaneItem()).toBe(item2);
      item2.insertText("a");
      await timeoutPromise(item2.getBuffer().getStoppedChangingDelay());

      expect(item2.getFileState()).toBe("modified");
      expect(setDocumentEdited).toHaveBeenCalledWith(true);

      item2.undo();
      await timeoutPromise(item2.getBuffer().getStoppedChangingDelay());

      expect(item2.getFileState()).toBe("unmodified");
      expect(setDocumentEdited).toHaveBeenCalledWith(false);
    });

    it("does not mark a read-only removed item as document-edited", () => {
      const item = {
        getFileState: () => "removed",
        canCopy: () => false,
        onDidChangeFileState: () => ({ dispose() {} }),
      };
      lumine.workspace.getActivePane().addItem(item);
      lumine.workspace.getActivePane().activateItem(item);

      expect(setDocumentEdited).toHaveBeenCalledWith(false);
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

      expect(lumine.workspace.paneForItem(item)).toBeUndefined();
    });

    it("does not close an item that was dirty before removal", async () => {
      lumine.config.set("core.closeDeletedFileTabs", true);
      const item = addFileBackedItem("modified");

      item.setFileState("removed");
      await timeoutPromise(20);

      expect(item.destroyed).toBe(false);
      expect(lumine.workspace.paneForItem(item)).toBeDefined();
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

    beforeEach(() =>
      lumine.views.addViewProvider(TestItem, (model) => new TestItemElement().initialize(model)),
    );

    describe("::addLeftPanel(model)", () => {
      it("adds a panel to the correct panel container", () => {
        let addPanelSpy;
        expect(lumine.workspace.getLeftPanels().length).toBe(0);
        lumine.workspace.panelContainers.left.onDidAddPanel((addPanelSpy = jasmine.createSpy()));

        const model = new TestItem();
        const panel = lumine.workspace.addLeftPanel({ item: model });

        expect(panel).toBeDefined();
        expect(addPanelSpy).toHaveBeenCalledWith({ panel, index: 0 });

        const itemView = lumine.views.getView(lumine.workspace.getLeftPanels()[0].getItem());
        expect(itemView instanceof TestItemElement).toBe(true);
        expect(itemView.getModel()).toBe(model);
      });
    });

    describe("::addRightPanel(model)", () => {
      it("adds a panel to the correct panel container", () => {
        let addPanelSpy;
        expect(lumine.workspace.getRightPanels().length).toBe(0);
        lumine.workspace.panelContainers.right.onDidAddPanel((addPanelSpy = jasmine.createSpy()));

        const model = new TestItem();
        const panel = lumine.workspace.addRightPanel({ item: model });

        expect(panel).toBeDefined();
        expect(addPanelSpy).toHaveBeenCalledWith({ panel, index: 0 });

        const itemView = lumine.views.getView(lumine.workspace.getRightPanels()[0].getItem());
        expect(itemView instanceof TestItemElement).toBe(true);
        expect(itemView.getModel()).toBe(model);
      });
    });

    describe("::addTopPanel(model)", () => {
      it("adds a panel to the correct panel container", () => {
        let addPanelSpy;
        expect(lumine.workspace.getTopPanels().length).toBe(0);
        lumine.workspace.panelContainers.top.onDidAddPanel((addPanelSpy = jasmine.createSpy()));

        const model = new TestItem();
        const panel = lumine.workspace.addTopPanel({ item: model });

        expect(panel).toBeDefined();
        expect(addPanelSpy).toHaveBeenCalledWith({ panel, index: 0 });

        const itemView = lumine.views.getView(lumine.workspace.getTopPanels()[0].getItem());
        expect(itemView instanceof TestItemElement).toBe(true);
        expect(itemView.getModel()).toBe(model);
      });
    });

    describe("::addBottomPanel(model)", () => {
      it("adds a panel to the correct panel container", () => {
        let addPanelSpy;
        expect(lumine.workspace.getBottomPanels().length).toBe(0);
        lumine.workspace.panelContainers.bottom.onDidAddPanel((addPanelSpy = jasmine.createSpy()));

        const model = new TestItem();
        const panel = lumine.workspace.addBottomPanel({ item: model });

        expect(panel).toBeDefined();
        expect(addPanelSpy).toHaveBeenCalledWith({ panel, index: 0 });

        const itemView = lumine.views.getView(lumine.workspace.getBottomPanels()[0].getItem());
        expect(itemView instanceof TestItemElement).toBe(true);
        expect(itemView.getModel()).toBe(model);
      });
    });

    describe("::addHeaderPanel(model)", () => {
      it("adds a panel to the correct panel container", () => {
        let addPanelSpy;
        expect(lumine.workspace.getHeaderPanels().length).toBe(0);
        lumine.workspace.panelContainers.header.onDidAddPanel((addPanelSpy = jasmine.createSpy()));

        const model = new TestItem();
        const panel = lumine.workspace.addHeaderPanel({ item: model });

        expect(panel).toBeDefined();
        expect(addPanelSpy).toHaveBeenCalledWith({ panel, index: 0 });

        const itemView = lumine.views.getView(lumine.workspace.getHeaderPanels()[0].getItem());
        expect(itemView instanceof TestItemElement).toBe(true);
        expect(itemView.getModel()).toBe(model);
      });
    });

    describe("::addFooterPanel(model)", () => {
      it("adds a panel to the correct panel container", () => {
        let addPanelSpy;
        expect(lumine.workspace.getFooterPanels().length).toBe(0);
        lumine.workspace.panelContainers.footer.onDidAddPanel((addPanelSpy = jasmine.createSpy()));

        const model = new TestItem();
        const panel = lumine.workspace.addFooterPanel({ item: model });

        expect(panel).toBeDefined();
        expect(addPanelSpy).toHaveBeenCalledWith({ panel, index: 0 });

        const itemView = lumine.views.getView(lumine.workspace.getFooterPanels()[0].getItem());
        expect(itemView instanceof TestItemElement).toBe(true);
        expect(itemView.getModel()).toBe(model);
      });
    });

    describe("::addModalPanel(model)", () => {
      it("adds a panel to the correct panel container", () => {
        let addPanelSpy;
        expect(lumine.workspace.getModalPanels().length).toBe(0);
        lumine.workspace.panelContainers.modal.onDidAddPanel((addPanelSpy = jasmine.createSpy()));

        const model = new TestItem();
        const panel = lumine.workspace.addModalPanel({ item: model });

        expect(panel).toBeDefined();
        expect(addPanelSpy).toHaveBeenCalledWith({ panel, index: 0 });

        const itemView = lumine.views.getView(lumine.workspace.getModalPanels()[0].getItem());
        expect(itemView instanceof TestItemElement).toBe(true);
        expect(itemView.getModel()).toBe(model);
      });
    });

    describe("::panelForItem(item)", () => {
      it("returns the panel associated with the item", () => {
        const item = new TestItem();
        const panel = lumine.workspace.addLeftPanel({ item });

        const itemWithNoPanel = new TestItem();

        expect(lumine.workspace.panelForItem(item)).toBe(panel);
        expect(lumine.workspace.panelForItem(itemWithNoPanel)).toBe(null);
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

      expect(lumine.workspace.getModalPanels().length).toBe(panelCount);
      expect(list.getElement().isConnected).toBe(false);
      expect(list.getElement().classList.contains("select-list")).toBe(true);
      expect(Array.from(list.getElement().querySelectorAll("li"), (li) => li.textContent)).toEqual([
        "alpha",
        "beta",
      ]);
      expect(list.getSelectedItem()).toBe("alpha");
      expect(lumine.workspace.getModalPanels().length).toBe(panelCount);
    });

    it("gives every caller its own model", () => {
      const first = build();
      const second = build();

      expect(first).not.toBe(second);
      expect(first.getQueryEditor()).not.toBe(second.getQueryEditor());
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
      expect(Array.from(matches, (m) => m.textContent)).toEqual(["al"]);
    });

    it("builds a two-line row when renderItem returns a descriptor", () => {
      const list = build({
        renderItem: (item) => ({ primary: item, secondary: "detail" }),
      });

      const li = list.getElement().querySelector("li");
      expect(li.classList.contains("two-lines")).toBe(true);
      expect(li.querySelector(".primary-line").textContent).toBe("alpha");
      expect(li.querySelector(".secondary-line").textContent).toBe("detail");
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

      expect(host.getModel()).toBe(list);
      expect(lumine.workspace.getModalPanels().length).toBe(panelCount);

      await host.show();

      expect(lumine.workspace.getModalPanels()).toContain(host.getPanel());
      expect(host.getPanel().getItem()).toBe(list);
      expect(host.isVisible()).toBe(true);
    });

    it("does not own a model supplied by the caller", async () => {
      const list = build();
      const host = add(list);

      await host.destroy();

      expect(host.isDestroyed()).toBe(true);
      expect(list.isDestroyed()).toBe(false);
    });

    it("owns a model built from options", async () => {
      const host = add(listOptions());
      const list = host.getModel();
      lists.push(list);

      await host.destroy();

      expect(host.isDestroyed()).toBe(true);
      expect(list.isDestroyed()).toBe(true);
    });

    it("allows only one live host for a model", () => {
      const list = build();
      add(list);

      expect(() => lumine.workspace.addSelectList(list)).toThrowError(
        "This dialog model already has a modal host.",
      );
    });

    it("rejects an input-dialog model instead of treating it as list options", async () => {
      const dialog = lumine.workspace.buildInputDialog();
      try {
        expect(() => lumine.workspace.addSelectList(dialog)).toThrowError(
          TypeError,
          /requires a SelectList model/,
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

      expect(second.getModel()).toBe(list);
      expect(second.isVisible()).toBe(true);
    });

    it("destroys the live host when its model is destroyed directly", async () => {
      const list = build();
      const host = add(list);
      const panel = host.getPanel();

      await list.destroy();

      expect(host.isDestroyed()).toBe(true);
      expect(lumine.workspace.getModalPanels()).not.toContain(panel);
    });

    it("destroys an owned model when its panel is destroyed directly", async () => {
      const host = add(listOptions());
      const list = host.getModel();
      lists.push(list);

      host.getPanel().destroy();
      await conditionPromise(() => host.isDestroyed() && list.isDestroyed());

      expect(host.isDestroyed()).toBe(true);
      expect(list.isDestroyed()).toBe(true);
    });

    it("chains hosts into the modal breadcrumb trail via show({crumb})", () => {
      jasmine.attachToDOM(lumine.workspace.getElement());
      let cancelled = false;
      const root = add(listOptions(), { crumb: "Root" });
      const step = add(listOptions());
      root.onDidCancel(() => (cancelled = true));

      root.show();
      step.show({ crumb: "Step" });

      expect(cancelled).toBe(false);
      expect(root.isVisible()).toBe(false);
      expect(step.isVisible()).toBe(true);
      expect(lumine.workspace.getModalTrail()).toEqual(["Root", "Step"]);

      expect(lumine.workspace.popModal()).toBe(true);
      expect(root.isVisible()).toBe(true);
      expect(lumine.workspace.getModalTrail()).toEqual(["Root"]);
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

      expect(lumine.workspace.getModalPanels().length).toBe(panelCount);
      expect(dialog.getElement().isConnected).toBe(false);
      expect(dialog.getElement().classList.contains("input-dialog")).toBe(true);
      expect(dialog.getElement().classList.contains("select-list")).toBe(false);
      expect(dialog.getElement().querySelector("ol.list-group")).toBeNull();
      expect(dialog.getQuery()).toBe("");
      expect(lumine.workspace.getModalPanels().length).toBe(panelCount);
    });

    it("reports the typed query through onDidConfirm", () => {
      let confirmed = null;
      const dialog = build();
      dialog.onDidConfirm(({ query }) => (confirmed = query));

      dialog.getQueryEditor().setText("a-name");
      dialog.confirm();

      expect(confirmed).toBe("a-name");
    });

    it("gives every caller its own dialog model", () => {
      const first = build();
      const second = build();

      expect(first).not.toBe(second);
      expect(first.getQueryEditor()).not.toBe(second.getQueryEditor());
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

      expect(host.getModel()).toBe(dialog);
      expect(lumine.workspace.getModalPanels().length).toBe(panelCount);

      await host.show({ query: "a-name" });

      expect(host.getPanel().getItem()).toBe(dialog);
      expect(host.isVisible()).toBe(true);
      expect(dialog.getQuery()).toBe("a-name");
    });

    it("does not own a model supplied by the caller", async () => {
      const dialog = build();
      const host = add(dialog);

      await host.destroy();

      expect(host.isDestroyed()).toBe(true);
      expect(dialog.isDestroyed()).toBe(false);
    });

    it("owns a model built from options", async () => {
      const host = add({ placeholderText: "Name" });
      const dialog = host.getModel();
      dialogs.push(dialog);

      await host.destroy();

      expect(host.isDestroyed()).toBe(true);
      expect(dialog.isDestroyed()).toBe(true);
    });

    it("allows only one live host for a model", () => {
      const dialog = build();
      add(dialog);

      expect(() => lumine.workspace.addInputDialog(dialog)).toThrowError(
        "This dialog model already has a modal host.",
      );
    });

    it("rejects a select-list model instead of treating it as dialog options", async () => {
      const list = lumine.workspace.buildSelectList({ items: [] });
      try {
        expect(() => lumine.workspace.addInputDialog(list)).toThrowError(
          TypeError,
          /requires an InputDialog model/,
        );
      } finally {
        await list.destroy();
      }
    });

    it("defers visible: true until explicit panel materialization", () => {
      const panelCount = lumine.workspace.getModalPanels().length;
      const host = add({ placeholderText: "Name" }, { visible: true });

      expect(lumine.workspace.getModalPanels().length).toBe(panelCount);
      expect(host.getModel().component).toBeNull();
      expect(host.isVisible()).toBe(false);

      expect(host.getPanel().isVisible()).toBe(true);
      expect(host.isVisible()).toBe(true);
    });

    it("does not destroy a borrowed model when its panel is destroyed directly", async () => {
      const dialog = build();
      const host = add(dialog);

      host.getPanel().destroy();
      await conditionPromise(() => host.isDestroyed());

      expect(host.isDestroyed()).toBe(true);
      expect(dialog.isDestroyed()).toBe(false);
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

          expect(results.length).toBeGreaterThan(0);
          expect(results[0].filePath).toBe(lumine.project.getDirectories()[0].resolve("a"));
          expect(results[0].matches).toHaveLength(3);
          expect(results[0].matches[0]).toEqual({
            matchText: "aaa",
            lineText: "aaa bbb",
            lineTextOffset: 0,
            range: [
              [0, 0],
              [0, 3],
            ],
            leadingContextLines: [],
            trailingContextLines: ["cc aa cc"],
          });
        });

        it("works with with escaped literals (like $ and ^)", async () => {
          const results = [];
          await scan(
            /\$\w+/,
            { leadingContextLineCount: 1, trailingContextLineCount: 1 },
            (result) => results.push(result),
          );

          expect(results.length).toBe(1);
          const { filePath, matches } = results[0];
          expect(filePath).toBe(lumine.project.getDirectories()[0].resolve("a"));
          expect(matches).toHaveLength(1);
          expect(matches[0]).toEqual({
            matchText: "$bill",
            lineText: "dollar$bill",
            lineTextOffset: 0,
            range: [
              [2, 6],
              [2, 11],
            ],
            leadingContextLines: ["cc aa cc"],
            trailingContextLines: [],
          });
        });

        it("works on evil filenames", async () => {
          lumine.config.set("core.excludeVcsIgnoredPaths", false);
          platform.generateEvilFiles();
          lumine.project.setPaths([path.join(__dirname, "fixtures", "evil-files")]);
          const paths = [];
          let matches = [];

          await scan(/evil/, {}, (result) => {
            paths.push(result.filePath);
            matches = matches.concat(result.matches);
          });

          // Sort the paths to make the test deterministic.
          paths.sort();

          _.each(matches, (m) => expect(m.matchText).toEqual("evil"));

          if (platform.isWindows()) {
            expect(paths.length).toBe(3);
            expect(paths[0]).toMatch(/a_file_with_utf8.txt$/);
            expect(paths[1]).toMatch(/file with spaces.txt$/);
            expect(path.basename(paths[2])).toBe("utfa\u0306.md");
          } else {
            expect(paths.length).toBe(5);
            expect(paths[0]).toMatch(/a_file_with_utf8.txt$/);
            expect(paths[1]).toMatch(/file with spaces.txt$/);
            expect(paths[2]).toMatch(/goddam\nnewlines$/m);
            expect(paths[3]).toMatch(/quote".txt$/m);
            expect(path.basename(paths[4])).toBe("utfa\u0306.md");
          }
        });

        it("ignores case if the regex includes the `i` flag", async () => {
          const results = [];
          await scan(/DOLLAR/i, {}, (result) => results.push(result));

          expect(results).toHaveLength(1);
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

          expect(results.length).toBe(1);
          const { matches } = results[0];
          expect(matches).toHaveLength(1);
          expect(matches[0].matchText).not.toContain("�");
          expect(matches[0].lineText).not.toContain("�");
          expect(matches[0].matchText.length).toBe(line.length);
          expect(matches[0].lineText.length).toBe(line.length);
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

          expect(results.length).toBe(1);
          const { matches } = results[0];
          expect(matches).toHaveLength(1);
          expect(matches[0].matchText).toBe("bbb");
          expect(matches[0].lineText).toBe("aaa bbb");
          expect(matches[0].leadingContextLines).toEqual(["alpha"]);
          expect(matches[0].trailingContextLines).toEqual(["gamma"]);
          for (const line of [
            matches[0].lineText,
            ...matches[0].leadingContextLines,
            ...matches[0].trailingContextLines,
          ]) {
            expect(line).not.toContain("\r");
          }
        });

        it("strips `\\r` from internal rows of multiline CRLF matches", async () => {
          const dir = temp.mkdirSync("ripgrep-crlf-multiline-");
          fs.writeFileSync(path.join(dir, "crlf-multi.txt"), "one\r\ntwo\r\nthree\r\n");
          lumine.project.setPaths([dir]);

          const results = [];
          await scan(/one\r?\ntwo/, {}, (result) => results.push(result));

          expect(results.length).toBe(1);
          const { matches } = results[0];
          expect(matches).toHaveLength(1);
          expect(matches[0].lineText).toBe("one\ntwo");
          expect(matches[0].lineText).not.toContain("\r");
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

            expect(results.length).toBe(1);
            const { filePath, matches } = results[0];
            expect(filePath).toBe(
              lumine.project.getDirectories()[0].resolve(path.join("a-dir", "oh-git")),
            );
            expect(matches).toHaveLength(1);
            expect(matches[0]).toEqual({
              matchText: "",
              lineText: "bbb aaaa",
              lineTextOffset: 0,
              range: [
                [0, 0],
                [0, 0],
              ],
              leadingContextLines: [],
              trailingContextLines: [],
            });
          });

          describe("newlines on regexps", () => {
            it("returns multiline results from regexps", async () => {
              const results = [];

              await scan(/first\nsecond/, {}, (result) => results.push(result));

              expect(results.length).toBe(1);
              const { filePath, matches } = results[0];
              expect(filePath).toBe(
                lumine.project.getDirectories()[0].resolve("file-with-newline-literal"),
              );
              expect(matches).toHaveLength(1);
              expect(matches[0]).toEqual({
                matchText: "first\nsecond",
                lineText: "first\nsecond\\nthird",
                lineTextOffset: 0,
                range: [
                  [3, 0],
                  [4, 6],
                ],
                leadingContextLines: [],
                trailingContextLines: [],
              });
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

              expect(results.length).toBe(1);
              const { filePath, matches } = results[0];
              expect(filePath).toBe(
                lumine.project.getDirectories()[0].resolve("file-with-newline-literal"),
              );
              expect(matches).toHaveLength(1);
              expect(matches[0]).toEqual({
                matchText: "first\nsecond",
                lineText: "first\nsecond\\nthird",
                lineTextOffset: 0,
                range: [
                  [3, 0],
                  [4, 6],
                ],
                leadingContextLines: ["newline2", "newline3"],
                trailingContextLines: ["newline4", "newline5"],
              });
            });

            it("returns multiple results from the same line", async () => {
              const results = [];

              await scan(/line\d\nne/, {}, (result) => results.push(result));

              results.sort((a, b) => a.filePath.localeCompare(b.filePath));

              expect(results.length).toBe(1);

              const { filePath, matches } = results[0];
              expect(filePath).toBe(
                lumine.project.getDirectories()[0].resolve("file-with-newline-literal"),
              );
              expect(matches).toHaveLength(3);
              expect(matches[0]).toEqual({
                matchText: "line1\nne",
                lineText: "newline1\nnewline2",
                lineTextOffset: 0,
                range: [
                  [0, 3],
                  [1, 2],
                ],
                leadingContextLines: [],
                trailingContextLines: [],
              });
              expect(matches[1]).toEqual({
                matchText: "line2\nne",
                lineText: "newline2\nnewline3",
                lineTextOffset: 0,
                range: [
                  [1, 3],
                  [2, 2],
                ],
                leadingContextLines: [],
                trailingContextLines: [],
              });
              expect(matches[2]).toEqual({
                matchText: "line4\nne",
                lineText: "newline4\nnewline5",
                lineTextOffset: 0,
                range: [
                  [5, 3],
                  [6, 2],
                ],
                leadingContextLines: [],
                trailingContextLines: [],
              });
            });

            it("works with escaped newlines", async () => {
              const results = [];

              await scan(/second\\nthird/, {}, (result) => results.push(result));
              expect(results.length).toBe(1);
              const { filePath, matches } = results[0];
              expect(filePath).toBe(
                lumine.project.getDirectories()[0].resolve("file-with-newline-literal"),
              );
              expect(matches).toHaveLength(1);
              expect(matches[0]).toEqual({
                matchText: "second\\nthird",
                lineText: "second\\nthird",
                lineTextOffset: 0,
                range: [
                  [4, 0],
                  [4, 13],
                ],
                leadingContextLines: [],
                trailingContextLines: [],
              });
            });

            it("matches a regexp ending with a newline", async () => {
              const results = [];

              await scan(/newline3\n/, {}, (result) => results.push(result));
              expect(results.length).toBe(1);
              const { filePath, matches } = results[0];
              expect(filePath).toBe(
                lumine.project.getDirectories()[0].resolve("file-with-newline-literal"),
              );
              expect(matches).toHaveLength(1);
              expect(matches[0]).toEqual({
                matchText: "newline3\n",
                lineText: "newline3",
                lineTextOffset: 0,
                range: [
                  [2, 0],
                  [3, 0],
                ],
                leadingContextLines: [],
                trailingContextLines: [],
              });
            });
          });
          describe("pcre2 enabled", () => {
            it("supports lookbehind searches", async () => {
              const results = [];

              await scan(/(?<!a)aa\b/, { PCRE2: true }, (result) => results.push(result));

              expect(results.length).toBe(1);
              const { filePath, matches } = results[0];
              expect(filePath).toBe(lumine.project.getDirectories()[0].resolve("a"));
              expect(matches).toHaveLength(1);
              expect(matches[0]).toEqual({
                matchText: "aa",
                lineText: "cc aa cc",
                lineTextOffset: 0,
                range: [
                  [1, 3],
                  [1, 5],
                ],
                leadingContextLines: [],
                trailingContextLines: [],
              });
            });
          });
        }

        it("returns results on lines with unicode strings", async () => {
          const results = [];

          await scan(/line with unico/, {}, (result) => results.push(result));
          expect(results.length).toBe(1);
          const { filePath, matches } = results[0];
          expect(filePath).toBe(lumine.project.getDirectories()[0].resolve("file-with-unicode"));
          expect(matches).toHaveLength(1);
          expect(matches[0]).toEqual({
            matchText: "line with unico",
            lineText: "ДДДДДДДДДДДДДДДДДД line with unicode",
            lineTextOffset: 0,
            range: [
              [0, 19],
              [0, 34],
            ],
            leadingContextLines: [],
            trailingContextLines: [],
          });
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
          expect(results.length).toBe(1);
          const { filePath, matches } = results[0];
          expect(filePath).toBe(
            lumine.project.getDirectories()[0].resolve("file-detected-as-binary"),
          );
          expect(matches).toHaveLength(1);
          expect(matches[0]).toEqual({
            matchText: "asciiProperty=Foo",
            lineText: "asciiProperty=Foo",
            lineTextOffset: 0,
            range: [
              [0, 0],
              [0, 17],
            ],
            leadingContextLines: [],
            trailingContextLines: ["utf8Property=Fòò", "latin1Property=F��"],
          });
        });

        describe("when the core.excludeVcsIgnoredPaths config is used", () => {
          let projectPath;
          let ignoredPath;

          beforeEach(async () => {
            const sourceProjectPath = path.join(__dirname, "fixtures", "git", "working-dir");
            projectPath = path.join(temp.mkdirSync("lumine"));

            fs.cpSync(sourceProjectPath, projectPath, { recursive: true });

            fs.renameSync(path.join(projectPath, "git.git"), path.join(projectPath, ".git"));
            ignoredPath = path.join(projectPath, "ignored.txt");
            fs.writeFileSync(ignoredPath, "this match should not be included");
          });

          afterEach(async () => removeTemporaryProject(projectPath));

          it("excludes ignored files when core.excludeVcsIgnoredPaths is true", async () => {
            lumine.project.setPaths([projectPath]);
            lumine.config.set("core.excludeVcsIgnoredPaths", true);
            const editor = await lumine.workspace.open(ignoredPath);
            editor.setText("modified match remains ignored");
            const resultHandler = jasmine.createSpy("result found");

            await scan(/match/, {}, ({ filePath }) => resultHandler(filePath));

            expect(editor.getFileState()).toBe("modified");
            expect(resultHandler).not.toHaveBeenCalled();
          });

          it("does not exclude ignored files when core.excludeVcsIgnoredPaths is false", async () => {
            lumine.project.setPaths([projectPath]);
            lumine.config.set("core.excludeVcsIgnoredPaths", false);
            const editor = await lumine.workspace.open(ignoredPath);
            editor.setText("modified buffer without the search term");
            const resultHandler = jasmine.createSpy("result found");

            await scan(/match/, {}, ({ filePath }) => resultHandler(filePath));

            expect(editor.getFileState()).toBe("modified");
            expect(resultHandler).toHaveBeenCalledWith(path.join(projectPath, "ignored.txt"));
          });

          it("includes ignored files when excludeVcsIgnoredPaths is false", async () => {
            lumine.project.setPaths([projectPath]);
            lumine.config.set("core.excludeVcsIgnoredPaths", true);
            const editor = await lumine.workspace.open(ignoredPath);
            editor.setText("modified buffer without the search term");
            const resultHandler = jasmine.createSpy("result found");

            await scan(/match/, { excludeVcsIgnoredPaths: false }, ({ filePath }) =>
              resultHandler(filePath),
            );

            expect(editor.getFileState()).toBe("modified");
            expect(resultHandler).toHaveBeenCalledWith(path.join(projectPath, "ignored.txt"));
          });

          it("does not exclude files when searching on an ignored folder even when core.excludeVcsIgnoredPaths is true", async () => {
            fs.mkdirSync(path.join(projectPath, "poop"));
            ignoredPath = path.join(path.join(projectPath, "poop", "whatever.txt"));
            fs.writeFileSync(ignoredPath, "this match should be included");

            lumine.project.setPaths([projectPath]);
            lumine.config.set("core.excludeVcsIgnoredPaths", true);
            const resultHandler = jasmine.createSpy("result found");

            await scan(/match/, { paths: ["poop"] }, ({ filePath }) => resultHandler(filePath));

            expect(resultHandler).toHaveBeenCalledWith(ignoredPath);
          });
        });

        describe("when the core.followSymlinks config is used", () => {
          let projectPath;

          beforeEach(async () => {
            const sourceProjectPath = path.join(__dirname, "fixtures", "dir", "a-dir");
            projectPath = path.join(temp.mkdirSync("lumine"));

            fs.cpSync(sourceProjectPath, projectPath, { recursive: true });

            fs.symlinkSync(
              path.join(__dirname, "fixtures", "dir", "b"),
              path.join(projectPath, "symlink"),
            );
          });

          afterEach(async () => removeTemporaryProject(projectPath));

          it("follows symlinks when core.followSymlinks is true", async () => {
            lumine.project.setPaths([projectPath]);
            lumine.config.set("core.followSymlinks", true);
            const resultHandler = jasmine.createSpy("result found");

            await scan(/ccc/, {}, ({ filePath }) => resultHandler(filePath));

            expect(resultHandler).toHaveBeenCalledWith(path.join(projectPath, "symlink"));
          });

          it("does not follow symlinks when core.followSymlinks is false", async () => {
            lumine.project.setPaths([projectPath]);
            lumine.config.set("core.followSymlinks", false);
            const resultHandler = jasmine.createSpy("result found");

            await scan(/ccc/, {}, ({ filePath }) => resultHandler(filePath));

            expect(resultHandler).not.toHaveBeenCalled();
          });
        });

        describe("when there are hidden files", () => {
          let projectPath;

          beforeEach(async () => {
            const sourceProjectPath = path.join(__dirname, "fixtures", "dir", "a-dir");
            projectPath = path.join(temp.mkdirSync("lumine"));

            fs.cpSync(sourceProjectPath, projectPath, { recursive: true });

            // Note: This won't create a hidden file on Windows, in order to more
            // accurately test this behaviour there, we should either use a package
            // like `fswin` or manually spawn an `ATTRIB` command.
            fs.writeFileSync(path.join(projectPath, ".hidden"), "ccc");
          });

          afterEach(async () => removeTemporaryProject(projectPath));

          it("searches on hidden files", async () => {
            lumine.project.setPaths([projectPath]);
            const resultHandler = jasmine.createSpy("result found");

            await scan(/ccc/, {}, ({ filePath }) => resultHandler(filePath));

            expect(resultHandler).toHaveBeenCalledWith(path.join(projectPath, ".hidden"));
          });
        });

        it("includes only files when a directory filter is specified", async () => {
          const projectPath = path.join(path.join(__dirname, "fixtures", "dir"));
          lumine.project.setPaths([projectPath]);

          const filePath = path.join(projectPath, "a-dir", "oh-git");

          const paths = [];
          let matches = [];

          await scan(/aaa/, { paths: [`a-dir${path.sep}`] }, (result) => {
            paths.push(result.filePath);
            matches = matches.concat(result.matches);
          });

          expect(paths.length).toBe(1);
          expect(paths[0]).toBe(filePath);
          expect(matches.length).toBe(1);
        });

        it("applies path globs only to files on disk when matching buffers are modified", async () => {
          const projectPath = path.join(__dirname, "fixtures", "workspace-scan");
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

            expect(paths).toEqual(["b-dir/sample2.js"], glob);
          }

          for (let glob of negativeGlobs) {
            const paths = [];
            await scan(/\bsmapdi\b/, { paths: [glob] }, (result) => {
              paths.push(lumine.project.relativize(result.filePath).replace(/\\/g, "/"));
            });

            expect(paths).toEqual([], glob);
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

          expect(paths.length).toBe(1);
          expect(paths[0]).toBe(filePath);
          expect(matches.length).toBe(1);
        });

        it("excludes values in core.ignoredNames", async () => {
          const ignoredNames = lumine.config.get("core.ignoredNames");
          ignoredNames.push("a");
          lumine.config.set("core.ignoredNames", ignoredNames);
          const editor = await lumine.workspace.open("a");
          editor.setText("dollar in a modified ignored buffer");

          const resultHandler = jasmine.createSpy("result found");
          await scan(/dollar/, {}, () => resultHandler());

          expect(editor.getFileState()).toBe("modified");
          expect(resultHandler).not.toHaveBeenCalled();
        });

        it("can bypass core.ignoredNames for one search", async () => {
          lumine.config.set("core.ignoredNames", ["a"]);
          const resultHandler = jasmine.createSpy("result found");

          await scan(/dollar/, { useCoreIgnoredNames: false }, ({ filePath }) =>
            resultHandler(filePath),
          );

          expect(resultHandler).toHaveBeenCalled();
        });

        it("adds options.ignoredNames to the core list", async () => {
          const resultHandler = jasmine.createSpy("result found");

          await scan(/dollar/, { ignoredNames: ["a"] }, () => resultHandler());

          expect(resultHandler).not.toHaveBeenCalled();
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

          expect(relative(crawled)).toEqual(expected.sort());
          expect(relative(searched)).toEqual(expected.sort());
        });

        it("searches the file on disk instead of its modified buffer", async () => {
          const results = [];
          const editor = await lumine.workspace.open("a");

          editor.setText("Elephant");

          await scan(/dollar|Elephant/, {}, (result) => results.push(result));

          const resultForA = _.find(results, ({ filePath }) => path.basename(filePath) === "a");
          expect(resultForA.matches).toHaveLength(1);
          expect(resultForA.matches[0].matchText).toBe("dollar");
          expect(editor.getText()).toBe("Elephant");
        });

        it("ignores buffers outside the project", async () => {
          const results = [];
          const editor = await lumine.workspace.open(temp.openSync().path);

          editor.setText("Elephant");

          await scan(/Elephant/, {}, (result) => results.push(result));

          expect(results).toHaveLength(0);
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

            expect(resultPaths.sort()).toEqual([file1, file2].sort());
          });

          it("adds progress from roots handled by the same built-in searcher", async () => {
            const resultPaths = [];
            const onPathsSearched = jasmine.createSpy("onPathsSearched");

            await scan(/aaaa/, { onPathsSearched }, ({ filePath }) => resultPaths.push(filePath));

            expect(resultPaths.sort()).toEqual([file1, file2].sort());
            expect(onPathsSearched.calls.count()).toBe(2);
            expect(onPathsSearched.calls.allArgs().map(([count]) => count)).toEqual([1, 2]);
          });

          describe("when an inclusion path starts with the basename of a root directory", () => {
            it("interprets the inclusion path as starting from that directory", async () => {
              let resultPaths = [];
              await scan(/aaaa/, { paths: ["dir"] }, ({ filePath }) => {
                if (!resultPaths.includes(filePath)) {
                  resultPaths.push(filePath);
                }
              });

              expect(resultPaths).toEqual([file1]);

              resultPaths = [];
              await scan(/aaaa/, { paths: [path.join("dir", "a-dir")] }, ({ filePath }) => {
                if (!resultPaths.includes(filePath)) {
                  resultPaths.push(filePath);
                }
              });

              expect(resultPaths).toEqual([file1]);

              resultPaths = [];
              await scan(/aaaa/, { paths: [path.basename(dir2)] }, ({ filePath }) => {
                if (!resultPaths.includes(filePath)) {
                  resultPaths.push(filePath);
                }
              });

              expect(resultPaths).toEqual([file2]);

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

              expect(resultPaths).toEqual([file2]);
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

              expect(resultPaths).toEqual([file1]);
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

              expect(resultPaths).toEqual([file1]);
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

              expect(resultPaths).toEqual([file1]);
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

            afterEach(() => providerRegistration.dispose());

            it("can override the built-in directory searcher on a per-directory basis", async () => {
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
              const onPathsSearched = jasmine.createSpy("onPathsSearched");

              await scan(/aaaa/, { onPathsSearched }, ({ filePath }) => resultPaths.push(filePath));

              expect(resultPaths.sort()).toEqual([foreignFilePath, file2].sort());
              // onPathsSearched should be called once by each DirectorySearcher. The order is not
              // guaranteed, so we can only verify the total number of paths searched is correct
              // after the second call.
              expect(onPathsSearched.calls.count()).toBe(2);
              expect(onPathsSearched.calls.mostRecent().args[0]).toBe(
                numPathsToPretendToSearchInCustomDirectorySearcher + numPathsSearchedInDir2,
              );
            });

            it("can be cancelled when the object returned by scan() has its cancel() method invoked", async () => {
              const thenable = scan(/aaaa/, {}, () => {});
              let resultOfPromiseSearch;

              expect(fakeSearch.cancelled).toBe(undefined);
              thenable.cancel();
              expect(fakeSearch.cancelled).toBe(true);

              resultOfPromiseSearch = await thenable;

              expect(resultOfPromiseSearch).toBe("cancelled");
            });

            it("uses the earlier same-directory provider once the most recent one is removed", async () => {
              onFakeSearchCreated = (search) => search.hoistedResolve();
              const search = jasmine
                .createSpy("preferred search")
                .and.callFake((_dirs, _regex, options) => new FakeSearch(options));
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
                expect(search).toHaveBeenCalledTimes(1);
                expect(fakeSearch).toBeNull();
              } finally {
                preferred.dispose();
              }

              await scan(/aaaa/, {}, () => {});
              expect(search).toHaveBeenCalledTimes(1);
              expect(fakeSearch).not.toBeNull();
            });

            it("will have the side-effect of failing the overall search if it fails", async () => {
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

              let cancelableSearchCatchSpy = jasmine.createSpy("cancelableSearch catch spy");
              cancelableSearch = scan(/aaaa/, () => {});

              fakeSearch.hoistedReject();

              await cancelableSearch.catch(cancelableSearchCatchSpy);

              await new Promise((resolve) => {
                cancelableSearch.then(null, resolve);
              });

              expect(cancelableSearchCatchSpy).toHaveBeenCalled();
              expect(fakeSearch2.cancelled).toBe(true);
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
          expect(await search({})).toEqual({
            leadingContext: [[], [], [], []],
            trailingContext: [[], [], [], []],
          });

          expect(
            await search({
              leadingContextLineCount: 1,
              trailingContextLineCount: 1,
            }),
          ).toEqual({
            leadingContext: expectedLeadingContext.map((result) => result.slice(-1)),
            trailingContext: expectedTrailingContext.map((result) => result.slice(0, 1)),
          });

          expect(
            await search({
              leadingContextLineCount: 2,
              trailingContextLineCount: 2,
            }),
          ).toEqual({
            leadingContext: expectedLeadingContext.map((result) => result.slice(-2)),
            trailingContext: expectedTrailingContext.map((result) => result.slice(0, 2)),
          });

          expect(
            await search({
              leadingContextLineCount: 5,
              trailingContextLineCount: 5,
            }),
          ).toEqual({
            leadingContext: expectedLeadingContext.map((result) => result.slice(-5)),
            trailingContext: expectedTrailingContext.map((result) => result.slice(0, 5)),
          });

          expect(
            await search({
              leadingContextLineCount: 2,
              trailingContextLineCount: 3,
            }),
          ).toEqual({
            leadingContext: expectedLeadingContext.map((result) => result.slice(-2)),
            trailingContext: expectedTrailingContext.map((result) => result.slice(0, 3)),
          });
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

          let fixturesDirA = path.resolve(__dirname, "fixtures", "workspace-scan", "a-dir");
          let fixturesDirB = path.resolve(__dirname, "fixtures", "workspace-scan", "b-dir");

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

          expect(results).toEqual(sortedExpectedFilePaths);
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

    it("does not start a worker when no paths are requested", async () => {
      spyOn(Task, "once").and.callThrough();

      await lumine.workspace.replace(/items/g, "replacement", [], () => {});

      expect(Task.once).not.toHaveBeenCalled();
    });

    describe("when a file doesn't exist", () => {
      it("calls back with an error", async () => {
        const errors = [];
        const missingPath = path.resolve("/not-a-file.js");
        expect(fs.existsSync(missingPath)).toBeFalsy();

        await lumine.workspace.replace(/items/gi, "items", [missingPath], (result, error) =>
          errors.push(error),
        );

        expect(errors).toHaveLength(1);
        expect(errors[0].path).toBe(missingPath);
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

        expect(results).toHaveLength(1);
        expect(results[0].filePath).toBe(filePath);
        expect(results[0].replacements).toBe(6);
      });

      it("does not discard the multiline flag", async () => {
        const filePath = path.join(projectDir, "sample.js");
        fs.copyFileSync(path.join(fixturesDir, "sample.js"), filePath);

        const results = [];
        await lumine.workspace.replace(/;$/gim, "items", [filePath], (result) => {
          results.push(result);
        });

        expect(results).toHaveLength(1);
        expect(results[0].filePath).toBe(filePath);
        expect(results[0].replacements).toBe(8);
      });

      it("preserves the unicode flag", async () => {
        const filePath = path.join(projectDir, "unicode.txt");
        fs.writeFileSync(filePath, "😀 😀");
        const results = [];

        await lumine.workspace.replace(/[😀]/gu, "X", [filePath], (result) => {
          results.push(result);
        });

        expect(results).toEqual([{ filePath, replacements: 2 }]);
        expect(fs.readFileSync(filePath, "utf8")).toBe("X X");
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

      it("synchronizes an unmodified buffer before reporting the disk replacement", async () => {
        const filePath = path.join(projectDir, "sample.js");
        fs.copyFileSync(path.join(fixturesDir, "sample.js"), path.join(projectDir, "sample.js"));
        const results = [];
        const editor = await lumine.workspace.open("sample.js");
        await editor.buffer.getFileWatchStartPromise();
        spyOn(editor.buffer, "save").and.callThrough();

        expect(editor.getFileState()).toBe("unmodified");

        await lumine.workspace.replace(/items/gi, "okthen", [filePath], (result) => {
          results.push(result);
          expect(editor.getFileState()).toBe("unmodified");
          expect(editor.getText()).toBe(fs.readFileSync(filePath, "utf8"));
        });

        expect(results).toHaveLength(1);
        expect(results[0].filePath).toBe(filePath);
        expect(results[0].replacements).toBe(6);
        expect(editor.buffer.save).not.toHaveBeenCalled();
        expect(editor.getFileState()).toBe("unmodified");
        expect(editor.getText()).toContain("okthen");
        expect(fs.readFileSync(filePath, "utf8")).toContain("okthen");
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
        expect(results).toEqual(
          [
            { filePath: openPath, replacements: 2 },
            { filePath: closedPath, replacements: 2 },
          ].sort((a, b) => a.filePath.localeCompare(b.filePath)),
        );
        expect(editor.getText()).toBe("<alpha> <beta>");
        expect(fs.readFileSync(openPath, "utf8")).toBe("<alpha> <beta>");
        expect(fs.readFileSync(closedPath, "utf8")).toBe("<alpha> <beta>");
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

        expect(results).toHaveLength(1);
        expect(results[0].filePath).toBe(commentFilePath);
      });

      it("merges disk replacements with unrelated unsaved edits before reporting them", async () => {
        const { filePath, editor } = await openFile(
          "modified.txt",
          "header\nitems on disk\nfooter\n",
        );
        editor.buffer.insert([0, 0], "local heading\n");
        spyOn(editor.buffer, "save").and.callThrough();
        const results = [];

        expect(editor.getFileState()).toBe("modified");

        await lumine.workspace.replace(/items/gi, "okthen", [filePath], (result) => {
          results.push(result);
          expect(editor.getText()).toBe("local heading\nheader\nokthen on disk\nfooter\n");
          expect(editor.getFileState()).toBe("modified");
        });

        expect(results).toEqual([{ filePath, replacements: 1 }]);
        expect(editor.buffer.save).not.toHaveBeenCalled();
        expect(editor.getText()).toBe("local heading\nheader\nokthen on disk\nfooter\n");
        expect(editor.getFileState()).toBe("modified");
        expect(fs.readFileSync(filePath, "utf8")).toBe("header\nokthen on disk\nfooter\n");

        await editor.buffer.save();

        expect(fs.readFileSync(filePath, "utf8")).toBe(editor.getText());
        expect(editor.getFileState()).toBe("unmodified");
      });

      it("undoes the project replacement without undoing earlier unsaved edits", async () => {
        const { filePath, editor } = await openFile("undo.txt", "header\nitems\nfooter\n");
        const localText = "local heading\nheader\nitems\nfooter\n";
        editor.buffer.insert([0, 0], "local heading\n");

        await lumine.workspace.replace(/items/g, "replacement", [filePath], () => {});

        editor.undo();
        expect(editor.getText()).toBe(localText);
        expect(editor.getFileState()).toBe("modified");
        expect(fs.readFileSync(filePath, "utf8")).toBe("header\nreplacement\nfooter\n");

        editor.redo();
        expect(editor.getText()).toBe("local heading\nheader\nreplacement\nfooter\n");
        expect(editor.getFileState()).toBe("modified");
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

        expect(results).toEqual([{ filePath, replacements: 1 }]);
        expect(editor.getText()).toBe(
          "items only in buffer\nheader\nreplacement on disk\nfooter\n",
        );
        expect(editor.getFileState()).toBe("modified");
        expect(fs.readFileSync(filePath, "utf8")).toBe("header\nreplacement on disk\nfooter\n");
      });

      it("leaves buffer-only matches unchanged when the disk has no matches", async () => {
        const contents = "header\nfooter\n";
        const { filePath, editor } = await openFile("buffer-only.txt", contents);
        editor.buffer.append("items only in buffer\n");
        const results = [];

        await lumine.workspace.replace(/items/g, "replacement", [filePath], (result) =>
          results.push(result),
        );

        expect(results).toEqual([]);
        expect(editor.getText()).toBe(contents + "items only in buffer\n");
        expect(editor.getFileState()).toBe("modified");
        expect(fs.readFileSync(filePath, "utf8")).toBe(contents);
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
          expect(editor.getFileState()).toBe("conflicted");
        });

        expect(results).toEqual([{ filePath, replacements: 2 }]);
        expect(editor.getText()).toBe("header\nlocal one\nreplacement two\nfooter\n");
        expect(editor.getFileState()).toBe("conflicted");
        expect(fs.readFileSync(filePath, "utf8")).toBe(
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

          expect(fs.readFileSync(filePath, "utf8")).toBe(expectedDiskText);
          expect(fs.readFileSync(closedPath, "utf8")).toBe(expectedDiskText);
          expect(editor.getText()).toBe(expectedDiskText + localSuffix);
          expect(editor.getFileState()).toBe("modified");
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

        expect(results).toEqual([{ filePath, replacements: 1 }]);
        expect(fs.readFileSync(filePath, "utf8")).toBe("header\nitems items\nfooter\n");
        expect(editor.getText()).toBe("header\nitems items\nfooter\nlocal only\n");
        expect(editor.getFileState()).toBe("modified");
      });

      it("merges disk edits into each target buffer without suspending unrelated documents", async () => {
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
          const lookup = spyOn(lumine.project, "findBuffersForPaths").and.callThrough();
          const unrelated = spyOn(other.editor.getBuffer(), "beginFileOperation").and.callThrough();
          const apply = spyOn(other.editor.getBuffer(), "applyFileChanges").and.callThrough();
          const result = [];
          await workspace.replace(/items/g, "new", [filePath, filePath], (change) =>
            result.push(change),
          );
          expect(result).toEqual([{ filePath, replacements: 1 }]);
          expect(lookup).toHaveBeenCalledOnceWith([filePath]);
          expect(unrelated).not.toHaveBeenCalled();
          expect(apply).not.toHaveBeenCalled();
          expect(editor.getText()).toBe("new\nvisible edit\n");
          expect(hidden.getText()).toBe("new\nhidden edit\n");
          expect(other.editor.getText()).toBe("items\n");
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

        expect(results).toEqual([{ filePath, replacements: 1 }]);
        expect(editor.getText()).toBe(contents + "local only\n");
        expect(editor.getFileState()).toBe("modified");
        editor.undo();
        expect(editor.getText()).toBe(contents);
        expect(editor.getFileState()).toBe("unmodified");
      });

      it("retains edits made after the replacement worker starts", async () => {
        const { filePath, editor } = await openFile("during-worker.txt", "header\nitems\nfooter\n");
        const taskOnce = Task.once;
        spyOn(Task, "once").and.callFake((...args) => {
          const task = taskOnce(...args);
          if (args[0] === require.resolve("../src/replace-handler")) {
            editor.buffer.insert([0, 0], "items inserted during replace\n");
          }
          return task;
        });

        await lumine.workspace.replace(/items/g, "replacement", [filePath], () => {});

        expect(Task.once).toHaveBeenCalled();
        expect(fs.readFileSync(filePath, "utf8")).toBe("header\nreplacement\nfooter\n");
        expect(editor.getText()).toBe(
          "items inserted during replace\nheader\nreplacement\nfooter\n",
        );
        expect(editor.getFileState()).toBe("modified");
      });

      it("does not apply the result to a buffer whose path changed during replacement", async () => {
        const contents = "header\nitems\nfooter\n";
        const { filePath, editor } = await openFile("retargeted.txt", contents);
        const newPath = path.join(projectDir, "new-path.txt");
        fs.writeFileSync(newPath, contents);
        editor.buffer.append("local only\n");
        const taskOnce = Task.once;
        spyOn(Task, "once").and.callFake((...args) => {
          const task = taskOnce(...args);
          if (args[0] === require.resolve("../src/replace-handler")) {
            editor.buffer.setPath(newPath);
          }
          return task;
        });

        await lumine.workspace.replace(/items/g, "replacement", [filePath], () => {});

        expect(fs.readFileSync(filePath, "utf8")).toBe("header\nreplacement\nfooter\n");
        expect(fs.readFileSync(newPath, "utf8")).toBe(contents);
        expect(editor.getPath()).toBe(newPath);
        expect(editor.getText()).toBe(contents + "local only\n");
      });

      it("finishes replacing the file when its buffer is destroyed during replacement", async () => {
        const { filePath, editor } = await openFile("destroyed.txt", "header\nitems\nfooter\n");
        const buffer = editor.buffer;
        const taskOnce = Task.once;
        spyOn(Task, "once").and.callFake((...args) => {
          const task = taskOnce(...args);
          if (args[0] === require.resolve("../src/replace-handler")) buffer.destroy();
          return task;
        });
        const results = [];

        await lumine.workspace.replace(/items/g, "replacement", [filePath], (result) =>
          results.push(result),
        );

        expect(results).toEqual([{ filePath, replacements: 1 }]);
        expect(buffer.isDestroyed()).toBe(true);
        expect(fs.readFileSync(filePath, "utf8")).toBe("header\nreplacement\nfooter\n");
      });
    });
  });

  describe("::saveActivePaneItem()", () => {
    let editor, notificationSpy;

    beforeEach(async () => {
      editor = await lumine.workspace.open("sample.js");

      notificationSpy = jasmine.createSpy("did-add-notification");
      lumine.notifications.onDidAddNotification(notificationSpy);
    });

    describe("when there is an error", () => {
      it("emits a warning when a filesystem-style save error has no code", async () => {
        spyOn(editor, "save").and.callFake(() => {
          throw new Error("'/some/file' is a directory");
        });

        await lumine.workspace.saveActivePaneItem();

        expect(notificationSpy).toHaveBeenCalled();
        expect(notificationSpy.calls.mostRecent().args[0].getType()).toBe("warning");
        expect(notificationSpy.calls.mostRecent().args[0].getMessage()).toContain("Unable to save");
      });

      it("emits a warning notification when the directory cannot be written to", async () => {
        spyOn(editor, "save").and.callFake(() => {
          throw new Error("ENOTDIR, not a directory '/Some/dir/and-a-file.js'");
        });

        await lumine.workspace.saveActivePaneItem();

        expect(notificationSpy).toHaveBeenCalled();
        expect(notificationSpy.calls.mostRecent().args[0].getType()).toBe("warning");
        expect(notificationSpy.calls.mostRecent().args[0].getMessage()).toContain("Unable to save");
      });

      it("emits a warning notification when the user does not have permission", async () => {
        spyOn(editor, "save").and.callFake(() => {
          const error = new Error("EACCES, permission denied '/Some/dir/and-a-file.js'");
          error.code = "EACCES";
          error.path = "/Some/dir/and-a-file.js";
          throw error;
        });

        await lumine.workspace.saveActivePaneItem();

        expect(notificationSpy).toHaveBeenCalled();
        expect(notificationSpy.calls.mostRecent().args[0].getType()).toBe("warning");
        expect(notificationSpy.calls.mostRecent().args[0].getMessage()).toContain("Unable to save");
      });

      it("emits a warning notification when the operation is not permitted", async () => {
        spyOn(editor, "save").and.callFake(() => {
          const error = new Error("EPERM, operation not permitted '/Some/dir/and-a-file.js'");
          error.code = "EPERM";
          error.path = "/Some/dir/and-a-file.js";
          throw error;
        });

        await lumine.workspace.saveActivePaneItem();

        expect(notificationSpy).toHaveBeenCalled();
        expect(notificationSpy.calls.mostRecent().args[0].getType()).toBe("warning");
        expect(notificationSpy.calls.mostRecent().args[0].getMessage()).toContain("Unable to save");
      });

      it("emits a warning notification when the file is already open by another app", async () => {
        spyOn(editor, "save").and.callFake(() => {
          const error = new Error("EBUSY, resource busy or locked '/Some/dir/and-a-file.js'");
          error.code = "EBUSY";
          error.path = "/Some/dir/and-a-file.js";
          throw error;
        });

        await lumine.workspace.saveActivePaneItem();

        expect(notificationSpy).toHaveBeenCalled();
        expect(notificationSpy.calls.mostRecent().args[0].getType()).toBe("warning");
        expect(notificationSpy.calls.mostRecent().args[0].getMessage()).toContain("Unable to save");
      });

      it("emits a warning notification when the file system is read-only", async () => {
        spyOn(editor, "save").and.callFake(() => {
          const error = new Error("EROFS, read-only file system '/Some/dir/and-a-file.js'");
          error.code = "EROFS";
          error.path = "/Some/dir/and-a-file.js";
          throw error;
        });

        await lumine.workspace.saveActivePaneItem();

        expect(notificationSpy).toHaveBeenCalled();
        expect(notificationSpy.calls.mostRecent().args[0].getType()).toBe("warning");
        expect(notificationSpy.calls.mostRecent().args[0].getMessage()).toContain("Unable to save");
      });

      it("rejects when the save error is not recognized", async () => {
        spyOn(editor, "save").and.callFake(() => {
          throw new Error("no one knows");
        });

        const catchSpy = jasmine.createSpy();
        await lumine.workspace.saveActivePaneItem().catch(catchSpy);

        expect(catchSpy).toHaveBeenCalled();
      });
    });
  });

  describe("::closeActivePaneItemOrEmptyPaneOrWindow", () => {
    beforeEach(async () => {
      spyOn(lumine.window, "close");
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

      expect(lumine.workspace.getCenter().getPanes().length).toBe(2);
      expect(pane2.getItems().length).toBe(1);
      lumine.workspace.closeActivePaneItemOrEmptyPaneOrWindow();

      expect(lumine.workspace.getCenter().getPanes().length).toBe(2);
      expect(pane2.getItems().length).toBe(0);

      lumine.workspace.closeActivePaneItemOrEmptyPaneOrWindow();

      expect(lumine.workspace.getCenter().getPanes().length).toBe(1);
      expect(pane1.getItems().length).toBe(1);

      lumine.workspace.closeActivePaneItemOrEmptyPaneOrWindow();
      expect(lumine.workspace.getCenter().getPanes().length).toBe(1);
      expect(pane1.getItems().length).toBe(0);
      expect(lumine.workspace.getCenter().getPanes().length).toBe(1);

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

      expect(lumine.workspace.getLeftDock().getPaneItems().length).toBe(2);
      lumine.workspace.closeActivePaneItemOrEmptyPaneOrWindow();
      expect(lumine.window.close).toHaveBeenCalled();
    });
  });

  describe("::activateNextPane", () => {
    describe("when the active workspace pane is inside a dock", () => {
      it("activates the next pane in the dock", () => {
        const dock = lumine.workspace.getLeftDock();
        const dockPane1 = dock.getPanes()[0];
        const dockPane2 = dockPane1.splitRight();

        dockPane2.focus();
        expect(lumine.workspace.getActivePane()).toBe(dockPane2);
        lumine.workspace.activateNextPane();
        expect(lumine.workspace.getActivePane()).toBe(dockPane1);
      });
    });

    describe("when the active workspace pane is inside the workspace center", () => {
      it("activates the next pane in the workspace center", () => {
        const center = lumine.workspace.getCenter();
        const centerPane1 = center.getPanes()[0];
        const centerPane2 = centerPane1.splitRight();

        centerPane2.focus();
        expect(lumine.workspace.getActivePane()).toBe(centerPane2);
        lumine.workspace.activateNextPane();
        expect(lumine.workspace.getActivePane()).toBe(centerPane1);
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
        expect(lumine.workspace.getActivePane()).toBe(dockPane1);
        lumine.workspace.activatePreviousPane();
        expect(lumine.workspace.getActivePane()).toBe(dockPane2);
      });
    });

    describe("when the active workspace pane is inside the workspace center", () => {
      it("activates the previous pane in the workspace center", () => {
        const center = lumine.workspace.getCenter();
        const centerPane1 = center.getPanes()[0];
        const centerPane2 = centerPane1.splitRight();

        centerPane1.focus();
        expect(lumine.workspace.getActivePane()).toBe(centerPane1);
        lumine.workspace.activatePreviousPane();
        expect(lumine.workspace.getActivePane()).toBe(centerPane2);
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
      expect(workspace.getVisiblePanes()).toContain(centerPane);
      expect(workspace.getVisiblePanes()).not.toContain(leftDockPane);
      expect(workspace.getVisiblePanes()).not.toContain(rightDockPane);
      expect(workspace.getVisiblePanes()).not.toContain(bottomDockPane);

      leftDock.show();
      expect(workspace.getVisiblePanes()).toContain(centerPane);
      expect(workspace.getVisiblePanes()).toContain(leftDockPane);
      expect(workspace.getVisiblePanes()).not.toContain(rightDockPane);
      expect(workspace.getVisiblePanes()).not.toContain(bottomDockPane);

      rightDock.show();
      expect(workspace.getVisiblePanes()).toContain(centerPane);
      expect(workspace.getVisiblePanes()).toContain(leftDockPane);
      expect(workspace.getVisiblePanes()).toContain(rightDockPane);
      expect(workspace.getVisiblePanes()).not.toContain(bottomDockPane);

      bottomDock.show();
      expect(workspace.getVisiblePanes()).toContain(centerPane);
      expect(workspace.getVisiblePanes()).toContain(leftDockPane);
      expect(workspace.getVisiblePanes()).toContain(rightDockPane);
      expect(workspace.getVisiblePanes()).toContain(bottomDockPane);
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
      expect(workspace.getVisiblePaneContainers()).toEqual([center]);

      leftDock.show();
      expect(workspace.getVisiblePaneContainers().sort()).toEqual([center, leftDock]);

      rightDock.show();
      expect(workspace.getVisiblePaneContainers().sort()).toEqual([center, leftDock, rightDock]);

      bottomDock.show();
      expect(workspace.getVisiblePaneContainers().sort()).toEqual([
        center,
        leftDock,
        rightDock,
        bottomDock,
      ]);
    });
  });

  describe("when the core.allowPendingPaneItems option is falsy", () => {
    it("does not open item with `pending: true` option as pending", async () => {
      let pane;
      lumine.config.set("core.allowPendingPaneItems", false);

      await lumine.workspace.open("sample.js", { pending: true });
      pane = lumine.workspace.getActivePane();

      expect(pane.getPendingItem()).toBeFalsy();
    });
  });

  describe("grammar activation", () => {
    it("notifies the workspace of which grammar is used", async () => {
      Promise.resolve();

      const javascriptGrammarUsed = jasmine.createSpy("js grammar used");
      const pythonGrammarUsed = jasmine.createSpy("python grammar used");
      const cGrammarUsed = jasmine.createSpy("c grammar used");

      lumine.hooks.on("language-javascript:grammar-used", javascriptGrammarUsed);
      lumine.hooks.on("language-python:grammar-used", pythonGrammarUsed);
      lumine.hooks.on("language-c:grammar-used", cGrammarUsed);

      await lumine.packages.activatePackage("language-python");
      await lumine.packages.activatePackage("language-javascript");
      await lumine.packages.activatePackage("language-c");
      await lumine.workspace.open("sample-with-comments.js");

      // Hooks are triggered when opening new editors
      expect(javascriptGrammarUsed).toHaveBeenCalled();

      // Hooks are triggered when changing existing editors grammars
      lumine.grammars.assignLanguageMode(lumine.workspace.getActiveTextEditor(), "source.c");
      expect(cGrammarUsed).toHaveBeenCalled();

      // Hooks are triggered when editors are added in other ways.
      await workspace.copyPaneItem(workspace.getActivePaneItem(), { splitDirection: "right" });
      lumine.grammars.assignLanguageMode(lumine.workspace.getActiveTextEditor(), "source.python");
      expect(pythonGrammarUsed).toHaveBeenCalled();
    });
  });

  describe(".checkoutHeadRevision()", () => {
    it("reverts to the version of its file checked into the project repository", async () => {
      jasmine.useRealClock();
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
        expect(editor.lineTextForBufferRow(0)).toBe("---");

        await lumine.workspace.checkoutHeadRevision(editor);
        expect(editor.lineTextForBufferRow(0)).toBe("");
      } finally {
        lumine.repositories.forget(repository);
      }
    });

    it("leaves an untitled editor unchanged", async () => {
      const editor = await workspace.open();
      editor.setText("stuff");
      await workspace.checkoutHeadRevision(editor);
      expect(editor.getText()).toBe("stuff");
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

    it("stores the new location if it's not the default", () => {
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
      spyOn(workspace.itemLocationStore, "save");
      centerPane.moveItemToPane(item, dockPane);
      expect(workspace.itemLocationStore.save).toHaveBeenCalledWith(ITEM_URI, "right");
    });

    it("clears the location if it's the default", () => {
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
      spyOn(workspace.itemLocationStore, "save");
      spyOn(workspace.itemLocationStore, "delete");
      centerPane.moveItemToPane(item, dockPane);
      expect(workspace.itemLocationStore.delete).toHaveBeenCalledWith(ITEM_URI);
      expect(workspace.itemLocationStore.save).not.toHaveBeenCalled();
    });
  });
});
