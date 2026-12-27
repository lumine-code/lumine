const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const Package = require("../../../src/packages/package");
const GrammarRegistry = require("../../../src/syntax/grammar-registry");

describe("Package grammar loading during workspace restoration", () => {
  let pack;
  let grammarRegistry;
  let injectionRegistration;
  let grammarPath;
  const injectionPoint = {
    type: "comment",
    language: () => "todo",
    content: (node) => node,
  };

  const buildPackage = (name) =>
    new Package({
      path: path.join(
        require("node:path").resolve(__dirname, "../../../spec"),
        "fixtures",
        "packages",
        name,
      ),
      metadata: { name },
      bundledPackage: false,
      packageManager: lumine.packages,
      grammarRegistry,
      notificationManager: lumine.notifications,
    });

  beforeEach(() => {
    grammarRegistry = new GrammarRegistry({ config: lumine.config });
    pack = buildPackage("package-with-tree-sitter-grammar");
    grammarPath = path.join(pack.path, "grammars", "some-language.json");
    // Activation publishes service injection points before asynchronous
    // grammar discovery finishes. Workspace restore must keep that grammar.
    pack.grammarsActivated = true;
    injectionRegistration = grammarRegistry.addInjectionPoint("some-language", injectionPoint);
  });

  afterEach(() => {
    injectionRegistration.dispose();
    for (const grammar of pack.grammars) grammar.deactivate();
    grammarRegistry.clear();
  });

  it("uses the startup paths once without repeating directory probes", async (t) => {
    pack.initialGrammarPaths = [grammarPath];
    const fs = require("@lumine-code/fs-plus");
    const list = t.mock.method(fs, "list");
    const exists = t.mock.method(fs, "exists");
    await Promise.all([pack.loadGrammars(), pack.loadSettings(null, [])]);
    for (const dir of ["grammars", "settings"]) {
      const expected = path.join(pack.path, dir);
      assert.equal(
        list.mock.calls.some((c) => c.arguments[0] === expected),
        false,
      );
      assert.equal(
        exists.mock.calls.some((c) => c.arguments[0] === expected),
        false,
      );
    }
    const grammar = grammarRegistry.grammarForId("some-language");
    assert.equal(grammar.grammarFilePath, grammarPath);
    assert.deepEqual(grammar.injectionPointsByType.comment, [injectionPoint]);
    pack.loadGrammarsSync();
    assert.equal(pack.grammars[0], grammar);
    assert.equal(pack.initialGrammarPaths, null);
  });

  it("keeps the asynchronously loaded grammar and its injections during synchronous restore", async (t) => {
    await pack.loadGrammars();
    const grammar = grammarRegistry.grammarForId("some-language");
    assert.deepEqual(grammar.injectionPointsByType.comment, [injectionPoint]);
    assert.equal(pack.grammarsLoaded, true);
    t.mock.method(grammarRegistry, "readGrammar", () => {});
    await pack.loadGrammars();
    assert.equal(grammarRegistry.readGrammar.mock.callCount(), 0);

    // Workspace.deserialize preloads packagesWithActiveGrammars this way.
    pack.loadGrammarsSync();

    assert.deepEqual(pack.grammars, [grammar]);
    assert.equal(grammarRegistry.grammarForId("some-language"), grammar);
    assert.deepEqual(grammarRegistry.grammarForId("some-language").injectionPointsByType.comment, [
      injectionPoint,
    ]);
  });

  it("discards a pending asynchronous read when synchronous restore already loaded its grammar", async (t) => {
    let finishRead;
    t.mock.method(
      pack,
      "getCachedResourcePaths",
      (
        (result) => () =>
          result
      )([grammarPath]),
    );
    t.mock.method(grammarRegistry, "readGrammar", (_path, callback) => {
      finishRead = callback;
    });
    const pendingGrammar = grammarRegistry.readGrammarSync(grammarPath);
    const load = pack.loadGrammars();
    assert.notEqual(finishRead, undefined);

    pack.loadGrammarsSync();
    const grammar = grammarRegistry.grammarForId("some-language");
    assert.deepEqual(grammar.injectionPointsByType.comment, [injectionPoint]);

    finishRead(null, pendingGrammar);
    await load;

    assert.equal(pack.grammarsLoaded, true);
    assert.deepEqual(pack.grammars, [grammar]);
    assert.equal(grammarRegistry.grammarForId("some-language"), grammar);
    assert.deepEqual(grammar.injectionPointsByType.comment, [injectionPoint]);
  });

  for (const grammarsActivated of [true, false]) {
    const activationState = grammarsActivated ? "active" : "inactive";
    it(`preserves an ${activationState} descriptor already loaded asynchronously during synchronous restore`, async (t) => {
      injectionRegistration.dispose();
      pack = buildPackage("package-with-grammars");
      pack.grammarsActivated = grammarsActivated;
      injectionRegistration = grammarRegistry.addInjectionPoint("source.alot", injectionPoint);
      const firstPath = path.join(pack.path, "grammars", "alot.json");
      const secondPath = path.join(pack.path, "grammars", "alittle.json");
      const firstGrammar = grammarRegistry.readGrammarSync(firstPath);
      const pendingGrammar = grammarRegistry.readGrammarSync(secondPath);
      let finishRead;
      t.mock.method(
        pack,
        "getCachedResourcePaths",
        (
          (result) => () =>
            result
        )([firstPath, secondPath]),
      );
      t.mock.method(grammarRegistry, "readGrammar", (filePath, callback) => {
        if (filePath === firstPath) callback(null, firstGrammar);
        else finishRead = callback;
      });
      const load = pack.loadGrammars();
      assert.deepEqual(pack.grammars, [firstGrammar]);
      assert.equal(
        grammarRegistry.grammarForId("source.alot"),
        grammarsActivated ? firstGrammar : undefined,
      );

      pack.loadGrammarsSync();
      const secondGrammar = grammarRegistry.grammarForId("source.alittle");
      finishRead(null, pendingGrammar);
      await load;

      assert.equal(pack.grammarsLoaded, true);
      assert.deepEqual(pack.grammars, [firstGrammar, secondGrammar]);
      assert.equal(grammarRegistry.grammarForId("source.alot"), firstGrammar);
      assert.equal(grammarRegistry.grammarForId("source.alittle"), secondGrammar);
      assert.deepEqual(grammarRegistry.grammarForId("source.alot").injectionPointsByType.comment, [
        injectionPoint,
      ]);
    });
  }
});

describe("Python TODO injections after workspace restoration", () => {
  let filePath;

  afterEach(() => {
    for (const editor of lumine.workspace.getTextEditors()) {
      if (editor.getPath() === filePath) editor.destroy();
    }
  });

  it("keeps TODO highlighting after restoring an open Python editor and reopening its file", async () => {
    const packageSource = (name) => {
      const checkout = path.resolve(
        require("node:path").resolve(__dirname, "../../../spec"),
        "..",
        "..",
        name,
      );
      return fs.existsSync(checkout) ? checkout : name;
    };
    const [pythonPackage] = await Promise.all([
      lumine.packages.activatePackage(packageSource("language-python")),
      lumine.packages.activatePackage(packageSource("language-todo")),
    ]);
    filePath = path.join(
      globalThis.createTempDirectory("lumine-restored-injections-"),
      "restore.py",
    );
    fs.writeFileSync(filePath, "# TODO restore\n# FIXME reopen\n");
    const editor = await lumine.workspace.open(filePath);
    await editor.getBuffer().getLanguageMode().atTransactionEnd();
    const pythonGrammar = editor.getGrammar();
    const todoScope = "storage.type.class.todo";
    assert.ok(editor.scopeDescriptorForBufferPosition([0, 3]).getScopesArray().includes(todoScope));

    const workspaceState = lumine.workspace.serialize();
    const projectState = lumine.project.serialize({ isUnloading: true });
    assert.ok(workspaceState.packagesWithActiveGrammars.includes("language-python"));
    assert.ok(workspaceState.packagesWithActiveGrammars.includes("language-todo"));
    editor.destroy();
    // Startup activates packages before restoring the project and workspace.
    // Deserialize the buffer too so the restored editor has a new parse tree.
    await lumine.project.deserialize(projectState);
    lumine.workspace.deserialize(workspaceState, lumine.deserializers);
    const restoredEditor = lumine.workspace.getActiveTextEditor();
    assert.equal(restoredEditor.getPath(), filePath);
    await restoredEditor.getBuffer().getLanguageMode().atTransactionEnd();

    assert.equal(restoredEditor.getGrammar(), pythonGrammar);
    assert.deepEqual(pythonPackage.grammars, [pythonGrammar]);
    assert.ok(
      restoredEditor.scopeDescriptorForBufferPosition([0, 3]).getScopesArray().includes(todoScope),
    );
    assert.ok(
      restoredEditor.scopeDescriptorForBufferPosition([1, 3]).getScopesArray().includes(todoScope),
    );

    restoredEditor.destroy();
    const reopenedEditor = await lumine.workspace.open(filePath);
    await reopenedEditor.getBuffer().getLanguageMode().atTransactionEnd();
    assert.equal(reopenedEditor.getGrammar(), pythonGrammar);
    assert.ok(
      reopenedEditor.scopeDescriptorForBufferPosition([0, 3]).getScopesArray().includes(todoScope),
    );
    assert.ok(
      reopenedEditor.scopeDescriptorForBufferPosition([1, 3]).getScopesArray().includes(todoScope),
    );
  });
});
