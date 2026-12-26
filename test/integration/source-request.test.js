const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { CompositeDisposable, Disposable, SourceRequest } = require("lumine");

describe("SourceRequest", () => {
  let editor, owner;

  beforeEach(async () => {
    owner = new CompositeDisposable();
    editor = await lumine.workspace.open();
    editor.setText("example");
  });

  afterEach(() => {
    return owner.dispose();
  });

  it("keeps its original source when the cursor moves and retires it on disposal", async () => {
    const request = new SourceRequest(editor, owner);
    editor.setCursorBufferPosition([0, 3]);
    assert.equal(await request.wait(Promise.resolve("result")), "result");
    assert.equal(request.current(), true);
    request.dispose();
    assert.equal(request.current(), false);
    assert.equal(request.matchesSource(), true);
    editor.insertText("x");
    assert.equal(request.matchesSource(), false);
  });

  it("can check a deferred action without subscribing or reading the full document", (t) => {
    const buffer = editor.getBuffer();
    t.mock.method(buffer, "onDidApplyChanges");
    t.mock.method(buffer, "onDidUpdatePath");
    t.mock.method(editor, "onDidChangePath");
    t.mock.method(editor, "getText");
    const current = SourceRequest.capture(editor);
    assert.equal(current(), true);
    assert.equal(buffer.onDidApplyChanges.mock.callCount(), 0);
    assert.equal(buffer.onDidUpdatePath.mock.callCount(), 0);
    assert.equal(editor.onDidChangePath.mock.callCount(), 0);
    assert.equal(editor.getText.mock.callCount(), 0);
    editor.insertText("x");
    assert.equal(current(), false);
  });

  it("does not revive a deferred action or completed result after a round-trip rename", async () => {
    const buffer = editor.getBuffer();
    const original = path.join(lumine.getConfigDirPath(), "source.txt");
    buffer.setPath(original);
    const matches = SourceRequest.capture(editor);
    const completed = new SourceRequest(editor, owner);
    assert.equal(await completed.wait(Promise.resolve("ready")), "ready");
    completed.dispose();
    buffer.setPath(original);
    assert.equal(matches(), true);
    assert.equal(completed.matchesSource(), true);

    const pending = new SourceRequest(editor, owner);
    const result = pending.wait(new Promise(() => {}));
    buffer.setPath(original + ".renamed");
    buffer.setPath(original);
    assert.equal(await result, null);
    assert.equal(pending.signal.aborted, true);
    assert.equal(editor.getPath(), original);
    assert.equal(matches(), false);
    assert.equal(completed.matchesSource(), false);
    assert.equal(pending.matchesSource(), false);
    assert.equal(SourceRequest.capture(editor)(), true);
  });

  it("checks a custom file's path revision before the move publishes a path event", async () => {
    const buffer = editor.getBuffer();
    const original = path.join(lumine.getConfigDirPath(), "source.txt");
    const gate = Promise.withResolvers();
    let name = original;
    buffer.setFile({
      getPath: () => name,
      setPath: () => gate.promise,
      existsSync: () => false,
      onDidChange: () => new Disposable(),
    });
    const request = new SourceRequest(editor, owner);
    const move = buffer.relocateFile(original + ".moving");
    try {
      name = original + ".moving";
      assert.equal(request.current(), false);
      name = original;
      assert.equal(request.current(), false);
    } finally {
      gate.resolve();
      await move;
    }
    assert.equal(request.matchesSource(), false);
  });

  it("checks the revision even before a transaction publishes its change events", () => {
    const request = new SourceRequest(editor, owner);
    editor.getBuffer().transact(() => {
      editor.insertText("x");
      assert.equal(request.signal.aborted, false);
      assert.equal(request.current(), false);
    });
  });

  it("releases pending waits on edit even if the provider ignores its signal", async () => {
    const request = new SourceRequest(editor, owner);
    const provider = Promise.withResolvers();
    const result = request.wait(provider.promise);
    editor.insertText("x");
    assert.equal(request.signal.aborted, true);
    assert.equal(await result, null);
    provider.reject(new Error("late error"));
    assert.equal(await request.wait("late result"), null);
  });

  it("propagates provider failures while the request is live", async () => {
    const request = new SourceRequest(editor, owner);
    const error = new Error("provider failed");
    await assert.rejects(request.wait(Promise.reject(error)), (thrown) => thrown === error);
  });

  it("cancels a provider when a transaction advances the revision but restores the text", () => {
    const request = new SourceRequest(editor, owner);
    const buffer = editor.getBuffer();
    buffer.transact(() => {
      buffer.insert([0, 0], "x");
      buffer.delete([
        [0, 0],
        [0, 1],
      ]);
    });
    assert.equal(editor.getText(), "example");
    assert.equal(request.signal.aborted, true);
  });

  it("cancels work on owner disposal and refuses to start new waits for it", async (t) => {
    const request = new SourceRequest(editor, owner);
    const aborted = t.mock.fn();
    request.signal.addEventListener("abort", aborted);
    const result = request.wait(new Promise(() => {}));
    owner.dispose();
    request.dispose();
    assert.equal(await result, null);
    assert.equal(aborted.mock.callCount(), 1);
    assert.equal(request.current(), false);
    assert.equal(new SourceRequest(editor, owner).signal.aborted, true);
  });

  it("cancels only the presentation-bound request when the hosting tab moves", () => {
    const pane = lumine.workspace.paneForItem(editor);
    const window = pane.getContainer().getWindow();
    const other = lumine.workspace.buildTextEditor();
    pane.addItem(other);
    const documentRequest = new SourceRequest(editor, owner);
    const anchored = new SourceRequest(editor, owner, { item: other, pane, window });
    const matchesTab = SourceRequest.capture(editor, { item: other, pane, window });
    const destination = pane.splitRight();
    assert.equal(anchored.current(), true);
    assert.equal(matchesTab(), true);
    pane.moveItemToPane(other, destination);
    assert.equal(anchored.signal.aborted, true);
    assert.equal(anchored.current(), false);
    assert.equal(matchesTab(), false);
    assert.equal(documentRequest.current(), true);
  });
});
