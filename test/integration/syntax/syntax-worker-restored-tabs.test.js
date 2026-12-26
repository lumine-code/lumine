const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const analysis = require.resolve("../../../spec/fixtures/syntax-worker-analysis");

describe("Syntax for restored tabs", () => {
  let execution;

  beforeEach(async () => {
    execution = lumine.grammars.syntaxExecution;
    lumine.grammars.syntaxExecution = "inline";
    await lumine.packages.activatePackage("language-javascript");
    globalThis.attachToDOM(lumine.workspace.getElement());
  });

  afterEach(() => {
    for (const editor of lumine.workspace.getTextEditors()) editor.destroy();
    lumine.grammars.syntaxWorkerService?.dispose();
    lumine.grammars.syntaxWorkerService = null;
    lumine.grammars.syntaxExecution = execution;
  });

  async function restoreTabs() {
    const { grammars, project, workspace, deserializers } = lumine;
    const leftPane = workspace.getActivePane();
    const rightPane = leftPane.splitRight({ activate: false });
    const open = async (name, pane) => {
      const filename = path.join(lumine.getConfigDirPath(), `restored-${name}.js`);
      const editor = await workspace.open(filename, { pane, activatePane: false });
      editor.setText(`const ${name} = true;\n`);
      return editor;
    };
    const left = await open("left", leftPane);
    await open("hidden", leftPane);
    await open("right", rightPane);
    leftPane.activateItem(left);
    const projectState = project.serialize({ isUnloading: false });
    const workspaceState = workspace.serialize();
    for (const editor of workspace.getTextEditors()) editor.destroy();

    grammars.syntaxExecution = "worker";
    await project.deserialize(projectState);
    const service = grammars.syntaxWorkerService;
    assert.equal(service.sessions.size, 0);
    assert.equal(service.client, undefined);
    workspace.deserialize(workspaceState, deserializers);
    const editors = new Map(
      workspace.getTextEditors().map((editor) => [path.basename(editor.getPath()), editor]),
    );
    return [
      editors.get("restored-left.js"),
      editors.get("restored-right.js"),
      editors.get("restored-hidden.js"),
      service,
    ];
  }

  it("opens syntax for the visible editors of both panes and waits for a hidden tab's first display", async () => {
    const [left, right, hidden, service] = await restoreTabs();
    const mode = (editor) => editor.getBuffer().getLanguageMode();
    await conditionPromise(() => Boolean(mode(left).session && mode(right).session));
    assert.equal(service.sessions.size, 2);
    assert.equal(hidden.getGrammar().scopeName, "source.js");
    assert.deepEqual(left.getSyntaxAvailability(), { available: true });
    assert.deepEqual(right.getSyntaxAvailability(), { available: true });
    assert.deepEqual(hidden.getSyntaxAvailability(), { available: true, deferred: true });
    assert.equal(hidden.getBuffer().getSyntaxSnapshotToken(), null);
    assert.equal(mode(hidden).getHighlightingStatus().state, "pending");
    assert.equal(mode(hidden).session, undefined);

    lumine.workspace.paneForItem(hidden).activateItem(hidden);
    await conditionPromise(() => Boolean(mode(hidden).session));
    assert.equal(service.sessions.size, 3);
    assert.deepEqual(hidden.getSyntaxAvailability(), { available: true });
    assert.equal(await hidden.whenGrammarSettled(), true);
    assert.deepEqual(await hidden.analyzeSyntax(analysis, "rootChildren"), [
      "const hidden = true;",
    ]);
  });

  it("honors explicit analysis of an edited dormant buffer and uses its latest root ranges", async () => {
    const [left, right, hidden, service] = await restoreTabs();
    await conditionPromise(() =>
      Boolean(
        left.getBuffer().getLanguageMode().session && right.getBuffer().getLanguageMode().session,
      ),
    );
    const buffer = hidden.getBuffer();
    const mode = buffer.getLanguageMode();
    assert.equal(buffer.getText(), "const hidden = true;\n");
    const originalEpoch = mode.getSyntaxRequestEpoch();
    buffer.setPath(path.join(lumine.getConfigDirPath(), "renamed-hidden.js"));
    assert.equal(buffer.getLanguageMode(), mode);
    assert.notEqual(mode.getSyntaxRequestEpoch(), originalEpoch);
    buffer.setText("const ignored = false;\nconst updated = true;\n");
    const indentation = Promise.withResolvers();
    hidden.trackIndentation(indentation.promise, mode);
    const obsolete = hidden.analyzeSyntax(analysis, "rootChildren");
    const ranges = lumine.grammars.setRootLanguageRanges(buffer, {
      module: analysis,
      method: "rootRanges",
      params: { prefix: "const updated" },
    });
    try {
      indentation.resolve();
      assert.equal(await obsolete, null);
      assert.equal(
        await hidden.analyzeSyntax(analysis, "rootChildren", null, { signal: AbortSignal.abort() }),
        null,
      );
      assert.equal(mode.session, undefined);
      assert.equal(service.sessions.size, 2);
      assert.deepEqual(await hidden.analyzeSyntax(analysis, "rootChildren"), [
        "const updated = true;",
      ]);
      assert.equal(service.sessions.size, 3);
      assert.notEqual(buffer.getSyntaxSnapshotToken(), null);
    } finally {
      ranges.dispose();
    }
  });

  it("captures the committed text when a dormant buffer is first queried during a transaction", async () => {
    const [, , hidden, service] = await restoreTabs();
    const buffer = hidden.getBuffer();
    const mode = buffer.getLanguageMode();
    assert.equal(mode.session, undefined);
    let obsolete;
    buffer.transact(() => {
      buffer.setText("const first = true;\n");
      obsolete = buffer.analyzeSyntax(analysis, "rootChildren");
      buffer.append("const second = true;\n");
    });
    assert.equal(await obsolete, null);
    assert.deepEqual(await buffer.analyzeSyntax(analysis, "rootChildren"), [
      "const first = true;",
      "const second = true;",
    ]);
    assert.equal(mode.error, undefined);
    assert.equal(service.sessions.get(mode.session.id), mode.session);
    assert.notEqual(buffer.getSyntaxSnapshotToken(), null);
  });

  it("closes a dormant restored editor without creating or releasing a worker session", async (t) => {
    const [left, right, hidden, service] = await restoreTabs();
    await conditionPromise(() =>
      Boolean(
        left.getBuffer().getLanguageMode().session && right.getBuffer().getLanguageMode().session,
      ),
    );
    const release = t.mock.method(service, "release");
    hidden.destroy();
    assert.equal(release.mock.callCount(), 0);
    assert.equal(service.sessions.size, 2);
  });
});
