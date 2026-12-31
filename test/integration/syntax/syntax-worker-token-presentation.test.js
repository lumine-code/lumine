const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Service = require("../../../src/syntax/worker/service");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");
const InlineMode = require("../../../src/syntax/tree-sitter/language-mode");
const cases = require("../../../spec/fixtures/token-boundary-paint.json");

function scopesAt(editor, [row, column]) {
  let offset = 0;
  for (const token of editor.tokensForScreenRow(row, { highlightingOwner: editor })) {
    if (offset + token.text.length > column) return token.scopes;
    offset += token.text.length;
  }
  return [];
}

describe("Worker token boundary presentation", () => {
  it("does not paint the deleted tokens as empty spans while a line join awaits syntax", async () => {
    await lumine.packages.activatePackage("language-javascript");
    const service = new Service(lumine.grammars);
    const editor = lumine.workspace.buildTextEditor({ autoIndent: false });
    const original = Array.from(
      { length: 48 },
      (_, i) => "const item" + i + ' = "value" + 42;',
    ).join("\r\n");
    try {
      editor.setText(original);
      const buffer = editor.getBuffer();
      const mode = new WorkerMode({
        buffer,
        grammar: lumine.grammars.grammarForScopeName("source.js"),
        service,
      });
      buffer.setLanguageMode(mode);
      const element = editor.getElement();
      element.style.cssText = "width:800px;height:340px";
      globalThis.attachToDOM(element);
      element.setUpdatedSynchronously(true);
      const paint = async () => {
        await editor.whenGrammarSettled();
        mode.requestHighlighting(editor, [[0, editor.getLastBufferRow()]]);
        await mode.refresh();
        element.component.updateSync();
      };
      await paint();
      const row = () => element.component.lineComponentForRow(0).element;
      const spans = () => row().querySelectorAll("span").length;
      const before = spans();
      assert.ok(before > 4);
      const selection = [
        [0, 9],
        [40, 9],
      ];
      editor.setSelectedBufferRange(selection, { reversed: true, autoscroll: false });
      buffer.clearUndoStack();
      // Check retained paint in the same turn, before the worker can answer.
      editor.insertText("q", { autoDecreaseIndent: false });
      assert.equal(row().textContent, 'const iteqm40 = "value" + 42;');
      assert.equal(row().querySelector(".syntax--constant.syntax--numeric").textContent, "42");
      assert.ok(spans() <= before + 2, "mounted scopes belonging to removed lines");
      editor.insertText("z", { autoDecreaseIndent: false });
      assert.equal(row().textContent, 'const iteqzm40 = "value" + 42;');
      await paint();
      assert.equal(row().querySelector(".syntax--constant.syntax--numeric").textContent, "42");
      editor.undo();
      editor.undo();
      await paint();
      assert.equal(editor.getText(), original);
      assert.deepEqual(editor.getSelectedBufferRange().serialize(), selection);
      assert.ok(editor.getLastSelection().isReversed());
    } finally {
      editor.destroy();
      await service.dispose();
    }
  });

  it("repaints existing text when a typed slash changes a number into a comment", async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    const service = new Service(lumine.grammars);
    const editor = lumine.workspace.buildTextEditor({ autoIndent: false });
    editor.setText("value / 2\n");
    const mode = new WorkerMode({
      buffer: editor.getBuffer(),
      grammar: lumine.grammars.grammarForScopeName("source.js"),
      service,
    });
    editor.getBuffer().setLanguageMode(mode);
    const pane = lumine.workspace.getActivePane();
    pane.addItem(editor);
    pane.activateItem(editor);
    const frame = () => new Promise(requestAnimationFrame);
    const line = () => editor.getElement().querySelector('.line[data-screen-row="0"]');
    const paint = async () => {
      await editor.whenGrammarSettled();
      await mode.refresh();
      await frame();
    };
    const viewRequested = Promise.withResolvers();
    const releaseView = Promise.withResolvers();
    try {
      editor.setCursorBufferPosition([0, 7]);
      await frame();
      await paint();
      assert.equal(line()?.querySelector(".syntax--constant.syntax--numeric")?.textContent, "2");

      const editRevision = editor.getBuffer().getTextRevision() + 1;
      const request = service.request.bind(service);
      t.mock.method(service, "request", (session, operation, data, options) => {
        if (operation !== "view" || options.revision !== editRevision)
          return request(session, operation, data, options);
        viewRequested.resolve();
        return releaseView.promise.then(() => request(session, operation, data, options));
      });
      editor.insertText("/");
      await viewRequested.promise;
      await frame();
      assert.equal(line()?.textContent, "value // 2");
      assert.equal(line()?.querySelector(".syntax--constant.syntax--numeric")?.textContent, "2");
      assert.equal(line()?.querySelector(".syntax--comment.syntax--line"), null);

      releaseView.resolve();
      await paint();
      assert.ok(line()?.querySelector(".syntax--comment.syntax--line")?.textContent?.includes("2"));
      assert.equal(line()?.querySelector(".syntax--constant.syntax--numeric"), null);

      editor.undo();
      await paint();
      assert.equal(line()?.textContent, "value / 2");
      assert.equal(line()?.querySelector(".syntax--constant.syntax--numeric")?.textContent, "2");
    } finally {
      releaseView.resolve();
      editor.destroy();
      await service.dispose();
    }
  });

  for (const { pack, scope, marked, insert, semanticChange } of cases) {
    it(`retains the inserted character's paint in ${scope}: ${marked} + ${JSON.stringify(insert)}`, async (t) => {
      await lumine.packages.activatePackage(pack);
      const service = new Service(lumine.grammars);
      const editor = lumine.workspace.buildTextEditor();
      const fresh = lumine.workspace.buildTextEditor();
      const index = marked.indexOf("|");
      const text = marked.replace("|", "");
      const expected = text.slice(0, index) + insert + text.slice(index);
      const prefix = text.slice(0, index).split(/\r?\n/);
      const position = [prefix.length - 1, prefix.at(-1).length];
      const grammar = lumine.grammars.grammarForScopeName(scope);
      editor.setText(text);
      const mode = new WorkerMode({ buffer: editor.getBuffer(), grammar, service });
      editor.getBuffer().setLanguageMode(mode);
      try {
        await editor.whenGrammarSettled();
        mode.requestHighlighting(editor, [[0, editor.getLastBufferRow()]]);
        await mode.refresh();
        editor.tokensForScreenRow(0, { highlightingOwner: editor });
        fresh.setText(expected);
        fresh.getBuffer().setLanguageMode(
          new InlineMode({
            buffer: fresh.getBuffer(),
            grammar,
            grammars: lumine.grammars,
            config: lumine.config,
          }),
        );
        await fresh.whenGrammarSettled();
        const expectedScopes = scopesAt(fresh, position);
        const refresh = t.mock.method(mode, "refresh", async () => {});
        editor.setCursorBufferPosition(position);
        editor.insertText(insert, {
          autoIndent: false,
          autoIndentNewline: false,
          autoDecreaseIndent: false,
        });
        assert.equal(editor.getText(), expected);
        const provisional = semanticChange ? ["syntax--source syntax--python"] : expectedScopes;
        assert.deepEqual(scopesAt(editor, position), provisional);
        await new Promise(requestAnimationFrame);
        assert.deepEqual(scopesAt(editor, position), provisional);
        refresh.mock.restore();
        await editor.whenGrammarSettled();
        await mode.refresh();
        for (let row = 0; row < editor.getLineCount(); row++)
          assert.deepEqual(editor.tokensForScreenRow(row), fresh.tokensForScreenRow(row));
        editor.undo();
        await editor.whenGrammarSettled();
        await mode.refresh();
        assert.equal(editor.getText(), text);
      } finally {
        editor.destroy();
        fresh.destroy();
        await service.dispose();
      }
    });
  }
});
