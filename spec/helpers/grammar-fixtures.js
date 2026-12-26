"use strict";

const assert = require("node:assert/strict");
const completeCleanup = require("../../src/base/complete-cleanup");
const GrammarRegistry = require("../../src/syntax/grammar-registry");
const TextBuffer = require("../../src/buffer/text-buffer");
const TreeSitterGrammar = require("../../src/syntax/tree-sitter/grammar");

// A private inline registry exposes the real syntax tree and queries without
// sharing the editor's grammar objects, injection registrations or query caches.
async function parse(t, descriptorPath, text) {
  const registry = new GrammarRegistry({ config: lumine.config });
  let buffer, grammar;
  t.after(() =>
    completeCleanup(
      [() => buffer?.destroy(), () => grammar?.deactivate(), () => registry.clear()],
      "Failed to clean up the grammar fixture",
    ),
  );

  grammar = registry.readGrammarSync(descriptorPath);
  grammar.activate();
  buffer = new TextBuffer({ text });
  assert.ok(registry.assignLanguageMode(buffer, grammar.scopeName), grammar.scopeName);
  const mode = buffer.getLanguageMode();
  await mode.ready;
  await mode.atGrammarSettlement();
  if (mode.error) throw mode.error;
  return { buffer, mode, grammar };
}

// Resolve the package again on every call so reloads never reuse stale grammars.
async function load(packageName) {
  const pack = await lumine.packages.activatePackage(packageName);
  const grammars = pack.grammars.filter((grammar) => grammar.packageName === packageName);
  assert.ok(grammars.length > 0, `No grammars registered for ${packageName}`);
  for (const grammar of grammars)
    assert.ok(grammar instanceof TreeSitterGrammar, grammar.scopeName);
  return grammars;
}

async function compileQueries(grammars) {
  const failures = [];
  for (const grammar of grammars) {
    await grammar.getLanguage();
    for (const key of Object.keys(grammar.queryPaths ?? {})) {
      if (!key.endsWith("Query")) continue;
      try {
        await grammar.getQuery(key);
      } catch (error) {
        const descriptor = error.queryDescriptor ?? grammar.describeQueryError(error, key);
        failures.push(TreeSitterGrammar.formatQueryErrorDescriptor(descriptor));
      }
    }
  }
  assert.deepEqual(failures, []);
}

async function open(t, packageName, scopeName) {
  await lumine.packages.activatePackage(packageName);
  const grammar = lumine.grammars.grammarForScopeName(scopeName);
  assert.ok(grammar, `Missing grammar ${scopeName} after activating ${packageName}`);
  const editor = await lumine.workspace.open();
  t.after(() => editor.destroy());
  editor.setGrammar(grammar);
  return editor;
}

exports.grammarFixtures = { parse, load, compileQueries, open };
