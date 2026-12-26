const { it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const TreeSitterLanguageMode = require("../../../../src/syntax/tree-sitter/language-mode");
const { Range } = require("../../../../src/buffer/text-buffer");
const {
  useGrammars,
  attachLanguageMode,
  createInjectionGrammars,
} = require("../../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let buffer;
beforeEach(() => {
  buffer = new TextBuffer();
});
afterEach(() => buffer.destroy());
let jsGrammar, htmlGrammar;
beforeEach(async () => {
  ({ jsGrammar, htmlGrammar } = await createInjectionGrammars(createGrammar));
});
it("orders coterminous injection layers from deepest to shallowest", async () => {
  buffer.setText("abc");
  const languageMode = attachLanguageMode(buffer, jsGrammar);
  await languageMode.ready;

  const shallowLayer = { depth: 1, destroy() {} };
  const deepLayer = { depth: 2, destroy() {} };
  const shallowMarker = languageMode.injectionsMarkerLayer.markRange([
    [0, 0],
    [0, 3],
  ]);
  const deepMarker = languageMode.injectionsMarkerLayer.markRange([
    [0, 0],
    [0, 3],
  ]);
  shallowMarker.languageLayer = shallowLayer;
  deepMarker.languageLayer = deepLayer;

  assert.deepEqual(languageMode.injectionLayersAtPoint([0, 1]), [deepLayer, shallowLayer]);
});

it("yields while collecting injection candidates without losing or duplicating nodes", async (t) => {
  const seen = [];
  for (const type of ["identifier", "template_string"]) {
    jsGrammar.addInjectionPoint({
      type,
      language(node) {
        seen.push(`${node.type}:${node.startPosition.row}`);
      },
      content(node) {
        return node;
      },
    });
  }

  buffer.setText("a;\nconst value = `\nb\nc\n`;\nd;");
  t.mock.method(TreeSitterLanguageMode.prototype, "_yieldForInjectionCandidateScan");
  const languageMode = attachLanguageMode(buffer, jsGrammar, { injectionCandidateChunkRows: 1 });
  await languageMode.ready;

  assert.notEqual(languageMode._yieldForInjectionCandidateScan.mock.callCount(), 0);
  assert.deepEqual(seen, ["identifier:0", "identifier:1", "template_string:1", "identifier:5"]);
});

it("yields while collecting candidates from one very long row", async (t) => {
  const identifiers = Array.from({ length: 80 }, (_, index) => `value${index}`);
  const seen = [];
  jsGrammar.addInjectionPoint({
    type: "identifier",
    language(node) {
      seen.push(node.text);
    },
    content(node) {
      return node;
    },
  });
  buffer.setText(identifiers.map((identifier) => `${identifier};`).join(""));
  t.mock.method(TreeSitterLanguageMode.prototype, "_yieldForInjectionCandidateScan");
  t.mock.method(TreeSitterLanguageMode.prototype, "_yieldForInjectionReconcile");
  const languageMode = attachLanguageMode(buffer, jsGrammar, {
    injectionCandidateChunkCodeUnits: 64,
    injectionReconcileChunkSize: 10,
  });
  await languageMode.ready;

  assert.notEqual(languageMode._yieldForInjectionCandidateScan.mock.callCount(), 0);
  assert.notEqual(languageMode._yieldForInjectionReconcile.mock.callCount(), 0);
  assert.deepEqual(seen, identifiers);
});

it("deduplicates a Unicode node spanning several column chunks", async () => {
  const seen = [];
  for (const type of ["identifier", "string"]) {
    jsGrammar.addInjectionPoint({
      type,
      language(node) {
        seen.push(`${node.type}:${node.text}`);
      },
      content(node) {
        return node;
      },
    });
  }
  const stringContents = "🙂".repeat(80);
  buffer.setText(`const first = "${stringContents}"; const after = value;`);
  const languageMode = attachLanguageMode(buffer, jsGrammar, {
    injectionCandidateChunkCodeUnits: 31,
  });
  await languageMode.ready;

  assert.deepEqual(seen, [
    "identifier:first",
    `string:"${stringContents}"`,
    "identifier:after",
    "identifier:value",
  ]);
});

it("uses a candidate query for anonymous node types on long rows", async (t) => {
  const seen = [];
  jsGrammar.addInjectionPoint({
    type: "+",
    language(node) {
      seen.push(node.text);
    },
    content(node) {
      return node;
    },
  });
  t.mock.method(jsGrammar, "_getOrCreateInternalQuerySync");
  buffer.setText(Array.from({ length: 60 }, () => "value").join("+"));
  const languageMode = attachLanguageMode(buffer, jsGrammar, {
    injectionCandidateChunkCodeUnits: 24,
  });
  await languageMode.ready;

  assert.deepEqual(
    seen,
    Array.from({ length: 59 }, () => "+"),
  );
  assert.equal(
    globalThis
      .callArgs(jsGrammar._getOrCreateInternalQuerySync)
      .some(([source]) => source.includes('"+"')),
    true,
  );
});

it("abandons a stale reconcile plan before mutating injection layers", async (t) => {
  jsGrammar.addInjectionPoint({
    type: "identifier",
    language() {},
    content(node) {
      return node;
    },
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

  buffer.setText("a;b;c;");
  const languageMode = attachLanguageMode(buffer, jsGrammar, { injectionReconcileChunkSize: 1 });
  await conditionPromise(() => resumePlan);
  const rootLayer = languageMode.rootLanguageLayer;
  t.mock.method(rootLayer, "_commitInjectionPlan");

  buffer.setText("w;x;y;z;");
  resumePlan();
  await languageMode.ready;

  assert.equal(rootLayer._commitInjectionPlan.mock.callCount(), 1);
  assert.equal(rootLayer.childLayerMarkers.size, 0);
});

it("does not partially commit a reconcile plan when a callback throws", async () => {
  lumine.grammars.addGrammar(htmlGrammar);
  let contentCalls = 0;
  jsGrammar.addInjectionPoint({
    type: "identifier",
    language: () => "html",
    content(node) {
      contentCalls++;
      if (contentCalls === 2) throw new Error("broken injection content");
      return node;
    },
    includeChildren: true,
  });
  buffer.setText("first; second;");
  const languageMode = attachLanguageMode(buffer, jsGrammar, { injectionReconcileChunkSize: 1 });

  await assert.rejects(languageMode.ready, { message: /broken injection content/ });
  assert.equal(languageMode.rootLanguageLayer.childLayerMarkers.size, 0);
  assert.equal(languageMode.injectionsMarkerLayer.getMarkerCount(), 0);
  assert.equal(languageMode.rootLanguageLayer.unrecognizedLanguageStrings.size, 0);
});

it("compiles a large-file injection candidate query only once per grammar", async (t) => {
  jsGrammar.addInjectionPoint({
    type: "identifier",
    language() {},
    content(node) {
      return node;
    },
  });
  t.mock.method(jsGrammar, "createQuerySync");

  buffer.setText("a;\nb;\nc;");
  const languageMode = attachLanguageMode(buffer, jsGrammar, { injectionCandidateChunkRows: 1 });
  await languageMode.ready;

  await languageMode.rootLanguageLayer._populateInjections(buffer.getRange(), null);

  assert.equal(jsGrammar.createQuerySync.mock.callCount(), 1);
});

it("coalesces injection requests that arrive while the drain is busy", async (t) => {
  buffer.setText("a;b;c;");
  const languageMode = attachLanguageMode(buffer, jsGrammar);
  await languageMode.ready;
  const rootLayer = languageMode.rootLanguageLayer;
  let releaseFirstRequest;
  const seenRanges = [];
  t.mock.method(rootLayer, "_performPopulateInjections", (range) => {
    seenRanges.push(range);
    if (seenRanges.length === 1) {
      return new Promise((resolve) => {
        releaseFirstRequest = resolve;
      });
    }
  });

  const firstPromise = rootLayer._populateInjections(new Range([0, 0], [0, 1]), null);
  const secondPromise = rootLayer._populateInjections(new Range([0, 2], [0, 3]), null);
  const thirdPromise = rootLayer._populateInjections(new Range([0, 4], [0, 5]), null);
  assert.equal(secondPromise, firstPromise);
  assert.equal(thirdPromise, firstPromise);

  releaseFirstRequest();
  await firstPromise;

  assert.deepEqual(seenRanges, [new Range([0, 0], [0, 1]), new Range([0, 2], [0, 5])]);
  assert.equal(rootLayer.injectionPopulationDrainPromise, null);
});

it("abandons a stale candidate scan and retries against the final tree", async (t) => {
  const seen = [];
  jsGrammar.addInjectionPoint({
    type: "identifier",
    language(node) {
      seen.push(node.text);
    },
    content(node) {
      return node;
    },
  });

  let resumeFirstScan;
  const realYield = TreeSitterLanguageMode.prototype._yieldForInjectionCandidateScan;
  t.mock.method(TreeSitterLanguageMode.prototype, "_yieldForInjectionCandidateScan", function () {
    if (!resumeFirstScan) {
      return new Promise((resolve) => {
        resumeFirstScan = resolve;
      });
    }
    return realYield.call(this);
  });

  buffer.setText("a;\nb;\nc;");
  const languageMode = attachLanguageMode(buffer, jsGrammar, { injectionCandidateChunkRows: 1 });
  await conditionPromise(() => resumeFirstScan);

  buffer.setText("w;\nx;\ny;\nz;");
  resumeFirstScan();
  await languageMode.ready;

  assert.deepEqual(seen, ["w", "x", "y", "z"]);
});

it("stops a yielded candidate scan safely when destroyed", async (t) => {
  const language = t.mock.fn();
  jsGrammar.addInjectionPoint({
    type: "identifier",
    language,
    content(node) {
      return node;
    },
  });

  let resumeScan;
  t.mock.method(
    TreeSitterLanguageMode.prototype,
    "_yieldForInjectionCandidateScan",
    () =>
      new Promise((resolve) => {
        resumeScan = resolve;
      }),
  );

  buffer.setText("a;\nb;\nc;");
  const languageMode = attachLanguageMode(buffer, jsGrammar, { injectionCandidateChunkRows: 1 });
  await conditionPromise(() => resumeScan);

  const rootLanguageLayer = languageMode.rootLanguageLayer;
  languageMode.destroy();
  resumeScan();
  await languageMode.ready;

  assert.equal(language.mock.callCount(), 0);
  assert.equal(rootLanguageLayer.destroyed, true);
  assert.equal(rootLanguageLayer.childLayerMarkers.size, 0);
});

it("keeps coterminous injection points distinct while reusing their layers", async () => {
  const firstInjectionPoint = {
    type: "template_string",
    language: () => "html",
    content: (node) => node,
    includeChildren: true,
    languageScope: null,
  };
  const secondInjectionPoint = {
    type: "template_string",
    language: () => "html",
    content: (node) => node,
    includeChildren: true,
    languageScope: "source.html.secondary",
    coverShallowerScopes: true,
  };
  jsGrammar.addInjectionPoint(firstInjectionPoint);
  jsGrammar.addInjectionPoint(secondInjectionPoint);

  lumine.grammars.addGrammar(jsGrammar);
  lumine.grammars.addGrammar(htmlGrammar);
  buffer.setText("const value = `<b>x</b>`;");

  const languageMode = attachLanguageMode(buffer, jsGrammar, { injectionReconcileChunkSize: 1 });
  await languageMode.ready;

  const layersForInjectionPoints = () =>
    languageMode
      .getAllInjectionLayers()
      .filter((layer) =>
        [firstInjectionPoint, secondInjectionPoint].includes(layer.injectionPoint),
      );
  const originalLayers = layersForInjectionPoints();
  assert.equal(originalLayers.length, 2);
  const firstLayer = originalLayers.find((layer) => layer.injectionPoint === firstInjectionPoint);
  const secondLayer = originalLayers.find((layer) => layer.injectionPoint === secondInjectionPoint);
  assert.equal(firstLayer.grammar, htmlGrammar);
  assert.equal(secondLayer.grammar, htmlGrammar);
  assert.deepEqual(firstLayer.getExtent(), secondLayer.getExtent());
  assert.equal(firstLayer.languageScope, null);
  assert.equal(secondLayer.languageScope, "source.html.secondary");

  buffer.setTextInRange(buffer.findSync("x"), "xy");
  await languageMode.atTransactionEnd();

  const updatedLayers = layersForInjectionPoints();
  assert.equal(updatedLayers.length, 2);
  assert.ok(updatedLayers.includes(firstLayer));
  assert.ok(updatedLayers.includes(secondLayer));
});

it("reuses included-range markers when their adapted ranges still match", async () => {
  lumine.grammars.addGrammar(jsGrammar);
  lumine.grammars.addGrammar(htmlGrammar);
  buffer.setText("const value = html `<b>${name}</b>`;");
  const languageMode = attachLanguageMode(buffer, jsGrammar);
  await languageMode.ready;

  const htmlLayer = languageMode
    .getAllInjectionLayers()
    .find((layer) => layer.grammar === htmlGrammar);
  const originalMarkers = htmlLayer.currentRangesLayer.getMarkers();
  assert.equal(originalMarkers.length, 2);

  buffer.setTextInRange(buffer.findSync("<b>"), "<i>");
  await languageMode.atTransactionEnd();

  const updatedMarkers = htmlLayer.currentRangesLayer.getMarkers();
  assert.equal(updatedMarkers.length, 2);
  assert.ok(updatedMarkers.includes(originalMarkers[0]));
  assert.ok(updatedMarkers.includes(originalMarkers[1]));
});
