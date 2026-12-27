"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Disposable } = require("@lumine-code/event-kit");
const ServiceHub = require("../../../src/packages/service-hub");
const WorkspaceSearch = require("../../../src/project/search/workspace-search");
const WorkspaceServices = require("../../../src/workspace/workspace-services");

function setup(t, roots = [__dirname]) {
  const services = new WorkspaceServices();
  const hub = new ServiceHub();
  const workspace = { isAlive: () => true, buildTextEditor: t.mock.fn() };
  const search = new WorkspaceSearch({
    config: { get: () => undefined },
    project: {
      getPaths: () => roots,
      getDirectories: () => roots.map((root) => ({ getPath: () => root })),
    },
  });
  t.after(() => {
    services.dispose();
    hub.clear();
    search.dispose();
  });
  return { services, hub, workspace, search };
}

test("a failed search replay withdraws the launcher and reports both failures in order", (t) => {
  const { services, hub, workspace, search } = setup(t);
  const cause = new Error("Cannot accept search provider");
  const cleanup = new Error("Cannot release launcher");
  let factory;
  hub.consume("launcher.provider", "^1", (provider) => {
    factory = provider;
    return new Disposable(() => {
      assert.throws(() => provider.create(), /no longer active/);
      throw cleanup;
    });
  });
  hub.provide("workspace.search-provider", "1.0.0", {});
  t.mock.method(search, "addProvider", () => {
    throw cause;
  });
  assert.throws(
    () => services.connect(hub, workspace, search),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, cause);
      assert.deepEqual(error.errors, [cause, cleanup]);
      return true;
    },
  );
  assert.equal(hub.hasProvider("launcher.provider", "^1"), false);
  assert.equal(hub.consumersByKeyPath.has("workspace.search-provider"), false);
  assert.throws(() => factory.create(), /no longer active/);
  assert.equal(workspace.buildTextEditor.mock.callCount(), 0);
});

test("a connection created by cleanup is not displaced by the interrupted reconnect", (t) => {
  const { services, hub, workspace, search } = setup(t);
  const next = new ServiceHub();
  const superseded = new ServiceHub();
  hub.consume(
    "launcher.provider",
    "^1",
    () => new Disposable(() => services.connect(next, workspace, search)),
  );
  services.connect(hub, workspace, search);
  services.connect(superseded, workspace, search);
  assert.equal(superseded.providers.size, 0);
  assert.equal(superseded.consumers.size, 0);
  assert.equal(next.providers.size, 1);
  assert.equal(next.consumers.size, 1);
  services.dispose();
  assert.equal(next.providers.size, 0);
  assert.equal(next.consumers.size, 0);
});

test("a provider retiring during a directory check cannot claim a new search", async (t) => {
  const { services, hub, workspace, search } = setup(t);
  services.connect(hub, workspace, search);
  const earlier = t.mock.fn(() => Promise.resolve());
  const retired = t.mock.fn(() => Promise.resolve());
  hub.provide("workspace.search-provider", "1.0.0", {
    canSearchDirectory: () => true,
    search: earlier,
  });
  const current = hub.provide("workspace.search-provider", "1.0.0", {
    canSearchDirectory() {
      current.dispose();
      return true;
    },
    search: retired,
  });
  await search.scan(/needle/, () => {});
  assert.equal(retired.mock.callCount(), 0);
  assert.equal(earlier.mock.callCount(), 1);
});

function pendingSearch(t) {
  const { promise, resolve } = Promise.withResolvers();
  promise.cancel = t.mock.fn(() => resolve());
  return promise;
}

test("a scan skips a retired registration for later roots even if its provider returns", async (t) => {
  const { services, hub, workspace, search } = setup(t, ["alpha", "beta"]);
  services.connect(hub, workspace, search);
  const first = pendingSearch(t);
  const second = pendingSearch(t);
  const calls = [];
  hub.provide("workspace.search-provider", "1.0.0", {
    canSearchDirectory: () => true,
    search([directory], _regex, { inclusions }) {
      calls.push(["fallback", directory.getPath(), inclusions]);
      return second;
    },
  });
  const provider = {
    canSearchDirectory: () => true,
    search([directory], _regex, { inclusions }) {
      calls.push(["preferred", directory.getPath(), inclusions]);
      if (calls.length === 1) {
        registration.dispose();
        hub.provide("workspace.search-provider", "1.0.0", provider);
        return first;
      }
      return Object.assign(Promise.resolve(), { cancel() {} });
    },
  };
  const registration = hub.provide("workspace.search-provider", "1.0.0", provider);
  const scan = search.scan(/needle/, { paths: ["alpha/a.js", "beta/b.js"] }, () => {});
  scan.cancel();
  scan.cancel();
  assert.equal(await scan, "cancelled");
  assert.deepEqual(calls, [
    ["preferred", "alpha", ["a.js"]],
    ["fallback", "beta", ["b.js"]],
  ]);
  assert.equal(first.cancel.mock.callCount(), 1);
  assert.equal(second.cancel.mock.callCount(), 1);

  await search.scan(/needle/, { paths: ["beta/c.js"] }, () => {});
  assert.deepEqual(calls.slice(2), [["preferred", "beta", ["c.js"]]]);
});

for (const failingMethod of ["canSearchDirectory", "search"]) {
  test(`a synchronous ${failingMethod} failure cancels work already started on another root`, async (t) => {
    const { services, hub, workspace, search } = setup(t, ["alpha", "beta", "gamma"]);
    services.connect(hub, workspace, search);
    const first = pendingSearch(t);
    const failure = new Error("Cannot search beta");
    const started = [];
    hub.provide("workspace.search-provider", "1.0.0", {
      canSearchDirectory(directory) {
        if (failingMethod === "canSearchDirectory" && directory.getPath() === "beta") throw failure;
        return true;
      },
      search([directory]) {
        if (directory.getPath() === "beta") throw failure;
        started.push(directory.getPath());
        return first;
      },
    });
    const scan = search.scan(/needle/, () => {});
    await assert.rejects(scan, (error) => error === failure);
    assert.deepEqual(started, ["alpha"]);
    assert.equal(first.cancel.mock.callCount(), 1);
  });
}

test("one failed cancellation does not hide the search failure or strand later roots", async (t) => {
  const { services, hub, workspace, search } = setup(t, ["alpha", "beta", "gamma"]);
  services.connect(hub, workspace, search);
  const cause = new Error("Cannot start gamma");
  const cleanup = new Error("Cannot stop alpha");
  const second = pendingSearch(t);
  hub.provide("workspace.search-provider", "1.0.0", {
    canSearchDirectory: () => true,
    search([directory]) {
      if (directory.getPath() === "gamma") throw cause;
      if (directory.getPath() === "beta") return second;
      return Object.assign(Promise.resolve(), {
        cancel() {
          throw cleanup;
        },
      });
    },
  });
  await assert.rejects(
    search.scan(/needle/, () => {}),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, cause);
      assert.deepEqual(error.errors, [cause, cleanup]);
      return true;
    },
  );
  assert.equal(second.cancel.mock.callCount(), 1);
});

test("clearing the hub revokes the exact workspace factory before cleanup", (t) => {
  const { services, hub, workspace, search } = setup(t);
  const replacement = { id: "text-editor", create: t.mock.fn() };
  let factory;
  let active;
  hub.consume("launcher.provider", "^1", (provider) => {
    factory = provider;
    return new Disposable(() => {
      assert.throws(() => provider.create(), /no longer active/);
      hub.provide("launcher.provider", "1.0.0", replacement);
    });
  });
  services.connect(hub, workspace, search);
  hub.clear();
  hub.consume("launcher.provider", "^1", (provider) => {
    active = provider;
  });
  assert.equal(active, replacement);
  active.create();
  assert.equal(replacement.create.mock.callCount(), 1);
  assert.throws(() => factory.create(), /no longer active/);
  assert.equal(workspace.buildTextEditor.mock.callCount(), 0);
});

test("clearing during publication cannot attach search to the cleared hub", (t) => {
  const { services, hub, workspace, search } = setup(t);
  hub.consume("launcher.provider", "^1", () => hub.clear());
  services.connect(hub, workspace, search);
  assert.equal(hub.providers.size, 0);
  assert.equal(hub.consumers.size, 0);
});
