const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Client = require("../../src/syntax-worker-client");
const Service = require("../../src/syntax-worker-service");
const Mode = require("../../src/tree-sitter-worker-language-mode");

describe("Syntax failure containment in the editor", () => {
  let service, editors;
  const module = path.join(
    require("node:path").resolve(__dirname, "../../spec"),
    "fixtures/syntax-worker-analysis.js",
  );
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-javascript");
    editors = [];
    service = new Service(lumine.grammars, {
      clientFactory: () =>
        new Client({
          source: `
          require(${JSON.stringify(require.resolve("../../src/tree-sitter-runtime"))}).maximumPages = 512;
          require(${JSON.stringify(require.resolve("../../src/syntax-worker-bootstrap"))}).connect(self);
        `,
        }),
    });
  });
  afterEach(() => {
    for (const editor of editors) editor.destroy();
    service.dispose();
  });
  function open(text) {
    const editor = lumine.workspace.buildTextEditor();
    editors.push(editor);
    editor.setText(text);
    editor.getBuffer().setLanguageMode(
      new Mode({
        buffer: editor.getBuffer(),
        grammar: lumine.grammars.grammarForScopeName("source.js"),
        service,
      }),
    );
    return editor;
  }

  it("turns real OOM into one warning and unavailable analysis across splits", async (t) => {
    t.mock.method(console, "error", () => {});
    const warning = t.mock.method(lumine.notifications, "addWarning");
    const neighbour = open("const healthy = 1;\n");
    assert.equal(await neighbour.whenGrammarSettled(), true);
    const editor = open("const value = [1, 2, 3];\n".repeat(90000));
    const grammar = editor.getGrammar();
    const split = editor.copy();
    editors.push(split);
    const states = [];
    const subscription = split.onDidChangeSyntaxAvailability((state) => states.push(state));
    const pending = editor.analyzeSyntax(module, "summary");
    await conditionPromise(() => !editor.getSyntaxAvailability().available);
    assert.equal(await pending, null);
    assert.equal(await split.analyzeSyntax(module, "summary"), null);
    assert.equal(await editor.whenGrammarSettled(), false);
    assert.equal(editor.getBuffer().getSyntaxSnapshotToken(), null);
    assert.equal(editor.getGrammar(), grammar);
    assert.equal(states.at(-1).failure.code, "memory-limit");
    assert.equal(warning.mock.callCount(), 1);
    assert.equal(console.error.mock.callCount(), 0);
    assert.equal(await neighbour.whenGrammarSettled(), true);
    assert.equal((await neighbour.analyzeSyntax(module, "summary")).text, neighbour.getText());
    editor.setText("const repaired = 2;\n");
    editor.insertText("// still editable\n");
    editor.undo();
    assert.equal(editor.getText(), "const repaired = 2;\n");
    assert.equal(editor.getSyntaxAvailability().available, false);
    assert.equal(split.retrySyntaxAnalysis(), true);
    assert.equal(await split.whenGrammarSettled(), true);
    assert.equal(states.at(-1).available, true);
    assert.equal((await editor.analyzeSyntax(module, "summary")).text, editor.getText());
    assert.equal(warning.mock.callCount(), 1);
    subscription.dispose();
  });

  it("cancels an acknowledged stream on failure and leaves package errors observable", async () => {
    const editor = open("const value = 1;\n");
    assert.equal(await editor.whenGrammarSettled(), true);
    const mode = editor.getBuffer().getLanguageMode();
    let started;
    const gate = new Promise((resolve) => {
      started = resolve;
    });
    const pending = editor.analyzeSyntax(module, "waitForCancellation", null, { onChunk: started });
    await gate;
    assert.equal(await editor.analyzeSyntax(module, "wasmTrap"), null);
    assert.equal(await pending, null);
    assert.equal(editor.getSyntaxAvailability().failure.session, mode.session.id);
    assert.equal(editor.retrySyntaxAnalysis(), true);
    assert.equal(await editor.whenGrammarSettled(), true);
    await assert.rejects(editor.analyzeSyntax(module, "missingMethod"), {
      message: /Unknown syntax analysis/,
    });
    assert.equal(editor.getSyntaxAvailability().available, true);
  });

  it("retires an undecodable Chromium worker and recovers the current document", async (t) => {
    const editor = open("const before = 1;\n");
    assert.equal(await editor.whenGrammarSettled(), true);
    const buffer = editor.getBuffer();
    const client = service.client;
    const { worker, url } = client;
    const terminate = t.mock.method(worker, "terminate");
    const post = t.mock.method(worker, "postMessage");
    const revoke = t.mock.method(URL, "revokeObjectURL");
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const context = {
      session: buffer.getLanguageMode().session.id,
      revision: buffer.getTextRevision(),
    };
    const stream = client
      .request(
        "analyze",
        { ...context, module, method: "waitForCancellation" },
        {
          onChunk() {
            started.resolve();
            return release.promise;
          },
        },
      )
      .catch((error) => error);
    try {
      await started.promise;
      const request = client.request("settle", context).catch((error) => error);
      const postsBeforeFailure = post.mock.callCount();
      worker.dispatchEvent(new MessageEvent("messageerror"));
      assert.equal(client.closed, true);
      if (!client.closed) return;
      const failure = await stream;
      assert.equal(failure.message, "Unable to decode a syntax worker message");
      assert.equal(await request, failure);
      assert.equal(client.pending.size, 0);

      const replacement = service.client;
      assert.notEqual(replacement, client);
      worker.dispatchEvent(new MessageEvent("messageerror"));
      release.resolve();
      editor.setText("const current = 2;\n");
      assert.equal(await editor.whenGrammarSettled(), true);
      assert.equal((await editor.analyzeSyntax(module, "summary")).text, editor.getText());
      assert.equal(service.client, replacement);
      assert.equal(terminate.mock.callCount(), 1);
      assert.deepEqual(
        revoke.mock.calls.map((call) => call.arguments),
        [[url]],
      );
      assert.equal(post.mock.callCount(), postsBeforeFailure);
    } finally {
      release.resolve();
    }
  });

  it("contains worker construction failures without throwing out of editor setup", async (t) => {
    t.mock.method(service, "clientFactory", () => {
      throw new Error("Worker construction failed");
    });
    const warning = t.mock.method(lumine.notifications, "addWarning");
    const editor = open("const value = 1;\n");
    assert.equal(await editor.analyzeSyntax(module, "summary"), null);
    assert.equal(editor.getSyntaxAvailability().failure.message, "Worker construction failed");
    assert.equal(await editor.whenGrammarSettled(), false);
    assert.equal(warning.mock.callCount(), 1);
    editor.insertText("// editing\n");
    assert.equal(service.clientFactory.mock.callCount(), 1);
  });
});
