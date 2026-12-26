const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");
const TextFileProbe = require("../../../src/workspace/items/text-file-probe");
const Environment = require("../../../src/app/renderer/environment");
const TextBuffer = require("../../../src/buffer/text-buffer");

const mebibyte = 1048576;
const limitForLength = (length) => (2 * length) / mebibyte;
const paused = { available: false, reason: "size" };
const analysis = require.resolve("../../../spec/fixtures/syntax-worker-analysis");
const absentAnalysis = require("node:path").join(
  __dirname,
  "../../../spec",
  "fixtures/no-analysis-for-none.js",
);
const javascript = "#!/usr/bin/env node\nfunction work() {\n  return true;\n}\n";

function pauseWarnings(environment = lumine) {
  return environment.notifications
    .getNotifications()
    .filter((item) => item.getMessage() === "Syntax analysis is paused" && !item.isDismissed());
}

function enableAction(warning) {
  const action = warning.getOptions().buttons[0];
  assert.equal(action.text, "Enable Syntax Analysis");
  return action.onDidClick;
}

function openUntitledJavaScript() {
  const buffer = new TextBuffer({ text: javascript });
  return lumine.workspace.buildTextEditor({ buffer });
}

describe("Syntax analysis size limit", () => {
  let syntaxExecution;
  let detachedEditors;

  beforeEach(async (t) => {
    syntaxExecution = lumine.grammars.syntaxExecution;
    detachedEditors = [];
    for (const name of ["language-javascript", "language-text"]) {
      const pkg = await lumine.packages.activatePackage(name);
      await pkg.resourceLoadPromise;
    }
    t.mock.method(lumine.applicationDelegate, "confirm", mockResults.resolves(0));
  });

  afterEach(() => {
    for (const editor of detachedEditors) editor.destroy();
    lumine.grammars.syntaxExecution = syntaxExecution;
  });

  it("defaults the disk warning and syntax analysis limits independently to 40", () => {
    assert.equal(lumine.config.get("core.warnOnLargeFileLimit"), 40);
    assert.equal(lumine.config.get("core.grammarLoadLimit"), 40);
  });

  it("asks before opening a large file and uses the loaded text for syntax admission", async (t) => {
    t.mock.method(TextFileProbe.prototype, "size", async () => 40 * mebibyte);
    const editor = await lumine.workspace.open("sample.js");

    assert.equal(lumine.applicationDelegate.confirm.mock.callCount(), 1);
    assert.ok(
      lumine.applicationDelegate.confirm.mock.calls.at(-1).arguments[0].detail.includes("40.0 MB"),
    );
    assert.equal(editor.getGrammar().scopeName, "source.js");
    assert.deepEqual(editor.getSyntaxAvailability(), { available: true });
    assert.equal(await editor.whenGrammarSettled(), true);
    assert.deepEqual(pauseWarnings(), []);
  });

  it("does not load or register a file refused at the opening gate", async (t) => {
    t.mock.method(TextFileProbe.prototype, "size", async () => 40 * mebibyte);
    lumine.applicationDelegate.confirm.mock.mockImplementation(mockResults.resolves(1));
    const load = t.mock.method(TextBuffer, "load");
    assert.equal(await lumine.workspace.open("sample.js"), undefined);
    assert.equal(load.mock.callCount(), 0);
    assert.deepEqual(lumine.project.getBuffers(), []);
    assert.deepEqual(pauseWarnings(), []);
  });

  it("applies the syntax limit to a buffer loaded directly through the project", async () => {
    lumine.config.set("core.grammarLoadLimit", limitForLength(1));
    const buffer = await lumine.project.bufferForPath(lumine.project.resolvePath("sample.js"));
    assert.equal(buffer.getLanguageMode().getGrammar().scopeName, "source.js");
    assert.equal(await buffer.analyzeSyntax(absentAnalysis, "scan"), null);
    assert.equal(pauseWarnings().length, 1);
    assert.equal(lumine.applicationDelegate.confirm.mock.callCount(), 0);
  });

  it("applies limit changes between documents and to later open editors", async () => {
    const first = openUntitledJavaScript();
    first.destroy();
    lumine.config.set("core.grammarLoadLimit", limitForLength(javascript.length));

    const next = openUntitledJavaScript();
    detachedEditors.push(next);
    assert.deepEqual(next.getSyntaxAvailability(), paused);
    assert.equal(pauseWarnings().length, 1);

    lumine.config.set("core.grammarLoadLimit", 0);
    assert.deepEqual(next.getSyntaxAvailability(), { available: true });
    assert.equal(await next.whenGrammarSettled(), true);
    assert.deepEqual(pauseWarnings(), []);
  });

  it("pauses at the exact limit when pasting into an initially empty untitled editor", async () => {
    const editor = await lumine.workspace.open();
    const grammar = editor.getGrammar();
    assert.equal(grammar.scopeName, "text.plain");
    const text = "line of pasted text\n".repeat(12);
    lumine.config.set("core.grammarLoadLimit", limitForLength(text.length));
    assert.ok(!editor.getPath());
    assert.deepEqual(editor.getSyntaxAvailability(), { available: true });

    await editor.pasteText({
      clipboard: { readWithMetadata: () => ({ text }) },
      autoIndent: false,
    });

    assert.equal(editor.getText(), text);
    assert.equal(editor.getGrammar(), grammar);
    assert.deepEqual(editor.getSyntaxAvailability(), paused);
    assert.equal(pauseWarnings().length, 1);

    editor.undo();
    assert.equal(editor.getText(), "");
    assert.deepEqual(editor.getSyntaxAvailability(), { available: true });
    assert.deepEqual(pauseWarnings(), []);
    editor.redo();
    assert.deepEqual(editor.getSyntaxAvailability(), paused);
  });

  for (const backend of ["inline", "worker"]) {
    it(`cancels stale ${backend} analysis and resumes from current text across split views`, async (t) => {
      lumine.grammars.syntaxExecution = backend;
      lumine.config.set("core.grammarLoadLimit", limitForLength(1024));
      const editor = openUntitledJavaScript();
      const split = editor.copy();
      detachedEditors.push(editor, split);
      const buffer = editor.getBuffer();
      const grammar = editor.getGrammar();
      assert.equal(grammar.scopeName, "source.js");
      assert.equal(await editor.whenGrammarSettled(), true);
      const mode = buffer.getLanguageMode();
      editor.foldBufferRowRange(1, 2);
      assert.equal(editor.isFoldedAtBufferRow(2), true);
      const grammarChanged = t.mock.fn();
      const availabilityChanged = t.mock.fn();
      split.onDidChangeGrammar(grammarChanged);
      split.onDidChangeSyntaxAvailability(availabilityChanged);

      const { promise: entered, resolve: started } = Promise.withResolvers();
      const pending = editor.analyzeSyntax(analysis, "waitForCancellation", null, {
        onChunk: started,
      });
      await entered;
      const sendEdits = backend === "worker" && t.mock.method(mode.service, "sendEdits");
      const filler = "// additional content\n".repeat(64);
      const start = buffer.getEndPosition();
      buffer.append(filler);

      assert.equal(await pending, null);
      assert.equal(editor.getGrammar(), grammar);
      assert.equal(split.getGrammar(), grammar);
      assert.deepEqual(editor.getSyntaxAvailability(), paused);
      assert.deepEqual(split.getSyntaxAvailability(), paused);
      assert.equal(editor.isFoldedAtBufferRow(2), true);
      assert.equal(buffer.getSyntaxSnapshotToken(), null);
      assert.equal(await split.analyzeSyntax(absentAnalysis, "scan"), null);
      if (backend === "worker") {
        assert.equal(sendEdits.mock.callCount(), 0);
        assert.equal(mode.session.closed, true);
        assert.equal(
          [...mode.service.sessions.values()].some((entry) => entry.buffer === buffer),
          false,
        );
      }

      buffer.setTextInRange([start, buffer.getEndPosition()], "const updated = 2;\n");
      assert.equal(editor.getGrammar(), grammar);
      assert.deepEqual(split.getSyntaxAvailability(), { available: true });
      assert.ok(
        (await split.analyzeSyntax(analysis, "rootChildren")).includes("const updated = 2;"),
      );
      assert.equal(editor.isFoldedAtBufferRow(2), true);
      assert.equal(grammarChanged.mock.callCount(), 0);
      assert.deepEqual(globalThis.callArgs(availabilityChanged), [[paused], [{ available: true }]]);
      assert.notEqual(buffer.getLanguageMode(), mode);
      if (backend === "worker") {
        assert.notEqual(buffer.getLanguageMode().session.id, mode.session.id);
      }
    });
  }

  it("skips speculative syntax for a worker paste whose candidate exceeds the limit", async (t) => {
    lumine.grammars.syntaxExecution = "worker";
    const editor = openUntitledJavaScript();
    detachedEditors.push(editor);
    const buffer = editor.getBuffer();
    const clipboardText = "const pasted = true;\n".repeat(4);
    lumine.config.set(
      "core.grammarLoadLimit",
      limitForLength(javascript.length + clipboardText.length),
    );
    assert.equal(await editor.whenGrammarSettled(), true);
    const prepareIndent = t.mock.method(buffer.getLanguageMode(), "scanPreparedIndentation");
    editor.setCursorBufferPosition(buffer.getEndPosition());

    await editor.pasteText({
      clipboard: { readWithMetadata: () => ({ text: clipboardText }) },
      autoIndent: true,
    });

    assert.equal(editor.getText(), javascript + clipboardText);
    assert.equal(prepareIndent.mock.callCount(), 0);
    assert.deepEqual(editor.getSyntaxAvailability(), paused);
  });

  it("repaints unchanged text when a setting pauses and resumes syntax", async () => {
    attachToDOM(lumine.views.getView(lumine.workspace));
    const editor = await lumine.workspace.open("sample.js");
    const buffer = editor.getBuffer();
    editor.setText("const value = 2;\n");
    const revision = buffer.getTextRevision();
    const numericToken = () => editor.getElement().querySelector(".syntax--numeric");
    await conditionPromise(() => numericToken()?.textContent === "2", "initial syntax highlight");

    lumine.config.set("core.grammarLoadLimit", limitForLength(buffer.getLength()));
    await conditionPromise(() => !numericToken(), "suspended syntax highlight to clear");
    assert.deepEqual(editor.getSyntaxAvailability(), paused);

    lumine.config.set("core.grammarLoadLimit", 0);
    await conditionPromise(() => numericToken()?.textContent === "2", "syntax highlight to resume");
    assert.equal(buffer.getTextRevision(), revision);
  });

  it("keeps the grammar choice separate from permission to analyze the current oversized text", async () => {
    const editor = await lumine.workspace.open("sample.js");
    const buffer = editor.getBuffer();
    const grammar = editor.getGrammar();
    lumine.config.set("core.grammarLoadLimit", limitForLength(buffer.getLength()));
    assert.deepEqual(editor.getSyntaxAvailability(), paused);

    lumine.grammars.assignGrammar(editor, grammar);
    assert.deepEqual(editor.getSyntaxAvailability(), paused);
    assert.equal(lumine.grammars.getAssignedLanguageId(buffer), grammar.scopeName);
    lumine.grammars.autoAssignLanguageMode(buffer);
    assert.deepEqual(editor.getSyntaxAvailability(), paused);
    assert.equal(lumine.grammars.getAssignedLanguageId(buffer), undefined);
    const [warning] = pauseWarnings();
    const allow = enableAction(warning);
    allow();
    assert.equal(warning.isDismissed(), true);
    assert.equal(await editor.whenGrammarSettled(), true);
    assert.deepEqual(editor.getSyntaxAvailability(), { available: true });
    assert.equal(lumine.grammars.getAssignedLanguageId(buffer), undefined);

    const original = buffer.getText();
    buffer.append("\n");
    assert.deepEqual(editor.getSyntaxAvailability(), { available: true });
    buffer.setText("const small = true;\n");
    assert.deepEqual(editor.getSyntaxAvailability(), { available: true });
    buffer.setText(original);
    assert.deepEqual(editor.getSyntaxAvailability(), paused);
    const [nextWarning] = pauseWarnings();
    assert.notEqual(nextWarning, warning);
    allow();
    assert.deepEqual(editor.getSyntaxAvailability(), paused);
    assert.deepEqual(pauseWarnings(), [nextWarning]);

    lumine.config.set("core.grammarLoadLimit", 0);
    assert.equal(nextWarning.isDismissed(), true);
    assert.deepEqual(editor.getSyntaxAvailability(), { available: true });
    assert.equal(await editor.whenGrammarSettled(), true);
  });

  it("dismisses a destroyed document's warning and retires its enabling action", async () => {
    const editor = await lumine.workspace.open("sample.js");
    lumine.config.set("core.grammarLoadLimit", limitForLength(1));
    const [warning] = pauseWarnings();
    const allow = enableAction(warning);
    editor.destroy();
    assert.equal(warning.isDismissed(), true);
    assert.doesNotThrow(allow);
    assert.deepEqual(pauseWarnings(), []);
  });

  it("reinstalls admission for a suspended buffer that is maintained again", () => {
    const buffer = new TextBuffer({ text: javascript });
    try {
      lumine.config.set("core.grammarLoadLimit", limitForLength(javascript.length));
      const maintenance = lumine.grammars.maintainLanguageMode(buffer);
      const [warning] = pauseWarnings();
      const grammar = buffer.getLanguageMode().grammar;
      maintenance.dispose();
      assert.equal(warning.isDismissed(), true);

      lumine.grammars.maintainLanguageMode(buffer);
      const [nextWarning] = pauseWarnings();
      assert.notEqual(nextWarning, undefined);
      assert.notEqual(nextWarning, warning);
      assert.equal(buffer.getLanguageMode().grammar, grammar);
      enableAction(nextWarning)();
      assert.notEqual(buffer.getLanguageMode().syntaxAvailability?.available, false);
    } finally {
      buffer.destroy();
    }
  });

  it("rechecks restored dirty and untitled text without persisting an analysis permission", async () => {
    const characterLimit = 1024;
    lumine.config.set("core.grammarLoadLimit", limitForLength(characterLimit));
    const dirty = await lumine.workspace.open("sample.js");
    assert.ok(dirty.getBuffer().getLength() < characterLimit);
    const oversizedText = "const restored = true;\n".repeat(70);
    dirty.setText(oversizedText);
    assert.deepEqual(dirty.getSyntaxAvailability(), paused);
    const [warning] = pauseWarnings();
    enableAction(warning)();
    assert.deepEqual(dirty.getSyntaxAvailability(), { available: true });

    const untitled = await lumine.workspace.open();
    lumine.grammars.assignLanguageMode(untitled, "source.js");
    untitled.setText(oversizedText);
    assert.deepEqual(untitled.getSyntaxAvailability(), paused);
    const state = lumine.serialize();
    const restored = new Environment({
      applicationDelegate: lumine.applicationDelegate,
      enablePersistence: false,
      syntaxExecution: "worker",
    });
    restored.initialize({ document, window });
    try {
      const pkg = await restored.packages.activatePackage("language-javascript");
      await pkg.resourceLoadPromise;
      restored.config.set("core.grammarLoadLimit", limitForLength(characterLimit));
      await restored.deserialize(state);
      const editors = restored.workspace.getTextEditors();
      assert.equal(editors.length, 2);
      for (const editor of editors) {
        const buffer = editor.getBuffer();
        assert.equal(buffer.getText(), oversizedText);
        assert.equal(editor.getGrammar().scopeName, "source.js");
        assert.deepEqual(editor.getSyntaxAvailability(), paused);
        assert.equal(
          restored.grammars.getAssignedLanguageId(buffer),
          editor.getPath() ? undefined : "source.js",
        );
        assert.equal(await editor.analyzeSyntax(absentAnalysis, "scan"), null);
      }
      assert.equal(restored.grammars.syntaxWorkerService?.sessions.size ?? 0, 0);
    } finally {
      restored.uninstallUncaughtErrorHandler();
      restored.destroy();
    }
  });
});
