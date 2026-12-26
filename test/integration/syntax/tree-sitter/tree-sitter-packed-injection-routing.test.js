const { mock, describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const CSON = require("@lumine-code/season");
const GrammarRegistry = require("../../../../src/syntax/grammar-registry");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const TreeSitterGrammar = require("../../../../src/syntax/tree-sitter/grammar");
const TreeSitterLanguageMode = require("../../../../src/syntax/tree-sitter/language-mode");
const { Point, Range } = TextBuffer;

// Compare packed reads with a test-only adapter built from scalar reads.
// Both expose the required range-batch contract to the language mode.
function configureRanges(index, packed) {
  const getRange = index.getRange.bind(index);
  const getRanges = index.getRanges.bind(index);
  const scalar = mock.fn(getRange);
  const batch = mock.fn((ids) => {
    if (packed) return getRanges(ids);
    const result = new Uint32Array(ids.length * 4);
    for (let i = 0; i < ids.length; i++) {
      const { start, end } = scalar(ids[i]);
      result.set([start.row, start.column, end.row, end.column], i * 4);
    }
    return result;
  });
  Object.defineProperty(index, "getRange", { configurable: true, value: scalar });
  Object.defineProperty(index, "getRanges", {
    configurable: true,
    value: batch,
  });
  return { scalar, batch, getRange };
}

describe("Packed Tree-sitter injection change routing", () => {
  let testMocks;
  beforeEach((t) => {
    testMocks = t.mock;
  });
  let buffers;

  const source = (count, newline = "\n") =>
    ["prefix = 0", ...Array.from({ length: count }, () => "value = 3"), "suffix = 0"].join(newline);

  function create(packed, count = 64, text = source(count)) {
    const buffer = new TextBuffer({ text });
    buffers.push(buffer);
    const markerLayer = buffer.addMarkerLayer();
    const markers = [];
    // Deliberately differ from document order so each packed tuple must follow
    // its requested marker ID rather than an index traversal order.
    for (let row = count; row > 0; row--) {
      const marker = markerLayer.markRange(new Range([row, 8], [row, 9]));
      marker.languageLayer = {
        currentRangesCache: [marker.getRange()],
        foldResolver: { reset: mock.fn() },
        handleTextChange: mock.fn(),
      };
      markers.push(marker);
    }
    const mode = Object.assign(Object.create(TreeSitterLanguageMode.prototype), {
      buffer,
      highlightCache:
        new (require("../../../../src/syntax/tree-sitter/highlighting/highlight-cache"))(),
      presentation: { edit() {} },
      injectionsMarkerLayer: markerLayer,
      rootLanguageLayer: { handleTextChange: mock.fn() },
      isFoldableCache: new Map([[0, true]]),
      resolveNextTransaction: () => {},
      transactionChangeCount: 0,
    });
    testMocks.method(buffer.getLanguageMode(), "bufferDidChange", (change) =>
      mode.bufferDidChange(change),
    );
    const ranges = configureRanges(markerLayer.index, packed);
    testMocks.method(markerLayer, "getMarkers");
    return { buffer, mode, markers, markerLayer, ranges };
  }

  const routes = ({ markers, mode }) => ({
    root: globalThis.callArgs(mode.rootLanguageLayer.handleTextChange),
    children: markers.map((marker) => ({
      changes: globalThis.callArgs(marker.languageLayer.handleTextChange),
      resets: marker.languageLayer.foldResolver.reset.mock.callCount(),
    })),
    folds: mode.isFoldableCache,
  });

  function compare(edit, configure = () => {}) {
    const packed = create(true);
    const scalar = create(false);
    for (const state of [packed, scalar]) {
      configure(state);
      edit(state);
    }
    assert.deepEqual(routes(packed), routes(scalar));
    return packed;
  }

  beforeEach(() => {
    buffers = [];
  });

  afterEach(() => {
    for (const buffer of buffers) buffer.destroy();
  });

  for (const count of [0, 1, 63, 64]) {
    it(`fetches owner ranges in one batch only at the threshold (${count})`, () => {
      const state = create(true, count);
      state.buffer.setTextInRange(
        [
          [0, 0],
          [0, 6],
        ],
        "rename",
      );

      assert.equal(state.markerLayer.getMarkers.mock.callCount(), 1);
      assert.equal(state.ranges.batch.mock.callCount(), count >= 64 ? 1 : 0);
      assert.equal(state.ranges.scalar.mock.callCount(), count >= 64 ? 0 : count);
      if (count >= 64) {
        const [ids] = state.ranges.batch.mock.calls.at(-1).arguments;
        assert.equal(ids instanceof Uint32Array, true);
        assert.deepEqual(
          [...ids],
          state.markers.map((marker) => marker.id),
        );
      }
      for (const marker of state.markers) {
        assert.equal(marker.languageLayer.handleTextChange.mock.callCount(), 0);
        assert.equal(marker.languageLayer.foldResolver.reset.mock.callCount(), 1);
      }
    });
  }

  it("matches the required batch contract through the scalar control", () => {
    const state = create(false);
    state.buffer.setTextInRange(
      [
        [32, 8],
        [32, 9],
      ],
      "4",
    );

    assert.equal(state.ranges.batch.mock.callCount(), 1);
    assert.equal(state.ranges.scalar.mock.callCount(), 64);
    assert.deepEqual(
      state.markers.filter((marker) => marker.languageLayer.handleTextChange.mock.callCount() > 0),
      [state.markers.find((marker) => marker.getRange().start.row === 32)],
    );
  });

  it("matches scalar routing for leading and trailing owner boundary touches", () => {
    const state = compare(({ buffer }) => {
      buffer.transact(() => {
        buffer.setTextInRange(
          [
            [32, 7],
            [32, 8],
          ],
          "\t",
        );
        buffer.insert([32, 9], "4");
        buffer.insert([32, 8], "5");
      });
    });

    const marker = state.markers.find((entry) => entry.getRange().start.row === 32);
    assert.equal(marker.languageLayer.handleTextChange.mock.callCount(), 3);
    assert.equal(state.ranges.batch.mock.callCount(), 3);
  });

  it("matches scalar routing through rapid UTF-16, CRLF, row and index shifts", () => {
    const packed = create(true, 64, source(64, "\r\n"));
    const scalar = create(false, 64, source(64, "\r\n"));
    for (const { buffer } of [packed, scalar]) {
      buffer.transact(() => {
        buffer.insert([0, 0], "😀");
        buffer.setTextInRange(
          [
            [0, 0],
            [0, 2],
          ],
          "éé",
        );
        buffer.setTextInRange(
          [
            [0, 0],
            [1, 0],
          ],
          "#\n",
          { normalizeLineEndings: false },
        );
        buffer.insert([0, 0], "#\r\n", { normalizeLineEndings: false });
        buffer.setTextInRange(
          [
            [33, 8],
            [33, 9],
          ],
          "4",
        );
      });
    }

    assert.deepEqual(routes(packed), routes(scalar));
    assert.equal(packed.buffer.getText(), scalar.buffer.getText());
    assert.equal(packed.ranges.batch.mock.callCount(), 5);
  });

  it("keeps custom, combined and unknown included ranges in the routing proof", () => {
    const state = compare(
      ({ buffer }) =>
        buffer.setTextInRange(
          [
            [0, 0],
            [0, 6],
          ],
          "rename",
        ),
      ({ markers }) => {
        markers[0].languageLayer.currentRangesCache = undefined;
        markers[1].languageLayer.currentRangesCache = [];
        markers[2].languageLayer.currentRangesCache = [new Range([0, 0], [0, 6])];
        markers[3].languageLayer.currentRangesCache = [
          markers[3].getRange(),
          new Range([0, 0], [0, 6]),
        ];
      },
    );

    for (const marker of state.markers.slice(0, 4)) {
      assert.equal(marker.languageLayer.handleTextChange.mock.callCount(), 1);
    }
    for (const marker of state.markers.slice(4)) {
      assert.equal(marker.languageLayer.handleTextChange.mock.callCount(), 0);
    }
  });

  it("invalidates contextual row folds once for skipped unknown content", () => {
    const replacements = [];
    compare(
      ({ buffer }) =>
        buffer.setTextInRange(
          [
            [65, 0],
            [65, 6],
          ],
          "rename",
        ),
      ({ markers, mode }) => {
        let cache = mode.isFoldableCache;
        let count = 0;
        Object.defineProperty(mode, "isFoldableCache", {
          get: () => cache,
          set: (value) => {
            cache = value;
            replacements.push(++count);
          },
        });
        for (const marker of markers) marker.languageLayer.currentRangesCache = undefined;
      },
    );

    assert.deepEqual(replacements, [1, 1]);
  });

  it("preserves finite UINT32_MAX coordinates when comparing an infinite edit point", () => {
    const packed = create(true);
    const scalar = create(false);
    for (const state of [packed, scalar]) {
      const maximum = 0xffffffff;
      state.markerLayer.index.remove(state.markers[0].id);
      state.markerLayer.index.insert(
        state.markers[0].id,
        new Point(maximum, maximum),
        new Point(maximum, maximum),
      );
      state.mode.bufferDidChange({
        startIndex: state.buffer.getLength(),
        oldRange: new Range(Point.INFINITY, Point.INFINITY),
        newRange: new Range(Point.INFINITY, Point.INFINITY),
        oldText: "x",
        newText: "y",
      });
      assert.equal(state.markers[0].languageLayer.handleTextChange.mock.callCount(), 0);
    }
    assert.deepEqual(routes(packed), routes(scalar));
  });

  describe("grammar injections", () => {
    let registry, grammars, rootGrammar, childGrammar;

    function grammar(scopeName, injectionNames) {
      const file = require.resolve("language-python/grammars/python.json");
      const config = CSON.readFileSync(file);
      const result = new TreeSitterGrammar(registry, file, {
        ...config,
        scopeName,
        injectionNames,
        treeSitter: { grammar: config.treeSitter.grammar },
      });
      grammars.push(result);
      registry.addGrammar(result);
      return result;
    }

    async function start(text, packed = true) {
      const buffer = new TextBuffer({ text });
      buffers.push(buffer);
      const mode = new TreeSitterLanguageMode({
        buffer,
        grammar: rootGrammar,
        config: lumine.config,
        grammars: registry,
      });
      buffer.setLanguageMode(mode);
      await mode.ready;
      await mode.atGrammarSettlement();
      configureRanges(mode.injectionsMarkerLayer.index, packed);
      return { buffer, mode };
    }

    function syntax(mode) {
      return [mode.rootLanguageLayer, ...mode.getAllInjectionLayers()].map((layer) => ({
        ranges: layer.getCurrentRanges()?.map((range) => range.serialize()),
        syntax: layer.tree.rootNode.toString(),
        text: layer.tree.rootNode.text,
      }));
    }

    beforeEach(async () => {
      registry = new GrammarRegistry({ config: lumine.config });
      grammars = [];
      rootGrammar = grammar("source.packed-root", []);
      childGrammar = grammar("source.packed-child", ["packed-child"]);
      rootGrammar.addInjectionPoint({
        type: "integer",
        language: (node) => (Number(node.text) >= 3 ? "packed-child" : null),
        content: (node) => node,
      });
    });

    afterEach(() => {
      for (const buffer of buffers) buffer.destroy();
      for (const entry of grammars) entry.deactivate();
      registry.clear();
    });

    it("produces scalar and fresh parse results after rapid Unicode and CRLF edits", async () => {
      const packed = await start(source(64, "\r\n"));
      const scalar = await start(source(64, "\r\n"), false);
      assert.equal(packed.mode.getAllInjectionLayers().length, 64);
      for (const { buffer, mode } of [packed, scalar]) {
        buffer.transact(() => {
          buffer.setTextInRange(
            [
              [0, 0],
              [0, 6],
            ],
            "rename",
          );
          buffer.insert([0, 0], "# 😀\r\n", { normalizeLineEndings: false });
          buffer.setTextInRange(
            [
              [33, 8],
              [33, 9],
            ],
            "4",
          );
          buffer.setTextInRange(
            [
              [33, 7],
              [33, 8],
            ],
            "\t",
          );
          buffer.setTextInRange(
            [
              [0, 0],
              [1, 0],
            ],
            "# éé\n",
            {
              normalizeLineEndings: false,
            },
          );
        });
        await mode.atTransactionEnd();
      }
      const fresh = await start(packed.buffer.getText());
      assert.deepEqual(syntax(packed.mode), syntax(scalar.mode));
      assert.deepEqual(syntax(packed.mode), syntax(fresh.mode));
    });

    it("retains a later child edit while its earlier parse is suspended", async (t) => {
      const { buffer, mode } = await start(source(64));
      const layer = mode
        .getAllInjectionLayers()
        .find((entry) => entry.getExtent().start.row === 32);
      mode.synchronousUpdates = false;
      const parseAsync = mode.parseAsync.bind(mode);
      let entered, resume;
      const enteredPromise = new Promise((resolve) => (entered = resolve));
      const resumePromise = new Promise((resolve) => (resume = resolve));
      let suspended = false;
      let parsedSnapshot;
      t.mock.method(mode, "parseAsync", (language, oldTree, ranges, params) => {
        const result = parseAsync(language, oldTree, ranges, params);
        if (params.scopeName !== childGrammar.scopeName || suspended) return result;
        suspended = true;
        return Promise.resolve(result).then((tree) => {
          parsedSnapshot = tree;
          entered();
          return resumePromise.then(() => tree);
        });
      });
      t.mock.method(layer, "handleTextChange");
      buffer.setTextInRange(
        [
          [32, 8],
          [32, 9],
        ],
        "4",
      );
      try {
        await enteredPromise;
        buffer.setTextInRange(
          [
            [0, 0],
            [0, 6],
          ],
          "rename",
        );
        buffer.setTextInRange(
          [
            [32, 8],
            [32, 9],
          ],
          "5",
        );
        assert.equal(layer.handleTextChange.mock.callCount(), 2);
        assert.deepEqual(
          mode.document.capture(parsedSnapshot).edits.map((change) => change.newText.toString()),
          ["rename", "5"],
        );
      } finally {
        resume();
      }
      await mode.atTransactionEnd();
      const fresh = await start(buffer.getText());
      assert.equal(layer.tree.rootNode.text, "5");
      assert.equal(layer.tree.revision, buffer.getTextRevision());
      assert.deepEqual(syntax(mode), syntax(fresh.mode));
    });
  });
});
