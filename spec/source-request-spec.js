const { CompositeDisposable, SourceRequest } = require("lumine");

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
    spyOn(editor, "getText").and.callThrough();
    const current = SourceRequest.capture(editor);
    expect(current()).toBeTrue();
    expect(buffer.onDidApplyChanges).not.toHaveBeenCalled();
    expect(editor.getText).not.toHaveBeenCalled();
    editor.insertText("x");
    expect(current()).toBeFalse();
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
