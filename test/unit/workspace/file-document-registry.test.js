const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const os = require("os");
const FileDocumentRegistry = require("../../../src/workspace/items/file-document-registry");

describe("FileDocumentRegistry", () => {
  let registry;
  const absolute = (name) => path.resolve(name);
  beforeEach(() => {
    registry = new FileDocumentRegistry();
  });
  afterEach(() => registry.dispose());

  function document(filePath) {
    const owner = { path: absolute(filePath), dirty: true, undo: ["unsaved edit"], suspended: 0 };
    owner.registration = registry.register({
      owner,
      getPath: () => owner.path,
      setPath: (target) => {
        owner.path = target;
      },
      beginFileOperation: () => {
        owner.suspended++;
      },
      endFileOperation: () => {
        owner.suspended--;
      },
    });
    return owner;
  }
  const move = (from, to, isDirectory = false) => ({
    oldPath: absolute(from),
    newPath: absolute(to),
    isDirectory,
  });

  it("retargets a shared dirty document once and preserves its identity and undo", async () => {
    const doc = document("a.txt");
    const registration = registry.register({
      owner: doc,
      getPath: () => doc.path,
      setPath: () => {
        throw new Error("duplicate adapter");
      },
    });
    const effect = move("a.txt", "b.txt");
    const operation = registry.beginFileMove([effect]);
    assert.equal(doc.suspended, 1);
    await operation.complete([effect]);
    assert.equal(doc.path, absolute("b.txt"));
    assert.equal(doc.dirty, true);
    assert.deepEqual(doc.undo, ["unsaved edit"]);
    assert.equal(doc.suspended, 0);
    registration.dispose();
  });

  it("moves directory descendants without matching sibling prefixes", async () => {
    const child = document("dir/a.txt");
    const sibling = document("dir-other/a.txt");
    const effect = move("dir", "new-dir", true);
    const operation = registry.beginFileMove([effect]);
    assert.equal(sibling.suspended, 0);
    await operation.complete([effect]);
    assert.equal(child.path, absolute("new-dir/a.txt"));
    assert.equal(sibling.path, absolute("dir-other/a.txt"));
  });

  it("applies only confirmed effects from a partial operation", async () => {
    const first = document("a.txt");
    const second = document("b.txt");
    const effects = [move("a.txt", "x.txt"), move("b.txt", "y.txt")];
    const operation = registry.beginFileMove(effects);
    await operation.complete([effects[0]]);
    assert.equal(first.path, absolute("x.txt"));
    assert.equal(second.path, absolute("b.txt"));
    assert.equal(second.suspended, 0);
  });

  it("releases guards after rollback and makes completion idempotent", async () => {
    const doc = document("a.txt");
    const effect = move("a.txt", "b.txt");
    const operation = registry.beginFileMove([effect]);
    await operation.complete([]);
    await operation.complete([effect]);
    assert.equal(doc.path, absolute("a.txt"));
    assert.equal(doc.suspended, 0);
  });

  it("does not become ready until every affected document is prepared", async () => {
    let release;
    const prepared = new Promise((resolve) => {
      release = resolve;
    });
    const doc = document("a.txt");
    doc.registration.dispose();
    doc.registration = registry.register({
      owner: doc,
      getPath: () => doc.path,
      setPath: (target) => {
        doc.path = target;
      },
      beginFileOperation: () => {
        doc.suspended++;
        return prepared;
      },
      endFileOperation: () => {
        doc.suspended--;
      },
    });
    const operation = registry.beginFileMove([move("a.txt", "b.txt")]);
    let ready = false;
    operation.ready.then(() => {
      ready = true;
    });
    await Promise.resolve();
    assert.equal(ready, false);
    assert.equal(doc.suspended, 1);
    release();
    await operation.ready;
    assert.equal(ready, true);
    await operation.complete([]);
    assert.equal(doc.suspended, 0);
  });

  it("prepares a document that gains its path while another owner is preparing", async () => {
    const preparation = Promise.withResolvers();
    const first = document("a.txt");
    first.registration.dispose();
    registry.register({
      owner: first,
      getPath: () => first.path,
      setPath: (target) => (first.path = target),
      beginFileOperation: () => preparation.promise,
    });
    const effect = move("a.txt", "b.txt");
    const operation = registry.beginFileMove([effect]);
    const second = { path: null, suspended: 0 };
    registry.register({
      owner: second,
      getPath: () => second.path,
      setPath: (target) => (second.path = target),
      beginFileOperation: () => second.suspended++,
      endFileOperation: () => second.suspended--,
    });
    second.path = effect.oldPath;
    preparation.resolve();

    await operation.ready;
    assert.equal(second.suspended, 1);
    await operation.complete([effect]);
    await operation.settled;
    assert.equal(first.path, effect.newPath);
    assert.equal(second.path, effect.newPath);
    assert.equal(second.suspended, 0);
  });

  it("retargets only prepared owners still bound to their original path", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "file-move-late-registration-"));
    const oldPath = path.join(directory, "a.txt");
    const newPath = path.join(directory, "b.txt");
    const independentPath = path.join(directory, "renamed-by-owner.txt");
    const effect = move(oldPath, newPath);
    try {
      fs.writeFileSync(oldPath, "original file");
      const owner = document(oldPath);
      const retargeted = document(oldPath);
      const operation = registry.beginFileMove([effect]);
      await operation.ready;
      retargeted.path = independentPath;
      fs.renameSync(oldPath, newPath);
      fs.writeFileSync(oldPath, "new file with the former path");
      const recreated = document(oldPath);
      await operation.complete([effect]);

      assert.equal(owner.path, newPath);
      assert.equal(retargeted.path, independentPath);
      assert.equal(recreated.path, oldPath);
      assert.equal(recreated.suspended, 0);
      assert.equal(retargeted.suspended, 0);
      assert.equal(operation.remapPath(oldPath), newPath);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("matches source and destination aliases until completion and remaps only confirmed moves", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "file-move-settlement-"));
    try {
      const real = path.join(directory, "real");
      const alias = path.join(directory, "alias");
      fs.mkdirSync(path.join(real, "src"), { recursive: true });
      fs.symlinkSync(real, alias, process.platform === "win32" ? "junction" : "dir");
      const oldFile = path.join(real, "src", "a.txt");
      const untouched = path.join(real, "src", "b.txt");
      const target = path.join(alias, "dst", "a.txt");
      const effect = move(path.join(alias, "src"), path.join(alias, "dst"), true);
      const operation = registry.beginFileMove([effect]);

      assert.deepEqual(registry.getPendingFileMoves(oldFile), [operation]);
      assert.deepEqual(registry.getPendingFileMoves(path.join(real, "dst", "b.txt")), [operation]);
      assert.deepEqual(registry.getPendingFileMoves(path.join(real, "src-other", "a.txt")), []);
      const disjoint = registry.beginFileMove([move("independent-1", "independent-2")]);
      await disjoint.complete([]);
      await disjoint.settled;
      assert.deepEqual(registry.getPendingFileMoves(oldFile), [operation]);

      await operation.complete([move(path.join(alias, "src", "a.txt"), target)]);
      await operation.settled;
      assert.deepEqual(registry.getPendingFileMoves(oldFile), []);
      assert.equal(operation.remapPath(oldFile), target);
      assert.equal(operation.remapPath(untouched), untouched);
      assert.equal(operation.remapPath(target), target);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("settles a failed preparation after its guards have finished releasing", async (t) => {
    const releasing = Promise.withResolvers();
    const release = Promise.withResolvers();
    const failure = new Error("Document preparation rejected");
    const effect = move("a.txt", "b.txt");
    registry.register({
      owner: {},
      getPath: () => effect.oldPath,
      setPath: t.mock.fn(),
      beginFileOperation: () => Promise.reject(failure),
      endFileOperation: async () => {
        releasing.resolve();
        await release.promise;
      },
    });
    const operation = registry.beginFileMove([effect]);
    let completed = false;
    void operation.settled.catch(() => (completed = true));

    try {
      await releasing.promise;
      assert.equal(completed, false);
      assert.deepEqual(registry.getPendingFileMoves(effect.oldPath), [operation]);
    } finally {
      release.resolve();
    }
    await assert.rejects(operation.ready, (thrown) =>
      require("node:util").isDeepStrictEqual(thrown, failure),
    );
    await assert.rejects(operation.settled, (thrown) =>
      require("node:util").isDeepStrictEqual(thrown, failure),
    );
    assert.deepEqual(registry.getPendingFileMoves(effect.oldPath), []);
  });

  it("rejects continuing preparation churn and releases every begun guard", async (t) => {
    const effect = move("a.txt", "b.txt");
    let begun = 0;
    let ended = 0;
    const addOwner = () => {
      registry.register({
        owner: {},
        getPath: () => effect.oldPath,
        setPath: t.mock.fn(),
        beginFileOperation: () => {
          if (++begun < 8) addOwner();
        },
        endFileOperation: () => ended++,
      });
    };
    addOwner();
    const operation = registry.beginFileMove([effect]);

    await assert.rejects(operation.ready, /ownership kept changing/);
    await assert.rejects(operation.settled, /ownership kept changing/);
    assert.ok(begun < 8);
    assert.equal(ended, begun);
    assert.deepEqual(registry.getPendingFileMoves(effect.oldPath), []);
  });

  it("rejects a destination already owned by another open document before suspension", () => {
    const source = document("a.txt");
    document("b.txt");
    assert.throws(() => registry.beginFileMove([move("a.txt", "b.txt")]));
    assert.equal(source.suspended, 0);
  });

  it("preserves the execution order of chained moves", async () => {
    const doc = document("a.txt");
    const effects = [move("a.txt", "b.txt"), move("b.txt", "c.txt")];
    await registry.beginFileMove(effects).complete(effects);
    assert.equal(doc.path, absolute("c.txt"));
  });

  it("rejects a chain that would merge two open documents into one destination", () => {
    const first = document("a.txt");
    const second = document("b.txt");
    const effects = [move("a.txt", "b.txt"), move("b.txt", "c.txt")];
    assert.throws(() => registry.beginFileMove(effects));
    assert.equal(first.suspended, 0);
    assert.equal(second.suspended, 0);
  });

  it("moves independent views of the same original path together", async () => {
    const first = document("a.txt");
    const second = document("a.txt");
    const effect = move("a.txt", "b.txt");
    await registry.beginFileMove([effect]).complete([effect]);
    assert.equal(first.path, absolute("b.txt"));
    assert.equal(second.path, absolute("b.txt"));
    assert.equal(first.suspended, 0);
    assert.equal(second.suspended, 0);
  });

  it("allows a chain that vacates an open destination before moving another document there", async () => {
    const first = document("a.txt");
    const second = document("b.txt");
    const effects = [move("b.txt", "c.txt"), move("a.txt", "b.txt")];
    await registry.beginFileMove(effects).complete(effects);
    assert.equal(first.path, absolute("b.txt"));
    assert.equal(second.path, absolute("c.txt"));
  });

  it("rejects separate source moves to the same final destination", () => {
    document("a.txt");
    document("b.txt");
    assert.throws(() => registry.beginFileMove([move("a.txt", "c.txt"), move("b.txt", "c.txt")]));
  });

  it("recognizes an open missing destination through an existing symlink parent", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "move-alias-regression-"));
    try {
      const real = path.join(directory, "real");
      const alias = path.join(directory, "alias");
      fs.mkdirSync(real);
      fs.symlinkSync(real, alias, process.platform === "win32" ? "junction" : "dir");
      const oldPath = path.join(directory, "source");
      fs.writeFileSync(oldPath, "original");
      const source = document(oldPath);
      document(path.join(real, "missing", "file.txt"));
      assert.throws(() =>
        registry.beginFileMove([move(oldPath, path.join(alias, "missing", "file.txt"))]),
      );
      assert.equal(source.suspended, 0);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not revive a document destroyed while disk work is pending", async () => {
    const doc = document("a.txt");
    const effect = move("a.txt", "b.txt");
    const operation = registry.beginFileMove([effect]);
    doc.registration.dispose();
    await operation.complete([effect]);
    assert.equal(doc.path, absolute("a.txt"));
  });
});
