"use strict";

// Run with node --expose-gc benchmark/syntax-input-lifetime.js [documents].
// One long-lived host owns all sessions. The probe observes release inside
// the worker independently of renderer caches, transport and process exit.
const assert = require("node:assert/strict");
const { setImmediate: nextTurn } = require("node:timers/promises");
const season = require("@lumine-code/season");
const Host = require("../src/syntax/worker/host");
const { configuration } = require("../src/syntax/worker/environment");
const runtime = require("../src/syntax/tree-sitter/runtime");

const documents = Number(process.argv[2] ?? 1000);
assert.ok(Number.isSafeInteger(documents) && documents > 0);
assert.ok(global.gc, "Run this probe with node --expose-gc");

const script = "<script>\nconst a = css`.sample { color: red; }`;\n</script>\n";
const text = "<div>unchanged</div>\r\n" + script.repeat(8);
const offset = text.indexOf("unchanged");
const insertion = text.indexOf(";\n") + 1;
const prefix = "new\r\n";

function trackReleases(host) {
  const groups = new Map();
  function track(key, value) {
    if (!value) return;
    if (!groups.has(key)) groups.set(key, { observed: 0, refs: [] });
    const group = groups.get(key);
    group.observed++;
    group.refs.push(new WeakRef(value));
  }
  const close = host.closeSession;
  host.closeSession = function (id) {
    const session = this.sessions.get(id);
    if (session) {
      const owner = session.parent ? "draft" : "parent";
      const { buffer, mode } = session;
      const child = mode?.getAllInjectionLayers?.()[0];
      track(owner + "Buffer", buffer);
      track(owner + "Mode", mode);
      track(owner + "Tree", mode?.rootLanguageLayer?.tree);
      track(owner + "ChildTree", child?.tree);
      track(owner + "Marker", child?.marker);
      track(owner + "MarkerLayer", mode?.injectionsMarkerLayer);
    }
    return close.call(this, id);
  };
  return async (cycle) => {
    // WeakRef targets stay alive through the current job. Carry only the
    // surviving weak references into the next sample.
    for (let i = 0; i < 4; i++) {
      await nextTurn();
      global.gc();
    }
    assert.equal(host.sessions.size, 0);
    assert.ok(!host.inputBarrier);
    assert.equal(host.configurationJobs.size, 0);
    assert.equal(host.previews.entries.size, 0);
    runtime.assertHealthy();
    const counts = {};
    for (const [name, group] of groups) {
      group.refs = group.refs.filter((ref) => ref.deref());
      counts[name] = { observed: group.observed, live: group.refs.length };
    }
    const { heapUsed, rss } = process.memoryUsage();
    const wasmCapacity = runtime.memory.buffer.byteLength;
    console.log(JSON.stringify({ cycle, heapUsed, rss, wasmCapacity, counts }));
  };
}

async function exercise(host, cycle) {
  const session = cycle * 2 + 1;
  const target = session + 1;
  const data = { session, scopeName: "text.html.basic", revision: 0, path: "example.html" };
  await host.dispatch("open", { ...data, initialText: text });
  await host.dispatch("initialize", data);
  assert.equal((await host.dispatch("settle", data)).syntaxReady, true);
  await host.dispatch("edit", {
    session,
    beforeRevision: 0,
    revision: ++data.revision,
    changes: [{ startIndex: offset, oldEndIndex: offset, text: prefix }],
  });
  assert.equal((await host.dispatch("settle", data)).syntaxReady, true);
  assert.equal(host.sessions.get(session).mode.getAllInjectionLayers().length, 16);

  const startIndex = insertion + prefix.length;
  const row = text.slice(0, insertion).split("\n").length + 1;
  const input = {
    ...data,
    target,
    changes: [{ startIndex, oldEndIndex: startIndex, text: "\n" }],
    ranges: [[row, row]],
    tabLength: 2,
    inline: true,
    options: {
      isPastedText: false,
      rowOptions: new Map([[row, { preserveLeadingWhitespace: true, skipBlankLines: false }]]),
    },
  };
  const reply = await host.dispatch("input-indent", input);
  assert.equal(reply.value.count, 1);
  assert.equal(host.sessions.size, 1);
  if (cycle % 2 === 0) {
    // An unfinished input fork must retire on either parent edit or close.
    await host.dispatch("fork", { ...data, target, purpose: "input" });
    assert.equal(host.sessions.size, 2);
    if (cycle % 4 === 0) {
      await host.dispatch("edit", {
        session,
        beforeRevision: 1,
        revision: 2,
        changes: [{ startIndex: offset, oldEndIndex: offset + prefix.length, text: "" }],
      });
      assert.equal(host.sessions.size, 1);
    }
  } else {
    const controller = new AbortController();
    const pending = host.dispatch("input-indent", input, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
  }
  host.closeSession(session);
  assert.equal(host.sessions.size, 0);
}

async function main() {
  const host = new Host();
  const sample = trackReleases(host);
  try {
    for (const [key, schema] of Object.entries(require("../src/config/schema")))
      host.config.setSchema(key, schema);
    const grammars = ["html", "javascript", "css"].map((name) => {
      const file = require.resolve(`language-${name}/grammars/${name}.json`);
      return { file, definition: season.readFileSync(file) };
    });
    await host.dispatch("environment", {
      version: 1,
      configuration: configuration(host.config),
      grammars,
      modules: [{ path: require.resolve("language-javascript/lib/injections.js") }],
      specMode: true,
    });
    for (let cycle = 0; cycle < documents; cycle++) {
      await exercise(host, cycle);
      if ((cycle + 1) % 25 === 0 || cycle + 1 === documents) await sample(cycle + 1);
    }
  } finally {
    host.close();
  }
  assert.equal(host.watches.size, 0);
  await sample("closed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
