const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Service = require("../../../src/syntax/worker/service");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");
const InlineMode = require("../../../src/syntax/tree-sitter/language-mode");
const TextBuffer = require("../../../src/buffer/text-buffer");

describe("Worker paint cache after row edits", () => {
  it("paints an opening viewport before the rest of the document arrives", async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    const grammar = lumine.grammars.grammarForScopeName("source.js");
    const service = new Service(lumine.grammars);
    const client = service.connect();
    const request = client.request.bind(client);
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const buffer = new TextBuffer("const value = 3;\r\n".repeat(5000));
    const warm = new TextBuffer("const a = 0;");
    try {
      // Avoid testing filesystem or WASM compilation time on a loaded host.
      warm.setLanguageMode(new WorkerMode({ buffer: warm, grammar, service }));
      await warm.getLanguageMode().atGrammarSettlement();
      t.mock.method(client, "request", async (operation, data, options) => {
        if (operation === "append") {
          entered.resolve();
          await gate.promise;
        }
        return request(operation, data, options);
      });
      const mode = new WorkerMode({ buffer, grammar, service });
      buffer.setLanguageMode(mode);
      await entered.promise;
      await conditionPromise(() => mode.getHighlightingStatus().state === "provisional");
      assert.equal(mode.tokenized, false);
      assert.equal(mode.publicationPending, true);
      assert.equal(buffer.getSyntaxSnapshotToken(), null);
      assert.equal(mode.folds.size, 0);
      const scopes = () =>
        mode.scopeDescriptorForPosition(new TextBuffer.Point(1, 14)).getScopesArray();
      const preview = scopes();
      assert.ok(preview.some((name) => name.startsWith("constant.numeric")));
      gate.resolve();
      await mode.atGrammarSettlement();
      await mode.refresh();
      await conditionPromise(() => mode.getHighlightingStatus().state === "ready");
      assert.deepEqual(scopes(), preview);
      assert.equal(mode.tokenized, true);
      assert.ok(buffer.getSyntaxSnapshotToken());
    } finally {
      gate.resolve();
      buffer.destroy();
      warm.destroy();
      service.dispose();
    }
  });

  for (const newline of ["\n", "\r\n"]) {
    it(`matches a fresh parse after newlines, deletion, undo and redo (${JSON.stringify(newline)})`, async () => {
      await lumine.packages.activatePackage("language-python");
      const grammar = lumine.grammars.grammarForScopeName("source.python");
      const service = new Service(lumine.grammars);
      const text = Array.from({ length: 120 }, (_, index) =>
        [
          `class Record${index}(Structure):  # record description`,
          "    _fields_ = [",
          ...Array.from(
            { length: 10 },
            (_, field) =>
              `        ('field_${field}', c_int), # a comment long enough to cross the preview query budget`,
          ),
          "    ]",
          "",
        ].join(newline),
      ).join(newline);
      const buffer = new TextBuffer(text);
      const mode = new WorkerMode({ buffer, grammar, service });
      buffer.setLanguageMode(mode);
      const display = buffer.addDisplayLayer({ softWrapColumn: 65, tabLength: 4 });
      const owner = {};
      const first = 980,
        last = 1130;
      const view = (layer) => {
        const start = layer.translateBufferPosition([first, 0]).row;
        const end = layer.translateBufferPosition([last, 0]).row;
        return layer.getScreenLines(start, end).map((line) => ({
          text: line.lineText,
          tags: line.tags.map((tag) =>
            tag >= 0 ? tag : `${layer.isOpenTag(tag) ? "+" : "-"}${layer.classNameForTag(tag)}`,
          ),
        }));
      };
      async function check() {
        await mode.atGrammarSettlement();
        mode.requestHighlighting(owner, [[first, last]], true, { prefetch: false });
        await mode.refresh();
        const reference = new TextBuffer(buffer.getText());
        const exact = new InlineMode({
          buffer: reference,
          grammar,
          grammars: lumine.grammars,
          config: lumine.config,
          queryBudget: { now: () => 0 },
        });
        reference.setLanguageMode(exact);
        try {
          await exact.atGrammarSettlement();
          const fresh = reference.addDisplayLayer({ softWrapColumn: 65, tabLength: 4 });
          assert.deepEqual(view(display), view(fresh));
        } finally {
          reference.destroy();
        }
      }
      try {
        await check();
        buffer.clearUndoStack();
        buffer.insert([1008, buffer.lineLengthForRow(1008)], newline);
        view(display);
        buffer.insert([1009, 0], newline);
        view(display);
        await check();
        buffer.delete([
          [1009, 0],
          [1011, 0],
        ]);
        view(display);
        await check();
        buffer.undo();
        view(display);
        await check();
        buffer.redo();
        view(display);
        await check();
      } finally {
        buffer.destroy();
        await service.dispose();
      }
    });
  }
});
