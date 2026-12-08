const fs = require("@lumine-code/fs-plus");
const Environment = require("../src/environment");
const TextBuffer = require("../src/text-buffer");

const mebibyte = 1048576;
const limitForLength = (length) => (2 * length) / mebibyte;
const paused = { available: false, reason: "size" };
const analysis = require.resolve("./fixtures/syntax-worker-analysis");
const absentAnalysis = require("node:path").join(__dirname, "fixtures/no-analysis-for-none.js");
const javascript = "#!/usr/bin/env node\nfunction work() {\n  return true;\n}\n";

function pauseWarnings(environment = lumine) {
  return environment.notifications
    .getNotifications()
    .filter((item) => item.getMessage() === "Syntax analysis is paused" && !item.isDismissed());
}

function enableAction(warning) {
  const action = warning.getOptions().buttons[0];
  expect(action.text).toBe("Enable Syntax Analysis");
  return action.onDidClick;
}

function openUntitledJavaScript() {
  const buffer = new TextBuffer({ text: javascript });
  return lumine.workspace.buildTextEditor({ buffer });
}

describe("Syntax analysis size limit", () => {
  let syntaxExecution;
  let detachedEditors;

  beforeEach(async () => {
    jasmine.useRealClock();
    syntaxExecution = lumine.grammars.syntaxExecution;
    detachedEditors = [];
    for (const name of ["language-javascript", "language-text"]) {
      const pkg = await lumine.packages.activatePackage(name);
      await pkg.resourceLoadPromise;
    }
    spyOn(lumine.applicationDelegate, "confirm").and.resolveTo(0);
  });

  afterEach(() => {
    for (const editor of detachedEditors) editor.destroy();
    lumine.grammars.syntaxExecution = syntaxExecution;
  });

  function reportDiskSize(bytes) {
    const getSize = fs.getSizeSync.bind(fs);
    spyOn(fs, "getSizeSync").and.callFake((filePath) =>
      filePath?.endsWith("sample.js") ? bytes : getSize(filePath),
    );
  }

  it("defaults the disk warning and syntax analysis limits independently to 40", () => {
    expect(lumine.config.get("core.warnOnLargeFileLimit")).toBe(40);
    expect(lumine.config.get("core.grammarLoadLimit")).toBe(40);
  });

  it("asks before opening a large file and uses the loaded text for syntax admission", async () => {
    reportDiskSize(40 * mebibyte);
    const editor = await lumine.workspace.open("sample.js");

    expect(lumine.applicationDelegate.confirm).toHaveBeenCalledTimes(1);
    expect(lumine.applicationDelegate.confirm.calls.mostRecent().args[0].detail).toContain(
      "40.0 MB",
    );
    expect(editor.getGrammar().scopeName).toBe("source.js");
    expect(editor.getSyntaxAvailability()).toEqual({ available: true });
    expect(await editor.whenGrammarSettled()).toBeTrue();
    expect(pauseWarnings()).toEqual([]);
  });

  it("does not load or register a file refused at the opening gate", async () => {
    reportDiskSize(40 * mebibyte);
    lumine.applicationDelegate.confirm.and.resolveTo(1);
    const load = spyOn(TextBuffer, "load").and.callThrough();
    expect(await lumine.workspace.open("sample.js")).toBeUndefined();
    expect(load).not.toHaveBeenCalled();
    expect(lumine.project.getBuffers()).toEqual([]);
    expect(pauseWarnings()).toEqual([]);
  });

  it("applies the syntax limit to a buffer loaded directly through the project", async () => {
    lumine.config.set("core.grammarLoadLimit", limitForLength(1));
    const buffer = await lumine.project.bufferForPath(lumine.project.resolvePath("sample.js"));
    expect(buffer.getLanguageMode().getGrammar().scopeName).toBe("source.js");
    expect(await buffer.analyzeSyntax(absentAnalysis, "scan")).toBeNull();
    expect(pauseWarnings().length).toBe(1);
    expect(lumine.applicationDelegate.confirm).not.toHaveBeenCalled();
  });

  it("pauses at the exact limit when pasting into an initially empty untitled editor", async () => {
    const editor = await lumine.workspace.open();
    const grammar = editor.getGrammar();
    expect(grammar.scopeName).toBe("text.plain");
    const text = "line of pasted text\n".repeat(12);
    lumine.config.set("core.grammarLoadLimit", limitForLength(text.length));
    expect(editor.getPath()).toBeFalsy();
    expect(editor.getSyntaxAvailability()).toEqual({ available: true });

    await editor.pasteText({
      clipboard: { readWithMetadata: () => ({ text }) },
      autoIndent: false,
    });

    expect(editor.getText()).toBe(text);
    expect(editor.getGrammar()).toBe(grammar);
    expect(editor.getSyntaxAvailability()).toEqual(paused);
    expect(pauseWarnings().length).toBe(1);

    editor.undo();
    expect(editor.getText()).toBe("");
    expect(editor.getSyntaxAvailability()).toEqual({ available: true });
    expect(pauseWarnings()).toEqual([]);
    editor.redo();
    expect(editor.getSyntaxAvailability()).toEqual(paused);
  });

  for (const backend of ["inline", "worker"]) {
    it(`cancels stale ${backend} analysis and resumes from current text across split views`, async () => {
      lumine.grammars.syntaxExecution = backend;
      lumine.config.set("core.grammarLoadLimit", limitForLength(1024));
      const editor = openUntitledJavaScript();
      const split = editor.copy();
      detachedEditors.push(editor, split);
      const buffer = editor.getBuffer();
      const grammar = editor.getGrammar();
      expect(grammar.scopeName).toBe("source.js");
      expect(await editor.whenGrammarSettled()).toBeTrue();
      const mode = buffer.getLanguageMode();
      editor.foldBufferRowRange(1, 2);
      expect(editor.isFoldedAtBufferRow(2)).toBeTrue();
      const grammarChanged = jasmine.createSpy("grammarChanged");
      const availabilityChanged = jasmine.createSpy("availabilityChanged");
      split.onDidChangeGrammar(grammarChanged);
      split.onDidChangeSyntaxAvailability(availabilityChanged);

      const { promise: entered, resolve: started } = Promise.withResolvers();
      const pending = editor.analyzeSyntax(analysis, "waitForCancellation", null, {
        onChunk: started,
      });
      await entered;
      const sendEdits = backend === "worker" && spyOn(mode.service, "sendEdits").and.callThrough();
      const filler = "// additional content\n".repeat(64);
      const start = buffer.getEndPosition();
      buffer.append(filler);

      expect(await pending).toBeNull();
      expect(editor.getGrammar()).toBe(grammar);
      expect(split.getGrammar()).toBe(grammar);
      expect(editor.getSyntaxAvailability()).toEqual(paused);
      expect(split.getSyntaxAvailability()).toEqual(paused);
      expect(editor.isFoldedAtBufferRow(2)).toBeTrue();
      expect(buffer.getSyntaxSnapshotToken()).toBeNull();
      expect(await split.analyzeSyntax(absentAnalysis, "scan")).toBeNull();
      if (backend === "worker") {
        expect(sendEdits).not.toHaveBeenCalled();
        expect(mode.session.closed).toBeTrue();
        expect([...mode.service.sessions.values()].some((entry) => entry.buffer === buffer)).toBe(
          false,
        );
      }

      buffer.setTextInRange([start, buffer.getEndPosition()], "const updated = 2;\n");
      expect(editor.getGrammar()).toBe(grammar);
      expect(split.getSyntaxAvailability()).toEqual({ available: true });
      expect(await split.analyzeSyntax(analysis, "rootChildren")).toContain("const updated = 2;");
      expect(editor.isFoldedAtBufferRow(2)).toBeTrue();
      expect(grammarChanged).not.toHaveBeenCalled();
      expect(availabilityChanged.calls.allArgs()).toEqual([[paused], [{ available: true }]]);
      expect(buffer.getLanguageMode()).not.toBe(mode);
      if (backend === "worker") {
        expect(buffer.getLanguageMode().session.id).not.toBe(mode.session.id);
      }
    });
  }

  it("skips speculative syntax for a worker paste whose candidate exceeds the limit", async () => {
    lumine.grammars.syntaxExecution = "worker";
    const editor = openUntitledJavaScript();
    detachedEditors.push(editor);
    const buffer = editor.getBuffer();
    const clipboardText = "const pasted = true;\n".repeat(4);
    lumine.config.set(
      "core.grammarLoadLimit",
      limitForLength(javascript.length + clipboardText.length),
    );
    expect(await editor.whenGrammarSettled()).toBeTrue();
    const prepareIndent = spyOn(
      buffer.getLanguageMode(),
      "scanPreparedIndentation",
    ).and.callThrough();
    editor.setCursorBufferPosition(buffer.getEndPosition());

    await editor.pasteText({
      clipboard: { readWithMetadata: () => ({ text: clipboardText }) },
      autoIndent: true,
    });

    expect(editor.getText()).toBe(javascript + clipboardText);
    expect(prepareIndent).not.toHaveBeenCalled();
    expect(editor.getSyntaxAvailability()).toEqual(paused);
  });

  it("repaints unchanged text when a setting pauses and resumes syntax", async () => {
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
    const editor = await lumine.workspace.open("sample.js");
    const buffer = editor.getBuffer();
    editor.setText("const value = 2;\n");
    const revision = buffer.getTextRevision();
    const numericToken = () => editor.getElement().querySelector(".syntax--numeric");
    await conditionPromise(() => numericToken()?.textContent === "2", "initial syntax highlight");

    lumine.config.set("core.grammarLoadLimit", limitForLength(buffer.getLength()));
    await conditionPromise(() => !numericToken(), "suspended syntax highlight to clear");
    expect(editor.getSyntaxAvailability()).toEqual(paused);

    lumine.config.set("core.grammarLoadLimit", 0);
    await conditionPromise(() => numericToken()?.textContent === "2", "syntax highlight to resume");
    expect(buffer.getTextRevision()).toBe(revision);
  });

  it("keeps the grammar choice separate from permission to analyze the current oversized text", async () => {
    const editor = await lumine.workspace.open("sample.js");
    const buffer = editor.getBuffer();
    const grammar = editor.getGrammar();
    lumine.config.set("core.grammarLoadLimit", limitForLength(buffer.getLength()));
    expect(editor.getSyntaxAvailability()).toEqual(paused);

    lumine.grammars.assignGrammar(editor, grammar);
    expect(editor.getSyntaxAvailability()).toEqual(paused);
    expect(lumine.grammars.getAssignedLanguageId(buffer)).toBe(grammar.scopeName);
    lumine.grammars.autoAssignLanguageMode(buffer);
    expect(editor.getSyntaxAvailability()).toEqual(paused);
    expect(lumine.grammars.getAssignedLanguageId(buffer)).toBeUndefined();
    const [warning] = pauseWarnings();
    const allow = enableAction(warning);
    allow();
    expect(warning.isDismissed()).toBeTrue();
    expect(await editor.whenGrammarSettled()).toBeTrue();
    expect(editor.getSyntaxAvailability()).toEqual({ available: true });
    expect(lumine.grammars.getAssignedLanguageId(buffer)).toBeUndefined();

    const original = buffer.getText();
    buffer.append("\n");
    expect(editor.getSyntaxAvailability()).toEqual({ available: true });
    buffer.setText("const small = true;\n");
    expect(editor.getSyntaxAvailability()).toEqual({ available: true });
    buffer.setText(original);
    expect(editor.getSyntaxAvailability()).toEqual(paused);
    const [nextWarning] = pauseWarnings();
    expect(nextWarning).not.toBe(warning);
    allow();
    expect(editor.getSyntaxAvailability()).toEqual(paused);
    expect(pauseWarnings()).toEqual([nextWarning]);

    lumine.config.set("core.grammarLoadLimit", 0);
    expect(nextWarning.isDismissed()).toBeTrue();
    expect(editor.getSyntaxAvailability()).toEqual({ available: true });
    expect(await editor.whenGrammarSettled()).toBeTrue();
  });

  it("dismisses a destroyed document's warning and retires its enabling action", async () => {
    const editor = await lumine.workspace.open("sample.js");
    lumine.config.set("core.grammarLoadLimit", limitForLength(1));
    const [warning] = pauseWarnings();
    const allow = enableAction(warning);
    editor.destroy();
    expect(warning.isDismissed()).toBeTrue();
    expect(allow).not.toThrow();
    expect(pauseWarnings()).toEqual([]);
  });

  it("reinstalls admission for a suspended buffer that is maintained again", () => {
    const buffer = new TextBuffer({ text: javascript });
    try {
      lumine.config.set("core.grammarLoadLimit", limitForLength(javascript.length));
      const maintenance = lumine.grammars.maintainLanguageMode(buffer);
      const [warning] = pauseWarnings();
      const grammar = buffer.getLanguageMode().grammar;
      maintenance.dispose();
      expect(warning.isDismissed()).toBeTrue();

      lumine.grammars.maintainLanguageMode(buffer);
      const [nextWarning] = pauseWarnings();
      expect(nextWarning).toBeDefined();
      expect(nextWarning).not.toBe(warning);
      expect(buffer.getLanguageMode().grammar).toBe(grammar);
      enableAction(nextWarning)();
      expect(buffer.getLanguageMode().syntaxAvailability?.available).not.toBe(false);
    } finally {
      buffer.destroy();
    }
  });

  it("rechecks restored dirty and untitled text without persisting an analysis permission", async () => {
    const characterLimit = 1024;
    lumine.config.set("core.grammarLoadLimit", limitForLength(characterLimit));
    const dirty = await lumine.workspace.open("sample.js");
    expect(dirty.getBuffer().getLength()).toBeLessThan(characterLimit);
    const oversizedText = "const restored = true;\n".repeat(70);
    dirty.setText(oversizedText);
    expect(dirty.getSyntaxAvailability()).toEqual(paused);
    const [warning] = pauseWarnings();
    enableAction(warning)();
    expect(dirty.getSyntaxAvailability()).toEqual({ available: true });

    const untitled = await lumine.workspace.open();
    lumine.grammars.assignLanguageMode(untitled, "source.js");
    untitled.setText(oversizedText);
    expect(untitled.getSyntaxAvailability()).toEqual(paused);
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
      expect(editors.length).toBe(2);
      for (const editor of editors) {
        const buffer = editor.getBuffer();
        expect(buffer.getText()).toBe(oversizedText);
        expect(editor.getGrammar().scopeName).toBe("source.js");
        expect(editor.getSyntaxAvailability()).toEqual(paused);
        expect(restored.grammars.getAssignedLanguageId(buffer)).toBe(
          editor.getPath() ? undefined : "source.js",
        );
        expect(await editor.analyzeSyntax(absentAnalysis, "scan")).toBeNull();
      }
      expect(restored.grammars.syntaxWorkerService?.sessions.size ?? 0).toBe(0);
    } finally {
      restored.uninstallUncaughtErrorHandler();
      restored.destroy();
    }
  });
});
