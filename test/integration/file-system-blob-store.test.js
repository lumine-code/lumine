const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const temp = require("@lumine-code/fs-temp").track();
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const FileSystemBlobStore = require("../../src/file-system-blob-store");

describe("FileSystemBlobStore", function () {
  let [storageDirectory, blobStore] = [];

  beforeEach(function () {
    storageDirectory = temp.path("lumine-spec-filesystemblobstore");
    blobStore = FileSystemBlobStore.load(storageDirectory);
  });

  afterEach(() => fs.removeSync(storageDirectory));

  it("is empty when the file doesn't exist", function () {
    assert.equal(blobStore.get("foo"), undefined);
    assert.equal(blobStore.get("bar"), undefined);
  });

  it("allows to read and write buffers from/to memory without persisting them", function () {
    blobStore.set("foo", Buffer.from("foo"));
    blobStore.set("bar", Buffer.from("bar"));

    assert.deepEqual(blobStore.get("foo"), Buffer.from("foo"));
    assert.deepEqual(blobStore.get("bar"), Buffer.from("bar"));

    assert.equal(blobStore.get("baz"), undefined);
    assert.equal(blobStore.get("qux"), undefined);
  });

  it("persists buffers when saved and retrieves them on load, giving priority to in-memory ones", function () {
    blobStore.set("foo", Buffer.from("foo"));
    blobStore.set("bar", Buffer.from("bar"));
    blobStore.save();

    blobStore = FileSystemBlobStore.load(storageDirectory);

    assert.deepEqual(blobStore.get("foo"), Buffer.from("foo"));
    assert.deepEqual(blobStore.get("bar"), Buffer.from("bar"));
    assert.equal(blobStore.get("baz"), undefined);
    assert.equal(blobStore.get("qux"), undefined);

    blobStore.set("foo", Buffer.from("changed"));

    assert.deepEqual(blobStore.get("foo"), Buffer.from("changed"));
  });

  it("persists in-memory and previously stored buffers, and deletes unused keys when saved", function () {
    blobStore.set("foo", Buffer.from("foo"));
    blobStore.set("bar", Buffer.from("bar"));
    blobStore.save();

    blobStore = FileSystemBlobStore.load(storageDirectory);
    blobStore.set("bar", Buffer.from("changed"));
    blobStore.set("qux", Buffer.from("qux"));
    blobStore.save();

    blobStore = FileSystemBlobStore.load(storageDirectory);

    assert.equal(blobStore.get("foo"), undefined);
    assert.deepEqual(blobStore.get("bar"), Buffer.from("changed"));
    assert.deepEqual(blobStore.get("qux"), Buffer.from("qux"));
  });

  it("allows to delete keys from both memory and stored buffers", function () {
    blobStore.set("a", Buffer.from("a"));
    blobStore.set("b", Buffer.from("b"));
    blobStore.save();

    blobStore = FileSystemBlobStore.load(storageDirectory);

    blobStore.get("a"); // prevent the key from being deleted on save
    blobStore.set("b", Buffer.from("b"));
    blobStore.set("c", Buffer.from("c"));
    blobStore.delete("b");
    blobStore.delete("c");
    blobStore.save();

    blobStore = FileSystemBlobStore.load(storageDirectory);

    assert.deepEqual(blobStore.get("a"), Buffer.from("a"));
    assert.equal(blobStore.get("b"), undefined);
    assert.equal(blobStore.get("b"), undefined);
    assert.equal(blobStore.get("c"), undefined);
  });

  it("ignores errors when loading an invalid blob store", function () {
    blobStore.set("a", Buffer.from("a"));
    blobStore.set("b", Buffer.from("b"));
    blobStore.save();

    // Simulate corruption
    fs.writeFileSync(path.join(storageDirectory, "MAP"), Buffer.from([0]));
    fs.writeFileSync(path.join(storageDirectory, "INVKEYS"), Buffer.from([0]));
    fs.writeFileSync(path.join(storageDirectory, "BLOB"), Buffer.from([0]));

    blobStore = FileSystemBlobStore.load(storageDirectory);

    assert.equal(blobStore.get("a"), undefined);
    assert.equal(blobStore.get("b"), undefined);

    blobStore.set("a", Buffer.from("x"));
    blobStore.set("b", Buffer.from("y"));
    blobStore.save();

    blobStore = FileSystemBlobStore.load(storageDirectory);

    assert.deepEqual(blobStore.get("a"), Buffer.from("x"));
    assert.deepEqual(blobStore.get("b"), Buffer.from("y"));
  });
});
