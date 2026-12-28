const { test } = require("node:test");
const assert = require("node:assert/strict");
const Range = require("../../../src/text/range");
const {
  trackParserRange,
  parserMarkerRange,
} = require("../../../src/syntax/tree-sitter/parse-ranges");
const openSyntaxDocument = require("../../helpers/syntax-worker-document");

const block = "<script>\nconst style = css`.sample { color: red; }`;\n</script>\n";

async function setup(t, text) {
  const { host, data } = await openSyntaxDocument({
    files: [
      "language-html/grammars/html.json",
      "language-javascript/grammars/javascript.json",
      "language-css/grammars/css.json",
    ],
    text,
  });
  t.after(() => host.close());
  const { buffer, mode } = host.sessions.get(data.session);
  const layers = (scope) =>
    mode.getAllInjectionLayers().filter((layer) => layer.grammar.scopeName === scope);
  const edit = async (startIndex, oldEndIndex, text) => {
    const beforeRevision = data.revision++;
    await host.dispatch("edit", {
      ...data,
      beforeRevision,
      changes: [{ startIndex, oldEndIndex, text }],
    });
    await host.dispatch("settle", data);
    for (const layer of mode.getAllLanguageLayers()) {
      assert.equal(layer.tree.revision, buffer.getTextRevision());
      assert.ok(layer.canHighlightRevision(buffer.getTextRevision()));
    }
  };
  return { host, data, buffer, mode, layers, edit };
}

test("a pending root prevents a full layer walk for every completed injection", async (t) => {
  const { mode, layers } = await setup(t, block.repeat(20));
  const root = mode.rootLanguageLayer;
  const child = layers("source.css").at(-1);
  const walk = t.mock.method(mode, "getAllInjectionLayers");
  root.updating = true;
  try {
    for (let i = 0; i < 20; i++) assert.equal(mode.publishCurrentLayers(), false);
    assert.equal(walk.mock.callCount(), 0);
  } finally {
    root.updating = false;
  }
  child.updating = true;
  try {
    assert.equal(mode.publishCurrentLayers(), false);
  } finally {
    child.updating = false;
  }
  assert.equal(mode.publishCurrentLayers(), true);
});

test("typing after nested scripts advances each tree without rediscovering its children", async (t) => {
  const text = block.repeat(20) + "<div>suffix</div>";
  const { layers, edit, buffer } = await setup(t, text);
  const scripts = layers("source.js");
  const styles = layers("source.css");
  assert.equal(scripts.length, 20);
  assert.equal(styles.length, 20);
  const retained = styles.map((layer) => layer.tree.rootNode);
  const scans = scripts.map((layer) => t.mock.method(layer, "_populateInjections"));
  const insertion = text.indexOf("suffix");
  await edit(insertion, insertion, "word");
  await edit(insertion, insertion + 4, "\n");
  assert.equal(buffer.getText(), text.replace("suffix", "\nsuffix"));
  assert.equal(
    scans.reduce((sum, f) => sum + f.mock.callCount(), 0),
    0,
  );
  const updated = layers("source.css");
  assert.equal(updated.length, styles.length);
  for (const [i, layer] of updated.entries()) {
    assert.ok(layer === styles[i], `CSS layer ${i} was replaced`);
    assert.equal(layer.tree.rootNode.text, retained[i].text);
    assert.equal(retained[i].hasChanges, false);
  }
});

test("empty callback scans remain reusable only for the same injection registrations", async (t) => {
  const text = block + "<div>off</div>";
  const { host, mode, layers, edit } = await setup(t, text);
  const empty = host.grammars.addInjectionPoint("source.js", {
    type: "regex",
    language: "css",
    content: (node) => node,
  });
  t.after(() => empty.dispose());
  await mode.atGrammarSettlement();
  const [script] = layers("source.js");
  const scan = t.mock.method(script, "_populateInjections");
  const index = text.indexOf("off");
  await edit(index, index + 3, "off!");
  assert.equal(scan.mock.callCount(), 0);
  let probes = 0;
  const conditional = host.grammars.addInjectionPoint("source.js", {
    type: "identifier",
    language: "css",
    content(node, buffer) {
      probes++;
      return node.text === "style" && buffer.getText().includes("active") ? node : null;
    },
  });
  t.after(() => conditional.dispose());
  await mode.atGrammarSettlement();
  const initial = probes;
  assert.ok(initial > 0);
  assert.equal(layers("source.css").length, 1);
  await edit(index, index + 4, "active");
  assert.ok(probes > initial);
  assert.equal(layers("source.css").length, 2);
  await edit(index, index + 6, "off");
  assert.equal(layers("source.css").length, 1);
});

test("editing a previously retained script replaces its child language and keeps old nodes readable", async (t) => {
  const text = block + "<div>suffix</div>";
  const { layers, edit } = await setup(t, text);
  const [style] = layers("source.css");
  const before = style.tree.rootNode;
  await edit(text.length, text.length, "!");
  assert.ok(layers("source.css")[0] === style, "An unrelated edit replaced the CSS layer");
  const tag = text.indexOf("css");
  await edit(tag, tag + 3, "unregistered");
  assert.equal(layers("source.css").length, 0);
  assert.equal(style.destroyed, true);
  await edit(tag, tag + "unregistered".length, "css");
  const [replacement] = layers("source.css");
  assert.ok(replacement && replacement !== style, "The restored tag needs a fresh CSS layer");
  assert.equal(replacement.tree.rootNode.text, before.text);
  assert.equal(before.hasChanges, false);
});

function forest(mode) {
  // Sibling parsers can finish in any order. Compare disjoint layers by
  // source position, keeping every parser's own ordered ranges and parent.
  const layers = mode.getAllLanguageLayers().map((layer) => ({
    depth: layer.depth,
    scope: layer.grammar.scopeName,
    parentRanges: layer.marker?.parentLanguageLayer.tree.getIncludedRanges(),
    ranges: layer.tree.getIncludedRanges(),
    tree: layer.tree.rootNode.toString(),
    text: layer.tree.rootNode.text,
  }));
  return layers.sort(
    (a, b) => a.depth - b.depth || a.ranges[0].startIndex - b.ranges[0].startIndex,
  );
}

async function annotatedPython(t, text) {
  const { host, data } = await openSyntaxDocument({
    files: [
      "language-python/grammars/python.json",
      "language-todo/grammars/todo.json",
      "language-hyperlink/grammars/hyperlink.json",
    ],
    text,
  });
  t.after(() => host.close());
  const { mode, buffer } = host.sessions.get(data.session);
  const edit = (startIndex, oldEndIndex, text) =>
    host.dispatch("edit", {
      ...data,
      beforeRevision: data.revision,
      revision: ++data.revision,
      changes: [{ startIndex, oldEndIndex, text }],
    });
  return { host, data, mode, buffer, edit };
}

test("keeps both raw parser endpoints without changing the visible marker range", async (t) => {
  const { buffer } = await annotatedPython(t, "a\r\nb\r\nc\n");
  const markers = buffer.addMarkerLayer();
  const raw = new Range([0, 2], [1, 2]);
  const marker = trackParserRange(buffer, markers, raw);
  assert.deepEqual(marker.getRange().serialize(), [
    [0, 1],
    [1, 1],
  ]);
  assert.deepEqual(parserMarkerRange(marker).serialize(), raw.serialize());
  const ordinary = new Range([0, 1], [1, 1]);
  trackParserRange(buffer, markers, ordinary, marker);
  assert.deepEqual(parserMarkerRange(marker).serialize(), ordinary.serialize());
});

test("keeps raw CRLF comment ranges after an unrelated edit in a mixed-ending buffer", async (t) => {
  const text = "a = 1\n# TODO first\r\nb = 2\r\n# NOTE last\n";
  const { host, data, mode, buffer, edit } = await annotatedPython(t, text);
  const layers = mode.getAllInjectionLayers();
  assert.equal(layers.length, 2);
  const comment = layers.find((layer) => layer.tree.rootNode.text.includes("TODO"));
  assert.equal(comment.tree.rootNode.text, "# TODO first\r");
  const snapshot = mode.captureSyntaxSnapshot();
  const saved = snapshot.layers.find((entry) => entry.tree === comment.tree);
  assert.deepEqual(saved.owner, saved.ranges[0]);
  const receiver = snapshot.fork(buffer);
  t.after(() => receiver.close());
  await edit(0, 0, "# π 🎵\r\n");
  await host.dispatch("settle", data);
  const fresh = await annotatedPython(t, buffer.getText());
  assert.deepEqual(forest(mode), forest(fresh.mode));
  assert.ok(mode.getAllInjectionLayers().includes(comment));
  assert.equal(comment.tree.rootNode.text, "# TODO first\r");
  assert.ok(
    receiver.claim(mode, mode.rootLanguageLayer, mode.rootLanguageLayer.lastIncludedRanges),
  );
  assert.ok(receiver.claim(mode, comment, comment.lastIncludedRanges));
});

for (const newline of ["\n", "\r\n"]) {
  test(`retains a matching ${newline.length === 2 ? "CRLF" : "LF"} comment owner across edits`, async (t) => {
    const text = "a = 1" + newline + "# TODO first" + newline;
    const { host, data, mode, buffer, edit } = await annotatedPython(t, text);
    const [comment] = mode.getAllInjectionLayers();
    const first = text.indexOf("first");
    await edit(first, first + 5, "other");
    await host.dispatch("settle", data);
    const fresh = await annotatedPython(t, buffer.getText());
    assert.deepEqual(forest(mode), forest(fresh.mode));
    assert.ok(mode.getAllInjectionLayers()[0] === comment);
  });
}

test("retains CR in untouched combined members across edits, line ending changes and undo", async (t) => {
  const text = "# TODO first\r\ncount = 1\r\n# TODO second\r\npass\n# NOTE third\n";
  const { host, mode, buffer } = await annotatedPython(t, text);
  const registration = host.grammars.addInjectionPoint("source.python", {
    type: "comment",
    language: "todo",
    content: (node) => node,
    includeChildren: true,
    combined: true,
  });
  const check = async () => {
    await mode.atGrammarSettlement();
    const layers = mode.getAllInjectionLayers();
    const group = layers.find((l) => l.marker.combinedInjectionGroup);
    const expected = [...buffer.getText().matchAll(/#[^\n]*/g)].map((match) => [
      match.index,
      match.index + match[0].length,
    ]);
    const ranges = (layer) => layer.tree.getIncludedRanges().map((r) => [r.startIndex, r.endIndex]);
    assert.deepEqual(ranges(group), expected);
    assert.deepEqual(
      layers
        .filter((l) => l !== group)
        .flatMap(ranges)
        .sort((a, b) => a[0] - b[0]),
      expected,
    );
  };
  try {
    await check();
    buffer.clearUndoStack();
    buffer.setTextInRange(
      [
        [0, 7],
        [0, 12],
      ],
      "other",
    );
    await check();
    buffer.setTextInRange(
      [
        [2, 7],
        [2, 13],
      ],
      "rest",
    );
    await check();
    buffer.setTextInRange(
      [
        [0, 12],
        [1, 0],
      ],
      "\n",
      { normalizeLineEndings: false },
    );
    await check();
    for (let i = 0; i < 3; i++) {
      assert.ok(buffer.undo());
      await check();
    }
    assert.equal(buffer.getText(), text);
  } finally {
    registration.dispose();
  }
});

for (const action of [
  "shift",
  "replace",
  "remove",
  "change language",
  "new request",
  "new epoch",
]) {
  test(`an edit overtaking an existing annotation refresh preserves the latest owners: ${action}`, async (t) => {
    const body = "count += 1\r\n".repeat(36);
    const text = body + "count = 1   # TODO check\r\n" + body + "# NOTE end\r\n";
    const { host, data, mode, buffer, edit } = await annotatedPython(t, text);
    const root = mode.rootLanguageLayer;
    const slow = mode
      .getAllInjectionLayers()
      .find((layer) => layer.tree.rootNode.text.includes("TODO"));
    assert.ok(slow);
    const populate = t.mock.method(root, "_populateInjections");
    const reached = Promise.withResolvers();
    const resume = Promise.withResolvers();
    // Changing the number shifts the comment horizontally. Hold its update
    // before the revision check, while the root is advancing old markers.
    const reuse = t.mock.method(slow, "reuseUnchangedTree");
    const perform = slow._performUpdate;
    t.mock.method(
      slow,
      "_performUpdate",
      async function (...args) {
        const result = await perform.apply(this, args);
        reached.resolve();
        await resume.promise;
        return result;
      },
      { times: 1 },
    );
    try {
      const first = text.indexOf("1   #");
      await edit(first, first + 1, "222");
      await Promise.race([reached.promise, root.currentParsePromise]);
      assert.equal(reuse.mock.callCount(), 1);
      assert.ok(slow.updating);
      if (action === "new request") slow.update({ getRanges: () => slow.currentParserRanges() });
      if (action === "new epoch") mode.invalidateSyntaxRequestEpoch();
      const at = buffer.getText().indexOf("TODO");
      if (action === "remove") await edit(at - 2, at + "TODO check\r\n".length, "");
      else if (action === "replace") await edit(at, at + 4, "FIXME");
      else if (action === "change language") await edit(at, at + 4, "https://example.org");
      else await edit(0, 0, "# π 🎵\r\n");
    } finally {
      resume.resolve();
    }
    await mode.waitForHighlightRange(buffer.rangeForRow(37));
    assert.equal((await host.dispatch("settle", data)).syntaxReady, true);
    assert.equal(mode.publicationPending, false);
    for (const layer of mode.getAllLanguageLayers()) {
      assert.equal(layer.tree.revision, buffer.getTextRevision());
      assert.ok(layer.canHighlightRevision(buffer.getTextRevision()));
    }
    const fresh = await annotatedPython(t, buffer.getText());
    assert.deepEqual(forest(mode), forest(fresh.mode));
    if (action === "change language")
      assert.ok(mode.getAllInjectionLayers().some((l) => l.grammar.scopeName === "text.hyperlink"));
    if (action === "remove") assert.equal(mode.getAllInjectionLayers().length, 1);
    const rescanned = populate.mock.calls.some(
      ({ arguments: [range] }) => range.start.row === 0 && range.end.row >= buffer.getLastRow(),
    );
    assert.equal(rescanned, action === "new request" || action === "new epoch");
  });
}

test("moving intact scripts past CRLF and Unicode edits preserves fresh nested ranges", async (t) => {
  const text = "<div>text</div>\n" + block.repeat(6);
  const { mode, layers, edit, buffer } = await setup(t, text);
  const scripts = layers("source.js");
  const original = forest(mode);
  assert.equal(scripts.length, 6);
  assert.equal(layers("source.css").length, scripts.length);
  const scans = scripts.map((layer) => t.mock.method(layer, "_populateInjections"));
  const prefix = "📌\r\nnext";
  const index = text.indexOf("text");
  await edit(index, index, prefix);
  const fresh = await setup(t, buffer.getText());
  assert.deepEqual(forest(mode), forest(fresh.mode));
  await edit(index, index + prefix.length, "");
  assert.deepEqual(forest(mode), original);
  assert.equal(
    scans.reduce((sum, f) => sum + f.mock.callCount(), 0),
    0,
  );
});

// Hold the worker at a cooperative boundary without relying on machine speed.
async function pauseAdoption(t) {
  const text = block.repeat(6) + "<div>suffix</div>";
  const state = await setup(t, text);
  const { host, mode, layers, data } = state;
  const [first, second] = layers("source.js");
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const adopt = first.adoptUnchangedTree;
  t.mock.method(first, "adoptUnchangedTree", function (...args) {
    const result = adopt.apply(this, args);
    time += 5;
    return result;
  });
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const pause = t.mock.method(mode, "_yieldForInjectionReconcile", () => gate.promise);
  await host.dispatch("edit", {
    ...data,
    beforeRevision: data.revision,
    revision: ++data.revision,
    changes: [{ startIndex: text.length, oldEndIndex: text.length, text: "!" }],
  });
  assert.equal(pause.mock.callCount(), 1);
  assert.equal(mode.publicationPending, true);
  assert.notEqual(first.tree.revision, second.tree.revision);
  return { ...state, text, resume: gate.resolve };
}

test("the next input can complete while the worker advances unrelated layer revisions", async (t) => {
  const { host, data, mode, text, buffer, resume } = await pauseAdoption(t);
  const index = text.indexOf("const");
  const result = await host.dispatch("input-indent", {
    ...data,
    target: 2,
    changes: [{ startIndex: index, oldEndIndex: index, text: "    work();" }],
    ranges: [[1, 1]],
    tabLength: 4,
    inline: true,
    options: { isPastedText: false, rowOptions: new Map([[1, { edited: true }]]) },
  });
  assert.equal(result.value.count, 1);
  assert.equal(mode.publicationPending, true);
  assert.equal(host.sessions.size, 1);
  assert.equal(buffer.getText(), text + "!");
  resume();
  await host.dispatch("settle", data);
  assert.equal(mode.publicationPending, false);
  for (const layer of mode.getAllLanguageLayers())
    assert.equal(layer.tree.revision, buffer.getTextRevision());
});

test("a visible nested layer can advance ahead of the walk without being adopted twice", async (t) => {
  const { host, mode, layers, data, buffer, resume } = await pauseAdoption(t);
  const visible = layers("source.css").at(-1);
  const adoption = t.mock.method(visible, "adoptUnchangedTree");
  const row = visible.getExtent().start.row;
  await mode.waitForHighlightRange(new Range([row, 0], [row + 1, 0]));
  assert.equal(visible.tree.revision, buffer.getTextRevision());
  assert.equal(mode.publicationPending, true);
  assert.equal(mode.highlightRangeWaiters.size, 0);
  resume();
  await host.dispatch("settle", data);
  assert.equal(adoption.mock.callCount(), 1);
});

test("a superseding edit retires a suspended walk and updates the complete latest forest", async (t) => {
  const { host, data, layers, mode, text, buffer, resume } = await pauseAdoption(t);
  const index = text.lastIndexOf("css");
  await host.dispatch("edit", {
    ...data,
    beforeRevision: data.revision,
    revision: ++data.revision,
    changes: [{ startIndex: index, oldEndIndex: index + 3, text: "unknown" }],
  });
  resume();
  await host.dispatch("settle", data);
  assert.equal(layers("source.css").length, 5);
  assert.equal(mode.publicationPending, false);
  for (const layer of mode.getAllLanguageLayers())
    assert.equal(layer.tree.revision, buffer.getTextRevision());
});

test("closing the document interrupts a paused walk before another tree is touched", async (t) => {
  const { host, mode, layers, data, resume } = await pauseAdoption(t);
  const pending = mode.rootLanguageLayer.currentParsePromise;
  const [, next] = layers("source.js");
  const reuse = t.mock.method(next, "reuseUnchangedTree");
  host.closeSession(data.session);
  await pending;
  assert.ok(!mode.wakeLayerReuse);
  resume();
  assert.equal(reuse.mock.callCount(), 0);
  assert.equal(mode.destroyed, true);
  assert.equal(host.sessions.size, 0);
});

test("an edit overtaking a paused walk makes its fresh root available to the next input", async (t) => {
  const { host, mode, buffer, data, text, resume } = await pauseAdoption(t);
  const position = text.indexOf("suffix");
  for (const word of ["a", "b", "c"]) {
    await host.dispatch("edit", {
      ...data,
      beforeRevision: data.revision,
      revision: ++data.revision,
      changes: [{ startIndex: position, oldEndIndex: position, text: word }],
    });
    // The next worker message arrives in a new turn, while the simulated
    // background task is still suspended. Only the new root is needed.
    await new Promise(setImmediate);
    await host.dispatch("fork", { ...data, target: 2, purpose: "input" });
    const baseline = host.sessions.get(2).inputBaseline;
    assert.ok(baseline, "The next input would have to parse the entire source again");
    assert.equal(baseline.complete, false);
    assert.equal(baseline.layers[0].tree.revision, buffer.getTextRevision());
    assert.equal(baseline.layers[0].tree.rootNode.text, buffer.getText());
    assert.equal(mode.publicationPending, true);
    host.closeSession(2);
  }
  resume();
  assert.equal((await host.dispatch("settle", data)).syntaxReady, true);
  assert.equal(mode.publicationPending, false);
  const fresh = await setup(t, buffer.getText());
  assert.deepEqual(forest(mode), forest(fresh.mode));
});
