const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { copyableElement } = require("../../../spec/helpers/pane-item-fixtures");
const TextEditor = require("../../../src/editor/text-editor");
const PaneContainer = require("../../../src/workspace/panes/pane-container");

describe("WorkspaceCenter", () => {
  describe("multiple document containers", () => {
    let center, container;

    beforeEach(() => {
      center = lumine.workspace.getCenter();
      container = new PaneContainer(center.params);
    });

    afterEach(() => {
      center.removePaneContainer(container);
      container.destroy();
    });

    it("checks occupied windows without collecting their pane items", (t) => {
      center.addPaneContainer(container);
      assert.equal(center.hasPaneItems(), false);
      container.getActivePane().addItem(copyableElement());
      const items = t.mock.method(container, "getPaneItems");
      const containers = t.mock.method(center, "getPaneContainers");
      assert.equal(center.hasPaneItems(), true);
      assert.equal(items.mock.callCount(), 0);
      assert.equal(containers.mock.callCount(), 0);
      center.removePaneContainer(container);
      assert.equal(center.hasPaneItems(), false);
      assert.equal(container.hasPaneItems(), true);
    });

    it("observes panes and documents in containers created after subscription", () => {
      const panes = [];
      const editors = [];
      const observedPanes = lumine.workspace.observePanes((pane) => panes.push(pane));
      const observedEditors = lumine.workspace.observeTextEditors((editor) => editors.push(editor));
      center.addPaneContainer(container);
      const pane = container.getActivePane();
      const editor = new TextEditor();
      pane.activateItem(editor);

      assert.deepEqual(
        panes.filter((candidate) => candidate === pane),
        [pane],
      );
      assert.deepEqual(
        editors.filter((candidate) => candidate === editor),
        [editor],
      );
      assert.ok(lumine.workspace.getTextEditors().includes(editor));
      assert.equal(lumine.workspace.paneForItem(editor), pane);
      observedPanes.dispose();
      observedEditors.dispose();
    });

    it("keeps local active panes while following the last activated container globally", () => {
      const mainPane = center.paneContainer.getActivePane();
      const mainEditor = new TextEditor();
      mainPane.activateItem(mainEditor);
      center.addPaneContainer(container);
      const auxiliaryPane = container.getActivePane();
      const auxiliaryEditor = new TextEditor();
      auxiliaryPane.activateItem(auxiliaryEditor, { activatePane: true });

      assert.equal(center.getActiveTextEditor(), auxiliaryEditor);
      assert.equal(lumine.workspace.getActiveTextEditor(), auxiliaryEditor);
      assert.equal(center.paneContainer.getActivePaneItem(), mainEditor);

      mainPane.activate();
      assert.equal(center.getActiveTextEditor(), mainEditor);
      assert.equal(container.getActivePaneItem(), auxiliaryEditor);
    });

    it("does not let a background tab change replace the active document", () => {
      center.addPaneContainer(container);
      const pane = container.getActivePane();
      const first = new TextEditor();
      const second = new TextEditor();
      pane.addItem(first);
      pane.addItem(second);
      const mainPane = center.paneContainer.getActivePane();
      const main = new TextEditor();
      mainPane.activateItem(main);
      const changes = [];
      const subscription = center.onDidChangeActivePaneItem((item) => changes.push(item));
      pane.activateItem(second, { activatePane: false });

      assert.equal(center.getActivePaneItem(), main);
      assert.deepEqual(changes, []);
      subscription.dispose();
    });

    it("removes closed containers from discovery and restores the main context", () => {
      center.addPaneContainer(container);
      const editor = new TextEditor();
      container.getActivePane().activateItem(editor, { activatePane: true });
      center.removePaneContainer(container);

      assert.deepEqual(center.getPaneContainers(), [center.paneContainer]);
      assert.equal(center.getActivePane(), center.paneContainer.getActivePane());
      assert.ok(!center.getPaneItems().includes(editor));
      assert.equal(lumine.workspace.paneForItem(editor), undefined);
      assert.deepEqual(lumine.workspace.getTextEditorsForBuffer(editor.getBuffer()), []);
      assert.equal(lumine.workspace.getTextEditorForId(editor.id), undefined);
    });
  });

  it("uses plain text for an untitled editor when the grammar is available", async () => {
    await lumine.packages.activatePackage("language-text");

    const editor = await lumine.workspace.open();
    assert.equal(lumine.workspace.getCenter().getActiveTextEditor(), editor);
    assert.equal(editor.getGrammar().scopeName, "text.plain");
    assert.equal(lumine.grammars.getAssignedLanguageId(editor.getBuffer()), undefined);
  });

  it("prefers a matching JUnit report over plain text for .txt files", async () => {
    await lumine.packages.activatePackage("language-text");
    await lumine.packages.activatePackage("language-log");

    const editor = await lumine.workspace.open("report.txt");
    editor.setText("Testsuite: com.example.Sample\nTestcase: passes took 0.12 sec\n");
    lumine.grammars.autoAssignLanguageMode(editor.getBuffer());

    assert.equal(editor.getGrammar().scopeName, "text.junit-test-report");
    assert.equal(editor.getGrammar().packageName, "language-log");
  });

  describe(".observeTextEditors()", () => {
    it("invokes the observer with current and future text editors", () => {
      const workspaceCenter = lumine.workspace.getCenter();
      const pane = workspaceCenter.getActivePane();
      const observed = [];

      const editorAddedBeforeRegisteringObserver = new TextEditor();
      const nonEditorItemAddedBeforeRegisteringObserver = copyableElement("div");
      pane.activateItem(editorAddedBeforeRegisteringObserver);
      pane.activateItem(nonEditorItemAddedBeforeRegisteringObserver);

      workspaceCenter.observeTextEditors((editor) => observed.push(editor));

      const editorAddedAfterRegisteringObserver = new TextEditor();
      const nonEditorItemAddedAfterRegisteringObserver = copyableElement("div");
      pane.activateItem(editorAddedAfterRegisteringObserver);
      pane.activateItem(nonEditorItemAddedAfterRegisteringObserver);

      assert.deepEqual(observed, [
        editorAddedBeforeRegisteringObserver,
        editorAddedAfterRegisteringObserver,
      ]);
    });
  });
});
