const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("@lumine-code/event-kit");
const Project = require("../../../src/project/project");
const ServiceHub = require("../../../src/packages/service-hub");
const TextBuffer = require("../../../src/buffer/text-buffer");
const WorkspaceSearch = require("../../../src/project/search/workspace-search");
const Task = require("../../../src/platform/process/task");
const { EventEmitter } = require("node:events");

function createProject(t) {
  const project = new Project({
    packageManager: {
      serviceHub: new ServiceHub(),
      getPendingInitialActivation() {},
    },
    grammarRegistry: {
      maintainLanguageMode: () => new Disposable(),
      maintainRestoredLanguageMode: () => new Disposable(),
    },
    repositoryRegistry: {
      createDiscovery: () => ({ clearRepositoryPathCache() {} }),
      attachProject() {},
      detachProject() {},
      setProjectRoots() {},
    },
  });
  project.rootDirectories = [{ getPath: () => __dirname }];
  t.after(() => project.destroy());
  return project;
}

function fileAt(filePath) {
  let rename;
  return {
    getPath: () => filePath,
    existsSync: () => false,
    onDidRename(callback) {
      rename = callback;
      return new Disposable();
    },
    setPath(next) {
      filePath = next;
      rename();
    },
  };
}

function editorReads(t) {
  const project = createProject(t);
  const read = t.mock.method(TextBuffer, "load", (file) => {
    const buffer = new TextBuffer();
    buffer.setFile(fileAt(file));
    return buffer;
  });
  return { project, read };
}

test("a cancelled editor never takes a shared read away from another opener", async (t) => {
  const { project, read } = editorReads(t);
  const gate = Promise.withResolvers();
  const delayed = new TextBuffer();
  delayed.setFile(fileAt(__filename));
  read.mock.mockImplementationOnce(() => gate.promise);
  const a = new AbortController();
  const first = project.openBufferForEditor(__filename, a.signal);
  const second = project.openBufferForEditor(__filename);
  a.abort();
  assert.equal(await first.result, undefined);
  first.release();
  assert.equal(read.mock.callCount(), 1);
  assert.equal(read.mock.calls[0].arguments[1].signal.aborted, false);
  gate.resolve(delayed);
  const buffer = await second.result;
  buffer.retain();
  second.release();
  assert.deepEqual(project.getBuffers(), [buffer]);
  buffer.release();
});

test("aborting the last open frees its slot before another caller retries", async (t) => {
  const { project, read } = editorReads(t);
  const gate = Promise.withResolvers();
  const stale = new TextBuffer();
  const disposed = Promise.withResolvers();
  stale.onDidDestroy(disposed.resolve);
  read.mock.mockImplementationOnce(() => gate.promise);
  const controller = new AbortController();
  const opening = project.openBufferForEditor(__filename, controller.signal);
  const signal = read.mock.calls[0].arguments[1].signal;
  controller.abort();
  assert.ok(signal.aborted);
  assert.equal(project.loadPromisesByPath[__filename], undefined);
  const replacement = project.bufferForPath(__filename);
  gate.resolve(stale);
  await disposed.promise;
  assert.equal(await opening.result, undefined);
  opening.release();
  assert.equal(read.mock.callCount(), 2);
  assert.deepEqual(project.getBuffers(), [await replacement]);
});

test("keeps a published buffer until the last editor finishes preparation", async (t) => {
  const { project } = editorReads(t);
  const first = project.openBufferForEditor(__filename);
  const buffer = await first.result;
  const second = project.openBufferForEditor(__filename);
  first.release();
  assert.equal(await second.result, buffer);
  assert.equal(buffer.isRetained(), false);
  assert.equal(buffer.isDestroyed(), false);
  second.release();
  assert.equal(buffer.isDestroyed(), true);
  assert.deepEqual(project.getBuffers(), []);
});

for (const stage of ["before publication", "after publication", "after an edit"]) {
  test(`leaves a buffer adopted ${stage} alive when an editor gives up`, async (t) => {
    const { project } = editorReads(t);
    const opening = project.openBufferForEditor(__filename);
    const other = stage === "before publication" ? project.bufferForPath(__filename) : undefined;
    const buffer = await opening.result;
    if (stage === "after an edit") buffer.setText("uncommitted");
    else assert.equal(await (other ?? project.bufferForPath(__filename)), buffer);
    opening.release();
    assert.deepEqual(project.getBuffers(), [buffer]);
    assert.equal(buffer.isDestroyed(), false);
  });
}

test("cancels the read while activation still owns the publication barrier", async (t) => {
  const project = createProject(t);
  const controller = new AbortController();
  const activation = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const disposed = Promise.withResolvers();
  const buffer = new TextBuffer();
  buffer.onDidDestroy(disposed.resolve);
  t.mock.method(TextBuffer, "load", async () => buffer);
  t.mock.method(project.packageManager, "getPendingInitialActivation", () => {
    waiting.resolve();
    return activation.promise;
  });
  const opening = project.openBufferForEditor(__filename, controller.signal);
  await waiting.promise;
  controller.abort();
  assert.equal(await opening.result, undefined);
  opening.release();
  await disposed.promise;
  assert.deepEqual(project.getBuffers(), []);
  activation.reject(new Error("Late startup failure"));
});

test("a path subscription can outlive an index and be released independently", (t) => {
  const project = createProject(t);
  const buffer = new TextBuffer();
  const file = fileAt("before");
  buffer.setFile(file);
  project.addBuffer(buffer);
  const updated = t.mock.fn();
  const observer = buffer.onDidUpdatePath(updated);
  file.setPath("after");
  assert.equal(updated.mock.calls[0].arguments[0], "after");
  observer.dispose();
  observer.dispose();
  file.setPath("final");
  assert.equal(updated.mock.callCount(), 1);
  assert.equal(project.findBufferForPath("final"), buffer);
  const last = buffer.onDidUpdatePath(() => {});
  buffer.destroy();
  last.dispose();
});

test("the first registered project buffer wins on exact collisions, rename and removal", async (t) => {
  const project = createProject(t);
  const first = new TextBuffer();
  const second = new TextBuffer();
  const third = new TextBuffer();
  const file = fileAt("Case");
  first.setFile(file);
  second.setFile(fileAt("case"));
  third.id = first.id;
  // An observer registered before Project can synchronously reopen this path.
  first.onDidChangePath((path) => assert.equal(project.findBufferForPath(path), first));
  for (const buffer of [first, second, third]) project.addBuffer(buffer);
  assert.equal(project.findBufferForId(first.id), first);
  assert.equal(project.findBufferForPath("case"), second);
  assert.equal(project.findBufferForPath("CASE"), undefined);
  assert.equal(project.findBufferForPath(undefined), third);
  file.setPath("case");
  assert.equal(project.findBufferForPath("Case"), undefined);
  assert.equal(await project.bufferForPath("case"), first);
  first.setFile(null);
  assert.equal(project.findBufferForPath(undefined), first);
  assert.equal(project.findBufferForPath("case"), second);
  project.removeBuffer(first);
  assert.equal(project.findBufferForId(first.id), third);
  assert.equal(project.findBufferForPath(undefined), third);
  assert.deepEqual(project.getBuffers(), [second, third]);
  project.removeBufferAtIndex(-1);
  assert.equal(third.isDestroyed(), true);
  assert.equal(project.findBufferForPath(undefined), undefined);
});

test("batch lookup includes every exact path owner once and returns independent snapshots", (t) => {
  const project = createProject(t);
  const first = new TextBuffer();
  const second = new TextBuffer();
  const other = new TextBuffer();
  const file = fileAt("before");
  first.setFile(file);
  second.setFile(fileAt("target"));
  other.setFile(fileAt("TARGET"));
  for (const buffer of [first, second, other]) project.addBuffer(buffer);
  file.setPath("target");
  const read = t.mock.method(other, "getPath");
  const matches = project.findBuffersForPaths(["target", "missing", "target"]);
  assert.deepEqual([...matches.keys()], ["target"]);
  assert.deepEqual(matches.get("target"), [first, second]);
  matches.get("target").pop();
  first.destroy();
  assert.deepEqual(project.findBuffersForPaths(["target"]).get("target"), [second]);
  assert.equal(read.mock.callCount(), 0);
});

test("a replacement reads only its targets, from preparation through worker delivery", async (t) => {
  const project = createProject(t);
  const search = new WorkspaceSearch({ project });
  t.after(() => search.dispose());
  const target = new TextBuffer();
  target.setFile(fileAt("target"));
  project.addBuffer(target);
  const apply = t.mock.method(target, "applyFileChanges", () => {});
  const other = new TextBuffer();
  other.setFile(fileAt("unrelated"));
  project.addBuffer(other);
  const read = t.mock.method(other, "getPath");
  const enumerate = t.mock.method(project, "getBuffers");
  const work = new EventEmitter();
  work.childProcess = {};
  t.mock.method(Task, "once", (_handler, jobs, _text, paths, done) => {
    assert.deepEqual(paths, ["target"]);
    assert.equal(jobs.length, 2);
    queueMicrotask(() => {
      for (const { filePath } of jobs)
        work.emit("replace:path-replaced", { filePath, replacements: 1, fileChanges: {} });
      done();
    });
    return work;
  });
  const notify = t.mock.fn();
  await search.replace(/old/g, "new", ["target", "closed", "target"], notify);
  assert.equal(notify.mock.callCount(), 2);
  assert.equal(apply.mock.callCount(), 1);
  assert.equal(enumerate.mock.callCount(), 0);
  assert.equal(read.mock.callCount(), 0);
});

test("custom file relocation updates the key before asynchronous completion", async (t) => {
  const project = createProject(t);
  const file = fileAt("before");
  const buffer = new TextBuffer();
  buffer.setFile(file);
  project.addBuffer(buffer);
  const pending = Promise.withResolvers();
  const move = file.setPath;
  file.setPath = (path) => {
    move(path);
    return pending.promise;
  };
  const changed = t.mock.fn();
  buffer.onDidChangePath(changed);
  const relocation = buffer.relocateFile("after");
  try {
    assert.equal(project.findBufferForPath("before"), undefined);
    assert.equal(project.findBufferForPath("after"), buffer);
    assert.equal(changed.mock.callCount(), 0);
  } finally {
    pending.resolve();
    await relocation;
  }
  assert.equal(changed.mock.callCount(), 1);
});

test("a silent relocation that rejects keeps its actual path and stops polling", async (t) => {
  const project = createProject(t);
  const buffer = new TextBuffer();
  const gate = Promise.withResolvers();
  let name = "before";
  const file = {
    getPath: () => name,
    existsSync: () => false,
    onDidChange: () => new Disposable(),
    async setPath(next) {
      await Promise.resolve();
      name = next;
      await gate.promise;
    },
  };
  buffer.setFile(file);
  project.addBuffer(buffer);
  const relocation = buffer.relocateFile("after");
  await Promise.resolve();
  assert.equal(project.findBufferForPath("after"), buffer);
  assert.equal(project.findBufferForPath("before"), undefined);
  gate.reject(new Error("provider failed after moving"));
  await assert.rejects(relocation, /provider failed/);
  const read = t.mock.method(file, "getPath");
  assert.equal(project.findBufferForPath("after"), buffer);
  assert.equal(read.mock.callCount(), 0);
});

test("restore preserves retained path and ID precedence, new buffers and reset ownership", async (t) => {
  const project = createProject(t);
  const first = new TextBuffer().retain();
  const second = new TextBuffer().retain();
  first.setFile(fileAt("first"));
  second.setFile(fileAt("second"));
  project.addBuffer(first);
  project.addBuffer(second);
  const incoming = new TextBuffer("incoming");
  const state = incoming.serialize();
  incoming.destroy();
  await project.deserialize(
    {
      paths: [],
      buffers: [
        { id: second.id, filePath: "first" },
        { id: "other-session", filePath: "second" },
        state,
      ],
    },
    null,
    { preserveRetainedBuffers: true },
  );
  const restored = project.findBufferForId(state.id);
  assert.equal(restored.getText(), "incoming");
  assert.deepEqual(project.getBuffers(), [first, second, restored]);
  assert.equal(project.bufferForIdSync(second.id), first);
  assert.equal(project.bufferForIdSync("other-session"), second);
  assert.equal(project.findBufferForId(second.id), second);
  first.destroy();
  assert.equal(project.bufferForIdSync(second.id), second);
  project.reset(project.packageManager);
  assert.deepEqual(project.getBuffers(), []);
  assert.equal(project.findBufferForPath("second"), undefined);
  assert.equal(project.findBufferForId(state.id), undefined);
  assert.equal(project.restoredBufferAliases.size, 0);
});

test("an aborted grammar registration releases its lease and both index keys", (t) => {
  const project = createProject(t);
  const buffer = new TextBuffer();
  const disposed = t.mock.fn();
  project.grammarRegistry.maintainLanguageMode = () => {
    buffer.setFile(fileAt("during-registration"));
    assert.equal(project.findBufferForPath("during-registration"), buffer);
    project.reset(project.packageManager);
    return new Disposable(disposed);
  };
  const initial = project.loadPromisesByPath;
  assert.throws(
    () =>
      project.addBuffer(buffer, {}, () => {
        if (initial !== project.loadPromisesByPath) throw new Error("cancelled");
      }),
    /cancelled/,
  );
  assert.equal(disposed.mock.callCount(), 1);
  assert.equal(project.findBufferForPath("during-registration"), undefined);
  assert.equal(project.findBufferForId(buffer.id), undefined);
  assert.deepEqual(project.getBuffers(), []);
});

test("restoring buffers derives file requirements without mutating a reusable snapshot", async (t) => {
  const project = createProject(t);
  const saved = Object.freeze({
    id: "clean",
    fileState: "unmodified",
    digestWhenLastPersisted: "digest",
  });
  const draft = Object.freeze({ id: "draft", fileState: "modified" });
  const state = Object.freeze({ paths: [], buffers: Object.freeze([saved, draft]) });
  const read = t.mock.method(TextBuffer, "deserialize", async () => null);
  await project.deserialize(state);
  await project.deserialize(state);
  assert.deepEqual(
    read.mock.calls.map(({ arguments: [options] }) => options.mustExist),
    [true, false, true, false],
  );
  assert.equal(Object.hasOwn(saved, "mustExist"), false);
  assert.equal(Object.hasOwn(draft, "mustExist"), false);
});

test("a late restore cannot replace buffers added after project reset", async (t) => {
  const project = createProject(t);
  const pending = Promise.withResolvers();
  const obsolete = new TextBuffer();
  t.mock.method(TextBuffer, "deserialize", () => pending.promise);
  const restoration = project.deserialize({ paths: [], buffers: [{ id: obsolete.id }] });
  project.reset(project.packageManager);
  const current = project.addBuffer(new TextBuffer());
  pending.resolve(obsolete);
  await assert.rejects(restoration, { code: "ABORT_ERR" });
  assert.equal(obsolete.isDestroyed(), true);
  assert.equal(project.findBufferForId(obsolete.id), undefined);
  assert.equal(project.findBufferForId(current.id), current);
  assert.deepEqual(project.getBuffers(), [current]);
});

for (const sync of [false, true]) {
  test(`a failed ${sync ? "synchronous" : "asynchronous"} registration releases a project-created buffer`, async (t) => {
    const project = createProject(t);
    const buffer = new TextBuffer();
    buffer.setFile(fileAt(__filename));
    const failure = new Error("Cannot assign grammar");
    t.mock.method(TextBuffer, sync ? "loadSync" : "load", () => buffer);
    const disposed = t.mock.fn();
    buffer.onDidDestroy(disposed);
    let joined;
    project.grammarRegistry.maintainLanguageMode = () => {
      if (!sync) joined = project.bufferForPath(__filename).catch((error) => error);
      throw failure;
    };
    if (sync)
      assert.throws(
        () => project.buildBufferSync(__filename),
        (error) => error === failure,
      );
    else await assert.rejects(project.bufferForPath(__filename), (error) => error === failure);
    assert.equal(disposed.mock.callCount(), 1);
    assert.equal(buffer.isDestroyed(), true);
    assert.equal(project.findBufferForPath(__filename), undefined);
    assert.equal(project.loadPromisesByPath[__filename], undefined);
    if (!sync) assert.ok((await joined) === failure);
  });
}

test("synchronous reads cannot return a destroyed buffer after registration resets the project", (t) => {
  const project = createProject(t);
  const buffer = new TextBuffer();
  const read = t.mock.method(TextBuffer, "loadSync", () => buffer);
  const disposed = t.mock.fn();
  project.grammarRegistry.maintainLanguageMode = () => {
    project.reset(project.packageManager);
    return new Disposable(disposed);
  };
  assert.throws(() => project.buildBufferSync(__filename), { code: "ABORT_ERR" });
  assert.equal(buffer.isDestroyed(), true);
  assert.equal(disposed.mock.callCount(), 1);
  assert.deepEqual(project.getBuffers(), []);
  project.destroy();
  assert.throws(() => project.buildBufferSync(__filename), { code: "ABORT_ERR" });
  assert.equal(read.mock.callCount(), 1);
});

test("a failed buffer registration reports the cause before its cleanup failure", async (t) => {
  const project = createProject(t);
  const buffer = new TextBuffer();
  const cause = new Error("Cannot subscribe");
  const cleanup = new Error("Cannot release");
  t.mock.method(TextBuffer, "load", () => buffer);
  t.mock.method(project, "subscribeToBuffer", () => {
    throw cause;
  });
  buffer.onDidDestroy(() => {
    throw cleanup;
  });
  await assert.rejects(project.bufferForPath(__filename), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, cause);
    assert.deepEqual(error.errors, [cause, cleanup]);
    return true;
  });
  assert.equal(buffer.isDestroyed(), true);
  assert.deepEqual(project.getBuffers(), []);
});

test("removing a buffer still destroys it after a grammar subscription fails to detach", (t) => {
  const project = createProject(t);
  const failure = new Error("Cannot unsubscribe");
  project.grammarRegistry.maintainLanguageMode = () =>
    new Disposable(() => {
      throw failure;
    });
  const buffer = project.addBuffer(new TextBuffer());
  assert.throws(
    () => project.removeBuffer(buffer),
    (error) => error === failure,
  );
  assert.equal(buffer.isDestroyed(), true);
  assert.deepEqual(project.getBuffers(), []);
});

test("partial restore releases incoming buffers and preserves retained documents", async (t) => {
  const project = createProject(t);
  const dock = project.addBuffer(new TextBuffer("unsaved")).retain();
  const previous = project.retiredBufferIDs;
  const incoming = [new TextBuffer("first"), new TextBuffer("second"), new TextBuffer("third")];
  const state = { paths: [], buffers: incoming.map((buffer) => ({ id: buffer.id })) };
  const failed = new Error("Cannot restore grammar");
  const released = t.mock.fn();
  t.mock.method(TextBuffer, "deserialize", async ({ id }) =>
    incoming.find((buffer) => buffer.id === id),
  );
  project.grammarRegistry.maintainRestoredLanguageMode = (buffer) => {
    if (buffer === incoming[1]) throw failed;
    return new Disposable(released);
  };
  await assert.rejects(
    project.deserialize(state, null, { preserveRetainedBuffers: true }),
    (error) => error === failed,
  );
  assert.equal(released.mock.callCount(), 1);
  assert.ok(incoming.every((buffer) => buffer.isDestroyed()));
  assert.ok(project.retiredBufferIDs === previous);
  assert.equal(project.getBuffers().length, 1);
  assert.ok(project.getBuffers()[0] === dock);
  assert.equal(dock.getText(), "unsaved");
  assert.equal(dock.isDestroyed(), false);
});

test("a draft retained during restore survives a later grammar failure", async (t) => {
  const project = createProject(t);
  const draft = new TextBuffer("incoming");
  const other = new TextBuffer();
  t.mock.method(TextBuffer, "deserialize", async ({ id }) => (id === draft.id ? draft : other));
  project.grammarRegistry.maintainRestoredLanguageMode = (buffer) => {
    if (buffer === other) throw new Error("Cannot finish restore");
    buffer.retain();
    buffer.setText("live draft");
    return new Disposable();
  };
  await assert.rejects(
    project.deserialize({ buffers: [{ id: draft.id }, { id: other.id }] }),
    /Cannot finish restore/,
  );
  assert.equal(other.isDestroyed(), true);
  assert.equal(draft.isDestroyed(), false);
  assert.equal(draft.getText(), "live draft");
  assert.ok(project.findBufferForId(draft.id) === draft);
});

test("an editor retaining a buffer during a failed registration keeps its draft", async (t) => {
  const project = createProject(t);
  const buffer = new TextBuffer();
  t.mock.method(TextBuffer, "load", () => buffer);
  project.grammarRegistry.maintainLanguageMode = (loaded) => {
    loaded.retain();
    loaded.setText("retained draft");
    throw new Error("Cannot finish registration");
  };
  try {
    await assert.rejects(project.bufferForPath(__filename), /Cannot finish registration/);
    assert.equal(buffer.isDestroyed(), false);
    assert.equal(buffer.getText(), "retained draft");
  } finally {
    buffer.release();
  }
});

test("a caller-owned buffer survives a failed registration and can be registered again", (t) => {
  const project = createProject(t);
  const buffer = new TextBuffer();
  const published = t.mock.fn();
  project.onDidAddBuffer(published);
  const initialize = t.mock.method(project, "subscribeToBuffer", () => {
    throw new Error("setup failed");
  });
  assert.throws(() => project.addBuffer(buffer), /setup failed/);
  assert.equal(buffer.isDestroyed(), false);
  assert.equal(project.findBufferForId(buffer.id), undefined);
  initialize.mock.restore();
  project.addBuffer(buffer);
  project.addBuffer(buffer);
  assert.equal(published.mock.callCount(), 1);
  assert.deepEqual(project.getBuffers(), [buffer]);
});

test("registering, looking up and closing buffers never scans unrelated registrations", async (t) => {
  const project = createProject(t);
  const enumerate = t.mock.method(project.bufferIndex.entries, "keys");
  const released = t.mock.fn();
  project.grammarRegistry.maintainLanguageMode = () => new Disposable(released);
  let reads = 0;
  const buffers = [];
  for (let index = 0; index < 256; index++) {
    const buffer = new TextBuffer();
    buffer.getId = () => {
      reads++;
      return buffer.id;
    };
    buffer.getPath = () => {
      reads++;
      return `file-${index}`;
    };
    assert.equal(project.findBufferForId(buffer.id), undefined);
    assert.equal(project.findBufferForPath(`file-${index}`), undefined);
    project.addBuffer(buffer);
    buffers.push(buffer);
  }
  assert.equal(reads, 2 * buffers.length);
  reads = 0;
  for (let index = buffers.length - 1; index >= 0; index--) {
    const buffer = buffers[index];
    assert.equal(await project.bufferForPath(`file-${index}`), buffer);
    assert.equal(project.bufferForIdSync(buffer.id), buffer);
    buffer.destroy();
  }
  assert.equal(reads, 0);
  assert.equal(enumerate.mock.callCount(), 0);
  assert.equal(released.mock.callCount(), buffers.length);
  assert.deepEqual(project.getBuffers(), []);
});
