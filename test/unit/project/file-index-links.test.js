const assert = require("node:assert/strict");
const { test } = require("node:test");
const path = require("node:path");
const FileIndexLinks = require("../../../src/project/index/file-index-links");

function fixture(t) {
  const handles = new Map();
  const changed = t.mock.fn();
  const failed = t.mock.fn();
  const client = {
    watchDirectory(link, options) {
      assert.equal(options.recursive, true);
      const { promise, resolve, reject } = Promise.withResolvers();
      const handle = {
        ready: promise,
        resolve,
        reject,
        dispose: t.mock.fn(() => reject(Object.assign(new Error(), { code: "ABORT_ERR" }))),
        onDidChange(callback) {
          this.emit = callback;
        },
        onDidError() {},
        onDidInvalidate() {},
      };
      handles.set(link, handle);
      return handle;
    },
  };
  const links = new FileIndexLinks(client, changed, failed);
  t.after(() => links.dispose());
  return { links, handles, changed, failed };
}

test("arms a bounded group of links concurrently and retires superseded work", async (t) => {
  const { links, handles, changed, failed } = fixture(t);
  const wanted = new Map(Array.from({ length: 100 }, (_, i) => [`dir-${i}`, "directory"]));
  const initial = links.reconcile(wanted);
  assert.ok(handles.size > 1 && handles.size < wanted.size);
  const armed = handles.size;
  const first = handles.get("dir-0");
  first.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(handles.size, armed + 1);
  assert.deepEqual(
    changed.mock.calls.map((call) => call.arguments),
    [["dir-0"]],
  );
  // An unchanged subscription stays live. Queued and in-flight links removed
  // from the next generation must not fire changes or report cancellation.
  await links.reconcile(new Map([["dir-0", "directory"]]));
  await initial;
  assert.equal(handles.size, armed + 1);
  assert.equal(first.dispose.mock.callCount(), 0);
  assert.equal(failed.mock.callCount(), 0);
  assert.equal(changed.mock.callCount(), 1);
  for (const handle of handles.values()) {
    if (handle !== first) assert.equal(handle.dispose.mock.callCount(), 1);
  }
});

test("a broken link disposer cannot strand a sibling or publish late watch events", async (t) => {
  const { links, handles, changed } = fixture(t);
  const pending = links.reconcile(
    new Map([
      ["a", "directory"],
      ["b", "directory"],
    ]),
  );
  for (const handle of handles.values()) handle.resolve();
  await pending;
  changed.mock.resetCalls();
  const failure = new Error("failed to release a");
  handles.get("a").dispose.mock.mockImplementation(() => {
    throw failure;
  });
  assert.throws(
    () => links.dispose(),
    (error) => error === failure,
  );
  handles.get("a").emit([{ action: "created", path: "late.txt" }]);
  assert.equal(handles.get("b").dispose.mock.callCount(), 1);
  assert.equal(changed.mock.callCount(), 0);
  assert.equal(links.watches.size, 0);
});

test("scoped reconciliation keeps siblings and watches through a missing target", async (t) => {
  const { links, handles, changed } = fixture(t);
  const nested = path.join("link", "child");
  const initial = links.reconcile(
    new Map([
      ["link", "directory"],
      [nested, "directory"],
      ["link-two", "directory"],
    ]),
  );
  for (const handle of handles.values()) handle.resolve();
  await initial;
  changed.mock.resetCalls();
  await links.reconcile(new Map([["link", "missing"]]), ["link"]);
  assert.equal(handles.get("link").dispose.mock.callCount(), 0);
  assert.equal(handles.get(nested).dispose.mock.callCount(), 1);
  assert.equal(handles.get("link-two").dispose.mock.callCount(), 0);
  handles.get("link-two").emit([{ action: "updated", path: "content.txt" }]);
  assert.equal(changed.mock.callCount(), 0);
  handles.get("link-two").emit([{ action: "created", path: "new.txt" }]);
  assert.equal(changed.mock.callCount(), 1);
  links.dispose();
  assert.equal(handles.get("link-two").dispose.mock.callCount(), 1);
});
