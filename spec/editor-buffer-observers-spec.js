const { CompositeDisposable, Disposable } = require("lumine");

describe("Workspace.observeTextEditorBuffers", () => {
  let workspace, pane, subscriptions;

  beforeEach(() => {
    workspace = lumine.workspace;
    pane = workspace.getCenter().getActivePane();
    subscriptions = new CompositeDisposable();
  });

  afterEach(() => subscriptions.dispose());

  function observe(callback) {
    const subscription = workspace.observeTextEditorBuffers(callback);
    subscriptions.add(subscription);
    return subscription;
  }

  it("uses a single change observer for splits and picks the current live view", async () => {
    const left = await workspace.open();
    const right = left.copy();
    const other = pane.splitRight({ items: [right], activate: false });
    const changes = [];
    const registrations = [];
    observe((buffer, getEditor, getEditors) => {
      registrations.push({ buffer, getEditor, getEditors });
      return buffer.onDidChangeText(() => changes.push(getEditor()));
    });
    expect(registrations).toHaveSize(1);
    const { getEditor, getEditors } = registrations[0];
    expect(getEditors()).toEqual([left, right]);
    getEditors().pop();
    expect(getEditors()).toEqual([left, right]);
    const enumerate = spyOn(workspace, "getTextEditors").and.callThrough();
    pane.activate();
    left.insertText("a");
    other.activate();
    right.insertText("b");
    expect(changes).toEqual([left, right]);
    expect(enumerate).not.toHaveBeenCalled();
    left.destroy();
    expect(getEditor()).toBe(right);
    expect(getEditors()).toEqual([right]);
    right.destroy();
    expect(getEditor()).toBeNull();
    expect(getEditors()).toEqual([]);
  });

  it("shares discovery and releases each consumer independently", async () => {
    const editor = await workspace.open();
    const discover = spyOn(workspace, "observeTextEditors").and.callThrough();
    const destroy = spyOn(editor, "onDidDestroy").and.callThrough();
    const a = jasmine.createSpy("first");
    const b = jasmine.createSpy("second");
    let first, second;
    const owner = observe((buffer, getEditor) => {
      first = getEditor;
      return new Disposable(a);
    });
    observe((buffer, getEditor) => {
      second = getEditor;
      return new Disposable(b);
    });
    expect(discover).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
    owner.dispose();
    expect(first()).toBeNull();
    expect(second()).toBe(editor);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
    editor.destroy();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("releases the last view of a retained buffer and observes its next editor anew", async () => {
    const first = await workspace.open();
    const buffer = first.getBuffer();
    buffer.retain();
    try {
      const release = jasmine.createSpy("release");
      const owners = [];
      observe((observed, getEditor) => {
        expect(observed).toBe(buffer);
        owners.push(getEditor);
        return new Disposable(release);
      });
      pane.removeItem(first, false);
      pane.addItem(first);
      expect(owners).toHaveSize(1);
      first.destroy();
      expect(release).toHaveBeenCalledTimes(1);
      expect(buffer.isDestroyed()).toBeFalse();
      const second = workspace.buildTextEditor({ buffer });
      pane.addItem(second);
      expect(owners).toHaveSize(2);
      expect(owners[0]()).toBeNull();
      expect(owners[1]()).toBe(second);
    } finally {
      buffer.release();
    }
  });

  it("retains one observation when a pane moves between windows", async () => {
    const editor = await workspace.open();
    const started = jasmine.createSpy("started");
    const released = jasmine.createSpy("released");
    observe((buffer, getEditor) => {
      started(getEditor());
      return new Disposable(released);
    });
    const extra = await workspace.detachPane(workspace.paneForItem(editor));
    try {
      expect(started).toHaveBeenCalledOnceWith(editor);
      expect(released).not.toHaveBeenCalled();
    } finally {
      await workspace.attachWindow(extra);
    }
    expect(started).toHaveBeenCalledOnceWith(editor);
    expect(released).not.toHaveBeenCalled();
  });

  it("releases a resource returned after its owner stopped observing a new buffer", async () => {
    const release = jasmine.createSpy("release");
    const owner = observe(() => {
      owner.dispose();
      return new Disposable(release);
    });
    await workspace.open();
    expect(release).toHaveBeenCalledTimes(1);
    await workspace.open();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("retires every consumer before a cleanup can add another editor", async () => {
    const Observers = require("../src/editor-buffer-observers");
    const group = new Observers(workspace);
    await workspace.open();
    const deliveries = [];
    let remaining;
    group.observe(
      () =>
        new Disposable(() => {
          expect(remaining()).toBeNull();
          pane.addItem(workspace.buildTextEditor());
        }),
    );
    group.observe((buffer, getEditor) => {
      remaining = getEditor;
      deliveries.push(buffer);
    });
    group.dispose();
    expect(deliveries).toHaveSize(1);
  });

  it("binds discovery to the new workspace emitter after reset", async () => {
    const first = await workspace.open();
    const release = jasmine.createSpy("release");
    const before = jasmine.createSpy("before reset").and.callFake(() => new Disposable(release));
    const old = observe(before);
    workspace.reset(lumine.packages);
    workspace.initialize({ configDirPath: lumine.getConfigDirPath() });
    expect(first.isDestroyed()).toBeTrue();
    expect(old.disposed).toBeTrue();
    expect(release).toHaveBeenCalledTimes(1);
    const after = jasmine.createSpy("after reset");
    observe(after);
    old.dispose();
    const second = workspace.buildTextEditor();
    workspace.getCenter().getActivePane().addItem(second);
    expect(before).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1);
    expect(after.calls.first().args[0]).toBe(second.getBuffer());
  });

  it("reports failed cleanup after restoring a usable workspace", async () => {
    const first = await workspace.open();
    const failure = new Error("observer cleanup failed");
    observe(
      () =>
        new Disposable(() => {
          throw failure;
        }),
    );
    const release = jasmine.createSpy("release");
    observe(() => new Disposable(release));
    expect(() => workspace.reset(lumine.packages)).toThrow(failure);
    workspace.initialize({ configDirPath: lumine.getConfigDirPath() });
    expect(first.isDestroyed()).toBeTrue();
    expect(release).toHaveBeenCalledTimes(1);
    const after = jasmine.createSpy("after reset");
    observe(after);
    workspace.getCenter().getActivePane().addItem(workspace.buildTextEditor());
    expect(after).toHaveBeenCalledTimes(1);
  });

  it("does not deliver a retired editor from the initial snapshot", async () => {
    const first = await workspace.open();
    const second = await workspace.open();
    const seen = [];
    observe((buffer, getEditor) => {
      seen.push(getEditor());
      if (buffer === first.getBuffer()) second.destroy();
    });
    expect(seen).toEqual([first]);
  });

  it("releases a resource returned after its last editor closed synchronously", async () => {
    const editor = await workspace.open();
    const release = jasmine.createSpy("release");
    observe(() => {
      editor.destroy();
      return new Disposable(release);
    });
    expect(release).toHaveBeenCalledTimes(1);
    subscriptions.dispose();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("keeps earlier observers alive and unwinds a failed initial registration", async () => {
    const first = await workspace.open();
    await workspace.open();
    const seen = [];
    observe((buffer) => {
      seen.push(buffer);
    });
    const release = jasmine.createSpy("release");
    const failure = new Error("failed setup");
    expect(() =>
      observe((buffer) => {
        if (buffer === first.getBuffer()) return new Disposable(release);
        throw failure;
      }),
    ).toThrow(failure);
    expect(release).toHaveBeenCalledTimes(1);
    await workspace.open();
    expect(seen).toHaveSize(3);
  });

  it("does not deliver an addition copied before another observer disposes the registration", async () => {
    let later;
    const seen = [];
    observe(() => later.dispose());
    later = observe((buffer) => {
      seen.push(buffer);
    });
    await workspace.open();
    expect(seen).toEqual([]);
  });
});
