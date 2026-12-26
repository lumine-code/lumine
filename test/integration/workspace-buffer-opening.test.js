"use strict";

const assert = require("node:assert/strict");
const { it } = require("node:test");
const TextBuffer = require("../../src/buffer/text-buffer");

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
