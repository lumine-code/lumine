"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Environment = require("../../../src/app/renderer/environment");
const EditorWindow = require("../../../src/workspace/windows/editor-window");
const { copyableElement } = require("../../../spec/helpers/pane-item-fixtures");

describe("Workspace observation during initial delivery", () => {
  it("reports visible panes from the observed workspace only", (t) => {
    const env = new Environment({ applicationDelegate: lumine.applicationDelegate });
    t.after(() => env.destroy());
    const workspace = env.workspace;
    const dock = workspace.getRightDock();
    dock.getActivePane().addItem(copyableElement("div", ["right"]));
    dock.show();
    const panes = workspace.getVisiblePanes();
    assert.equal(panes.length, 2);
    assert.ok(panes.includes(workspace.getCenter().getActivePane()));
    assert.ok(panes.includes(dock.getActivePane()));
    assert.ok(!panes.includes(lumine.workspace.getCenter().getActivePane()));
  });

  it("observes a window registered by the first callback and skips a closed window", () => {
    const workspace = lumine.workspace;
    const main = workspace.getMainWindow();
    const create = () => new EditorWindow({ workspace, editorContainer: {}, windowService: {} });
    const closing = create();
    const added = create();
    const seen = [];
    let observation;
    try {
      workspace.registerEditorWindow(closing);
      observation = workspace.observeWindows((window) => {
        seen.push(window);
        if (window === main) {
          closing.destroy();
          workspace.registerEditorWindow(added);
        }
      });
      assert.equal(seen.length, 2);
      assert.ok(seen[0] === main && seen[1] === added);
    } finally {
      observation?.dispose();
      closing.destroy();
      added.destroy();
    }
  });

  it("includes a split created while visiting the first pane", (t) => {
    const workspace = lumine.workspace;
    const first = workspace.getCenter().getActivePane();
    const seen = [];
    let split;
    const observation = workspace.observePanes((pane) => {
      seen.push(pane);
      if (pane === first) split = pane.splitRight({ activate: false });
    });
    t.after(() => observation.dispose());
    assert.equal(seen.filter((pane) => pane === split).length, 1);
    assert.equal(seen.length, workspace.getPanes().length);
  });

  it("tracks additions across containers once and allows a later reopening", (t) => {
    const workspace = lumine.workspace;
    const pane = workspace.getCenter().getActivePane();
    const dock = workspace.getRightDock().getActivePane();
    const first = copyableElement();
    const local = copyableElement();
    const panel = copyableElement("div", ["right"]);
    pane.addItem(first);
    const seen = [];
    const observation = workspace.observePaneItems((item) => {
      seen.push(item);
      if (item === first) {
        pane.addItem(local);
        dock.addItem(panel);
      }
    });
    t.after(() => observation.dispose());
    assert.equal(seen.length, 3);
    assert.ok(seen[0] === first && seen[1] === local && seen[2] === panel);
    pane.removeItem(local, false);
    pane.addItem(local);
    assert.equal(seen.length, 4);
    assert.ok(seen[3] === local);
  });

  for (const method of ["observePaneItems", "observeTextEditors"]) {
    it(`${method} skips a snapshot entry removed by the first callback`, (t) => {
      const workspace = lumine.workspace;
      const pane = workspace.getCenter().getActivePane();
      const first = workspace.buildTextEditor();
      const removed = workspace.buildTextEditor();
      t.after(() => removed.destroy());
      pane.addItem(first);
      pane.addItem(removed);
      const seen = [];
      const observation = workspace[method]((item) => {
        seen.push(item);
        if (item === first) pane.removeItem(removed, false);
      });
      t.after(() => observation.dispose());
      assert.equal(seen.length, 1);
      assert.ok(seen[0] === first);
    });
  }

  it("removes all registrations if a later dock's initial callback throws", () => {
    const workspace = lumine.workspace;
    const panel = copyableElement("div", ["right"]);
    workspace.getRightDock().getActivePane().addItem(panel);
    const seen = [];
    const failure = new Error("Cannot observe the panel");
    assert.throws(
      () =>
        workspace.observePaneItems((item) => {
          seen.push(item);
          if (item === panel) throw failure;
        }),
      (error) => error === failure,
    );
    workspace.getCenter().getActivePane().addItem(copyableElement());
    assert.equal(seen.length, 1);
  });

  it("releases earlier listeners when a dock rejects registration", (t) => {
    const workspace = lumine.workspace;
    const failure = new Error("Cannot register the right dock");
    const observe = t.mock.fn();
    const registration = t.mock.method(workspace.getRightDock(), "onDidAddPaneItem", () => {
      throw failure;
    });
    assert.throws(
      () => workspace.onDidAddPaneItem(observe),
      (error) => error === failure,
    );
    registration.mock.restore();
    workspace.getCenter().getActivePane().addItem(copyableElement());
    assert.equal(observe.mock.callCount(), 0);
  });

  it("ignores a live item event copied before the observation is disposed", (t) => {
    const workspace = lumine.workspace;
    const seen = [];
    let observation;
    const earlier = workspace.onDidAddPaneItem(() => observation.dispose());
    t.after(() => earlier.dispose());
    observation = workspace.observePaneItems((item) => seen.push(item));
    workspace.getCenter().getActivePane().addItem(copyableElement());
    assert.equal(seen.length, 0);
  });

  for (const method of [
    "observeActivePaneItem",
    "observeActiveTextEditor",
    "observeActiveFileTextEditor",
    "observeActiveEmbeddedTextEditor",
  ]) {
    it(`${method} delivers a selection made by the initial callback`, (t) => {
      const workspace = lumine.workspace;
      const pane = workspace.getCenter().getActivePane();
      const first = workspace.buildTextEditor();
      const second = workspace.buildTextEditor();
      pane.activateItem(first);
      const seen = [];
      const observation = workspace[method]((value) => {
        seen.push(value);
        if (value === first) pane.activateItem(second);
      });
      t.after(() => observation.dispose());
      assert.equal(seen.length, 2);
      assert.ok(seen[0] === first && seen[1] === second);
    });
  }

  it("follows a pane activation during initial delivery", (t) => {
    const workspace = lumine.workspace;
    const first = workspace.getCenter().getActivePane();
    const next = first.splitRight({ activate: false });
    const seen = [];
    const observation = workspace.observeActivePane((pane) => {
      seen.push(pane);
      if (pane === first) next.activate();
    });
    t.after(() => observation.dispose());
    assert.equal(seen.length, 2);
    assert.ok(seen[0] === first && seen[1] === next);
  });

  it("does not deliver an obsolete file editor returned after a nested selection", (t) => {
    const workspace = lumine.workspace;
    const pane = workspace.getCenter().getActivePane();
    const notebook = copyableElement();
    const backing = workspace.buildTextEditor();
    t.after(() => backing.destroy());
    const next = workspace.buildTextEditor();
    notebook.getFileTextEditor = () => backing;
    pane.activateItem(notebook);
    let switched = false;
    notebook.getFileTextEditor = () => {
      if (!switched) {
        switched = true;
        pane.activateItem(next);
      }
      return backing;
    };
    const seen = [];
    const observation = workspace.observeActiveFileTextEditor((editor) => seen.push(editor));
    t.after(() => observation.dispose());
    assert.equal(seen.length, 1);
    assert.ok(seen[0] === next);
  });

  it("unsubscribes an active observer when its first callback throws", () => {
    const workspace = lumine.workspace;
    const failure = new Error("Cannot observe selection");
    let calls = 0;
    assert.throws(
      () =>
        workspace.observeActivePaneItem(() => {
          if (++calls === 1) throw failure;
        }),
      (error) => error === failure,
    );
    workspace.getCenter().getActivePane().activateItem(copyableElement());
    assert.equal(calls, 1);
  });

  it("does not subscribe a retired callback to the replacement workspace after reset", (t) => {
    const env = new Environment({ applicationDelegate: lumine.applicationDelegate });
    t.after(() => env.destroy());
    const workspace = env.workspace;
    const seen = [];
    const observation = workspace.observeActivePaneItem((item) => {
      seen.push(item);
      if (seen.length === 1) workspace.reset(env.packages);
    });
    t.after(() => observation.dispose());
    workspace.getCenter().getActivePane().activateItem(copyableElement());
    assert.equal(seen.length, 1);
  });
});
