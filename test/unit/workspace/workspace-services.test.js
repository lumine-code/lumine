"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Disposable } = require("@lumine-code/event-kit");
const ServiceHub = require("../../../src/packages/service-hub");
const WorkspaceSearch = require("../../../src/project/search/workspace-search");
const WorkspaceServices = require("../../../src/workspace/workspace-services");

function setup(t) {
  const services = new WorkspaceServices();
  const hub = new ServiceHub();
  const workspace = { isAlive: () => true, buildTextEditor: t.mock.fn() };
  const search = new WorkspaceSearch({
    config: { get: () => undefined },
    project: { getPaths: () => [__dirname], getDirectories: () => [{ getPath: () => __dirname }] },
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
