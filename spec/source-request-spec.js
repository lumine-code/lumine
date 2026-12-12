const path = require("node:path");
const { CompositeDisposable, Disposable, SourceRequest } = require("lumine");

describe("SourceRequest", () => {
  let editor, owner;

  beforeEach(async () => {
    owner = new CompositeDisposable();
    editor = await lumine.workspace.open();
    editor.setText("example");
  });

  afterEach(() => owner.dispose());

  it("keeps its original source when the cursor moves and retires it on disposal", async () => {
    const request = new SourceRequest(editor, owner);
    editor.setCursorBufferPosition([0, 3]);
    expect(await request.wait(Promise.resolve("result"))).toBe("result");
    expect(request.current()).toBeTrue();
    request.dispose();
    expect(request.current()).toBeFalse();
    expect(request.matchesSource()).toBeTrue();
    editor.insertText("x");
    expect(request.matchesSource()).toBeFalse();
  });

  it("can check a deferred action without subscribing or reading the full document", () => {
    const buffer = editor.getBuffer();
    spyOn(buffer, "onDidApplyChanges").and.callThrough();
    spyOn(buffer, "onDidUpdatePath").and.callThrough();
    spyOn(editor, "onDidChangePath").and.callThrough();
    spyOn(editor, "getText").and.callThrough();
    const current = SourceRequest.capture(editor);
    expect(current()).toBeTrue();
    expect(buffer.onDidApplyChanges).not.toHaveBeenCalled();
    expect(buffer.onDidUpdatePath).not.toHaveBeenCalled();
    expect(editor.onDidChangePath).not.toHaveBeenCalled();
    expect(editor.getText).not.toHaveBeenCalled();
    editor.insertText("x");
    expect(current()).toBeFalse();
  });

  it("does not revive a deferred action or completed result after a round-trip rename", async () => {
    const buffer = editor.getBuffer();
    const original = path.join(lumine.getConfigDirPath(), "source.txt");
    buffer.setPath(original);
    const matches = SourceRequest.capture(editor);
    const completed = new SourceRequest(editor, owner);
    expect(await completed.wait(Promise.resolve("ready"))).toBe("ready");
    completed.dispose();
    buffer.setPath(original);
    expect(matches()).toBeTrue();
    expect(completed.matchesSource()).toBeTrue();

    const pending = new SourceRequest(editor, owner);
    const result = pending.wait(new Promise(() => {}));
    buffer.setPath(original + ".renamed");
    buffer.setPath(original);
    expect(await result).toBeNull();
    expect(pending.signal.aborted).toBeTrue();
    expect(editor.getPath()).toBe(original);
    expect(matches()).toBeFalse();
    expect(completed.matchesSource()).toBeFalse();
    expect(pending.matchesSource()).toBeFalse();
    expect(SourceRequest.capture(editor)()).toBeTrue();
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
      expect(request.current()).toBeFalse();
      name = original;
      expect(request.current()).toBeFalse();
    } finally {
      gate.resolve();
      await move;
    }
    expect(request.matchesSource()).toBeFalse();
  });

  it("checks the revision even before a transaction publishes its change events", () => {
    const request = new SourceRequest(editor, owner);
    editor.getBuffer().transact(() => {
      editor.insertText("x");
      expect(request.signal.aborted).toBeFalse();
      expect(request.current()).toBeFalse();
    });
  });

  it("releases pending waits on edit even if the provider ignores its signal", async () => {
    const request = new SourceRequest(editor, owner);
    const provider = Promise.withResolvers();
    const result = request.wait(provider.promise);
    editor.insertText("x");
    expect(request.signal.aborted).toBeTrue();
    expect(await result).toBeNull();
    provider.reject(new Error("late error"));
    expect(await request.wait("late result")).toBeNull();
  });

  it("propagates provider failures while the request is live", async () => {
    const request = new SourceRequest(editor, owner);
    const error = new Error("provider failed");
    await expectAsync(request.wait(Promise.reject(error))).toBeRejectedWith(error);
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
    expect(editor.getText()).toBe("example");
    expect(request.signal.aborted).toBeTrue();
  });

  it("cancels work on owner disposal and refuses to start new waits for it", async () => {
    const request = new SourceRequest(editor, owner);
    const aborted = jasmine.createSpy("aborted");
    request.signal.addEventListener("abort", aborted);
    const result = request.wait(new Promise(() => {}));
    owner.dispose();
    request.dispose();
    expect(await result).toBeNull();
    expect(aborted).toHaveBeenCalledTimes(1);
    expect(request.current()).toBeFalse();
    expect(new SourceRequest(editor, owner).signal.aborted).toBeTrue();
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
    expect(anchored.current()).toBeTrue();
    expect(matchesTab()).toBeTrue();
    pane.moveItemToPane(other, destination);
    expect(anchored.signal.aborted).toBeTrue();
    expect(anchored.current()).toBeFalse();
    expect(matchesTab()).toBeFalse();
    expect(documentRequest.current()).toBeTrue();
  });
});
