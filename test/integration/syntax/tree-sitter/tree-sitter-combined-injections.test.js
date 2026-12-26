const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const CSON = require("@lumine-code/season");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const TreeSitterGrammar = require("../../../../src/syntax/tree-sitter/grammar");
const TreeSitterLanguageMode = require("../../../../src/syntax/tree-sitter/language-mode");

describe("Tree-sitter combined injections", () => {
  let buffer, mode, grammars, registrations, javascript, point;

  function grammar(repository, filename, scopeName, injectionNames) {
    const file = require.resolve(`${repository}/grammars/${filename}`);
    const result = new TreeSitterGrammar(lumine.grammars, file, {
      ...CSON.readFileSync(file),
      scopeName,
      injectionNames,
    });
    grammars.push(result);
    registrations.push(lumine.grammars.addGrammar(result));
    return result;
  }

  async function start(source, root = javascript) {
    buffer = new TextBuffer({ text: source });
    mode = new TreeSitterLanguageMode({
      buffer,
      grammar: root,
      config: lumine.config,
      grammars: lumine.grammars,
      injectionCandidateChunkCodeUnits: 128,
      injectionReconcileChunkSize: 20,
    });
    buffer.setLanguageMode(mode);
    await mode.ready;
    await mode.atGrammarSettlement();
  }

  const layers = () =>
    mode.getAllInjectionLayers().filter((layer) => layer.injectionPoint === point);
  const contents = () =>
    layers()[0]
      ?.getCurrentRanges()
      .map((range) => buffer.getTextInRange(range)) ?? [];
  const scopesAt = (needle) =>
    mode
      .scopeDescriptorForPosition(
        buffer.positionForCharacterIndex(buffer.getText().indexOf(needle)),
      )
      .getScopesArray();
  async function replace(from, to) {
    const index = buffer.getText().indexOf(from);
    if (index < 0) throw new Error(`Missing source text: ${from}`);
    buffer.setTextInRange(
      [
        buffer.positionForCharacterIndex(index),
        buffer.positionForCharacterIndex(index + from.length),
      ],
      to,
    );
    await mode.atTransactionEnd();
  }

  beforeEach(() => {
    grammars = [];
    registrations = [];
    javascript = grammar("language-javascript", "javascript.json", "source.audit-js", ["audit-js"]);
    grammar("language-regex", "regex.json", "source.audit-regex", [
      "audit-regex",
      "audit-regex-other",
    ]);
    point = {
      type: "regex_pattern",
      language: () => "audit-regex",
      content: (node) => node,
      combined: true,
      languageScope: null,
    };
    javascript.addInjectionPoint(point);
  });

  afterEach(() => {
    buffer?.destroy();
    for (const registration of registrations) registration.dispose();
    for (const item of grammars) item.subscriptions.dispose();
  });

  it("shares one parser without rediscovering untouched members on outside edits", async (t) => {
    const source = [
      "const marker = 0;",
      ...Array.from({ length: 1000 }, (_, i) => `const p${i} = /value${i}+/;`),
    ].join("\n");
    await start(source);
    assert.equal(layers().length, 1);
    const layer = layers()[0];
    t.mock.method(point, "language");
    t.mock.method(point, "content");
    t.mock.method(layer, "update");
    await replace("0;", "1;");
    assert.equal(point.language.mock.callCount(), 0);
    assert.equal(point.content.mock.callCount(), 0);
    assert.equal(layer.update.mock.callCount(), 0);
    assert.equal(layers()[0], layer);
    assert.equal(contents().length, 1000);
  });

  it("reuses the shared layer while locally replacing one member", async (t) => {
    await start("const a = /a+/;\nconst b = /b+/;\nconst c = /c+/;");
    const layer = layers()[0];
    t.mock.method(point, "language");
    await replace("b+", "bb*");
    assert.equal(layers()[0], layer);
    assert.equal(point.language.mock.callCount(), 1);
    assert.deepEqual(contents(), ["a+", "bb*", "c+"]);
    assert.ok(scopesAt("*").includes("keyword.operator.quantifier.regexp"));
    assert.ok(!scopesAt("c+").includes("source.audit-regex"));
  });

  it("preserves scopes compared with independent regex layers", async () => {
    const source = String.raw`const a = /^([a-z]+)$/; const b = /\bfoo|bar\b/;
const c = /(?<name>a+)\k<name>/; const d = /[\]\d]+\?/;`;
    point.combined = false;
    await start(source);
    const scopes = () =>
      Array.from(source, (_, index) =>
        mode.scopeDescriptorForPosition(buffer.positionForCharacterIndex(index)).getScopesArray(),
      );
    const independent = scopes();
    assert.equal(layers().length, 4);
    buffer.destroy();
    point.combined = true;
    await start(source);
    assert.equal(layers().length, 1);
    assert.deepEqual(scopes(), independent);
  });

  it("reuses parser ranges for an equal-length edit inside one member", async (t) => {
    await start("const a = /a+/;\nconst b = /b*/;");
    const layer = layers()[0];
    const serializedRanges = layer.lastIncludedRanges;
    const markers = layer.currentRangesLayer.getMarkers();
    t.mock.method(layer, "setCurrentRanges");
    await replace("a+", "c?");
    assert.equal(layer.setCurrentRanges.mock.callCount(), 0);
    assert.equal(layer.lastIncludedRanges, serializedRanges);
    assert.deepEqual(layer.currentRangesLayer.getMarkers(), markers);
    assert.deepEqual(contents(), ["c?", "b*"]);
    assert.ok(scopesAt("?").includes("keyword.operator.quantifier.regexp"));
  });

  it("preserves independent-layer scopes for partial and malformed regex patterns", async () => {
    for (const pattern of ["(", "(?<name>", String.raw`\u`, "[a-z"]) {
      const source = `const a = /${pattern}/;\nconst b = /x+/;`;
      point.combined = false;
      await start(source);
      const independent = Array.from(source, (_, index) =>
        mode.scopeDescriptorForPosition(buffer.positionForCharacterIndex(index)).getScopesArray(),
      );
      buffer.destroy();
      point.combined = (node) => {
        try {
          new RegExp(node.text);
          return true;
        } catch {
          return false;
        }
      };
      await start(source);
      const combined = Array.from(source, (_, index) =>
        mode.scopeDescriptorForPosition(buffer.positionForCharacterIndex(index)).getScopesArray(),
      );
      assert.deepEqual(combined, independent, pattern);
      buffer.destroy();
    }
  });

  it("matches a fresh parse through dense member insertion, deletion and partial syntax", async () => {
    point.combined = (node) => {
      try {
        new RegExp(node.text);
        return true;
      } catch {
        return false;
      }
    };
    await start(Array.from({ length: 300 }, (_, i) => `const p${i} = /value${i}+/;`).join("\n"));
    async function assertFresh() {
      const freshBuffer = new TextBuffer({ text: buffer.getText() });
      const fresh = new TreeSitterLanguageMode({
        buffer: freshBuffer,
        grammar: javascript,
        config: lumine.config,
        grammars: lumine.grammars,
      });
      freshBuffer.setLanguageMode(fresh);
      try {
        await fresh.ready;
        await fresh.atGrammarSettlement();
        const freshRanges = fresh
          .getAllInjectionLayers()
          .filter((layer) => layer.injectionPoint === point)
          .flatMap((layer) => layer.getCurrentRanges());
        const currentRanges = layers().flatMap((layer) => layer.getCurrentRanges());
        const actual = currentRanges.sort((a, b) => a.compare(b)).map((range) => range.serialize());
        const expected = freshRanges.sort((a, b) => a.compare(b)).map((range) => range.serialize());
        const differingIndex = actual.findIndex(
          (range, index) => JSON.stringify(range) !== JSON.stringify(expected[index]),
        );
        assert.deepEqual(
          actual,
          expected,
          JSON.stringify({
            actualCount: actual.length,
            expectedCount: expected.length,
            differingIndex,
            actual: actual[differingIndex],
            expected: expected[differingIndex],
          }),
        );
        for (const needle of ["value0+", "value150+", "value299+", "last+"]) {
          const index = buffer.getText().indexOf(needle);
          if (index < 0) continue;
          const position = buffer.positionForCharacterIndex(index + needle.length - 1);
          assert.deepEqual(
            mode.scopeDescriptorForPosition(position).getScopesArray(),
            fresh.scopeDescriptorForPosition(position).getScopesArray(),
            JSON.stringify({
              needle,
              position,
              revision: buffer.getTextRevision(),
              pending: mode.publicationPending,
              layers: layers().map((layer) => ({
                revision: layer.tree?.revision,
                dirty: layer.treeIsDirty,
                nodeType: layer.tree?.rootNode.descendantForPosition(position)?.type,
                end: layer.tree?.rootNode.endPosition,
              })),
            }),
          );
        }
      } finally {
        freshBuffer.destroy();
      }
    }
    await replace("value125+", "(?<bad>");
    await assertFresh();
    await replace("const p125 = /(?<bad>/;\n", "");
    await assertFresh();
    buffer.insert([0, 0], "const first = /start*/;\n");
    await mode.atTransactionEnd();
    await assertFresh();
    buffer.append("\nconst last = /last+/;");
    await mode.atTransactionEnd();
    await assertFresh();
  });

  it("adds and removes members at either end and retires the final group", async () => {
    await start("const a = /a+/;\nconst b = /b+/;");
    const layer = layers()[0];
    await replace("/a+/", "123");
    assert.deepEqual(contents(), ["b+"]);
    buffer.append("\nconst c = /c*/;");
    await mode.atTransactionEnd();
    assert.deepEqual(contents(), ["b+", "c*"]);
    assert.equal(layers()[0], layer);
    await replace("/b+/", "456");
    await replace("/c*/", "789");
    assert.equal(layers().length, 0);
    assert.equal(mode.rootLanguageLayer.combinedInjectionMembersLayer.getMarkerCount(), 0);
    assert.equal(mode.rootLanguageLayer.combinedInjectionGroups.size, 0);
  });

  it("tracks shifts before and between members without rebuilding their ranges", async (t) => {
    await start("let marker = 0;\nconst a = /a+/;\nlet value = 0;\nconst b = /b*/;");
    const layer = layers()[0];
    t.mock.method(point, "language");
    t.mock.method(layer, "update");
    buffer.insert([0, 0], "\n");
    await mode.atTransactionEnd();
    await replace("value = 0", "value = 1000");
    assert.equal(point.language.mock.callCount(), 0);
    assert.equal(layer.update.mock.callCount(), 0);
    assert.deepEqual(contents(), ["a+", "b*"]);
    assert.ok(scopesAt("*").includes("keyword.operator.quantifier.regexp"));
  });

  it("removes collapsed owner markers when the whole buffer is deleted", async () => {
    await start("const a = /a+/;\nconst b = /b*/;");
    buffer.setText("");
    await mode.atTransactionEnd();
    assert.equal(layers().length, 0);
    assert.equal(mode.injectionsMarkerLayer.getMarkerCount(), 0);
    assert.equal(mode.rootLanguageLayer.combinedInjectionMembersLayer.getMarkerCount(), 0);
  });

  it("rebuilds after removing and adding a registration", async () => {
    await start("const a = /a+/; const b = /b*/;");
    javascript.removeInjectionPoint(point);
    await mode.atGrammarSettlement();
    assert.equal(layers().length, 0);
    javascript.addInjectionPoint(point);
    await mode.atGrammarSettlement();
    assert.equal(layers().length, 1);
    assert.deepEqual(contents(), ["a+", "b*"]);
  });

  it("keeps language names and coterminous registrations in separate groups", async () => {
    point.language = (node) => (node.text.startsWith("a") ? "audit-regex" : "audit-regex-other");
    const second = {
      ...point,
      language: () => "audit-regex",
      languageScope: "source.audit-secondary",
    };
    javascript.addInjectionPoint(second);
    await start("const a = /a+/; const b = /b*/;");
    assert.equal(layers().length, 2);
    assert.equal(
      mode.getAllInjectionLayers().filter((layer) => layer.injectionPoint === second).length,
      1,
    );
    assert.ok(scopesAt("+").includes("source.audit-secondary"));
  });

  it("combines disjoint content while excluding children and preserving parent ranges", async () => {
    javascript.removeInjectionPoint(point);
    point = {
      type: "template_string",
      language: () => "audit-regex",
      content: (node) => node.children.filter((child) => child.type === "string_fragment"),
      combined: true,
      languageScope: null,
    };
    javascript.addInjectionPoint(point);
    await start("const a = `first${value}second`; const b = `third${other}fourth`;");
    assert.equal(layers().length, 1);
    assert.ok(!contents().join("").includes("value"));
    assert.ok(!contents().join("").includes("other"));
    await replace("value", "longerValue");
    assert.equal(layers().length, 1);
    assert.ok(!contents().join("").includes("longerValue"));
  });

  it("joins line comments with newlines for multi-line documentation", async () => {
    javascript.removeInjectionPoint(point);
    point = {
      type: "comment",
      language: (node) => (node.text.startsWith("///") ? "audit-regex" : null),
      content: (node) => node,
      combined: true,
      newlinesBetween: true,
      languageScope: null,
    };
    javascript.addInjectionPoint(point);
    await start("/// first\nlet gap = 0;\n/// second\n/// third");
    assert.equal(contents().join(""), "/// first\n/// second\n/// third");
    await replace("/// second", "// ordinary");
    assert.equal(contents().join(""), "/// first\n/// third");
  });

  it("maintains combined leaves nested through HTML and EJS", async () => {
    const html = grammar("language-html", "html.json", "text.audit-html", ["audit-html"]);
    html.addInjectionPoint({
      type: "script_element",
      language: () => "audit-js",
      content: (node) => node.child(1),
    });
    const ejs = grammar("language-html", "ejs.json", "text.audit-ejs", []);
    ejs.addInjectionPoint({
      type: "template",
      language: () => "audit-html",
      content: (node) => node.descendantsOfType("content"),
    });
    await start(
      "<div>before</div>\n<script>const a = /a+/; const b = /b*/;</script>\n<% const x = 0; %>",
      ejs,
    );
    assert.equal(layers().length, 1);
    const layer = layers()[0];
    assert.equal(layer.depth, 3);
    await replace("a+", "aa?");
    assert.equal(layers()[0], layer);
    assert.deepEqual(contents(), ["aa?", "b*"]);
    assert.ok(scopesAt("?").includes("keyword.operator.quantifier.regexp"));
    await replace("/b*/", "123");
    assert.deepEqual(contents(), ["aa?"]);
  });

  it("preserves parent clipping through nested registration changes", async () => {
    const html = grammar("language-html", "html.json", "text.audit-html", ["audit-html"]);
    html.addInjectionPoint({
      type: "script_element",
      language: () => "audit-js",
      content: (node) => node.child(1),
    });
    point.content = () => ({
      startIndex: 0,
      endIndex: 4,
      startPosition: { row: 0, column: 0 },
      endPosition: { row: 0, column: 4 },
    });
    await start("<div>outside</div>\n<script>const a = /a+/;</script>", html);
    assert.equal(layers().length, 0);
    point.content = (node) => node;
    javascript.removeInjectionPoint(point);
    javascript.addInjectionPoint(point);
    await mode.atGrammarSettlement();
    assert.equal(layers().length, 1);
    assert.deepEqual(contents(), ["a+"]);
    point.content = () => ({
      startIndex: 0,
      endIndex: 4,
      startPosition: { row: 0, column: 0 },
      endPosition: { row: 0, column: 4 },
    });
    javascript.removeInjectionPoint(point);
    javascript.addInjectionPoint(point);
    await mode.atGrammarSettlement();
    assert.equal(layers().length, 0);
    assert.ok(!scopesAt("outside").includes("source.audit-regex"));
  });

  it("recomputes joined whitespace when a gap stops being whitespace", async () => {
    javascript.removeInjectionPoint(point);
    point = { ...point, type: "comment", includeAdjacentWhitespace: true };
    javascript.addInjectionPoint(point);
    await start("/* first */  /* second */");
    assert.equal(layers().length, 1);
    assert.deepEqual(contents(), ["/* first */  /* second */"]);
    await replace("  ", " 0; ");
    assert.deepEqual(contents(), ["/* first */", "/* second */"]);
  });

  it("keeps the last committed group when a local content callback throws", async (t) => {
    await start("const a = /a+/;\nconst b = /b*/;");
    const layer = layers()[0];
    const members = mode.rootLanguageLayer.combinedInjectionMembersLayer.getMarkerCount();
    let calls = 0;
    t.mock.method(point, "content", (node) => {
      if (++calls === 2) throw new Error("broken combined content");
      return node;
    });
    assert.throws(() => mode.rootLanguageLayer._populateInjections(buffer.getRange(), null), {
      message: "broken combined content",
    });
    assert.equal(layers()[0], layer);
    assert.equal(mode.rootLanguageLayer.combinedInjectionMembersLayer.getMarkerCount(), members);
  });

  it("discards prepared member markers when a yielded plan is superseded", async (t) => {
    let resume;
    const original = TreeSitterLanguageMode.prototype._yieldForInjectionReconcile;
    t.mock.method(TreeSitterLanguageMode.prototype, "_yieldForInjectionReconcile", function () {
      if (!resume)
        return new Promise((resolve) => {
          resume = resolve;
        });
      return original.call(this);
    });
    const initializing = start(
      Array.from({ length: 40 }, (_, i) => `const p${i} = /value${i}+/;`).join("\n"),
    );
    while (!resume) await new Promise((resolve) => setTimeout(resolve, 0));
    buffer.setText("const final = /z+/;");
    resume();
    await initializing;
    await mode.atTransactionEnd();
    assert.equal(layers().length, 1);
    assert.deepEqual(contents(), ["z+"]);
    assert.equal(mode.rootLanguageLayer.combinedInjectionMembersLayer.getMarkerCount(), 1);
  });

  it("reevaluates grouped callbacks when their configuration requests a full rescan", async () => {
    let enabled = true;
    point.language = () => (enabled ? "audit-regex" : null);
    await start("const a = /a+/; const b = /b*/;");
    enabled = false;
    mode.repopulateInjections();
    await mode.atGrammarSettlement();
    assert.equal(layers().length, 0);
    enabled = true;
    mode.repopulateInjections();
    await mode.atGrammarSettlement();
    assert.deepEqual(contents(), ["a+", "b*"]);
  });
});
