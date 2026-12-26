const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const URIHandlerRegistry = require("../../src/uri-handler-registry");

// The object shape handlers receive is public API: it must stay compatible
// with the output of Node's legacy `url.parse(uri, true)`.
function parsedUri(host, pathname, href) {
  return {
    protocol: "lumine:",
    slashes: true,
    auth: null,
    host,
    port: null,
    hostname: host,
    hash: null,
    search: null,
    // Like legacy `url.parse(uri, true)`, `query` has a null prototype.
    query: Object.create(null),
    pathname,
    path: pathname,
    href,
  };
}

describe("URIHandlerRegistry", () => {
  let registry;

  beforeEach(() => {
    registry = new URIHandlerRegistry(5);
  });

  it("handles URIs on a per-host basis", async (t) => {
    const testPackageSpy = t.mock.fn();
    const otherPackageSpy = t.mock.fn();
    registry.registerHostHandler("test-package", testPackageSpy);
    registry.registerHostHandler("other-package", otherPackageSpy);

    await registry.handleURI("lumine://yet-another-package/path");
    assert.equal(testPackageSpy.mock.callCount(), 0);
    assert.equal(otherPackageSpy.mock.callCount(), 0);

    await registry.handleURI("lumine://test-package/path");
    assert.ok(
      testPackageSpy.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          parsedUri("test-package", "/path", "lumine://test-package/path"),
          "lumine://test-package/path",
        ]),
      ),
    );
    assert.equal(otherPackageSpy.mock.callCount(), 0);

    await registry.handleURI("lumine://other-package/path");
    assert.ok(
      otherPackageSpy.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          parsedUri("other-package", "/path", "lumine://other-package/path"),
          "lumine://other-package/path",
        ]),
      ),
    );
  });

  it("keeps track of the most recent URIs", async (t) => {
    const spy1 = t.mock.fn();
    const spy2 = t.mock.fn();
    const changeSpy = t.mock.fn();
    registry.registerHostHandler("one", spy1);
    registry.registerHostHandler("two", spy2);
    registry.onHistoryChange(changeSpy);

    const uris = [
      "lumine://one/something?asdf=1",
      "lumine://fake/nothing",
      "lumine://two/other/stuff",
      "lumine://one/more/thing",
      "lumine://two/more/stuff",
    ];

    for (const u of uris) {
      await registry.handleURI(u);
    }

    assert.equal(changeSpy.mock.callCount(), 5);
    assert.deepEqual(
      registry.getRecentlyHandledURIs(),
      uris
        .map((u, idx) => {
          return {
            id: idx + 1,
            uri: u,
            handled: !u.match(/fake/),
            host: new URL(u).host,
          };
        })
        .reverse(),
    );

    await registry.handleURI("lumine://another/url");
    assert.equal(changeSpy.mock.callCount(), 6);
    const history = registry.getRecentlyHandledURIs();
    assert.equal(history.length, 5);
    assert.equal(history[0].uri, "lumine://another/url");
    assert.equal(history[4].uri, uris[1]);
  });

  it("restores its history from serialized state", async (t) => {
    registry.registerHostHandler("one", t.mock.fn());
    await registry.handleURI("lumine://one/first");
    await registry.handleURI("lumine://fake/second");

    const restored = new URIHandlerRegistry(5);
    restored.deserialize(JSON.parse(JSON.stringify(registry.serialize())));
    assert.deepEqual(restored.getRecentlyHandledURIs(), registry.getRecentlyHandledURIs());

    // Ids keep climbing past the restored entries, so the settings panel never
    // renders two rows sharing a key.
    await restored.handleURI("lumine://one/third");
    const ids = restored.getRecentlyHandledURIs().map((entry) => entry.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids[0] > ids[1]);
  });

  it("keeps the restored history within the maximum length", async () => {
    for (const uri of ["one", "two", "three", "four", "five", "six"]) {
      await registry.handleURI(`lumine://host/${uri}`);
    }

    const restored = new URIHandlerRegistry(3);
    restored.deserialize(registry.serialize());
    assert.equal(restored.getRecentlyHandledURIs().length, 3);
    assert.equal(restored.getRecentlyHandledURIs()[0].uri, "lumine://host/six");
  });

  it("ignores serialized state it cannot read", async () => {
    await registry.handleURI("lumine://host/something");

    const current = registry.serialize();
    const fromAnotherVersion = { ...current, version: current.version + 1 };
    const withoutHistory = { ...current, history: undefined };

    for (const state of [undefined, null, {}, fromAnotherVersion, withoutHistory]) {
      const restored = new URIHandlerRegistry(5);
      restored.deserialize(state);
      assert.deepEqual(restored.getRecentlyHandledURIs(), []);
    }
  });

  it("refuses to handle bad URLs", async () => {
    const invalidUris = [
      "lumine:package/path",
      "lumine:8080://package/path",
      "user:pass@lumine://package/path",
      "smth://package/path",
    ];

    let numErrors = 0;
    for (const uri of invalidUris) {
      try {
        await registry.handleURI(uri);
        assert.equal(uri, "throwing an error");
      } catch {
        numErrors++;
      }
    }

    assert.equal(numErrors, invalidUris.length);
  });
});
