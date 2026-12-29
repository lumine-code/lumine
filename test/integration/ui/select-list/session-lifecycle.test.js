"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

async function delayedSearch(t) {
  globalThis.attachToDOM(lumine.workspace.getElement());
  const items = Object.freeze(Array.from({ length: 4096 }, (_, index) => "sample" + index));
  const host = lumine.workspace.addSelectList({ items }, { crumb: "Search" });
  const list = host.getModel();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(async () => {
    release.resolve();
    await host.destroy();
  });
  await host.show();
  const original = list.matchInWorker;
  t.mock.method(list, "matchInWorker", async function (...args) {
    if (args[2] !== "sample4095") return original.apply(this, args);
    started.resolve(args[4]);
    await release.promise;
    return { order: [4095] };
  });
  list.getQueryEditor().setText("sample4095");
  const signal = await started.promise;
  assert.ok(list.isFiltering());
  return { host, list, signal, pending: list.queryWork.promise, finish: release.resolve };
}

for (const action of ["cancel", "hide"]) {
  test("retires a pending user search on " + action + " and restores its draft", async (t) => {
    const { host, list, signal, pending, finish } = await delayedSearch(t);
    host[action]();
    assert.ok(signal.aborted);
    assert.equal(list.isFiltering(), false);
    const render = t.mock.method(list, "updateComponent");
    const selection = t.mock.fn();
    list.onDidChangeSelection(selection);
    finish();
    await pending;
    assert.equal(render.mock.callCount(), 0);
    assert.equal(selection.mock.callCount(), 0);
    await host.show();
    assert.equal(host.restoreQuery(), true);
    await list.queryWork?.promise;
    assert.equal(list.getSelectedItem(), "sample4095");
    host.hide();
    assert.equal(list.getSelectedItem(), "sample4095");
  });
}

test("keeps the query and selection of a newer session after an old reply", async (t) => {
  const { host, list, signal, pending, finish } = await delayedSearch(t);
  host.hide();
  await host.show({ query: "sample1234" });
  await list.queryWork?.promise;
  assert.equal(list.getSelectedItem(), "sample1234");
  finish();
  await pending;
  assert.ok(signal.aborted);
  assert.equal(list.getQuery(), "sample1234");
  assert.equal(list.getSelectedItem(), "sample1234");
});

test("a breadcrumb suspension keeps the search alive until the dialog ends", async (t) => {
  const { host, list, signal, pending, finish } = await delayedSearch(t);
  const child = lumine.workspace.addInputDialog({}, { crumb: "Details" });
  t.after(() => child.destroy());
  await child.show({ crumb: "Details" });
  assert.equal(host.isVisible(), false);
  assert.equal(signal.aborted, false);
  finish();
  await pending;
  assert.equal(lumine.workspace.popModal(), true);
  assert.equal(host.isVisible(), true);
  assert.equal(list.getSelectedItem(), "sample4095");
});
