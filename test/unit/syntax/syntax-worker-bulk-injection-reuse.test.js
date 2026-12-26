const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const season = require("@lumine-code/season");
const Host = require("../../../src/syntax/worker/host");
const Service = require("../../../src/syntax/worker/service");
const Parser = require("../../../src/syntax/tree-sitter/parser");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { configuration } = require("../../../src/syntax/worker/environment");

const ROOT = "source.python.ipy";
const PYTHON = "source.python";
const CRLF = "\r\n";

async function open(host, session, text, revision) {
  const data = { session, scopeName: ROOT, path: "example.ipy", revision };
  await host.dispatch("open", data);
  for (let offset = 0; offset < text.length; offset += 65536)
    await host.dispatch("append", { session, text: text.slice(offset, offset + 65536) });
  await host.dispatch("initialize", data);
  assert.equal((await host.dispatch("settle", data)).syntaxReady, true);
  return host.sessions.get(session);
}

function forest(session) {
  assert.equal(session.mode.publicationPending, false);
  const localRevision = session.buffer.getTextRevision();
  return session.mode
    .getAllLanguageLayers()
    .map((layer) => {
      assert.equal(layer.tree.revision, localRevision);
      return {
        grammar: layer.grammar.scopeName,
        ranges: layer.tree.getIncludedRanges(),
        owner: layer.marker?.getRange().serialize() ?? null,
        ast: createHash("sha256").update(layer.tree.rootNode.toString()).digest("hex"),
      };
    })
    .sort((left, right) => left.grammar.localeCompare(right.grammar));
}

test("bulk child seed preserves fresh IPython topology and gives way to new combined holes", async (t) => {
  const host = new Host();
  const pad = (offset) =>
    Array.from(
      { length: 600 },
      (_, index) =>
        "padding_" + (index + offset) + ' = ("🦉 synthetic padding", True, None, "stable")',
    );
  const count = 128;
  const prefix = ["# %%", ...pad(0)];
  const suite = Array.from({ length: count }, (_, index) => "if ready: work_" + index + "()");
  const text = [...prefix, ...suite, "sentinel_after = 1", ...pad(600), ""].join(CRLF);
  const renderer = new TextBuffer({ text });
  t.after(() => {
    renderer.destroy();
    host.close();
  });
  for (const [key, schema] of Object.entries(require("../../../src/config/schema")))
    host.config.setSchema(key, schema);
  const grammars = [
    "language-ipython/grammars/ipython.json",
    "language-python/grammars/python.json",
    "language-gfm/grammars/gfm.json",
  ].map((name) => {
    const file = require.resolve(name);
    return { file, definition: season.readFileSync(file) };
  });
  await host.dispatch("environment", {
    version: 1,
    configuration: configuration(host.config),
    grammars,
    modules: [],
    specMode: true,
  });
  const session = await open(host, 1, text, renderer.getTextRevision());
  const client = {
    request: (...args) => host.dispatch(...args),
    send: (message) => host.control(message),
  };
  const service = Object.create(Service.prototype);
  const mirror = { id: session.id, controller: new AbortController() };
  const initialPython = session.mode
    .getAllLanguageLayers()
    .find((layer) => layer.grammar.scopeName === PYTHON);
  assert.ok(initialPython);
  assert.equal(initialPython.tree.rootNode.hasError, false);
  assert.equal(initialPython.tree.getIncludedRanges().length, 1);
  const submitted = [];
  const step = Parser.prototype.stepCurrent;
  t.mock.method(Parser.prototype, "stepCurrent", function (job, deadline, signal) {
    if (job.runtimeContext?.session !== session.id || job.runtimeContext.scopeName !== PYTHON)
      return step.call(this, job, deadline, signal);

    const parse = this.parser.parse;
    const observe = t.mock.method(this.parser, "parse", function (input, oldTree, options) {
      submitted.push({
        edits: job.edits.length,
        seeded: Boolean(oldTree),
        incremental: job.incremental,
        rangeCount: job.includedRanges?.length,
      });
      return parse.call(this, input, oldTree, options);
    });
    // Keep this topology check independent of machine load in the Python step.
    const now = Math.min(performance.now(), deadline - 1);
    const clock = t.mock.method(performance, "now", () => now);
    try {
      return step.call(this, job, deadline, signal);
    } finally {
      clock.mock.restore();
      observe.mock.restore();
    }
  });

  async function editAndCompare(edits, freshId) {
    const batches = [];
    const subscription = renderer.onDidApplyChanges((batch) => batches.push(batch));
    try {
      renderer.setTextInIndependentRanges(edits);
    } finally {
      subscription.dispose();
    }
    assert.equal(batches.length, 1);
    const [batch] = batches;
    assert.equal(batch.changes.length, edits.length);
    submitted.length = 0;
    await service.sendEdits(client, mirror, batch);
    assert.equal(session.revision, batch.afterRevision);
    assert.equal(session.buffer.getText(), renderer.getText());
    const result = await host.dispatch("settle", {
      session: session.id,
      revision: batch.afterRevision,
    });
    assert.equal(result.syntaxReady, true);
    const fresh = await open(host, freshId, renderer.getText(), batch.afterRevision);
    assert.deepEqual(forest(session), forest(fresh));
    host.closeSession(freshId);
  }

  const split = suite.map((_, index) => {
    const row = prefix.length + index;
    return {
      range: [
        [row, 9],
        [row, 10],
      ],
      text: CRLF + "    ",
    };
  });
  await editAndCompare(split, 2);
  assert.ok(
    submitted.some(
      ({ edits, seeded, incremental, rangeCount }) =>
        edits === count && seeded && !incremental && rangeCount === 1,
    ),
    "the existing Python tree must seed the local batch without incremental publication",
  );

  const rename = suite.map((_, index) => {
    const row = prefix.length + index * 2 + 1;
    return {
      range: [
        [row, 4],
        [row, 5],
      ],
      text: "c",
    };
  });
  const after = renderer.positionForCharacterIndex(renderer.getText().indexOf("sentinel_after"));
  const markdown = ["# %% [markdown]", "# New Markdown owner 🦉", "# %%", ""].join(CRLF);
  await editAndCompare([...rename, { range: [after, after], text: markdown }], 3);
  const bulk = submitted.filter(({ edits }) => edits >= count);
  assert.ok(
    bulk.some(({ rangeCount }) => rangeCount > 1),
    "Python should retain disjoint included ranges",
  );
  assert.ok(
    bulk.every(({ seeded }) => !seeded),
    "new ownership must decline the bulk seed",
  );
  const current = renderer.getText();
  for (const [needle, expected] of [
    ["cork_0", PYTHON],
    ["New Markdown", "source.gfm"],
    ["sentinel_after", PYTHON],
  ]) {
    const index = current.indexOf(needle);
    assert.ok(index >= 0);
    const point = session.buffer.positionForCharacterIndex(index);
    assert.equal(session.mode.controllingLayerAtPoint(point).grammar.scopeName, expected);
  }
});
