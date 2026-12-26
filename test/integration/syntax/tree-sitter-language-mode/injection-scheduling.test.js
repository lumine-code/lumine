const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const TreeSitterLanguageMode = require("../../../../src/syntax/tree-sitter/language-mode");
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
describe("initial injection update scheduling", () => {
  let failingIdentifierText;

  beforeEach(async () => {
    failingIdentifierText = null;
    jsGrammar.addInjectionPoint({
      type: "identifier",
      language: () => "html",
      content(node) {
        if (node.text === failingIdentifierText) {
          throw new Error("broken adopted injection update");
        }
        return node;
      },
      includeChildren: true,
      languageScope: null,
    });
    lumine.grammars.addGrammar(jsGrammar);
    lumine.grammars.addGrammar(htmlGrammar);

    await Promise.all([jsGrammar.getLanguage(), htmlGrammar.getLanguage()]);
  });

  function startLanguageMode(text, options = {}) {
    buffer.setText(text);
    const languageMode = attachLanguageMode(buffer, jsGrammar, options);
    return languageMode;
  }

  it("commits every layer before yielding and budgets their first updates together", async (t) => {
    const yieldResolvers = [];
    t.mock.method(
      TreeSitterLanguageMode.prototype,
      "_yieldForInitialInjectionUpdates",
      () =>
        new Promise((resolve) => {
          yieldResolvers.push(resolve);
        }),
    );

    const languageMode = startLanguageMode("first; second; third;", {
      initialInjectionUpdateBudgetMs: 0,
      syncTimeoutMicros: 0,
    });
    let readySettled = false;
    languageMode.ready.then(() => (readySettled = true));
    await conditionPromise(() => yieldResolvers.length === 1);

    const layers = languageMode.getAllInjectionLayers();
    assert.equal(layers.length, 3);
    assert.equal(
      layers.every((layer) => layer.tree === null),
      true,
    );
    assert.equal(readySettled, false);

    const updateStarts = [];
    for (const layer of layers) {
      const performUpdate = layer._performUpdate.bind(layer);
      t.mock.method(layer, "_performUpdate", (...args) => {
        updateStarts.push(layer);
        return performUpdate(...args);
      });
    }
    const initialDepths = [];
    const parseAsync = languageMode.parseAsync.bind(languageMode);
    t.mock.method(languageMode, "parseAsync", (...args) => {
      initialDepths.push(args[3]?.depth);
      return parseAsync(...args);
    });

    yieldResolvers.shift()();
    await conditionPromise(() => updateStarts.length === 1 && yieldResolvers.length === 1);
    assert.equal(readySettled, false);

    yieldResolvers.shift()();
    await conditionPromise(() => updateStarts.length === 2 && yieldResolvers.length === 1);
    assert.equal(readySettled, false);

    yieldResolvers.shift()();
    await languageMode.ready;

    assert.equal(updateStarts.length, 3);
    assert.deepEqual(initialDepths, [1, 1, 1]);
    assert.equal(
      layers.every((layer) => layer.tree !== null),
      true,
    );
    assert.equal(languageMode.pendingInitialInjectionUpdates.length, 0);
    assert.equal(languageMode.initialInjectionUpdateDrainPromise, null);
  });

  it("cancels first updates that are still queued when destroyed", async (t) => {
    const yieldResolvers = [];
    t.mock.method(
      TreeSitterLanguageMode.prototype,
      "_yieldForInitialInjectionUpdates",
      () =>
        new Promise((resolve) => {
          yieldResolvers.push(resolve);
        }),
    );
    const languageMode = startLanguageMode("first; second; third;", {
      initialInjectionUpdateBudgetMs: 0,
    });
    await conditionPromise(() => yieldResolvers.length === 1);

    const layers = languageMode.getAllInjectionLayers();
    const updateStarts = [];
    for (const layer of layers) {
      t.mock.method(layer, "_performUpdate", () => {
        updateStarts.push(layer);
      });
    }
    const drainPromise = languageMode.initialInjectionUpdateDrainPromise;

    languageMode.destroy();
    yieldResolvers.shift()();
    await Promise.all([languageMode.ready, drainPromise]);

    assert.equal(updateStarts.length, 0);
    assert.equal(languageMode.pendingInitialInjectionUpdates.length, 0);
    assert.equal(languageMode.initialInjectionUpdateDrainPromise, null);
    assert.equal(languageMode.parsersByLanguage.size, 0);
  });

  it("settles an edited transaction when destroyed with first updates queued", async (t) => {
    let resumeFirstYield;
    t.mock.method(
      TreeSitterLanguageMode.prototype,
      "_yieldForInitialInjectionUpdates",
      () =>
        new Promise((resolve) => {
          resumeFirstYield = resolve;
        }),
    );
    const languageMode = startLanguageMode("first; second; third;", {
      initialInjectionUpdateBudgetMs: 0,
    });
    await conditionPromise(() => Boolean(resumeFirstYield));

    buffer.setText("final;");
    const transactionPromise = languageMode.nextTransaction;
    assert.notEqual(languageMode.resolveNextTransaction, null);

    languageMode.destroy();
    resumeFirstYield();
    await Promise.all([languageMode.ready, transactionPromise]);
    await languageMode.atTransactionEnd();

    assert.equal(languageMode.pendingTransactionRanges.ranges.length, 0);
    assert.equal(languageMode.resolveNextTransaction, null);
    assert.equal(languageMode.transactionChangeCount, 0);
    assert.equal(languageMode.autoIndentRequests, 0);
  });

  it("adopts edits made while first injection updates are queued", async (t) => {
    let resumeFirstYield;
    const realYield = TreeSitterLanguageMode.prototype._yieldForInitialInjectionUpdates;
    t.mock.method(
      TreeSitterLanguageMode.prototype,
      "_yieldForInitialInjectionUpdates",
      function () {
        if (!resumeFirstYield) {
          return new Promise((resolve) => {
            resumeFirstYield = resolve;
          });
        }
        return realYield.call(this);
      },
    );
    const languageMode = startLanguageMode("first; second; third;", {
      initialInjectionUpdateBudgetMs: 0,
    });
    await conditionPromise(() => Boolean(resumeFirstYield));
    assert.equal(languageMode.getAllInjectionLayers().length, 3);

    buffer.setText("final;");
    resumeFirstYield();
    await languageMode.ready;
    const transaction = await languageMode.atTransactionEnd();

    const finalLayers = languageMode.getAllInjectionLayers();
    assert.equal(transaction.parseError, null);
    assert.equal(finalLayers.length, 1);
    assert.equal(buffer.getTextInRange(finalLayers[0].getExtent()), "final");
    assert.notEqual(finalLayers[0].tree, null);
  });

  it("keeps a completed child dirty until the owning update finishes an adopted edit", async (t) => {
    let yieldCount = 0;
    let resumeAfterFirstUpdate;
    const realYield = TreeSitterLanguageMode.prototype._yieldForInitialInjectionUpdates;
    t.mock.method(
      TreeSitterLanguageMode.prototype,
      "_yieldForInitialInjectionUpdates",
      function () {
        yieldCount++;
        if (yieldCount === 1) return Promise.resolve();
        if (yieldCount === 2) {
          return new Promise((resolve) => {
            resumeAfterFirstUpdate = resolve;
          });
        }
        return realYield.call(this);
      },
    );
    const languageMode = startLanguageMode("first; second; third;", {
      initialInjectionUpdateBudgetMs: 0,
    });
    await conditionPromise(() => Boolean(resumeAfterFirstUpdate));
    await conditionPromise(() =>
      languageMode.getAllInjectionLayers().some((layer) => layer.tree !== null),
    );
    const completedLayer = languageMode
      .getAllInjectionLayers()
      .find((layer) => layer.tree !== null);
    const editColumn = completedLayer.getExtent().start.column + 1;

    buffer.setTextInRange(
      [
        [0, editColumn],
        [0, editColumn + 1],
      ],
      "x",
    );
    await conditionPromise(() => completedLayer.treeIsDirty);

    assert.equal(completedLayer.treeIsDirty, true);
    assert.notEqual(completedLayer.editedRange, null);

    resumeAfterFirstUpdate();
    await languageMode.ready;
    await languageMode.atTransactionEnd();

    assert.ok(languageMode.getAllInjectionLayers().includes(completedLayer));
    assert.equal(completedLayer.treeIsDirty, false);
    assert.equal(completedLayer.editedRange, null);
  });

  it("reconciles the replacement parent tree after queued children abort", async (t) => {
    let resumeFirstYield;
    const realYield = TreeSitterLanguageMode.prototype._yieldForInitialInjectionUpdates;
    t.mock.method(
      TreeSitterLanguageMode.prototype,
      "_yieldForInitialInjectionUpdates",
      function () {
        if (!resumeFirstYield) {
          return new Promise((resolve) => {
            resumeFirstYield = resolve;
          });
        }
        return realYield.call(this);
      },
    );
    const languageMode = startLanguageMode("first; second; third;", {
      initialInjectionUpdateBudgetMs: 0,
    });
    await conditionPromise(() => Boolean(resumeFirstYield));

    buffer.setText("final;");
    const rootLayer = languageMode.rootLanguageLayer;
    const replacementTree = rootLayer.getOrParseTree();
    assert.notEqual(rootLayer.tree, replacementTree);
    assert.equal(replacementTree.revision, buffer.getTextRevision());
    assert.equal(replacementTree.rootNode.hasChanges, false);

    resumeFirstYield();
    await languageMode.ready;
    await languageMode.atTransactionEnd();

    const finalLayers = languageMode.getAllInjectionLayers();
    assert.equal(finalLayers.length, 1);
    assert.equal(buffer.getTextInRange(finalLayers[0].getExtent()), "final");
    assert.notEqual(finalLayers[0].tree, null);
  });

  it("reconciles a replacement parent tree after a child update has started", async (t) => {
    const yieldResolvers = [];
    let useRealYields = false;
    const realYield = TreeSitterLanguageMode.prototype._yieldForInitialInjectionUpdates;
    t.mock.method(
      TreeSitterLanguageMode.prototype,
      "_yieldForInitialInjectionUpdates",
      function () {
        if (useRealYields) return realYield.call(this);
        return new Promise((resolve) => {
          yieldResolvers.push(resolve);
        });
      },
    );
    const languageMode = startLanguageMode("first; second; third;", {
      initialInjectionUpdateBudgetMs: 0,
    });
    await conditionPromise(() => yieldResolvers.length === 1);
    const firstLayer = languageMode.getAllInjectionLayers()[0];
    const rootLayer = languageMode.rootLanguageLayer;
    let finishParsedChild;
    let staleChildTree;
    let holdFirstChildParse = true;
    const parseAsync = languageMode.parseAsync.bind(languageMode);
    t.mock.method(languageMode, "parseAsync", (...args) => {
      const result = parseAsync(...args);
      if (!holdFirstChildParse) return result;
      holdFirstChildParse = false;
      return Promise.resolve(result).then(
        (tree) =>
          new Promise((resolve) => {
            staleChildTree = tree;
            assert.equal(staleChildTree.rootNode.text, "first");
            finishParsedChild = () => resolve(tree);
          }),
      );
    });
    t.mock.method(firstLayer, "setCurrentRanges");
    t.mock.method(languageMode, "emitRangeUpdate");
    t.mock.method(languageMode, "emitFoldUpdate");

    let resumeParentRetry;
    const performRootUpdate = rootLayer._performUpdate.bind(rootLayer);
    t.mock.method(
      rootLayer,
      "_performUpdate",
      (...args) =>
        new Promise((resolve, reject) => {
          resumeParentRetry = () => {
            Promise.resolve(performRootUpdate(...args)).then(resolve, reject);
          };
        }),
    );

    yieldResolvers.shift()();
    await conditionPromise(() => Boolean(finishParsedChild) && yieldResolvers.length === 1);
    assert.equal(firstLayer.tree, null);

    buffer.setText("final;");
    const replacementTree = rootLayer.getOrParseTree();
    assert.notEqual(rootLayer.tree, replacementTree);
    assert.equal(replacementTree.revision, buffer.getTextRevision());
    assert.equal(replacementTree.rootNode.hasChanges, false);

    finishParsedChild();
    yieldResolvers.shift()();
    await conditionPromise(() => yieldResolvers.length === 1);
    yieldResolvers.shift()();
    await conditionPromise(() => Boolean(resumeParentRetry));

    assert.equal(staleChildTree.rootNode.text, "first");
    assert.equal(staleChildTree.rootNode.hasChanges, false);
    assert.equal(firstLayer.tree, null);
    assert.equal(firstLayer.currentRangesLayer.getMarkerCount(), 0);
    assert.equal(firstLayer.setCurrentRanges.mock.callCount(), 0);
    assert.equal(languageMode.emitRangeUpdate.mock.callCount(), 0);
    assert.equal(languageMode.emitFoldUpdate.mock.callCount(), 0);

    useRealYields = true;
    resumeParentRetry();
    await languageMode.ready;
    await languageMode.atTransactionEnd();

    const finalLayers = languageMode.getAllInjectionLayers();
    assert.equal(finalLayers.length, 1);
    assert.equal(buffer.getTextInRange(finalLayers[0].getExtent()), "final");
    assert.notEqual(finalLayers[0].tree, null);
  });

  it("settles an adopted transaction when a queued update ultimately fails", async (t) => {
    let resumeFirstYield;
    const realYield = TreeSitterLanguageMode.prototype._yieldForInitialInjectionUpdates;
    t.mock.method(
      TreeSitterLanguageMode.prototype,
      "_yieldForInitialInjectionUpdates",
      function () {
        if (!resumeFirstYield) {
          return new Promise((resolve) => {
            resumeFirstYield = resolve;
          });
        }
        return realYield.call(this);
      },
    );
    t.mock.method(console, "error", () => {});
    const languageMode = startLanguageMode("first; second;", {
      initialInjectionUpdateBudgetMs: 0,
    });
    await conditionPromise(() => Boolean(resumeFirstYield));

    failingIdentifierText = "broken";
    buffer.setText("broken;");
    const transactionPromise = languageMode.nextTransaction;
    resumeFirstYield();

    await assert.rejects(languageMode.ready, { message: /broken adopted injection update/ });
    await assert.doesNotReject(transactionPromise);

    assert.equal(languageMode.lastTransactionParseError.message, "broken adopted injection update");
    assert.equal(languageMode.lastTransactionChangeCount, 1);
    assert.equal(languageMode.resolveNextTransaction, null);
    assert.equal(languageMode.transactionChangeCount, 0);
    assert.equal(languageMode.autoIndentRequests, 0);
    assert.equal(languageMode.pendingTransactionRanges.ranges.length, 0);
    globalThis.assertCalledWith(
      console.error,
      "Tree-sitter update failed",
      languageMode.lastTransactionParseError,
    );
  });

  it("continues draining after one scheduled update fails", async () => {
    const languageMode = startLanguageMode("", {
      initialInjectionUpdateBudgetMs: 0,
    });
    await languageMode.ready;
    const calls = [];
    const firstPromise = languageMode.scheduleInitialInjectionUpdate(() => {
      calls.push("first");
      return Promise.reject(new Error("broken scheduled update"));
    });
    const secondPromise = languageMode.scheduleInitialInjectionUpdate(() => {
      calls.push("second");
      return "complete";
    });

    await assert.rejects(firstPromise, { message: /broken scheduled update/ });
    await Promise.resolve(secondPromise).then((result) => assert.deepEqual(result, "complete"));

    assert.deepEqual(calls, ["first", "second"]);
    assert.equal(languageMode.pendingInitialInjectionUpdates.length, 0);
    assert.equal(languageMode.initialInjectionUpdateDrainPromise, null);
  });

  it("bypasses the initial-injection scheduler for the root and reused layers", async (t) => {
    const scheduleUpdate = t.mock.method(
      TreeSitterLanguageMode.prototype,
      "scheduleInitialInjectionUpdate",
    );
    const languageMode = startLanguageMode("first;");
    await languageMode.ready;

    assert.equal(scheduleUpdate.mock.callCount(), 1);
    const originalLayer = languageMode.getAllInjectionLayers()[0];
    scheduleUpdate.mock.resetCalls();

    buffer.setTextInRange(
      [
        [0, 1],
        [0, 2],
      ],
      "x",
    );
    await languageMode.atTransactionEnd();

    assert.equal(scheduleUpdate.mock.callCount(), 0);
    assert.deepEqual(languageMode.getAllInjectionLayers(), [originalLayer]);
  });
});
