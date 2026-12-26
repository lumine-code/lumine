const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const PaneContainer = require("../../../src/workspace/panes/pane-container");
const transferPaneLayout = require("../../../src/workspace/panes/pane-window-transfer");

describe("Pane window transfer", () => {
  let workspace, center, source, target;

  beforeEach(() => {
    workspace = lumine.workspace;
    center = workspace.getCenter();
    source = center.paneContainer;
    target = new PaneContainer(center.params);
    center.addPaneContainer(target);
  });

  afterEach(() => {
    target.destroy();
    center.removePaneContainer(target);
  });

  it("moves exact panes and documents without publishing another document instance", async (t) => {
    const editor = await workspace.open();
    editor.setText("shared document");
    const pane = workspace.paneForItem(editor);
    const observed = [];
    const observation = workspace.observeTextEditors((item) => observed.push(item));
    const destroyed = t.mock.fn();
    editor.onDidDestroy(destroyed);
    const root = editor.getElement();
    await transferPaneLayout(workspace, source, target, [pane]);

    assert.equal(target.getActivePane(), pane);
    assert.equal(pane.getActiveItem(), editor);
    assert.equal(editor.getElement(), root);
    assert.equal(workspace.paneForItem(editor), pane);
    assert.deepEqual(
      observed.filter((item) => item === editor),
      [editor],
    );
    assert.equal(destroyed.mock.callCount(), 0);
    assert.equal(source.getPanes().length, 1);
    assert.deepEqual(source.getPaneItems(), []);
    observation.dispose();
  });

  it("reattaches a complete layout with independent views of the shared buffer", async () => {
    const editor = await workspace.open();
    const first = workspace.paneForItem(editor);
    const second = first.splitDown({ activate: false });
    const copy = editor.copy();
    second.activateItem(copy, { activatePane: true });
    await transferPaneLayout(workspace, source, target, [first, second]);
    assert.equal(target.getRoot().getOrientation(), "vertical");
    assert.equal(center.getActivePane(), second);
    await transferPaneLayout(workspace, target, source, [first, second]);
    assert.deepEqual(source.getPanes(), [first, second]);
    assert.equal(source.getRoot().getOrientation(), "vertical");
    assert.equal(copy.getBuffer(), editor.getBuffer());
  });

  it("returns a detached pane to a flat row beside an empty pane", async () => {
    const editor = await workspace.open();
    const first = workspace.paneForItem(editor);
    const empty = first.splitRight();
    const returned = empty.splitRight({ items: [editor.copy()] });
    const view = returned.getElement();
    const itemView = returned.getActiveItem().getElement();
    globalThis.attachToDOM(source.getElement());

    await transferPaneLayout(workspace, source, target, [returned]);
    await transferPaneLayout(workspace, target, source, [returned]);

    assert.deepEqual(source.getRoot().getChildren(), [first, empty, returned]);
    assert.equal(empty.getElement().nextElementSibling.localName, "lumine-pane-resize-handle");
    assert.equal(empty.getElement().nextElementSibling.nextElementSibling, view);
    assert.equal(returned.getActiveItem().getElement(), itemView);
    assert.equal(source.getActivePane(), returned);

    await transferPaneLayout(workspace, source, target, [returned]);
    await transferPaneLayout(workspace, target, source, [returned]);
    assert.deepEqual(source.getRoot().getChildren(), [first, empty, returned]);
  });

  it("preserves each window's width and internal ratios when joining horizontal rows", async () => {
    const editor = await workspace.open();
    const first = workspace.paneForItem(editor);
    const second = first.splitRight();
    const third = second.splitRight({ items: [editor.copy()] });
    const fourth = third.splitRight();
    first.setFlexScale(3);
    second.setFlexScale(1);
    third.setFlexScale(2);
    fourth.setFlexScale(6);
    await transferPaneLayout(workspace, source, target, [third, fourth]);
    source.getRoot().setFlexScale(2);
    target.getRoot().setFlexScale(3);

    await transferPaneLayout(workspace, target, source, [third, fourth]);

    assert.deepEqual(source.getRoot().getChildren(), [first, second, third, fourth]);
    assert.deepEqual(
      source.getPanes().map((pane) => pane.getFlexScale()),
      [1.5, 0.5, 0.75, 2.25],
    );
  });

  it("keeps vertical layouts and collapsed pane widths when joining windows", async () => {
    const editor = await workspace.open();
    const first = workspace.paneForItem(editor);
    const second = first.splitRight();
    const third = second.splitRight({ items: [editor.copy()] });
    const fourth = third.splitDown();
    await transferPaneLayout(workspace, source, target, [third, fourth]);
    first.setFlexScale(0);
    second.setFlexScale(2);
    third.setFlexScale(3);
    fourth.setFlexScale(1);

    await transferPaneLayout(workspace, target, source, [third, fourth]);

    const children = source.getRoot().getChildren();
    assert.deepEqual(children.slice(0, 2), [first, second]);
    assert.equal(children[2].getOrientation(), "vertical");
    assert.deepEqual(children[2].getChildren(), [third, fourth]);
    assert.equal(first.getFlexScale(), 0);
    assert.equal(second.getFlexScale(), 1);
    assert.deepEqual([third.getFlexScale(), fourth.getFlexScale()], [3, 1]);
  });

  it("restores both layouts and their original widths after a failed return", async () => {
    const editor = await workspace.open();
    const first = workspace.paneForItem(editor);
    const second = first.splitRight();
    const returnedItem = editor.copy();
    const returned = second.splitRight({ items: [returnedItem] });
    await transferPaneLayout(workspace, source, target, [returned]);
    first.setFlexScale(3);
    second.setFlexScale(1);
    returned.setFlexScale(2);
    returnedItem.didChangeWindow = ({ rollback }) => {
      if (!rollback) throw new Error("mount failed");
    };

    await assert.rejects(transferPaneLayout(workspace, target, source, [returned]), {
      message: "mount failed",
    });

    assert.deepEqual(source.getRoot().getChildren(), [first, second]);
    assert.equal(target.getRoot(), returned);
    assert.deepEqual(
      [first.getFlexScale(), second.getFlexScale(), returned.getFlexScale()],
      [3, 1, 2],
    );
    assert.equal(returned.getContainer(), target);
    assert.equal(target.paneForItem(returnedItem), returned);
    assert.equal(source.paneForItem(returnedItem), undefined);
    assert.equal(workspace.paneForItem(returnedItem), returned);
  });

  it("retains pane resizing performed while a return is being prepared", async () => {
    const editor = await workspace.open();
    const first = workspace.paneForItem(editor);
    const second = first.splitRight();
    const returnedItem = editor.copy();
    const returned = second.splitRight({ items: [returnedItem] });
    await transferPaneLayout(workspace, source, target, [returned]);
    let complete;
    returnedItem.prepareWindowChange = () =>
      new Promise((resolve) => {
        complete = resolve;
      });

    const operation = transferPaneLayout(workspace, target, source, [returned]);
    source.getRoot().setFlexScale(2);
    first.setFlexScale(3);
    second.setFlexScale(1);
    returned.setFlexScale(4);
    complete();
    await operation;

    assert.deepEqual(source.getRoot().getChildren(), [first, second, returned]);
    assert.deepEqual(
      source.getPanes().map((pane) => pane.getFlexScale()),
      [1.5, 0.5, 4],
    );
  });

  it("restores source ownership and document state after a presentation failure", async () => {
    const editor = await workspace.open();
    editor.setText("unsaved contents");
    const pane = workspace.paneForItem(editor);
    editor.prepareWindowChange = () => ({ test: "captured" });
    editor.didChangeWindow = ({ rollback, state }) => {
      assert.deepEqual(state, { test: "captured" });
      if (!rollback) throw new Error("mount failed");
    };
    await assert.rejects(transferPaneLayout(workspace, source, target, [pane]), {
      message: "mount failed",
    });
    assert.equal(pane.getContainer(), source);
    assert.ok(source.getPanes().includes(pane));
    assert.equal(source.paneForItem(editor), pane);
    assert.equal(target.paneForItem(editor), undefined);
    assert.deepEqual(workspace.getTextEditorsForBuffer(editor.getBuffer()), [editor]);
    assert.equal(editor.getText(), "unsaved contents");
    assert.equal(editor.isDestroyed(), false);
  });

  it("rejects a changed source layout before committing an asynchronous preparation", async () => {
    const editor = await workspace.open();
    const pane = workspace.paneForItem(editor);
    let complete;
    editor.prepareWindowChange = () =>
      new Promise((resolve) => {
        complete = resolve;
      });
    const operation = transferPaneLayout(workspace, source, target, [pane]);
    pane.splitRight({ activate: false });
    complete();
    await assert.rejects(operation, { message: /changed while/ });
    assert.equal(pane.getContainer(), source);
    assert.deepEqual(target.getPaneItems(), []);
    assert.equal(editor.isDestroyed(), false);
  });

  it("attempts every rollback and preparation disposal after a failed presentation", async (t) => {
    const first = await workspace.open();
    const second = await workspace.open(undefined, { forceNew: true });
    const pane = workspace.paneForItem(first);
    const firstDispose = t.mock.fn();
    const secondDispose = t.mock.fn();
    first.prepareWindowChange = () => ({ dispose: firstDispose });
    second.prepareWindowChange = () => ({ dispose: secondDispose });
    first.didChangeWindow = ({ rollback }) => {
      throw new Error(rollback ? "rollback failed" : "mount failed");
    };
    const rolledBack = t.mock.fn();
    second.didChangeWindow = ({ rollback }) => {
      if (rollback) rolledBack();
    };
    let failure;
    try {
      await transferPaneLayout(workspace, source, target, [pane]);
    } catch (error) {
      failure = error;
    }
    assert.deepEqual(
      failure.errors.map((error) => error.message),
      ["mount failed", "rollback failed"],
    );
    assert.equal(rolledBack.mock.callCount(), 1);
    assert.equal(firstDispose.mock.callCount(), 1);
    assert.equal(secondDispose.mock.callCount(), 1);
    assert.deepEqual(pane.getItems(), [first, second]);
    assert.equal(pane.getContainer(), source);
  });
});
