const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const { Disposable } = require("lumine");

describe("Workspace editor lookup", () => {
  let workspace, pane, filePath;

  beforeEach(() => {
    workspace = lumine.workspace;
    pane = workspace.getCenter().getActivePane();
    filePath = path.join(lumine.getConfigDirPath(), "indexed.txt");
  });

  function addEditor(target = filePath) {
    const editor = workspace.buildTextEditor();
    if (target) editor.getBuffer().setPath(target);
    pane.addItem(editor);
    return editor;
  }

  it("finds attached editors and misses without enumerating panes, tabs or unrelated paths", (t) => {
    const target = addEditor();
    const other = addEditor(null);
    const embedded = workspace.buildTextEditor();
    const registration = lumine.textEditors.add(embedded, { role: "fragment" });
    try {
      const read = t.mock.method(other, "getPath");
      const tabs = t.mock.method(pane, "getItems");
      const panes = t.mock.method(workspace, "getPanes");
      const enumerate = t.mock.method(workspace, "getTextEditors");
      for (let i = 0; i < 50; i++) {
        assert.deepEqual(workspace.getTextEditorsForPath(filePath), [target]);
        assert.deepEqual(workspace.getTextEditorsForPath(filePath + i), []);
        assert.deepEqual(workspace.getTextEditorsForBuffer(other.getBuffer()), [other]);
        assert.equal(workspace.getTextEditorForId(String(target.id)), target);
      }
      assert.deepEqual(workspace.getTextEditorsForPath(undefined), []);
      assert.deepEqual(workspace.getTextEditorsForBuffer(embedded.getBuffer()), []);
      assert.equal(workspace.getTextEditorForId(embedded.id), undefined);
      assert.equal(read.mock.callCount(), 0);
      assert.equal(tabs.mock.callCount(), 0);
      assert.equal(panes.mock.callCount(), 0);
      assert.equal(enumerate.mock.callCount(), 0);
    } finally {
      registration.dispose();
      embedded.destroy();
    }
  });

  it("separates path equality from buffer identity and preserves layout order", () => {
    const first = addEditor();
    const second = addEditor();
    const split = first.copy();
    const right = pane.splitRight({ items: [split] });
    const all = () => workspace.getTextEditorsForPath(filePath);
    assert.deepEqual(all(), [first, second, split]);
    all().reverse();
    assert.deepEqual(all(), [first, second, split]);
    pane.moveItem(second, 0);
    assert.deepEqual(all(), [second, first, split]);
    assert.deepEqual(workspace.getTextEditorsForBuffer(first.getBuffer()), [first, split]);
    pane.moveItemToPane(first, right, 1);
    assert.deepEqual(all(), [second, split, first]);
    first.destroy();
    assert.equal(workspace.getTextEditorForId(first.id), undefined);
    assert.deepEqual(all(), [second, split]);
    pane.removeItem(second, false);
    assert.deepEqual(workspace.getTextEditorsForBuffer(second.getBuffer()), []);
    pane.addItem(second);
    assert.deepEqual(all(), [second, split]);
  });

  it("keeps the surviving split indexed after its first view closes and the file moves", () => {
    const original = workspace.buildTextEditor();
    const buffer = original.getBuffer();
    buffer.setPath(filePath);
    pane.addItem(original);
    const split = original.copy();
    pane.splitRight({ items: [split] });
    const id = original.id;
    buffer.retain();
    try {
      original.destroy();
      const moved = filePath + ".moved";
      buffer.setPath(moved);
      assert.equal(workspace.getTextEditorForId(id), undefined);
      assert.equal(workspace.getTextEditorsForPath(filePath).length, 0);
      for (const results of [
        workspace.getTextEditorsForPath(moved),
        workspace.getTextEditorsForPath(moved, { exact: true }),
        workspace.getTextEditorsForBuffer(buffer),
      ]) {
        assert.equal(results.length, 1);
        assert.ok(results[0] === split, "lookup follows only the live split");
      }
      split.destroy();
      assert.equal(workspace.getTextEditorsForBuffer(buffer).length, 0);
      buffer.setPath(filePath);
      assert.equal(workspace.getTextEditorsForPath(moved).length, 0);
      assert.equal(workspace.getTextEditorsForPath(filePath).length, 0);
    } finally {
      buffer.release();
    }
  });

  it("distinguishes a lexical alias from exact spelling on each platform", () => {
    const editor = addEditor();
    const alias = path.dirname(filePath) + path.sep + "." + path.sep + path.basename(filePath);
    assert.deepEqual(workspace.getTextEditorsForPath(alias), [editor]);
    assert.deepEqual(workspace.getTextEditorsForPath(alias, { exact: true }), []);
    assert.deepEqual(
      workspace.getTextEditorsForPath(filePath.toUpperCase()),
      process.platform === "win32" ? [editor] : [],
    );
    assert.deepEqual(workspace.getTextEditorsForPath(filePath.toUpperCase(), { exact: true }), []);
  });

  it("chooses the requested view without changing workspace order or implicitly following links", (t) => {
    const first = addEditor();
    const active = addEditor();
    pane.activateItem(active);
    const other = first.copy();
    const right = pane.splitRight({ items: [other], activate: false });
    const lookup = t.mock.method(require("node:fs").realpathSync, "native");
    assert.equal(workspace.getTextEditorForPath(filePath), first);
    assert.equal(workspace.getTextEditorForPath(filePath, { pane }), active);
    assert.equal(
      workspace.getTextEditorForPath(filePath, { pane: right, resolveSymlinks: true }),
      other,
    );
    assert.deepEqual(workspace.getTextEditorsForPath(filePath), [first, active, other]);
    assert.equal(workspace.getTextEditorForPath(filePath + ".absent"), undefined);
    assert.equal(
      workspace.getTextEditorForPath(filePath + ".absent", { exact: true, resolveSymlinks: true }),
      undefined,
    );
    assert.equal(lookup.mock.callCount(), 0);
  });

  it("resolves each filesystem alias once even when several splits share it", (t) => {
    const first = addEditor();
    const split = first.copy();
    const right = pane.splitRight({ items: [split] });
    const physical = filePath + ".physical";
    const resolve = t.mock.method(require("node:fs").realpathSync, "native", (source) =>
      source === filePath ? physical : source,
    );
    const editor = workspace.getTextEditorForPath(physical, { pane: right, resolveSymlinks: true });
    assert.equal(editor, split);
    assert.deepEqual(globalThis.callArgs(resolve), [[physical], [filePath]]);
  });

  it("indexes a save and subsequent renames before previously registered observers run", async () => {
    const editor = workspace.buildTextEditor();
    const buffer = editor.getBuffer();
    const observed = [];
    buffer.onDidChangePath(() => {
      observed.push(workspace.getTextEditorsForPath(buffer.getPath()));
    });
    pane.addItem(editor);
    editor.setText("saved");
    await editor.saveAs(filePath);
    assert.deepEqual(workspace.getTextEditorsForPath(filePath), [editor]);
    const revision = buffer.getPathRevision();
    await editor.save();
    assert.equal(buffer.getPathRevision(), revision);
    buffer.setPath(filePath + ".moved");
    assert.deepEqual(workspace.getTextEditorsForPath(filePath), []);
    buffer.setPath(filePath);
    assert.equal(buffer.getPathRevision(), revision + 2);
    buffer.setPath(null);
    assert.deepEqual(workspace.getTextEditorsForPath(filePath + ".moved"), []);
    assert.deepEqual(observed, [[editor], [editor], [editor], []]);
    assert.equal(workspace.getTextEditorForId(editor.id), editor);
  });

  it("finds relative custom paths by exact spelling without resolving against the process directory", (t) => {
    const editor = addEditor(null);
    const file = {
      getPath: () => "relative.txt",
      existsSync: () => false,
      onDidChange: () => new Disposable(),
    };
    editor.getBuffer().setFile(file);
    const resolve = t.mock.method(path, "resolve");
    const found = workspace.getTextEditorsForPath("relative.txt", { exact: true });
    assert.ok(
      !resolve.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["relative.txt"])),
    );
    assert.deepEqual(found, [editor]);
  });

  it("observes a silent asynchronous path change during a move and stops polling after settlement", async (t) => {
    const gate = Promise.withResolvers();
    const moved = Promise.withResolvers();
    let name = filePath;
    const editor = addEditor(null);
    const buffer = editor.getBuffer();
    const file = {
      getPath: () => name,
      async setPath(target) {
        await Promise.resolve();
        name = target;
        moved.resolve();
        await gate.promise;
      },
      existsSync: () => false,
      onDidChange: () => new Disposable(),
    };
    buffer.setFile(file);
    lumine.project.addBuffer(buffer);
    const before = buffer.getPathRevision();
    const target = filePath + ".delayed";
    const move = buffer.relocateFile(target);
    try {
      await moved.promise;
      assert.deepEqual(workspace.getTextEditorsForPath(filePath), []);
      assert.deepEqual(workspace.getTextEditorsForPath(target), [editor]);
      assert.equal(lumine.project.findBufferForPath(target), buffer);
      assert.equal(buffer.getPathRevision(), before + 1);
    } finally {
      gate.resolve();
      await move;
    }
    const read = t.mock.method(file, "getPath");
    assert.deepEqual(workspace.getTextEditorsForPath(target), [editor]);
    assert.equal(lumine.project.findBufferForPath(target), buffer);
    assert.equal(read.mock.callCount(), 0);
  });

  it("releases the last pane during a move without retiring the project's path observer", async (t) => {
    const gate = Promise.withResolvers();
    const editor = workspace.buildTextEditor();
    const buffer = editor.getBuffer().retain();
    let name = filePath;
    const file = {
      getPath: () => name,
      setPath: () => gate.promise,
      existsSync: () => false,
      onDidChange: () => new Disposable(),
    };
    buffer.setFile(file);
    lumine.project.addBuffer(buffer);
    const target = filePath + ".moved";
    const move = buffer.relocateFile(target);
    try {
      const right = pane.splitRight({ items: [editor] });
      name = target;
      assert.deepEqual(workspace.getTextEditorsForPath(target), [editor]);
      right.destroy();
      assert.equal(editor.isDestroyed(), true);
      const read = t.mock.method(file, "getPath");
      assert.deepEqual(workspace.getTextEditorsForPath(target), []);
      assert.equal(read.mock.callCount(), 0);
      name = filePath;
      assert.equal(lumine.project.findBufferForPath(filePath), buffer);
      assert.equal(lumine.project.findBufferForPath(target), undefined);
    } finally {
      gate.resolve();
      await move;
      buffer.release();
    }
  });

  it("tracks a custom source while its asynchronous move is still settling", async (t) => {
    const moving = Promise.withResolvers();
    let name = filePath,
      renamed;
    const editor = addEditor(null);
    const buffer = editor.getBuffer();
    buffer.setFile({
      getPath: () => name,
      setPath(target) {
        name = target;
        renamed();
        return moving.promise;
      },
      existsSync: () => false,
      onDidRename(fn) {
        renamed = fn;
        return new Disposable();
      },
    });
    const changed = t.mock.fn();
    buffer.onDidChangePath(changed);
    const target = filePath + ".new";
    const move = buffer.relocateFile(target);
    assert.equal(changed.mock.callCount(), 0);
    assert.deepEqual(workspace.getTextEditorsForPath(filePath), []);
    assert.deepEqual(workspace.getTextEditorsForPath(target), [editor]);
    moving.resolve();
    await move;
    assert.deepEqual(globalThis.callArgs(changed), [[target]]);
    name = filePath;
    renamed();
    assert.deepEqual(workspace.getTextEditorsForPath(target), []);
    assert.deepEqual(workspace.getTextEditorsForPath(filePath), [editor]);
  });

  it("keeps the editor discoverable after detaching and reattaching a pane", async () => {
    const editor = addEditor();
    const extra = await workspace.detachPane(pane);
    try {
      assert.equal(workspace.paneForItem(editor), pane);
      assert.equal(workspace.paneContainerForItem(editor), workspace.getCenter());
      assert.deepEqual(workspace.getTextEditorsForPath(filePath), [editor]);
    } finally {
      await workspace.attachWindow(extra);
    }
    assert.deepEqual(workspace.getTextEditorsForBuffer(editor.getBuffer()), [editor]);
  });
});
