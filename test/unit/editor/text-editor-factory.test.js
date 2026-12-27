"use strict";

const assert = require("node:assert/strict");
const { beforeEach, test } = require("node:test");
const TextEditor = require("../../../src/editor/text-editor");
const TextEditorFactory = require("../../../src/editor/text-editor-factory");
const GrammarRegistry = require("../../../src/syntax/grammar-registry");

beforeEach((t) => {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  t.after(() => TextEditor.setClipboard(clipboard));
});

function build(t, params) {
  const editor = new TextEditor(params);
  t.after(() => editor.destroy());
  return editor;
}

test("grammar startup failure releases the half-built split and permits a fresh attempt", (t) => {
  const peer = build(t);
  const buffer = peer.getBuffer();
  const config = { get() {} };
  const registry = new GrammarRegistry({ config });
  const factory = new TextEditorFactory({ config, grammarRegistry: registry });
  t.after(() => {
    factory.destroy();
    registry.clear();
  });
  const counts = () => [
    buffer.refcount,
    Object.keys(buffer.displayLayers).length,
    Object.keys(buffer.markerLayers).length,
    buffer.emitter.listenerCountForEventName("did-change-path"),
  ];
  const before = counts();
  const failure = new Error("grammar failed");
  const assign = t.mock.method(registry, "autoAssignLanguageMode");
  assign.mock.mockImplementationOnce(() => {
    throw failure;
  });
  assert.throws(() => factory.build({ buffer }), failure);
  assert.deepEqual(counts(), before);
  assert.equal(registry.languageModeMaintenanceByBuffer.has(buffer), false);
  assert.equal(registry.syntaxPoliciesByBuffer.has(buffer), false);
  const editor = factory.build({ buffer });
  assert.equal(assign.mock.callCount(), 2);
  editor.destroy();
  assert.deepEqual(counts(), before);
  assert.equal(peer.isDestroyed(), false);
});

test("a failed path subscription leaves existing syntax tracking and the override intact", (t) => {
  const buffer = build(t).getBuffer();
  const registry = new GrammarRegistry();
  t.after(() => registry.clear());
  registry.trackDocumentSyntax(buffer);
  const policy = registry.syntaxPoliciesByBuffer.get(buffer);
  registry.languageOverridesByBufferId.set(buffer.id, "source.test");
  registry.grammarScoresByBuffer.set(buffer, 17);
  const failure = new Error("cannot observe path");
  t.mock.method(buffer, "onDidChangePath", () => {
    throw failure;
  });
  assert.throws(() => registry.maintainLanguageMode(buffer), failure);
  assert.equal(registry.languageModeMaintenanceByBuffer.has(buffer), false);
  assert.equal(registry.syntaxPoliciesByBuffer.get(buffer), policy);
  assert.equal(registry.languageOverridesByBufferId.get(buffer.id), "source.test");
  assert.equal(registry.grammarScoresByBuffer.get(buffer), 17);
});

test("a failed settings subscription leaves no partially managed editor", (t) => {
  const editor = build(t);
  const error = new Error("tab configuration unavailable");
  const factory = new TextEditorFactory({
    config: {
      get() {
        throw error;
      },
    },
    packageManager: { getActivatePromise: () => Promise.resolve() },
  });
  t.after(() => factory.destroy());
  const count = () => editor.emitter.listenerCountForEventName("did-destroy");
  const initial = count();
  assert.throws(() => factory.maintainConfig(editor), error);
  assert.equal(factory.managedEditors.size, 0);
  assert.equal(count(), initial);
});
