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

  it("finds attached editors and misses without enumerating panes, tabs or unrelated paths", () => {
    const target = addEditor();
    const other = addEditor(null);
    const embedded = workspace.buildTextEditor();
    const registration = lumine.textEditors.add(embedded, { role: "fragment" });
    try {
      const read = spyOn(other, "getPath").and.callThrough();
      const tabs = spyOn(pane, "getItems").and.callThrough();
      const panes = spyOn(workspace, "getPanes").and.callThrough();
      const enumerate = spyOn(workspace, "getTextEditors").and.callThrough();
      for (let i = 0; i < 50; i++) {
        expect(workspace.getTextEditorsForPath(filePath)).toEqual([target]);
        expect(workspace.getTextEditorsForPath(filePath + i)).toEqual([]);
        expect(workspace.getTextEditorsForBuffer(other.getBuffer())).toEqual([other]);
        expect(workspace.getTextEditorForId(String(target.id))).toBe(target);
      }
      expect(workspace.getTextEditorsForPath(undefined)).toEqual([]);
      expect(workspace.getTextEditorsForBuffer(embedded.getBuffer())).toEqual([]);
      expect(workspace.getTextEditorForId(embedded.id)).toBeUndefined();
      expect(read).not.toHaveBeenCalled();
      expect(tabs).not.toHaveBeenCalled();
      expect(panes).not.toHaveBeenCalled();
      expect(enumerate).not.toHaveBeenCalled();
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
    expect(all()).toEqual([first, second, split]);
    all().reverse();
    expect(all()).toEqual([first, second, split]);
    pane.moveItem(second, 0);
    expect(all()).toEqual([second, first, split]);
    expect(workspace.getTextEditorsForBuffer(first.getBuffer())).toEqual([first, split]);
    pane.moveItemToPane(first, right, 1);
    expect(all()).toEqual([second, split, first]);
    first.destroy();
    expect(workspace.getTextEditorForId(first.id)).toBeUndefined();
    expect(all()).toEqual([second, split]);
    pane.removeItem(second, false);
    expect(workspace.getTextEditorsForBuffer(second.getBuffer())).toEqual([]);
    pane.addItem(second);
    expect(all()).toEqual([second, split]);
  });

  it("distinguishes a lexical alias from exact spelling on each platform", () => {
    const editor = addEditor();
    const alias = path.dirname(filePath) + path.sep + "." + path.sep + path.basename(filePath);
    expect(workspace.getTextEditorsForPath(alias)).toEqual([editor]);
    expect(workspace.getTextEditorsForPath(alias, { exact: true })).toEqual([]);
    expect(workspace.getTextEditorsForPath(filePath.toUpperCase())).toEqual(
      process.platform === "win32" ? [editor] : [],
    );
    expect(workspace.getTextEditorsForPath(filePath.toUpperCase(), { exact: true })).toEqual([]);
  });

  it("chooses the requested view without changing workspace order or implicitly following links", () => {
    const first = addEditor();
    const active = addEditor();
    pane.activateItem(active);
    const other = first.copy();
    const right = pane.splitRight({ items: [other], activate: false });
    const lookup = spyOn(require("node:fs").realpathSync, "native").and.callThrough();
    expect(workspace.getTextEditorForPath(filePath)).toBe(first);
    expect(workspace.getTextEditorForPath(filePath, { pane })).toBe(active);
    expect(workspace.getTextEditorForPath(filePath, { pane: right, resolveSymlinks: true })).toBe(
      other,
    );
    expect(workspace.getTextEditorsForPath(filePath)).toEqual([first, active, other]);
    expect(workspace.getTextEditorForPath(filePath + ".absent")).toBeUndefined();
    expect(
      workspace.getTextEditorForPath(filePath + ".absent", { exact: true, resolveSymlinks: true }),
    ).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("resolves each filesystem alias once even when several splits share it", () => {
    const first = addEditor();
    const split = first.copy();
    const right = pane.splitRight({ items: [split] });
    const physical = filePath + ".physical";
    const resolve = spyOn(require("node:fs").realpathSync, "native").and.callFake((source) =>
      source === filePath ? physical : source,
    );
    const editor = workspace.getTextEditorForPath(physical, { pane: right, resolveSymlinks: true });
    expect(editor).toBe(split);
    expect(resolve.calls.allArgs()).toEqual([[physical], [filePath]]);
  });

  it("indexes a save and subsequent renames before previously registered observers run", async () => {
    jasmine.useRealClock();
    const editor = workspace.buildTextEditor();
    const buffer = editor.getBuffer();
    const observed = [];
    buffer.onDidChangePath(() => {
      observed.push(workspace.getTextEditorsForPath(buffer.getPath()));
    });
    pane.addItem(editor);
    editor.setText("saved");
    await editor.saveAs(filePath);
    expect(workspace.getTextEditorsForPath(filePath)).toEqual([editor]);
    const revision = buffer.getPathRevision();
    await editor.save();
    expect(buffer.getPathRevision()).toBe(revision);
    buffer.setPath(filePath + ".moved");
    expect(workspace.getTextEditorsForPath(filePath)).toEqual([]);
    buffer.setPath(filePath);
    expect(buffer.getPathRevision()).toBe(revision + 2);
    buffer.setPath(null);
    expect(workspace.getTextEditorsForPath(filePath + ".moved")).toEqual([]);
    expect(observed).toEqual([[editor], [editor], [editor], []]);
    expect(workspace.getTextEditorForId(editor.id)).toBe(editor);
  });

  it("finds relative custom paths by exact spelling without resolving against the process directory", () => {
    const editor = addEditor(null);
    const file = {
      getPath: () => "relative.txt",
      existsSync: () => false,
      onDidChange: () => new Disposable(),
    };
    editor.getBuffer().setFile(file);
    const resolve = spyOn(path, "resolve").and.callThrough();
    const found = workspace.getTextEditorsForPath("relative.txt", { exact: true });
    expect(resolve).not.toHaveBeenCalledWith("relative.txt");
    expect(found).toEqual([editor]);
  });

  it("observes a silent asynchronous path change during a move and stops polling after settlement", async () => {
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
      expect(workspace.getTextEditorsForPath(filePath)).toEqual([]);
      expect(workspace.getTextEditorsForPath(target)).toEqual([editor]);
      expect(lumine.project.findBufferForPath(target)).toBe(buffer);
      expect(buffer.getPathRevision()).toBe(before + 1);
    } finally {
      gate.resolve();
      await move;
    }
    const read = spyOn(file, "getPath").and.callThrough();
    expect(workspace.getTextEditorsForPath(target)).toEqual([editor]);
    expect(lumine.project.findBufferForPath(target)).toBe(buffer);
    expect(read).not.toHaveBeenCalled();
  });

  it("releases the last pane during a move without retiring the project's path observer", async () => {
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
      expect(workspace.getTextEditorsForPath(target)).toEqual([editor]);
      right.destroy();
      expect(editor.isDestroyed()).toBeTrue();
      const read = spyOn(file, "getPath").and.callThrough();
      expect(workspace.getTextEditorsForPath(target)).toEqual([]);
      expect(read).not.toHaveBeenCalled();
      name = filePath;
      expect(lumine.project.findBufferForPath(filePath)).toBe(buffer);
      expect(lumine.project.findBufferForPath(target)).toBeUndefined();
    } finally {
      gate.resolve();
      await move;
      buffer.release();
    }
  });

  it("tracks a custom source while its asynchronous move is still settling", async () => {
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
    const changed = jasmine.createSpy("path");
    buffer.onDidChangePath(changed);
    const target = filePath + ".new";
    const move = buffer.relocateFile(target);
    expect(changed).not.toHaveBeenCalled();
    expect(workspace.getTextEditorsForPath(filePath)).toEqual([]);
    expect(workspace.getTextEditorsForPath(target)).toEqual([editor]);
    moving.resolve();
    await move;
    expect(changed).toHaveBeenCalledOnceWith(target);
    name = filePath;
    renamed();
    expect(workspace.getTextEditorsForPath(target)).toEqual([]);
    expect(workspace.getTextEditorsForPath(filePath)).toEqual([editor]);
  });

  it("keeps the editor discoverable after detaching and reattaching a pane", async () => {
    const editor = addEditor();
    const extra = await workspace.detachPane(pane);
    try {
      expect(workspace.paneForItem(editor)).toBe(pane);
      expect(workspace.paneContainerForItem(editor)).toBe(workspace.getCenter());
      expect(workspace.getTextEditorsForPath(filePath)).toEqual([editor]);
    } finally {
      await workspace.attachWindow(extra);
    }
    expect(workspace.getTextEditorsForBuffer(editor.getBuffer())).toEqual([editor]);
  });
});
