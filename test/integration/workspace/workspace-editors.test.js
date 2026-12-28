const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { copyableElement } = require("../../../spec/helpers/pane-item-fixtures");
const TextBuffer = require("../../../src/buffer/text-buffer");
const TextEditor = require("../../../src/editor/text-editor");
const { openFixtureDirectory } = require("../../helpers/workspace");

describe("Workspace", () => {
  beforeEach(openFixtureDirectory);
  let workspace;
  beforeEach(() => {
    workspace = lumine.workspace;
  });
  async function simulateReload() {
    // Keep the environment's project, transition controller and workspace
    // wired together. A reset also replaces the text editor subscriptions.
    const state = lumine.serialize({ isUnloading: true });
    await lumine.reset();
    const additions = [];
    const subscription = lumine.textEditors.observe((editor) => additions.push(editor));
    try {
      await lumine.deserialize(state);
      return additions;
    } finally {
      subscription.dispose();
    }
  }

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
        const additions = await simulateReload();
        assert.equal(additions.length, 2);
        assert.deepEqual(additions, workspace.getTextEditors());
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
        assert.deepEqual(editor2.getCursorScreenPosition().serialize(), [0, 2]);
        assert.equal(editor3.getPath(), firstDirectory.resolve("b"));
        assert.equal(editor4.getPath(), firstDirectory.resolve("../sample.js"));
        assert.deepEqual(editor4.getCursorScreenPosition().serialize(), [2, 4]);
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
    it("does not construct editors when reading dormant or retired command targets", (t) => {
      const dormant = document.createElement("lumine-text-editor");
      const editor = workspace.buildTextEditor({ mini: true });
      const retired = editor.getElement();
      const child = document.createElement("span");
      retired.appendChild(child);
      editor.destroy();
      const build = t.mock.method(workspace, "buildTextEditor");
      for (const target of [dormant, child]) {
        assert.equal(workspace.getTextEditorForElement(target), null);
        workspace.resolveCommandContext(target);
      }
      assert.equal(build.mock.callCount(), 0);
      assert.equal(retired.component, null);
      assert.equal(dormant.component, undefined);
    });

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
    it("keeps a replacement control registration when the old one is disposed", () => {
      const pane = workspace.getCenter().getActivePane();
      const first = copyableElement("div");
      const second = copyableElement("div");
      pane.addItem(first);
      pane.addItem(second);
      const control = document.createElement("button");
      const text = document.createTextNode("Tab");
      control.append(text);
      const old = workspace.addPaneItemTarget(control, first);
      const current = workspace.addPaneItemTarget(control, second);
      try {
        old.dispose();
        assert.equal(workspace.getPaneItemForTarget(text), second);
        current.dispose();
        assert.equal(workspace.getPaneItemForTarget(text), undefined);
      } finally {
        old.dispose();
        current.dispose();
      }
    });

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
    it("uses the same pane for a link and an event targeting that link", () => {
      const active = workspace.getCenter().getActivePane();
      const other = active.splitRight({ activate: false });
      const link = document.createElement("a");
      link.target = "_blank";
      other.getElement().append(link);
      const fromEvent = workspace.resolveCommandContext({ target: link });
      const fromLink = workspace.resolveCommandContext(link);
      assert.ok(fromEvent.pane === other);
      assert.ok(fromLink.pane === other);
      assert.ok(fromLink.documentPane === other);
      assert.ok(workspace.getCenter().getActivePane() === active);
      assert.ok(Object.isFrozen(fromLink));
    });

    it("resolves an event on a text node to its containing embedded editor", (t) => {
      const editor = workspace.buildTextEditor();
      t.after(() => editor.destroy());
      const text = document.createTextNode("Cell");
      editor.getElement().append(text);
      const context = workspace.resolveCommandContext({ target: text });
      assert.ok(context.embeddedEditor === editor);
      assert.ok(context.editor === editor);
    });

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
        assert.equal(observed.length, 3);
        assert.equal(observed[0], first);
        assert.equal(observed[1], second);
        assert.equal(observed[2], added);

        pane.removeItem(added, false);
        pane.addItem(added);
        assert.equal(observed.length, 4);
        assert.equal(observed[0], first);
        assert.equal(observed[1], second);
        assert.equal(observed[2], added);
        assert.equal(observed[3], added);

        await workspace.movePaneItem(added, { sourcePane: pane, splitDirection: "right" });
        assert.equal(observed.length, 4);
        assert.equal(observed[0], first);
        assert.equal(observed[1], second);
        assert.equal(observed[2], added);
        assert.equal(observed[3], added);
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

      assert.equal(observe.mock.callCount(), 1);
      assert.equal(observe.mock.calls[0].arguments.length, 1);
      assert.equal(observe.mock.calls[0].arguments[0], first);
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

      assert.equal(observed.length, 2);
      assert.equal(observed[0], activeEditorBeforeRegisteringObserver);
      assert.equal(observed[1], editorAddedAfterRegisteringObserver);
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

      assert.equal(observed.length, 1);
      assert.equal(observed[0], editor);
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
      assert.equal(observed.length, 1);
      assert.equal(observed[0], selectedRightEditor);
      assert.equal(activeItems.length, 1);
      assert.equal(activeItems[0], selectedRightEditor);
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
      assert.equal(observed.length, 1);
      assert.equal(observed[0], editor);
      assert.equal(activeItems.length, 1);
      assert.equal(activeItems[0], editor);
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
      assert.equal(observed.length, 1);
      assert.equal(observed[0], survivorEditor);
    });

    it("invokes the observer when the last text editor is closed", () => {
      const editor = new TextEditor();
      pane.activateItem(editor);

      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));
      pane.destroyItem(editor);
      assert.deepEqual(observed, [undefined]);
    });

    it("invokes the observer when the workspace center's active pane item changes from an editor item to a non-editor item", () => {
      const editor = new TextEditor();
      const nonEditorItem = copyableElement("div");
      pane.activateItem(editor);

      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));
      pane.activateItem(nonEditorItem);
      assert.deepEqual(observed, [undefined]);
    });

    it("does not invoke the observer when the workspace center's active pane item changes from a non-editor item to another non-editor item", () => {
      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));

      const nonEditorItem1 = copyableElement("div");
      const nonEditorItem2 = copyableElement("div");
      pane.activateItem(nonEditorItem1);
      pane.activateItem(nonEditorItem2);

      assert.deepEqual(observed, []);
    });

    it("invokes the observer when closing the one and only text editor after deserialization", async () => {
      pane.activateItem(new TextEditor());

      await simulateReload();

      workspace.onDidChangeActiveTextEditor((editor) => observed.push(editor));
      workspace.closeActivePaneItemOrEmptyPaneOrWindow();
      assert.deepEqual(observed, [undefined]);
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

    it("ignores non-callable editor properties and invalid results across command and pane lookups", () => {
      item.element = document.createElement("div");
      pane.activateItem(item);
      for (const invalid of [true, () => ({})]) {
        item.getFileTextEditor = invalid;
        item.getActiveEmbeddedTextEditor = invalid;
        assert.equal(workspace.getActiveFileTextEditor(), undefined);
        assert.equal(workspace.getActiveEmbeddedTextEditor(), undefined);
        assert.equal(pane.getContainer().getActiveFileTextEditor(), undefined);
        assert.equal(pane.getContainer().getActiveEmbeddedTextEditor(), undefined);
        const context = workspace.resolveCommandContext(pane.getElement());
        assert.equal(context.fileEditor, undefined);
        assert.equal(context.embeddedEditor, undefined);
      }
    });

    it("propagates errors from an active item's editor methods", () => {
      pane.activateItem(item);
      const error = new Error("Cannot read the active editor");
      item.getFileTextEditor = item.getActiveEmbeddedTextEditor = () => {
        throw error;
      };
      try {
        assert.throws(
          () => workspace.getActiveFileTextEditor(),
          (thrown) => thrown === error,
        );
        assert.throws(
          () => workspace.getActiveEmbeddedTextEditor(),
          (thrown) => thrown === error,
        );
      } finally {
        item.getFileTextEditor = () => fileEditor;
        item.getActiveEmbeddedTextEditor = () => activeEmbedded;
      }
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
      assert.equal(files.length, 1);
      assert.equal(files[0], fileEditor);
      assert.equal(embedded.length, 1);
      assert.equal(embedded[0], cellEditorA);
    });

    it("releases a subscription returned after its item has already lost focus", (t) => {
      const release = t.mock.fn();
      const next = { ...item, getTitle: () => "Another notebook" };
      item.onDidChangeActiveTextEditors = () => {
        pane.activateItem(next);
        return { dispose: release };
      };
      pane.activateItem(item);
      assert.equal(pane.getActiveItem(), next);
      assert.equal(release.mock.callCount(), 1);
      // The pane and the workspace can each observe the current notebook.
      // Their notifications must resolve to one editor change.
      const observed = [];
      workspace.onDidChangeActiveEmbeddedTextEditor((editor) => observed.push(editor));
      activeEmbedded = cellEditorB;
      for (const change of changeCallbacks) change();
      assert.equal(observed.length, 1);
      assert.equal(observed[0], cellEditorB);
      pane.activateItem(copyableElement("div"));
      assert.equal(changeCallbacks.length, 0);
    });

    it("keeps the selection made while releasing the previous notebook listener", () => {
      const next = { ...item, getTitle: () => "New notebook" };
      const skipped = copyableElement("div");
      item.onDidChangeActiveTextEditors = () => ({
        dispose() {
          if (pane.getActiveItem() === skipped) pane.activateItem(next);
        },
      });
      pane.activateItem(item);
      const files = [];
      const cells = [];
      workspace.onDidChangeActiveFileTextEditor((value) => files.push(value));
      workspace.onDidChangeActiveEmbeddedTextEditor((value) => cells.push(value));
      pane.activateItem(skipped);
      assert.ok(pane.getActiveItem() === next);
      assert.equal(files.length, 0);
      assert.equal(cells.length, 0);
      activeEmbedded = cellEditorB;
      for (const change of [...changeCallbacks]) change();
      assert.equal(cells.length, 1);
      assert.ok(cells[0] === cellEditorB);
      pane.activateItem(copyableElement("div"));
      assert.equal(changeCallbacks.length, 0);
    });

    it("does not restore a notebook grammar lease after a file observer switches views", (t) => {
      const next = copyableElement("div");
      const file = t.mock.method(fileEditor, "observeGrammar");
      const cell = t.mock.method(cellEditorA, "observeGrammar");
      workspace.onDidChangeActiveFileTextEditor((editor) => {
        if (editor === fileEditor) pane.activateItem(next);
      });
      pane.activateItem(item);
      assert.equal(pane.getActiveItem(), next);
      assert.equal(workspace.getActiveFileTextEditor(), undefined);
      assert.equal(file.mock.callCount(), 0);
      assert.equal(cell.mock.callCount(), 0);
      assert.equal(changeCallbacks.length, 0);
    });

    for (const getter of ["getFileTextEditor", "getActiveEmbeddedTextEditor"]) {
      it(`ignores the result when ${getter} switches to a different item`, () => {
        pane.activateItem(item);
        const next = copyableElement("div");
        const files = [];
        const cells = [];
        workspace.onDidChangeActiveFileTextEditor((value) => files.push(value));
        workspace.onDidChangeActiveEmbeddedTextEditor((value) => cells.push(value));
        item[getter] = () => {
          pane.activateItem(next);
          return getter === "getFileTextEditor" ? fileEditor : cellEditorA;
        };
        for (const change of [...changeCallbacks]) change();
        assert.ok(pane.getActiveItem() === next);
        assert.equal(files.length, 1);
        assert.equal(files[0], undefined);
        assert.equal(cells.length, 1);
        assert.equal(cells[0], undefined);
        assert.equal(changeCallbacks.length, 0);
      });
    }

    it("shares one grammar observer between a registered fragment and the active cell", (t) => {
      const observe = t.mock.method(cellEditorA, "observeGrammar");
      const next = copyableElement("div");
      const first = lumine.textEditors.add(cellEditorA, { role: "fragment" });
      pane.activateItem(item);
      assert.equal(observe.mock.callCount(), 1);
      first.dispose();
      assert.equal(observe.mock.calls[0].result.disposed, false);
      pane.activateItem(next);
      assert.equal(observe.mock.calls[0].result.disposed, true);

      pane.activateItem(item);
      const second = lumine.textEditors.add(cellEditorA, { role: "fragment" });
      assert.equal(observe.mock.callCount(), 2);
      pane.activateItem(next);
      assert.equal(observe.mock.calls[1].result.disposed, false);
      second.dispose();
      assert.equal(observe.mock.calls[1].result.disposed, true);
    });

    it("stops observing both notebook editors if a text editor hook switches views", async (t) => {
      await lumine.packages.activatePackage("language-javascript");
      const next = copyableElement("div");
      const used = t.mock.fn();
      lumine.hooks.on("language-javascript:grammar-used", used);
      lumine.hooks.on("core:text-editor-used", () => pane.activateItem(next));
      pane.activateItem(item);
      assert.equal(pane.getActiveItem(), next);

      for (const editor of [fileEditor, cellEditorA]) {
        lumine.grammars.assignLanguageMode(editor, "source.js");
        assert.equal(used.mock.callCount(), 0);
      }
      pane.activateItem(item);
      assert.equal(used.mock.callCount(), 1);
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
      assert.deepEqual(files, []);
      assert.equal(embedded.length, 1);
      assert.equal(embedded[0], cellEditorB);

      changeCallbacks.forEach((callback) => callback());
      assert.equal(embedded.length, 1);
      assert.equal(embedded[0], cellEditorB);
    });

    it("reports both a notebook's source grammar and its active cell grammar", async (t) => {
      await Promise.all([
        lumine.packages.activatePackage("language-json"),
        lumine.packages.activatePackage("language-python"),
      ]);
      lumine.grammars.assignLanguageMode(fileEditor, "source.json");
      lumine.grammars.assignLanguageMode(cellEditorA, "source.python");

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
      assert.equal(files.length, 1);
      assert.equal(files[0], editor);
      assert.equal(embedded.length, 1);
      assert.equal(embedded[0], editor);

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
      assert.deepEqual(files, [undefined]);
      assert.deepEqual(embedded, [undefined]);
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
});
