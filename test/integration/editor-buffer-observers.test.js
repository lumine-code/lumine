const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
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

  it("uses a single change observer for splits and picks the current live view", async (t) => {
    const left = await workspace.open();
    const right = left.copy();
    const other = pane.splitRight({ items: [right], activate: false });
    const changes = [];
    const registrations = [];
    observe((buffer, getEditor, getEditors) => {
      registrations.push({ buffer, getEditor, getEditors });
      return buffer.onDidChangeText(() => changes.push(getEditor()));
    });
    assert.equal(registrations.length, 1);
    const { getEditor, getEditors } = registrations[0];
    assert.deepEqual(getEditors(), [left, right]);
    getEditors().pop();
    assert.deepEqual(getEditors(), [left, right]);
    const enumerate = t.mock.method(workspace, "getTextEditors");
    pane.activate();
    left.insertText("a");
    other.activate();
    right.insertText("b");
    assert.deepEqual(changes, [left, right]);
    assert.ok(!(enumerate.mock.callCount() > 0));
    left.destroy();
    assert.equal(getEditor(), right);
    assert.deepEqual(getEditors(), [right]);
    right.destroy();
    assert.equal(getEditor(), null);
    assert.deepEqual(getEditors(), []);
  });

  it("shares discovery and releases each consumer independently", async (t) => {
    const editor = await workspace.open();
    const discover = t.mock.method(workspace, "observeTextEditors");
    const destroy = t.mock.method(editor, "onDidDestroy");
    const a = t.mock.fn();
    const b = t.mock.fn();
    let first, second;
    const owner = observe((buffer, getEditor) => {
      first = getEditor;
      return new Disposable(a);
    });
    observe((buffer, getEditor) => {
      second = getEditor;
      return new Disposable(b);
    });
    assert.equal(discover.mock.callCount(), 1);
    assert.equal(destroy.mock.callCount(), 1);
    owner.dispose();
    assert.equal(first(), null);
    assert.equal(second(), editor);
    assert.equal(a.mock.callCount(), 1);
    assert.ok(!(b.mock.callCount() > 0));
    editor.destroy();
    assert.equal(a.mock.callCount(), 1);
    assert.equal(b.mock.callCount(), 1);
  });

  it("releases the last view of a retained buffer and observes its next editor anew", async (t) => {
    const first = await workspace.open();
    const buffer = first.getBuffer();
    buffer.retain();
    try {
      const release = t.mock.fn();
      const owners = [];
      observe((observed, getEditor) => {
        assert.equal(observed, buffer);
        owners.push(getEditor);
        return new Disposable(release);
      });
      pane.removeItem(first, false);
      pane.addItem(first);
      assert.equal(owners.length, 1);
      first.destroy();
      assert.equal(release.mock.callCount(), 1);
      assert.equal(buffer.isDestroyed(), false);
      const second = workspace.buildTextEditor({ buffer });
      pane.addItem(second);
      assert.equal(owners.length, 2);
      assert.equal(owners[0](), null);
      assert.equal(owners[1](), second);
    } finally {
      buffer.release();
    }
  });

  it("retains one observation when a pane moves between windows", async (t) => {
    const editor = await workspace.open();
    const started = t.mock.fn();
    const released = t.mock.fn();
    observe((buffer, getEditor) => {
      started(getEditor());
      return new Disposable(released);
    });
    const extra = await workspace.detachPane(workspace.paneForItem(editor));
    try {
      assert.deepEqual(
        started.mock.calls.map((call) => call.arguments),
        [[editor]],
      );
      assert.ok(!(released.mock.callCount() > 0));
    } finally {
      await workspace.attachWindow(extra);
    }
    assert.deepEqual(
      started.mock.calls.map((call) => call.arguments),
      [[editor]],
    );
    assert.ok(!(released.mock.callCount() > 0));
  });

  it("releases a resource returned after its owner stopped observing a new buffer", async (t) => {
    const release = t.mock.fn();
    const owner = observe(() => {
      owner.dispose();
      return new Disposable(release);
    });
    await workspace.open();
    assert.equal(release.mock.callCount(), 1);
    await workspace.open();
    assert.equal(release.mock.callCount(), 1);
  });

  it("retires every consumer before a cleanup can add another editor", async () => {
    const Observers = require("../../src/editor-buffer-observers");
    const group = new Observers(workspace);
    await workspace.open();
    const deliveries = [];
    let remaining;
    group.observe(
      () =>
        new Disposable(() => {
          assert.equal(remaining(), null);
          pane.addItem(workspace.buildTextEditor());
        }),
    );
    group.observe((buffer, getEditor) => {
      remaining = getEditor;
      deliveries.push(buffer);
    });
    group.dispose();
    assert.equal(deliveries.length, 1);
  });

  it("binds discovery to the new workspace emitter after reset", async (t) => {
    const first = await workspace.open();
    const release = t.mock.fn();
    const before = t.mock.fn(() => new Disposable(release));
    const old = observe(before);
    workspace.reset(lumine.packages);
    workspace.initialize({ configDirPath: lumine.getConfigDirPath() });
    assert.equal(first.isDestroyed(), true);
    assert.equal(old.disposed, true);
    assert.equal(release.mock.callCount(), 1);
    const after = t.mock.fn();
    observe(after);
    old.dispose();
    const second = workspace.buildTextEditor();
    workspace.getCenter().getActivePane().addItem(second);
    assert.equal(before.mock.callCount(), 1);
    assert.equal(after.mock.callCount(), 1);
    assert.equal(after.mock.calls.at(0).arguments[0], second.getBuffer());
  });

  it("reports failed cleanup after restoring a usable workspace", async (t) => {
    const first = await workspace.open();
    const failure = new Error("observer cleanup failed");
    observe(
      () =>
        new Disposable(() => {
          throw failure;
        }),
    );
    const release = t.mock.fn();
    observe(() => new Disposable(release));
    assert.throws(
      () => workspace.reset(lumine.packages),
      (thrown) => require("node:util").isDeepStrictEqual(thrown, failure),
    );
    workspace.initialize({ configDirPath: lumine.getConfigDirPath() });
    assert.equal(first.isDestroyed(), true);
    assert.equal(release.mock.callCount(), 1);
    const after = t.mock.fn();
    observe(after);
    workspace.getCenter().getActivePane().addItem(workspace.buildTextEditor());
    assert.equal(after.mock.callCount(), 1);
  });

  it("does not deliver a retired editor from the initial snapshot", async () => {
    const first = await workspace.open();
    const second = await workspace.open();
    const seen = [];
    observe((buffer, getEditor) => {
      seen.push(getEditor());
      if (buffer === first.getBuffer()) second.destroy();
    });
    assert.deepEqual(seen, [first]);
  });

  it("releases a resource returned after its last editor closed synchronously", async (t) => {
    const editor = await workspace.open();
    const release = t.mock.fn();
    observe(() => {
      editor.destroy();
      return new Disposable(release);
    });
    assert.equal(release.mock.callCount(), 1);
    subscriptions.dispose();
    assert.equal(release.mock.callCount(), 1);
  });

  it("keeps earlier observers alive and unwinds a failed initial registration", async (t) => {
    const first = await workspace.open();
    await workspace.open();
    const seen = [];
    observe((buffer) => {
      seen.push(buffer);
    });
    const release = t.mock.fn();
    const failure = new Error("failed setup");
    assert.throws(
      () =>
        observe((buffer) => {
          if (buffer === first.getBuffer()) return new Disposable(release);
          throw failure;
        }),
      (thrown) => require("node:util").isDeepStrictEqual(thrown, failure),
    );
    assert.equal(release.mock.callCount(), 1);
    await workspace.open();
    assert.equal(seen.length, 3);
  });

  it("does not deliver an addition copied before another observer disposes the registration", async () => {
    let later;
    const seen = [];
    observe(() => later.dispose());
    later = observe((buffer) => {
      seen.push(buffer);
    });
    await workspace.open();
    assert.deepEqual(seen, []);
  });
});
