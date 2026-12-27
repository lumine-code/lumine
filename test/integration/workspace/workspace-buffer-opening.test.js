"use strict";

const assert = require("node:assert/strict");
const { it } = require("node:test");
const TextBuffer = require("../../../src/buffer/text-buffer");
const TextFileProbe = require("../../../src/workspace/items/text-file-probe");

it("calls package openers synchronously once initial activation is complete", async (t) => {
  const { workspace, packages } = lumine;
  const activation = Promise.withResolvers();
  const item = {};
  const uri = "test://ready";
  const opener = t.mock.fn((value) => (value === uri ? item : undefined));
  const registration = workspace.addOpener(opener);
  t.after(() => registration.dispose());
  const pending = t.mock.method(packages, "getPendingInitialActivation", () => activation.promise);
  const first = workspace.createItemForURI(uri);
  assert.equal(opener.mock.callCount(), 0);
  activation.resolve();
  assert.strictEqual(await first, item);
  pending.mock.mockImplementation(() => undefined);
  const next = workspace.createItemForURI(uri);
  assert.equal(opener.mock.callCount(), 2);
  assert.strictEqual(await next, item);
});

for (const activateItem of [true, false]) {
  it(`starts a buffer read before optional syntax preparation and releases it after construction (activateItem: ${activateItem})`, async (t) => {
    const { workspace, project, grammars } = lumine;
    const events = [];
    const open = project.openBufferForEditor.bind(project);
    t.mock.method(project, "openBufferForEditor", (...args) => {
      events.push("read");
      const opening = open(...args);
      const release = opening.release.bind(opening);
      t.mock.method(opening, "release", () => {
        events.push("release");
        return release();
      });
      return opening;
    });
    t.mock.method(grammars, "prepareFileSyntax", (path, size) => {
      assert.equal(path, __filename);
      assert.ok(size > 0);
      events.push("syntax");
    });
    const build = workspace.textEditorFactory.build.bind(workspace.textEditorFactory);
    t.mock.method(workspace.textEditorFactory, "build", (params) => {
      events.push("build");
      return build(params);
    });
    const editor = await workspace.openTextFile(__filename, { activateItem });
    t.after(() => editor.destroy());
    assert.deepEqual(
      events,
      activateItem ? ["read", "syntax", "build", "release"] : ["read", "build", "release"],
    );
  });
}

it("interrupts a pending file read without registering an abandoned buffer", async (t) => {
  const { project, workspace } = lumine;
  const controller = new AbortController();
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const discarded = Promise.withResolvers();
  const late = new TextBuffer();
  late.onDidDestroy(discarded.resolve);
  const added = t.mock.fn();
  const subscription = project.onDidAddBuffer(added);
  t.after(() => subscription.dispose());
  const read = t.mock.method(TextBuffer, "load");
  read.mock.mockImplementationOnce((_path, { signal }) => {
    started.resolve(signal);
    return gate.promise;
  });
  const first = workspace.open(__filename, { signal: controller.signal });
  const signal = await started.promise;
  controller.abort();
  assert.equal(await first, undefined);
  assert.equal(signal.aborted, true);
  const retry = workspace.open(__filename);
  gate.resolve(late);
  await discarded.promise;
  const editor = await retry;
  assert.equal(added.mock.callCount(), 1);
  assert.deepEqual(project.getBuffers(), [editor.getBuffer()]);
  assert.equal(workspace.getActiveTextEditor(), editor);
});

it("releases a newly loaded buffer when editor construction fails", async (t) => {
  const { project, workspace } = lumine;
  const failure = new Error("Cannot build editor");
  t.mock.method(workspace.textEditorFactory, "build", () => {
    throw failure;
  });
  await assert.rejects(workspace.open(__filename), failure);
  assert.equal(project.findBufferForPath(__filename), undefined);
});

for (const outcome of ["abort", "reject"]) {
  it(`discards an unpublished editor after initial highlighting ends with ${outcome}`, async (t) => {
    const { project, workspace } = lumine;
    const controller = new AbortController();
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const disposed = Promise.withResolvers();
    const factory = workspace.textEditorFactory;
    const build = factory.build.bind(factory);
    t.mock.method(factory, "build", (params) => {
      const editor = build(params);
      editor.onDidDestroy(disposed.resolve);
      const getMode = t.mock.method(editor.getBuffer(), "getLanguageMode");
      getMode.mock.mockImplementationOnce(() => ({
        prepareInitialHighlighting() {
          entered.resolve(editor);
          return gate.promise;
        },
      }));
      return editor;
    });
    const opening = workspace.open(__filename, { signal: controller.signal });
    const editor = await entered.promise;
    const failure = new Error("Highlighting failed");
    if (outcome === "abort") {
      controller.abort();
      assert.equal(await opening, undefined);
      await disposed.promise;
      gate.reject(failure);
    } else {
      gate.reject(failure);
      await assert.rejects(opening, failure);
    }
    assert.ok(editor.isDestroyed());
    assert.equal(project.findBufferForPath(__filename), undefined);
    assert.deepEqual(workspace.getPaneItems(), []);
  });
}

it("keeps local file metadata off the synchronous opening path", async (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const file = path.join(globalThis.createTempDirectory("native-opener-"), "sample.txt");
  fs.writeFileSync(file, "on disk");
  const checks = ["statSync", "existsSync", "lstatSync", "openSync", "accessSync"].map((name) =>
    t.mock.method(fs, name),
  );
  const editor = await lumine.workspace.open(file, { activateItem: false });
  assert.equal(editor.getText(), "on disk");
  const buffer = editor.getBuffer();
  await buffer.getFileWatchStartPromise();
  await conditionPromise(() => buffer.pendingFileLoads === 0, "opening caught up with file events");
  for (const check of checks) {
    assert.equal(
      check.mock.calls.some(({ arguments: [name] }) => name === file),
      false,
    );
  }
});

it("keeps the cursor of a later preview when the earlier request resolves to that same item", async (t) => {
  const workspace = lumine.workspace;
  const pane = workspace.getActivePane();
  const check = pausePathCheck(t);
  const earlier = workspace.open(__filename, { pane, initialLine: 1 });
  await check.started;
  const current = await workspace.open(__filename, {
    pane,
    pending: true,
    pathKind: "file",
    initialLine: 5,
  });
  check.resume();
  assert.equal(await earlier, current);
  assert.deepEqual(pane.getItems(), [current]);
  assert.equal(pane.getPendingItem(), current);
  assert.equal(current.getCursorBufferPosition().row, 5);
});

it("adds a slow permanent file in the background when a later read completes first", async (t) => {
  const workspace = lumine.workspace;
  const pane = workspace.getActivePane();
  const read = Promise.withResolvers();
  const started = Promise.withResolvers();
  const original = TextBuffer.load.bind(TextBuffer);
  const load = t.mock.method(TextBuffer, "load");
  load.mock.mockImplementationOnce(async (...args) => {
    started.resolve();
    await read.promise;
    return original(...args);
  });
  const slow = workspace.open(__filename, { pane });
  await started.promise;
  const fast = await workspace.open(require.resolve("./workspace.test"), { pane });
  read.resolve();
  const previous = await slow;
  assert.equal(pane.getActiveItem(), fast);
  assert.equal(pane.hasItem(previous), true);
  assert.equal(pane.getItems().length, 2);
});

function pausePathCheck(t) {
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const kind = t.mock.method(TextFileProbe.prototype, "kind");
  kind.mock.mockImplementationOnce(() => {
    started.resolve();
    return gate.promise;
  });
  return { started: started.promise, resume: () => gate.resolve("file"), kind };
}

it("leaves classification without starting an opener after cancellation", async (t) => {
  const workspace = lumine.workspace;
  const controller = new AbortController();
  const check = pausePathCheck(t);
  const resolve = t.mock.method(workspace, "resolvePathOpener");
  const opening = workspace.open(__filename, { signal: controller.signal });
  await check.started;
  controller.abort();
  assert.equal(await opening, undefined);
  check.resume();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(resolve.mock.callCount(), 0);
  assert.deepEqual(workspace.getPaneItems(), []);
});

for (const pending of [true, false]) {
  it(`keeps a newer selection after delayed path classification of a ${pending ? "preview" : "permanent tab"}`, async (t) => {
    const workspace = lumine.workspace;
    const pane = workspace.getActivePane();
    const check = pausePathCheck(t);
    const earlier = workspace.open(__filename, { pane, pending });
    await check.started;
    const current = await workspace.open(require.resolve("./workspace.test"), {
      pane,
      pending: true,
      pathKind: "file",
    });
    check.resume();
    const previous = await earlier;
    assert.equal(check.kind.mock.callCount(), 1);
    assert.equal(pane.getActiveItem(), current);
    assert.equal(pane.getPendingItem(), current);
    if (pending) {
      assert.equal(previous, undefined);
      assert.deepEqual(pane.getItems(), [current]);
    } else {
      assert.equal(previous?.getPath(), __filename);
      assert.equal(pane.hasItem(previous), true);
    }
  });
}
