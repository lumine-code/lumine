const { it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { constant } = require("@lumine-code/underscore-plus");
const TreeSitterLanguageMode = require("../../../src/syntax/tree-sitter/language-mode");
const { Point } = require("../../../src/buffer/text-buffer");
const {
  useGrammars,
  attachLanguageMode,
  openEditor,
  expectTokensToEqual,
  createInjectionGrammars,
  ejs,
} = require("../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let editor, buffer;
beforeEach(async () => {
  editor = await openEditor();
  buffer = editor.getBuffer();
});
let jsGrammar, htmlGrammar;
beforeEach(async () => {
  ({ jsGrammar, htmlGrammar } = await createInjectionGrammars(createGrammar));
});
it("highlights code inside of injection points", async () => {
  lumine.grammars.addGrammar(jsGrammar);
  lumine.grammars.addGrammar(htmlGrammar);
  buffer.setText('node.x = html `\na ${b}<img src="d">\n`;');

  const languageMode = attachLanguageMode(buffer, jsGrammar);
  await languageMode.ready;
  await new Promise(process.nextTick);

  expectTokensToEqual(editor, [
    [
      { text: "node.", scopes: [] },
      { text: "x", scopes: ["property"] },
      { text: " = ", scopes: [] },
      { text: "html", scopes: ["function"] },
      { text: " ", scopes: [] },
      { text: "`", scopes: ["string"] },
    ],
    [
      { text: "a ", scopes: ["string", "html"] },
      { text: "${", scopes: ["string", "html", "interpolation"] },
      { text: "b", scopes: ["string", "html"] },
      { text: "}", scopes: ["string", "html", "interpolation"] },
      { text: "<", scopes: ["string", "html"] },
      { text: "img", scopes: ["string", "html", "tag"] },
      { text: " ", scopes: ["string", "html"] },
      { text: "src", scopes: ["string", "html", "attr"] },
      { text: '="d">', scopes: ["string", "html"] },
    ],
    [
      { text: "`", scopes: ["string"] },
      { text: ";", scopes: [] },
    ],
  ]);

  const range = buffer.findSync("html");
  buffer.setTextInRange(range, "xml");
  await new Promise(process.nextTick);

  expectTokensToEqual(editor, [
    [
      { text: "node.", scopes: [] },
      { text: "x", scopes: ["property"] },
      { text: " = ", scopes: [] },
      { text: "xml", scopes: ["function"] },
      { text: " ", scopes: [] },
      { text: "`", scopes: ["string"] },
    ],
    [
      { text: "a ", scopes: ["string"] },
      { text: "${", scopes: ["string", "interpolation"] },
      { text: "b", scopes: ["string"] },
      { text: "}", scopes: ["string", "interpolation"] },
      { text: '<img src="d">', scopes: ["string"] },
    ],
    [
      { text: "`", scopes: ["string"] },
      { text: ";", scopes: [] },
    ],
  ]);
});

it("preserves injection scopes when rebuilding one uncached row", async (t) => {
  lumine.grammars.addGrammar(jsGrammar);
  lumine.grammars.addGrammar(htmlGrammar);
  buffer.setText('node.x = html `\na ${b}<img src="d">\n`;');

  const languageMode = attachLanguageMode(buffer, jsGrammar);
  await languageMode.ready;
  await new Promise(process.nextTick);

  const initialScreenLines = editor.displayLayer.getScreenLines(0, 3);
  const expectedTags = initialScreenLines[1].tags;
  editor.displayLayer.cachedScreenLines.set(1, undefined);

  const buildHighlightIterator = languageMode.buildPresentationHighlightIterator.bind(languageMode);
  const seekCalls = [];
  t.mock.method(languageMode, "buildPresentationHighlightIterator", () => {
    const iterator = buildHighlightIterator();
    const seek = iterator.seek.bind(iterator);
    iterator.seek = (start, endRow) => {
      seekCalls.push({ start: Point(start.row, start.column), endRow });
      return seek(start, endRow);
    };
    return iterator;
  });

  const rebuiltScreenLines = editor.displayLayer.getScreenLines(0, 3);
  assert.equal(rebuiltScreenLines[1].lineText, 'a ${b}<img src="d">');
  assert.deepEqual(rebuiltScreenLines[1].tags, expectedTags);
  assert.deepEqual(seekCalls, [{ start: Point(1, 0), endRow: 1 }]);
});

it("highlights the content after injections", async () => {
  lumine.grammars.addGrammar(jsGrammar);
  lumine.grammars.addGrammar(htmlGrammar);
  buffer.setText("<script>\nhello();\n</script>\n<div>\n</div>");

  const languageMode = attachLanguageMode(buffer, htmlGrammar);
  await languageMode.ready;

  expectTokensToEqual(editor, [
    [
      { text: "<", scopes: ["html"] },
      { text: "script", scopes: ["html", "tag"] },
      { text: ">", scopes: ["html"] },
    ],
    [
      { text: "hello", scopes: ["html", "function"] },
      { text: "();", scopes: ["html"] },
    ],
    [
      { text: "</", scopes: ["html"] },
      { text: "script", scopes: ["html", "tag"] },
      { text: ">", scopes: ["html"] },
    ],
    [
      { text: "<", scopes: ["html"] },
      { text: "div", scopes: ["html", "tag"] },
      { text: ">", scopes: ["html"] },
    ],
    [
      { text: "</", scopes: ["html"] },
      { text: "div", scopes: ["html", "tag"] },
      { text: ">", scopes: ["html"] },
    ],
  ]);
});

it("updates a buffer's highlighting when a grammar with an injection alias is added", async () => {
  lumine.grammars.addGrammar(jsGrammar);

  buffer.setText('node.innerHTML = `\na ${b}<img src="d">\n`;');
  const languageMode = attachLanguageMode(buffer, jsGrammar);
  await languageMode.ready;

  expectTokensToEqual(editor, [
    [
      { text: "node.", scopes: [] },
      { text: "innerHTML", scopes: ["property"] },
      { text: " = ", scopes: [] },
      { text: "`", scopes: ["string"] },
    ],
    [
      { text: "a ", scopes: ["string"] },
      { text: "${", scopes: ["string", "interpolation"] },
      { text: "b", scopes: ["string"] },
      { text: "}", scopes: ["string", "interpolation"] },
      { text: '<img src="d">', scopes: ["string"] },
    ],
    [
      { text: "`", scopes: ["string"] },
      { text: ";", scopes: [] },
    ],
  ]);

  lumine.grammars.addGrammar(htmlGrammar);
  await languageMode.atGrammarSettlement();
  expectTokensToEqual(editor, [
    [
      { text: "node.", scopes: [] },
      { text: "innerHTML", scopes: ["property"] },
      { text: " = ", scopes: [] },
      { text: "`", scopes: ["string"] },
    ],
    [
      { text: "a ", scopes: ["string", "html"] },
      { text: "${", scopes: ["string", "html", "interpolation"] },
      { text: "b", scopes: ["string", "html"] },
      { text: "}", scopes: ["string", "html", "interpolation"] },
      { text: "<", scopes: ["string", "html"] },
      { text: "img", scopes: ["string", "html", "tag"] },
      { text: " ", scopes: ["string", "html"] },
      { text: "src", scopes: ["string", "html", "attr"] },
      { text: '="d">', scopes: ["string", "html"] },
    ],
    [
      { text: "`", scopes: ["string"] },
      { text: ";", scopes: [] },
    ],
  ]);
});

it("retries when an injection grammar is added during a yielded reconciliation", async (t) => {
  const injectionName = "late-reconciliation-html";
  htmlGrammar.injectionNames = [injectionName];
  jsGrammar.addInjectionPoint({
    type: "identifier",
    language: () => injectionName,
    content: (node) => node,
    includeChildren: true,
  });

  let resumePlan;
  const realYield = TreeSitterLanguageMode.prototype._yieldForInjectionReconcile;
  t.mock.method(TreeSitterLanguageMode.prototype, "_yieldForInjectionReconcile", function () {
    if (!resumePlan) {
      return new Promise((resolve) => {
        resumePlan = resolve;
      });
    }
    return realYield.call(this);
  });

  lumine.grammars.addGrammar(jsGrammar);
  buffer.setText("first; second;");
  const languageMode = attachLanguageMode(buffer, jsGrammar, { injectionReconcileChunkSize: 1 });

  await conditionPromise(() => Boolean(resumePlan));
  lumine.grammars.addGrammar(htmlGrammar);
  resumePlan();
  await languageMode.ready;
  await languageMode.atGrammarSettlement();

  assert.ok(!languageMode.rootLanguageLayer.unrecognizedLanguageStrings.has(injectionName));
  assert.ok(
    languageMode
      .getAllInjectionLayers()
      .map((layer) => layer.grammar)
      .includes(htmlGrammar),
  );
});

it("removes active injection layers when their target grammar is removed", async () => {
  lumine.grammars.addGrammar(jsGrammar);
  const htmlRegistration = lumine.grammars.addGrammar(htmlGrammar);
  buffer.setText('node.innerHTML = `<img src="d">`;');
  assert.equal(lumine.grammars.assignLanguageMode(buffer, "source.js"), true);

  const languageMode = buffer.getLanguageMode();
  await languageMode.ready;
  await languageMode.atGrammarSettlement();
  assert.ok(
    languageMode
      .getAllInjectionLayers()
      .map((layer) => layer.grammar)
      .includes(htmlGrammar),
  );

  htmlRegistration.dispose();
  await languageMode.atGrammarSettlement();
  assert.ok(
    !languageMode
      .getAllInjectionLayers()
      .map((layer) => layer.grammar)
      .includes(htmlGrammar),
  );
});

it("updates a buffer’s highlighting when a new injection point is added to its grammar", async (t) => {
  const ejsGrammar = createGrammar(ejs);

  await ejsGrammar.setQueryForTest(
    "highlightsQuery",
    `
          ["<%=" "%>"] @directive
        `,
  );

  ejsGrammar.addInjectionPoint({
    type: "template",
    language: () => "html",
    content: (node) => node.descendantsOfType("content"),
  });

  lumine.grammars.addGrammar(jsGrammar);
  lumine.grammars.addGrammar(htmlGrammar);

  buffer.setText("<body>\n<script>\nb(<%= c.d %>)\n</script>\n</body>");
  const languageMode = attachLanguageMode(buffer, ejsGrammar);
  await languageMode.ready;

  t.mock.method(languageMode.rootLanguageLayer, "_populateInjections");

  ejsGrammar.addInjectionPoint({
    type: "template",
    language: () => "javascript",
    content: (node) => node.descendantsOfType("code"),
  });

  assert.notEqual(languageMode.rootLanguageLayer._populateInjections.mock.callCount(), 0);
});

it("does not update a specific layer’s injections if a newly added grammar is irrelevant to them", async (t) => {
  lumine.grammars.addGrammar(jsGrammar);

  buffer.setText('node.innerHTML = `\na ${b}<img src="d">\n`;');
  const languageMode = attachLanguageMode(buffer, jsGrammar);
  await languageMode.ready;

  t.mock.method(languageMode.rootLanguageLayer, "_populateInjections");

  const ejsGrammar = createGrammar(ejs);

  await ejsGrammar.setQueryForTest(
    "highlightsQuery",
    `
          ["<%=" "%>"] @directive
        `,
  );

  lumine.grammars.addGrammar(ejsGrammar);
  await languageMode.atGrammarSettlement();

  assert.equal(languageMode.rootLanguageLayer._populateInjections.mock.callCount(), 0);
});

it("handles injections that intersect", async () => {
  const ejsGrammar = createGrammar(ejs);

  await ejsGrammar.setQueryForTest(
    "highlightsQuery",
    `
          ["<%=" "%>"] @directive
        `,
  );

  ejsGrammar.addInjectionPoint({
    type: "template",
    language: () => "javascript",
    content: (node) => node.descendantsOfType("code"),
  });

  ejsGrammar.addInjectionPoint({
    type: "template",
    language: () => "html",
    content: (node) => node.descendantsOfType("content"),
  });

  lumine.grammars.addGrammar(jsGrammar);
  lumine.grammars.addGrammar(htmlGrammar);

  buffer.setText("<body>\n<script>\nb(<%= c.d %>)\n</script>\n</body>");
  const languageMode = attachLanguageMode(buffer, ejsGrammar);
  await languageMode.ready;

  expectTokensToEqual(editor, [
    [
      { text: "<", scopes: ["html"] },
      { text: "body", scopes: ["html", "tag"] },
      { text: ">", scopes: ["html"] },
    ],
    [
      { text: "<", scopes: ["html"] },
      { text: "script", scopes: ["html", "tag"] },
      { text: ">", scopes: ["html"] },
    ],
    [
      { text: "b", scopes: ["html", "function"] },
      { text: "(", scopes: ["html"] },
      { text: "<%=", scopes: ["html", "directive"] },
      { text: " c.", scopes: ["html"] },
      { text: "d", scopes: ["html", "property"] },
      { text: " ", scopes: ["html"] },
      { text: "%>", scopes: ["html", "directive"] },
      { text: ")", scopes: ["html"] },
    ],
    [
      { text: "</", scopes: ["html"] },
      { text: "script", scopes: ["html", "tag"] },
      { text: ">", scopes: ["html"] },
    ],
    [
      { text: "</", scopes: ["html"] },
      { text: "body", scopes: ["html", "tag"] },
      { text: ">", scopes: ["html"] },
    ],
  ]);
});

it("handles injections that are empty", async () => {
  lumine.grammars.addGrammar(jsGrammar);
  lumine.grammars.addGrammar(htmlGrammar);
  buffer.setText("text = html");

  const languageMode = attachLanguageMode(buffer, jsGrammar);
  await languageMode.ready;

  expectTokensToEqual(editor, [[{ text: "text = html", scopes: [] }]]);

  buffer.append(" ``;");
  await languageMode.nextTransaction;
  expectTokensToEqual(editor, [
    [
      { text: "text = ", scopes: [] },
      { text: "html", scopes: ["function"] },
      { text: " ", scopes: [] },
      { text: "``", scopes: ["string"] },
      { text: ";", scopes: [] },
    ],
  ]);

  buffer.insert({ row: 0, column: buffer.getText().lastIndexOf("`") }, "<div>");
  await languageMode.nextTransaction;
  assert.deepEqual(buffer.getText(), `text = html \`<div>\`;`);
  await languageMode.atGrammarSettlement();
  expectTokensToEqual(editor, [
    [
      { text: "text = ", scopes: [] },
      { text: "html", scopes: ["function"] },
      { text: " ", scopes: [] },
      { text: "`", scopes: ["string"] },
      { text: "<", scopes: ["string", "html"] },
      { text: "div", scopes: ["string", "html", "tag"] },
      { text: ">", scopes: ["string", "html"] },
      { text: "`", scopes: ["string"] },
      { text: ";", scopes: [] },
    ],
  ]);

  buffer.undo();
  await languageMode.nextTransaction;
  expectTokensToEqual(editor, [
    [
      { text: "text = ", scopes: [] },
      { text: "html", scopes: ["function"] },
      { text: " ", scopes: [] },
      { text: "``", scopes: ["string"] },
      { text: ";", scopes: [] },
    ],
  ]);
});

it("handles injections with no highlights query", async (t) => {
  lumine.grammars.addGrammar(jsGrammar);
  lumine.grammars.addGrammar(htmlGrammar);
  htmlGrammar.highlightsQuery = false;
  // Pretend this grammar doesn't have a highlights query.
  t.mock.method(htmlGrammar, "getQuery", constant(Promise.resolve(null)));
  const languageMode = attachLanguageMode(buffer, jsGrammar);
  await languageMode.ready;

  buffer.setText("text = html`<p></p>`");
  await languageMode.atTransactionEnd();

  // An injection should still be able to add its root scope even when
  // its grammar has no `highlightsQuery`.
  let descriptor = editor.scopeDescriptorForBufferPosition([0, 15]);

  assert.ok(descriptor.getScopesArray().includes("text.html.basic"));
});

it("terminates comment token at the end of an injection, so that the next injection is NOT a continuation of the comment", async () => {
  const ejsGrammar = createGrammar(ejs);

  await ejsGrammar.setQueryForTest(
    "highlightsQuery",
    `
          ["<%" "%>"] @directive
        `,
  );

  ejsGrammar.addInjectionPoint({
    type: "template",
    language: () => "javascript",
    content: (node) => node.descendantsOfType("code"),
    newlinesBetween: true,
  });

  ejsGrammar.addInjectionPoint({
    type: "template",
    language: () => "html",
    content: (node) => node.descendantsOfType("content"),
  });

  lumine.grammars.addGrammar(jsGrammar);
  lumine.grammars.addGrammar(htmlGrammar);

  buffer.setText("<% // js comment %> b\n<% b() %>");
  const languageMode = attachLanguageMode(buffer, ejsGrammar);
  await languageMode.ready;

  expectTokensToEqual(editor, [
    [
      { text: "<%", scopes: ["directive"] },
      { text: " ", scopes: [] },
      { text: "// js comment ", scopes: ["comment"] },
      { text: "%>", scopes: ["directive"] },
      { text: " ", scopes: [] },
      { text: "b", scopes: ["html"] },
    ],
    [
      { text: "<%", scopes: ["directive"] },
      { text: " ", scopes: [] },
      { text: "b", scopes: ["function"] },
      { text: "() ", scopes: [] },
      { text: "%>", scopes: ["directive"] },
    ],
  ]);
});

it("notifies onDidTokenize listeners the first time all syntax highlighting is done", async () => {
  const { promise, resolve, reject } = Promise.withResolvers();
  const subscription = editor.onDidTokenize(() => {
    subscription.dispose();
    try {
      expectTokensToEqual(editor, [
        [
          { text: "<", scopes: ["html"] },
          { text: "script", scopes: ["html", "tag"] },
          { text: ">", scopes: ["html"] },
        ],
        [
          { text: "hello", scopes: ["html", "function"] },
          { text: "();", scopes: ["html"] },
        ],
        [
          { text: "</", scopes: ["html"] },
          { text: "script", scopes: ["html", "tag"] },
          { text: ">", scopes: ["html"] },
        ],
      ]);
      resolve();
    } catch (error) {
      reject(error);
    }
  });

  lumine.grammars.addGrammar(jsGrammar);
  lumine.grammars.addGrammar(htmlGrammar);
  buffer.setText("<script>\nhello();\n</script>");

  attachLanguageMode(buffer, htmlGrammar);
  await promise;
});
