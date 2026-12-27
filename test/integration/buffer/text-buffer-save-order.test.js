const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Readable, Writable } = require("node:stream");
const { Disposable } = require("@lumine-code/event-kit");
const TextBuffer = require("../../../src/buffer/text-buffer");
const FileRecoveryService = require("../../../src/app/main/file-recovery-service");
const { SaveCancelledError } = require("../../../src/buffer/file/save-errors");
const temp = require("../../../spec/text-buffer-helpers/temp");

describe("TextBuffer save order", () => {
  let directory, filePath, newPath, buffer, restored;

  beforeEach(() => {
    directory = fs.realpathSync(temp.mkdirSync());
    filePath = path.join(directory, "original.txt");
    newPath = path.join(directory, "copy.txt");
    fs.writeFileSync(filePath, "original");
    buffer = new TextBuffer();
  });

  afterEach(async () => {
    restored?.destroy();
    restored = null;
    buffer.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  for (const saveAs of [false, true]) {
    it(`keeps the newer ${saveAs ? "Save As" : "same-path save"} and restores its text`, async () => {
      const writing = Promise.withResolvers();
      const resume = Promise.withResolvers();
      const secondHook = Promise.withResolvers();
      const destination = saveAs ? newPath : filePath;
      const recoveryPaths = [];
      const didSavePaths = [];
      let firstWrite = true;
      let hookCalls = 0;
      buffer.setFile(
        customFile(filePath, () => {
          if (!firstWrite) return fs.createWriteStream(filePath);
          firstWrite = false;
          return new Writable({
            write(chunk, _encoding, callback) {
              writing.resolve();
              resume.promise
                .then(() => fs.promises.writeFile(filePath, chunk))
                .then(() => callback(), callback);
            },
          });
        }),
      );
      buffer.onWillSave(() => {
        if (++hookCalls === 2) secondHook.resolve();
      });
      buffer.onDidSave(({ path }) => didSavePaths.push(path));
      buffer.prepareSaveRecovery = async (target) => {
        recoveryPaths.push(target);
      };

      buffer.setText("older snapshot");
      const older = buffer.save();
      try {
        await writing.promise;
        buffer.setText("newer snapshot");
        const newer = saveAs ? buffer.saveAs(destination) : buffer.save();
        await secondHook.promise;
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(recoveryPaths, [filePath]);
        resume.resolve();
        await Promise.all([older, newer]);

        assert.deepEqual(didSavePaths, [filePath, destination]);
        assert.equal(buffer.getPath(), destination);
        assert.equal(buffer.getFileState(), "unmodified");
        assert.equal(fs.readFileSync(destination, "utf8"), "newer snapshot");
        restored = await TextBuffer.deserialize(buffer.serialize());
        assert.equal(restored.getPath(), destination);
        assert.equal(restored.getText(), "newer snapshot");
      } finally {
        resume.resolve();
        await older.catch(() => {});
      }
    });
  }

  it("reloads only the completed snapshot when a write has already begun", async (t) => {
    const write = gatePartialWrite(filePath);
    buffer.setFile(write.file);
    await buffer.reload();
    const read = t.mock.method(write.file, "createReadStream");
    buffer.setText("complete saved content");

    const saving = buffer.save();
    try {
      await write.partial.promise;
      assert.equal(fs.readFileSync(filePath, "utf8"), "com");
      const reloading = buffer.reload();
      assert.equal(read.mock.callCount(), 0);

      write.finish.resolve();
      assert.equal(await reloading, buffer);
      assert.equal(read.mock.callCount(), 1);
      assert.equal(buffer.getText(), "complete saved content");
      assert.equal(buffer.getFileState(), "unmodified");
      restored = await TextBuffer.deserialize(buffer.serialize());
      assert.equal(restored.getText(), buffer.getText());
      assert.equal(restored.digestWhenLastPersisted, buffer.digestWhenLastPersisted);
    } finally {
      write.finish.resolve();
      await saving;
    }
  });

  it("retires a reload begun during a save hook if it reads during the write", async (t) => {
    const write = gatePartialWrite(filePath);
    const waitingForHook = Promise.withResolvers();
    const finishHook = Promise.withResolvers();
    const finishRead = Promise.withResolvers();
    buffer.setFile(write.file);
    await buffer.reload();
    buffer.setText("complete saved content");
    buffer.onWillSave(() => {
      waitingForHook.resolve();
      return finishHook.promise;
    });
    t.mock.method(write.file, "createReadStream", () =>
      Readable.from(
        (async function* () {
          await finishRead.promise;
          yield fs.readFileSync(filePath);
        })(),
      ),
    );

    const saving = buffer.save();
    try {
      await waitingForHook.promise;
      const reloading = buffer.reload();
      finishHook.resolve();
      await write.partial.promise;
      finishRead.resolve();

      assert.equal(await reloading, undefined);
      assert.equal(buffer.getText(), "complete saved content");
      write.finish.resolve();
      await saving;
      assert.equal(buffer.getFileState(), "unmodified");
    } finally {
      finishHook.resolve();
      finishRead.resolve();
      write.finish.resolve();
      await saving;
    }
  });

  for (const failure of [false, true]) {
    it(`abandons a deferred reload after ${failure ? "a failed write" : "a later edit"}`, async (t) => {
      const write = gatePartialWrite(filePath);
      const writeError = new Error("Write failed after a partial write");
      buffer.setFile(write.file);
      await buffer.reload();
      const read = t.mock.method(write.file, "createReadStream");
      buffer.setText("complete saved content");

      const saving = buffer.save();
      saving.catch(() => {});
      try {
        await write.partial.promise;
        const reloading = buffer.reload();
        if (!failure) buffer.append(" with a later edit");
        write.finish.resolve(failure ? writeError : undefined);

        assert.equal(await reloading, undefined);
        assert.equal(read.mock.callCount(), 0);
        assert.equal(
          buffer.getText(),
          failure ? "complete saved content" : "complete saved content with a later edit",
        );
        assert.equal(buffer.getFileState(), "modified");
        if (failure) await assert.rejects(saving, (thrown) => thrown === writeError);
        else await saving;
      } finally {
        write.finish.resolve();
        await saving.catch(() => {});
      }
    });
  }

  it("writes a newer manual save only after its own confirmation", async () => {
    const write = gatePartialWrite(filePath);
    buffer.setFile(write.file);
    await buffer.reload();
    const message = "Save protected fixture?";
    buffer.setSaveConfirmation({ message });
    const prompts = [];
    const firstPrompt = Promise.withResolvers();
    const notifications = lumine.notifications.onDidAddNotification((notification) => {
      if (notification.getMessage() !== message) return;
      prompts.push(notification);
      firstPrompt.resolve(notification);
    });
    const approve = (notification) =>
      notification
        .getOptions()
        .buttons.find(({ text }) => text === "Yes")
        .onDidClick();
    buffer.setText("first protected snapshot");
    const first = buffer.save();
    let later;
    try {
      approve(await firstPrompt.promise);
      await write.partial.promise;
      assert.equal(buffer.save(), first);

      buffer.append(" with a later edit");
      later = buffer.save();
      later.catch(() => {});
      assert.notEqual(later, first);
      write.finish.resolve();
      await first;
      await flushMicrotasks();

      assert.equal(fs.readFileSync(filePath, "utf8"), "first protected snapshot");
      assert.equal(buffer.getFileState(), "modified");
      assert.equal(prompts.length, 2);
      if (prompts[1]) approve(prompts[1]);
      await later;
      assert.equal(fs.readFileSync(filePath, "utf8"), "first protected snapshot with a later edit");
      assert.equal(buffer.getFileState(), "unmodified");
    } finally {
      write.finish.resolve();
      notifications.dispose();
      for (const notification of prompts) notification.dismiss();
      await Promise.allSettled([first, later]);
    }
  });

  it("keeps a newer protected save after Save As adopts an equivalent path", async (t) => {
    const alias = `${directory}${path.sep}.${path.sep}${path.basename(filePath)}`;
    buffer.setPath(filePath);
    await buffer.reload();
    buffer.setSaveConfirmation({ message: "Save protected fixture?" });
    buffer.saveConfirmationDecision = "always";
    const written = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const write = buffer.buffer.save.bind(buffer.buffer);
    t.mock.method(buffer.buffer, "save", async (target, ...args) => {
      const commit = await write(target, ...args);
      if (target === alias) {
        written.resolve();
        await finish.promise;
      }
      return commit;
    });
    buffer.setText("first protected snapshot");
    const first = buffer.saveAs(alias);
    let later;
    try {
      await written.promise;
      buffer.append(" with a later edit");
      later = buffer.save();
      later.catch(() => {});
      finish.resolve();
      await Promise.all([first, later]);

      assert.equal(buffer.getPath(), alias);
      assert.equal(buffer.getFileState(), "unmodified");
      assert.equal(fs.readFileSync(filePath, "utf8"), "first protected snapshot with a later edit");
    } finally {
      finish.resolve();
      await Promise.allSettled([first, later]);
    }
  });

  it("rejects a custom source moved away and back before a save hook returns", async (t) => {
    let current = filePath;
    const write = t.mock.fn(() => fs.createWriteStream(filePath));
    const source = customFile(filePath, write);
    source.getPath = () => current;
    source.setPath = (next) => {
      current = next;
    };
    buffer.setFile(source);
    buffer.setText("pending change");
    buffer.onWillSave(async () => {
      await buffer.relocateFile(newPath);
      await buffer.relocateFile(filePath);
    });
    await assert.rejects(buffer.save(), SaveCancelledError);
    assert.equal(write.mock.callCount(), 0);
    assert.equal(fs.readFileSync(filePath, "utf8"), "original");
    assert.equal(buffer.getFileState(), "modified");
  });

  it("preserves the retargeted buffer and its dirty state when a write completes", async (t) => {
    const write = gatePartialWrite(filePath);
    const released = t.mock.fn(async () => undefined);
    buffer.setFile(write.file);
    await buffer.reload();
    const initialDigest = buffer.serialize().digestWhenLastPersisted;
    buffer.prepareSaveRecovery = async () => released;
    buffer.setText("contents for the previous path");
    fs.writeFileSync(newPath, "new backing file");

    const saving = buffer.save();
    saving.catch(() => {});
    try {
      await write.partial.promise;
      buffer.setPath(newPath);
      write.finish.resolve();

      await assert.rejects(saving, SaveCancelledError);
      assert.equal(released.mock.callCount(), 1);
      assert.equal(fs.readFileSync(filePath, "utf8"), "contents for the previous path");
      assert.equal(fs.readFileSync(newPath, "utf8"), "new backing file");
      assert.equal(buffer.getPath(), newPath);
      assert.equal(buffer.getFileState(), "modified");
      const state = buffer.serialize();
      assert.equal(state.digestWhenLastPersisted, initialDigest);
      restored = await TextBuffer.deserialize(state);
      assert.equal(restored.getPath(), newPath);
      assert.equal(restored.getText(), "contents for the previous path");
    } finally {
      write.finish.resolve();
      await saving.catch(() => {});
    }
  });

  it("cancels a file operation after a failed in-flight write and permits another attempt", async () => {
    const write = gatePartialWrite(filePath);
    buffer.setFile(write.file);
    await buffer.reload();
    buffer.setText("unsaved content");
    const writing = buffer.save();
    const saved = assert.rejects(writing, { message: "Write failed" });
    await write.partial.promise;
    const preparing = buffer.beginFileOperation();
    const prepared = assert.rejects(preparing, SaveCancelledError);
    try {
      write.finish.resolve(new Error("Write failed"));
      await Promise.all([saved, prepared]);
      assert.equal(fs.readFileSync(filePath, "utf8"), "uns");
      assert.equal(buffer.getFileState(), "modified");
    } finally {
      await buffer.endFileOperation();
    }
    await buffer.beginFileOperation();
    await buffer.endFileOperation();
  });

  it("cancels a save whose hook finishes after a newer successful Save As", async () => {
    const hook = Promise.withResolvers();
    const started = Promise.withResolvers();
    buffer.setPath(filePath);
    buffer.setText("edited");
    buffer.onWillSave(({ path }) => {
      if (path === filePath) {
        started.resolve();
        return hook.promise;
      }
    });

    const older = buffer.save();
    try {
      await started.promise;
      await buffer.saveAs(newPath);
      hook.resolve();
      await assert.rejects(older, SaveCancelledError);
      assert.equal(buffer.getPath(), newPath);
      assert.equal(fs.readFileSync(filePath, "utf8"), "original");
      assert.equal(fs.readFileSync(newPath, "utf8"), "edited");
    } finally {
      hook.resolve();
      await older.catch(() => {});
    }
  });

  it("cancels a queued plain save when Save As changes its backing file", async () => {
    const preparing = Promise.withResolvers();
    const resume = Promise.withResolvers();
    buffer.setPath(filePath);
    buffer.setText("edited");
    buffer.prepareSaveRecovery = async (target) => {
      if (target === newPath) {
        preparing.resolve();
        await resume.promise;
      }
    };

    const savingAs = buffer.saveAs(newPath);
    try {
      await preparing.promise;
      const saved = assert.rejects(buffer.save(), SaveCancelledError);
      resume.resolve();
      await Promise.all([savingAs, saved]);
      assert.equal(buffer.getPath(), newPath);
      assert.equal(fs.readFileSync(filePath, "utf8"), "original");

      buffer.append(" again");
      await buffer.save();
      assert.equal(fs.readFileSync(newPath, "utf8"), "edited again");
    } finally {
      resume.resolve();
      await savingAs.catch(() => {});
    }
  });

  it("finishes a successful save while its backup is being removed", async () => {
    const removed = Promise.withResolvers();
    const secondHook = Promise.withResolvers();
    let prepared = 0;
    buffer.setPath(filePath);
    buffer.setText("first save");
    buffer.prepareSaveRecovery = async () => {
      if (++prepared === 1) return () => removed.promise;
    };

    try {
      await buffer.save();
      assert.equal(fs.readFileSync(filePath, "utf8"), "first save");
      buffer.onWillSave(() => secondHook.resolve());

      buffer.setText("second save");
      const next = buffer.save();
      await secondHook.promise;
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(prepared, 1);
      removed.resolve();
      await next;

      assert.equal(prepared, 2);
      assert.equal(fs.readFileSync(filePath, "utf8"), "second save");
    } finally {
      removed.resolve();
    }
  });

  describe("with file recovery", () => {
    let recovery, owner, backupDirectory, shouldFail, cleanup;
    const writeError = new Error("Write failed");

    beforeEach(async () => {
      backupDirectory = path.join(directory, "recovery");
      recovery = new FileRecoveryService(backupDirectory);
      owner = {};
      shouldFail = true;
      cleanup = [];
      buffer.setFile(
        customFile(filePath, () => {
          if (!shouldFail) return fs.createWriteStream(filePath);
          return new Writable({
            write(_chunk, _encoding, callback) {
              fs.writeFileSync(filePath, "partial write");
              callback(writeError);
            },
          });
        }),
      );
      buffer.prepareSaveRecovery = async (target) => {
        const lease = await recovery.willSavePath(owner, target);
        return () => {
          const releasing = recovery.didSavePath(owner, target, lease);
          cleanup.push(releasing);
          return releasing;
        };
      };

      buffer.setText("edited");
      await assert.rejects(buffer.save(), (thrown) => thrown === writeError);
      assert.equal(fs.readFileSync(filePath, "utf8"), "partial write");
      const [backup] = fs.readdirSync(backupDirectory);
      assert.equal(fs.readFileSync(path.join(backupDirectory, backup), "utf8"), "original");
    });

    it("clears the failed write's backup after a successful retry", async () => {
      shouldFail = false;
      await buffer.save();
      await Promise.all(cleanup);
      await recovery.didCrashWindow(owner);
      assert.equal(fs.readFileSync(filePath, "utf8"), "edited");
      assert.deepEqual(fs.readdirSync(backupDirectory), []);
    });

    it("backs up a retry after recovery has cleared the previous lease", async () => {
      const otherOwner = {};
      await recovery.willSavePath(otherOwner, filePath);
      await recovery.didCrashWindow(otherOwner);
      assert.equal(fs.readFileSync(filePath, "utf8"), "original");

      await assert.rejects(buffer.save(), (thrown) => thrown === writeError);
      assert.equal(fs.readFileSync(filePath, "utf8"), "partial write");
      await Promise.all(cleanup);
      await recovery.didCrashWindow(owner);
      assert.equal(fs.readFileSync(filePath, "utf8"), "original");
    });
  });
});

function customFile(filePath, createWriteStream) {
  return {
    getPath: () => filePath,
    existsSync: () => fs.existsSync(filePath),
    createReadStream: () => fs.createReadStream(filePath),
    createWriteStream,
    onDidChange: () => new Disposable(),
  };
}

function gatePartialWrite(filePath) {
  const partial = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const file = customFile(
    filePath,
    () =>
      new Writable({
        write(chunk, _encoding, callback) {
          fs.writeFileSync(filePath, chunk.subarray(0, 3));
          partial.resolve();
          finish.promise
            .then((error) => {
              if (error) throw error;
              return fs.promises.writeFile(filePath, chunk);
            })
            .then(() => callback(), callback);
        },
      }),
  );
  return { file, partial, finish };
}
