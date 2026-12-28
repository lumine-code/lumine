"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const FileMoveCoordinator = require("../../../src/workspace/items/file-move-coordinator");

function scope(ready = Promise.resolve(), complete = async () => {}) {
  return { ready, complete };
}

function owners(documentMove = scope(), repositoryMove = scope()) {
  return {
    documents: { beginFileMove: () => documentMove },
    repositories: { beginFileMove: () => repositoryMove },
    cancelPathOpens() {},
  };
}

test("reserves readiness before a document hook starts a nested move", async () => {
  const moves = new FileMoveCoordinator();
  const gate = Promise.withResolvers();
  let nested;
  const order = [];
  const services = owners();
  services.documents.beginFileMove = () => {
    assert.equal(moves.hasPending(), true);
    nested = moves.begin([], owners());
    nested.ready.then(() => order.push("nested"));
    return scope(gate.promise);
  };
  const first = moves.begin([], services);
  first.ready.then(() => order.push("first"));
  await new Promise(setImmediate);
  assert.deepEqual(order, []);
  gate.resolve();
  await nested.ready;
  assert.deepEqual(order, ["first", "nested"]);
  await nested.complete();
  assert.equal(moves.hasPending(), true);
  await first.complete();
  assert.equal(moves.hasPending(), false);
});

test("rolls back a synchronous document failure without a phantom pending move", async () => {
  const moves = new FileMoveCoordinator();
  const failure = new Error("Cannot move onto an open document");
  const services = owners();
  services.documents.beginFileMove = () => {
    throw failure;
  };
  assert.throws(
    () => moves.begin([], services),
    (error) => error === failure,
  );
  assert.equal(moves.hasPending(), false);
  const retry = moves.begin([], owners());
  await retry.ready;
  await retry.complete();
});

test("uses the first confirmation exactly once even when completion reenters", async () => {
  const moves = new FileMoveCoordinator();
  const planned = [
    { oldPath: "a", newPath: "b" },
    { oldPath: "c", newPath: "d" },
  ];
  const confirmed = planned.slice(0, 1);
  const calls = [];
  let nested;
  const documents = scope(undefined, (renames) => {
    calls.push(["documents", renames]);
    if (calls.length === 1) nested = move.complete([]);
  });
  const repositories = scope(undefined, (renames) => calls.push(["repositories", renames]));
  const move = moves.begin(planned, owners(documents, repositories));
  await move.ready;
  const completion = move.complete(confirmed);
  assert.equal(nested, completion);
  assert.equal(move.complete(planned), completion);
  await completion;
  assert.deepEqual(calls, [
    ["documents", confirmed],
    ["repositories", confirmed],
  ]);
  assert.equal(moves.hasPending(), false);
});

test("releases both owners and exposes all errors in document then repository order", async () => {
  const moves = new FileMoveCoordinator();
  const first = new Error("Document failure");
  const second = new Error("Repository failure");
  const move = moves.begin(
    [],
    owners(
      scope(undefined, () => {
        throw first;
      }),
      scope(undefined, async () => {
        throw second;
      }),
    ),
  );
  await move.ready;
  const waiting = moves.whenSettled();
  await assert.rejects(move.complete(), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [first, second]);
    return true;
  });
  await waiting;
  assert.equal(moves.hasPending(), false);
});

test("automatically releases failed preparations even when the caller never completes", async () => {
  const moves = new FileMoveCoordinator();
  const failure = new Error("Cannot prepare");
  const calls = [];
  const move = moves.begin(
    [],
    owners(
      scope(Promise.reject(failure), (renames) => calls.push(["documents", renames])),
      scope(undefined, (renames) => calls.push(["repositories", renames])),
    ),
  );
  await assert.rejects(move.ready, (error) => error === failure);
  await moves.whenSettled();
  assert.deepEqual(calls, [
    ["documents", []],
    ["repositories", []],
  ]);
});

test("resets readiness independently of outstanding settlements and watches new moves", async () => {
  const moves = new FileMoveCoordinator();
  const gate = Promise.withResolvers();
  const first = moves.begin([], owners(scope(gate.promise)));
  let settled = false;
  const waiting = moves.whenSettled().then(() => {
    settled = true;
  });
  moves.resetReadiness();
  const second = moves.begin([], owners());
  await second.ready;
  gate.resolve();
  await first.ready;
  await first.complete();
  await new Promise(setImmediate);
  assert.equal(settled, false);
  await second.complete();
  await waiting;
  assert.equal(settled, true);
});
