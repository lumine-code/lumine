const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setImmediate: nextTurn } = require("node:timers/promises");
const Host = require("../../../src/syntax/worker/host");
const { configuration } = require("../../../src/syntax/worker/environment");
const season = require("@lumine-code/season");

async function setup(t, text, blocked, configure) {
  const host = new Host();
  t.after(() => host.close());
  const grammars = ["html", "javascript", "css"].map((language) => {
    const file = require.resolve(`language-${language}/grammars/${language}.json`);
    return { file, definition: season.readFileSync(file) };
  });
  for (const [key, schema] of Object.entries(require("../../../src/config/schema")))
    host.config.setSchema(key, schema);
  await host.dispatch("environment", {
    version: 1,
    configuration: configuration(host.config),
    grammars,
    modules: [],
    specMode: true,
  });
  const { scopeName } = grammars[0].definition;
  configure?.(host.grammars, scopeName);

  let release, start;
  const gate = new Promise((resolve) => (release = resolve));
  const started = new Promise((resolve) => (start = resolve));
  t.after(release);
  const install = host.installMode.bind(host);
  t.mock.method(host, "installMode", (session) => {
    install(session);
    const { mode } = session;
    mode.queryBudget = { now: () => 0 };
    const parse = mode.parseAsync.bind(mode);
    t.mock.method(mode, "parseAsync", async (language, tree, ranges, options) => {
      if (blocked(options?.scopeName, ranges)) {
        start();
        await gate;
      }
      return parse(language, tree, ranges, options);
    });
  });
  const data = { session: 1, revision: 0, scopeName, path: "example.html" };
  await host.dispatch("open", data);
  await host.dispatch("append", { session: 1, text });
  await host.dispatch("initialize", data);
  return { host, data, started, release, mode: host.sessions.get(1).mode };
}

async function paint(host, data, row, { signal, optional = false } = {}) {
  const packets = [];
  const result = await host.dispatch(
    "view",
    { ...data, ranges: [[row, row]], optional, stream: true },
    { signal, emit: (packet) => packets.push(packet) },
  );
  return { packets, result };
}

async function pointQuery(host, data, kind, coordinates, { signal, full = false } = {}) {
  const dictionary = [];
  const values = [];
  const params = { kind, positions: new Float64Array(coordinates.flat()) };
  const reply = await host.dispatch(
    full ? "analyze" : "points",
    full
      ? {
          ...data,
          module: require.resolve("../../../src/syntax/analysis/operations"),
          method: "points",
          params,
        }
      : { ...data, ...params },
    {
      signal,
      emit(packet) {
        dictionary.push(...packet.values);
        for (const label of packet.labels) values.push(dictionary[label]);
      },
    },
  );
  assert.deepEqual(reply.value, { count: coordinates.length });
  return { values, syntaxReady: reply.syntaxReady };
}

function registerCombinedScriptInjection(registry, scopeName) {
  registry.grammarForScopeName(scopeName).addInjectionPoint({
    type: "comment",
    language: "javascript",
    combined: true,
    content: (node) => ({
      startIndex: node.startIndex + 4,
      endIndex: node.endIndex - 3,
      startPosition: { row: node.startPosition.row, column: node.startPosition.column + 4 },
      endPosition: { row: node.endPosition.row, column: node.endPosition.column - 3 },
      childCount: 0,
    }),
  });
}

test(
  "points return exact nested scopes and comment delimiters before an unrelated parser finishes",
  { timeout: 10000 },
  async (t) => {
    const distant = "<script>const distant = 99;</script>\r\n";
    const visible = '<script>const theme = css`a { color: #fff; }`; const emoji = "😀";</script>';
    const { host, data, started, release, mode } = await setup(
      t,
      distant + "<p>Unrelated</p>\r\n".repeat(130) + visible + "\r\n\r\n",
      (scope, ranges) => scope === "source.js" && ranges?.[0].startPosition.row === 0,
    );
    await started;
    const row = 131;
    const coordinates = [
      [row, visible.indexOf("#fff")],
      [row, visible.indexOf("😀") + 1],
      [row, visible.length],
      [row + 1, 0],
    ];
    const scopes = await pointQuery(host, data, "scopes", coordinates);
    const comments = await pointQuery(host, data, "comments", coordinates);
    assert.equal(scopes.syntaxReady, false);
    assert.equal(comments.syntaxReady, false);
    assert.ok(scopes.values[0].includes("source.css"));
    assert.ok(scopes.values[1].includes("source.js"));
    // A single caret can receive its exact scope path without a stream
    // acknowledgement, including in an injection before global settlement.
    for (const [index, position] of coordinates.entries()) {
      const inline = await host.dispatch("points", {
        ...data,
        kind: "scopes",
        positions: new Float64Array(position),
        inline: true,
      });
      assert.equal(inline.syntaxReady, false);
      assert.deepEqual(inline.value.scopes, scopes.values[index]);
    }
    assert.equal(mode.scopeDescriptorCache, null);

    const controller = new AbortController();
    const blocked = assert.rejects(
      pointQuery(host, data, "scopes", [...coordinates, [0, 14]], { signal: controller.signal }),
      { name: "AbortError" },
    );
    await nextTurn();
    assert.equal(mode.highlightRangeWaiters.size, 1);
    controller.abort();
    await blocked;
    assert.equal(mode.highlightRangeWaiters.size, 0);

    let largeFinished = false;
    const large = pointQuery(host, data, "scopes", Array(257).fill(coordinates[1])).then(() => {
      largeFinished = true;
    });
    await nextTurn();
    assert.equal(largeFinished, false);
    release();
    await large;
    assert.deepEqual(
      (await pointQuery(host, data, "scopes", coordinates, { full: true })).values,
      scopes.values,
    );
    assert.deepEqual(
      (await pointQuery(host, data, "comments", coordinates, { full: true })).values,
      comments.values,
    );
  },
);

test(
  "a point in one member of a combined injection waits for the shared parser",
  { timeout: 10000 },
  async (t) => {
    const source =
      "<!--const a = 1;-->\r\n" + "<p>Unrelated</p>\r\n".repeat(130) + "<!--const b = 2;-->\r\n";
    const { host, data, started, release, mode } = await setup(
      t,
      source,
      (scope, ranges) => scope === "source.js" && ranges?.length === 2,
      registerCombinedScriptInjection,
    );

    await started;
    let finished = false;
    const queries = pointQuery(host, data, "scopes", [
      [0, 13],
      [131, 13],
    ]).then((reply) => {
      finished = true;
      return reply;
    });
    await nextTurn();
    assert.equal(finished, false);
    assert.equal(mode.highlightRangeWaiters.size, 1);
    release();
    const { values } = await queries;
    assert.ok(values.every((scopes) => scopes.includes("source.js")));
  },
);

test(
  "a viewport paints its nested injections while an unrelated child parser is pending",
  { timeout: 10000 },
  async (t) => {
    const padding = "<p>Unrelated markup</p>\n".repeat(150);
    const { host, data, started, release, mode } = await setup(
      t,
      `<script>const distant = 99;</script>\n${padding}<script>const theme = css\`a { color: #fff; }\`;</script>\n`,
      (scope, ranges) => scope === "source.js" && ranges?.[0].startPosition.row === 0,
    );
    let settled = false;
    const whole = host.dispatch("settle", data).then((result) => {
      settled = true;
      return result;
    });
    const highlights = [];
    host.notify = (event) => {
      if (event.event === "highlight") highlights.push(event);
    };

    await started;
    const early = await paint(host, data, 151);
    assert.equal(early.result.syntaxReady, false);
    assert.deepEqual(early.result.value, { syntaxReady: false });
    assert.equal(early.packets.at(-1).quality, "exact");
    assert.ok(
      early.packets.flatMap((packet) => packet.names).some(([, name]) => name === "source.css"),
    );
    assert.equal(settled, false);

    const controller = new AbortController();
    const blocked = assert.rejects(paint(host, data, 0, { signal: controller.signal }), {
      name: "AbortError",
    });
    await nextTurn();
    assert.equal(mode.highlightRangeWaiters.size, 1);
    controller.abort();
    await blocked;
    assert.equal(mode.highlightRangeWaiters.size, 0);

    release();
    assert.equal((await whole).syntaxReady, true);
    assert.ok(highlights.some(({ reconciled }) => reconciled));
    assert.deepEqual((await paint(host, data, 151)).packets, early.packets);
  },
);

test(
  "dynamic content that escapes its owner retains whole-forest readiness",
  { timeout: 10000 },
  async (t) => {
    const source = "<p>let near = 42;</p>\n" + "<section></section>\n".repeat(130);
    const { host, data, started, release, mode } = await setup(
      t,
      source,
      (scope) => scope === "source.js",
      (registry, scopeName) =>
        registry.grammarForScopeName(scopeName).addInjectionPoint({
          type: "element",
          language: "javascript",
          content: (node) =>
            node.startPosition.row === 130
              ? node.parent.namedChild(0).namedChildren.find((child) => child.type === "text")
              : null,
        }),
    );
    await started;
    assert.equal(mode.hasExternalInjectionContent, true);
    let published = false;
    const pending = paint(host, data, 0).then((result) => {
      published = true;
      return result;
    });
    let pointsPublished = false;
    const points = pointQuery(host, data, "scopes", [[0, 9]]).then((result) => {
      pointsPublished = true;
      return result;
    });
    await nextTurn();
    assert.equal(published, false);
    assert.equal(pointsPublished, false);
    release();
    assert.equal((await pending).result.syntaxReady, true);
    assert.equal((await points).syntaxReady, true);
  },
);

test(
  "an edit in a distant script can settle visible markup independently",
  { timeout: 10000 },
  async (t) => {
    const source =
      "<h1>Visible markup</h1>\n" +
      "<p>Unrelated text</p>\n".repeat(130) +
      "<script>const distant = 99;</script>\n";
    let holdScript = false;
    const { host, data, started, release, mode } = await setup(
      t,
      source,
      (scope) => holdScript && scope === "source.js",
    );
    await host.dispatch("settle", data);
    t.mock.method(mode, "shouldParseSynchronously", () => false);
    holdScript = true;
    const startIndex = source.indexOf("99");
    await host.dispatch("edit", {
      session: data.session,
      beforeRevision: data.revision,
      revision: 1,
      changes: [{ startIndex, oldEndIndex: startIndex + 2, text: "42" }],
    });
    await started;

    const current = { ...data, revision: 1 };
    const early = await paint(host, current, 0);
    assert.equal(early.result.syntaxReady, false);
    assert.equal(early.packets.at(-1).quality, "exact");
    release();
    assert.equal((await host.dispatch("settle", current)).syntaxReady, true);
    assert.deepEqual((await paint(host, current, 0)).packets, early.packets);
  },
);

test(
  "unchanged visible injections adopt the current revision while a distant edit parses",
  { timeout: 10000 },
  async (t) => {
    const padding = "<p>Unrelated text</p>\r\n".repeat(130);
    const source =
      "<script>const distant = 99;</script>\r\n" +
      padding +
      "<script>const theme = css`a { color: #fff; }`;</script>\r\n";
    let holdScript = false;
    const { host, data, started, release, mode } = await setup(
      t,
      source,
      (scope, ranges) => holdScript && scope === "source.js" && ranges?.[0].startPosition.row === 0,
    );
    await host.dispatch("settle", data);
    t.mock.method(mode, "shouldParseSynchronously", () => false);
    const visible = mode
      .getAllInjectionLayers()
      .find((layer) => layer.getExtent().start.row === 131);
    assert.ok(visible);
    const previousTree = visible.tree;
    holdScript = true;
    const startIndex = source.indexOf("99");
    const text = "42\r\n";
    await host.dispatch("edit", {
      session: data.session,
      beforeRevision: data.revision,
      revision: 1,
      changes: [{ startIndex, oldEndIndex: startIndex + 2, text }],
    });
    await started;

    const current = { ...data, revision: 1 };
    const controller = new AbortController();
    const range = mode.buffer.clipRange([
      [132, 0],
      [133, 0],
    ]);
    const cancelled = assert.rejects(mode.waitForHighlightRange(range, controller.signal), {
      name: "AbortError",
    });
    controller.abort();
    await cancelled;
    await nextTurn();
    assert.equal(visible.tree, previousTree);

    const early = await paint(host, current, 132);
    assert.equal(early.result.syntaxReady, false);
    assert.equal(early.packets.at(-1).quality, "exact");
    assert.equal(visible.tree.revision, mode.buffer.getTextRevision());
    assert.notEqual(visible.tree, previousTree);
    assert.ok(
      early.packets.flatMap((packet) => packet.names).some(([, name]) => name === "source.css"),
    );

    release();
    assert.equal((await host.dispatch("settle", current)).syntaxReady, true);
    assert.deepEqual((await paint(host, current, 132)).packets, early.packets);

    const fresh = { ...data, session: 2 };
    await host.dispatch("open", fresh);
    await host.dispatch("append", {
      session: fresh.session,
      text: source.slice(0, startIndex) + text + source.slice(startIndex + 2),
    });
    await host.dispatch("initialize", fresh);
    await host.dispatch("settle", fresh);
    assert.deepEqual((await paint(host, fresh, 132)).packets, early.packets);
  },
);

test(
  "an offscreen descendant cannot extend its parser beyond its ancestor's included ranges",
  { timeout: 10000 },
  async (t) => {
    const source = "<p>Unrelated text</p>\n".repeat(130) + "<script>const distant = 99;</script>\n";
    let callbackCalled = false;
    const { host, data, started, release, mode } = await setup(
      t,
      source,
      (scope) => scope === "source.js",
      (registry) =>
        registry.grammarForScopeName("source.js").addInjectionPoint({
          type: "variable_declarator",
          language: "css",
          content: () => {
            callbackCalled = true;
            return {
              startIndex: 0,
              endIndex: 5,
              startPosition: { row: 0, column: 0 },
              endPosition: { row: 0, column: 5 },
              childCount: 0,
            };
          },
        }),
    );
    await started;
    const early = await paint(host, data, 0);
    assert.equal(early.packets.at(-1).quality, "exact");
    assert.equal(early.result.syntaxReady, false);
    assert.equal(callbackCalled, false);
    release();
    await host.dispatch("settle", data);
    assert.equal(callbackCalled, true);
    assert.equal(mode.getAllInjectionLayers().length, 1);
    assert.deepEqual((await paint(host, data, 0)).packets, early.packets);
  },
);

test(
  "a visible combined injection waits for the parser covering all of its members",
  { timeout: 10000 },
  async (t) => {
    const source =
      "<!--let a = 1;-->\n" + "<p>Unrelated text</p>\n".repeat(130) + "<!--let b = 2;-->\n";
    const { host, data, started, release, mode } = await setup(
      t,
      source,
      (scope, ranges) => scope === "source.js" && ranges?.length === 2,
      registerCombinedScriptInjection,
    );
    await started;
    let published = false;
    const pending = paint(host, data, 0).then((result) => {
      published = true;
      return result;
    });
    await nextTurn();
    assert.equal(published, false);
    release();
    const { packets } = await pending;
    assert.equal(packets.at(-1).quality, "exact");
    assert.ok(packets.flatMap((packet) => packet.names).some(([, name]) => name === "source.js"));
    assert.equal(mode.getAllInjectionLayers().length, 1);
  },
);

test(
  "editing a distant member keeps a visible combined injection pending",
  { timeout: 10000 },
  async (t) => {
    const source =
      "<!--let a = 1;-->\n" + "<p>Unrelated text</p>\n".repeat(130) + "<!--let b = 2;-->\n";
    let holdScript = false;
    const { host, data, started, release, mode } = await setup(
      t,
      source,
      (scope, ranges) => holdScript && scope === "source.js" && ranges?.length === 2,
      registerCombinedScriptInjection,
    );
    await host.dispatch("settle", data);
    t.mock.method(mode, "shouldParseSynchronously", () => false);
    const [layer] = mode.getAllInjectionLayers();
    const oldRevision = layer.tree.revision;
    holdScript = true;
    const startIndex = source.lastIndexOf("2");
    await host.dispatch("edit", {
      session: data.session,
      beforeRevision: data.revision,
      revision: 1,
      changes: [{ startIndex, oldEndIndex: startIndex + 1, text: "3" }],
    });
    await started;

    let published = false;
    const pending = paint(host, { ...data, revision: 1 }, 0).then((value) => {
      published = true;
      return value;
    });
    await nextTurn();
    assert.equal(layer.tree.revision, oldRevision);
    assert.equal(published, false);
    release();
    const { packets } = await pending;
    assert.equal(packets.at(-1).quality, "exact");
    assert.equal(layer.tree.revision, mode.buffer.getTextRevision());
  },
);
