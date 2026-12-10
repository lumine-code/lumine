const fs = require("node:fs");
const path = require("node:path");
const { Writable } = require("node:stream");
const { Disposable } = require("@lumine-code/event-kit");
const TextBuffer = require("../src/text-buffer");
const FileRecoveryService = require("../src/file-recovery-service");
const { SaveCancelledError } = require("../src/save-errors");
const temp = require("./text-buffer-helpers/temp");

describe("TextBuffer save order", () => {
  let directory, filePath, newPath, buffer, restored;

  beforeEach(() => {
    jasmine.useRealClock();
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
        expect(recoveryPaths).toEqual([filePath]);
        resume.resolve();
        await Promise.all([older, newer]);

        expect(didSavePaths).toEqual([filePath, destination]);
        expect(buffer.getPath()).toBe(destination);
        expect(buffer.getFileState()).toBe("unmodified");
        expect(fs.readFileSync(destination, "utf8")).toBe("newer snapshot");
        restored = await TextBuffer.deserialize(buffer.serialize());
        expect(restored.getPath()).toBe(destination);
        expect(restored.getText()).toBe("newer snapshot");
      } finally {
        resume.resolve();
        await older.catch(() => {});
      }
    });
  }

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
      await expectAsync(older).toBeRejectedWithError(SaveCancelledError);
      expect(buffer.getPath()).toBe(newPath);
      expect(fs.readFileSync(filePath, "utf8")).toBe("original");
      expect(fs.readFileSync(newPath, "utf8")).toBe("edited");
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
      const saved = expectAsync(buffer.save()).toBeRejectedWithError(SaveCancelledError);
      resume.resolve();
      await Promise.all([savingAs, saved]);
      expect(buffer.getPath()).toBe(newPath);
      expect(fs.readFileSync(filePath, "utf8")).toBe("original");

      buffer.append(" again");
      await buffer.save();
      expect(fs.readFileSync(newPath, "utf8")).toBe("edited again");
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
      expect(fs.readFileSync(filePath, "utf8")).toBe("first save");
      buffer.onWillSave(() => secondHook.resolve());

      buffer.setText("second save");
      const next = buffer.save();
      await secondHook.promise;
      await new Promise((resolve) => setImmediate(resolve));
      expect(prepared).toBe(1);
      removed.resolve();
      await next;

      expect(prepared).toBe(2);
      expect(fs.readFileSync(filePath, "utf8")).toBe("second save");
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
      await expectAsync(buffer.save()).toBeRejectedWith(writeError);
      expect(fs.readFileSync(filePath, "utf8")).toBe("partial write");
      const [backup] = fs.readdirSync(backupDirectory);
      expect(fs.readFileSync(path.join(backupDirectory, backup), "utf8")).toBe("original");
    });

    it("clears the failed write's backup after a successful retry", async () => {
      shouldFail = false;
      await buffer.save();
      await Promise.all(cleanup);
      await recovery.didCrashWindow(owner);
      expect(fs.readFileSync(filePath, "utf8")).toBe("edited");
      expect(fs.readdirSync(backupDirectory)).toEqual([]);
    });

    it("backs up a retry after recovery has cleared the previous lease", async () => {
      const otherOwner = {};
      await recovery.willSavePath(otherOwner, filePath);
      await recovery.didCrashWindow(otherOwner);
      expect(fs.readFileSync(filePath, "utf8")).toBe("original");

      await expectAsync(buffer.save()).toBeRejectedWith(writeError);
      expect(fs.readFileSync(filePath, "utf8")).toBe("partial write");
      await Promise.all(cleanup);
      await recovery.didCrashWindow(owner);
      expect(fs.readFileSync(filePath, "utf8")).toBe("original");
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
