const File = require("./buffer-file");
const fs = require("fs");
const path = require("path");
const { SaveCancelledError } = require("./save-errors");
const { confirmSave, sameSavePath } = require("./save-confirmation");

let _winattrPromise = null;
const getWinattr = function () {
  if (_winattrPromise === null) _winattrPromise = import("winattr");
  return _winattrPromise;
};

function saveTo(owner, options, destination) {
  if (owner.destroyed) return Promise.reject(new Error("Can't save destroyed buffer"));
  const file = destination ?? owner.file;
  if (!file) return Promise.reject(new Error("Can't save a buffer with no file"));
  const filePath = file.getPath();
  try {
    owner.assertDecodingAllowsSave(file, filePath);
  } catch (error) {
    return Promise.reject(error);
  }
  const confirmation = owner.saveConfirmation;
  const autoSave = options?.autoSave === true;
  if (
    autoSave &&
    (owner.fileState === "conflicted" || owner.fileState === "removed") &&
    sameSavePath(filePath, owner.getPath())
  )
    return Promise.reject(
      new SaveCancelledError("Automatic save cancelled because the file changed on disk"),
    );
  if (!confirmation || !sameSavePath(confirmation.path, filePath)) {
    return owner.performSave(file, { autoSave, useCurrentFile: !destination });
  }
  const pending = owner.pendingConfirmedSave;
  if (pending && sameSavePath(pending.path, filePath) && !pending.cancelled) {
    if (
      !autoSave &&
      pending.writeRevision != null &&
      pending.writeRevision !== owner.getTextRevision()
    ) {
      // The current write cannot include this revision. Start a fresh save
      // after it completes so the later request owns its own confirmation.
      return pending.promise.then(() => {
        assertSaveTargetCurrent(owner, pending.destination, true, pending);
        return owner.saveTo(options, destination);
      });
    }
    pending.autoSave &&= autoSave;
    return pending.promise;
  }
  const operation = {
    path: filePath,
    destination: file,
    confirmation,
    autoSave,
    fileOperationGeneration: owner.fileOperations.generation,
    started: false,
    cancelled: false,
    cancel: () => {
      operation.cancelled = true;
      operation.cancelPrompt?.();
    },
  };
  owner.pendingConfirmedSave = operation;
  operation.promise = Promise.resolve()
    .then(() => {
      assertConfirmedSaveCurrent(owner, operation);
      return owner.saveConfirmationDecision === "always"
        ? "always"
        : confirmSave(owner, confirmation, operation, options.window);
    })
    .then((decision) => {
      assertConfirmedSaveCurrent(owner, operation);
      if (decision === "always") owner.saveConfirmationDecision = "always";
      return owner.performSave(file, { operation });
    })
    .finally(() => {
      if (owner.pendingConfirmedSave === operation) owner.pendingConfirmedSave = null;
    });
  return operation.promise;
}

/** @private */
function assertConfirmedSaveCurrent(owner, operation) {
  if (
    owner.destroyed ||
    operation.cancelled ||
    owner.saveConfirmation !== operation.confirmation ||
    (!operation.started && operation.fileOperationGeneration !== owner.fileOperations.generation) ||
    !sameSavePath(operation.path, owner.getPath())
  ) {
    throw new SaveCancelledError("Save cancelled because the buffer or its backing file changed");
  }
}

/** @private */
function assertSaveTargetCurrent(owner, file, useCurrentFile, operation) {
  if (operation) assertConfirmedSaveCurrent(owner, operation);
  if (useCurrentFile && owner.file !== file) {
    throw new SaveCancelledError("Save cancelled because the backing file changed");
  }
}

async function writeFile(owner, file, { autoSave, operation, useCurrentFile }, publish) {
  if (owner.destroyed) throw new Error("Can't save destroyed buffer");
  if (!file) throw new Error("Can't save a buffer with no file");

  const filePath = file.getPath();
  const sourceRevision = owner.getPathRevision();
  owner.assertDecodingAllowsSave(file, filePath);

  if (operation) operation.started = true;
  const operations = owner.fileOperations;
  // A queued write still belongs to the project that started it, even if a
  // save hook outlives the project's subscription to this buffer.
  const prepareRecovery = owner.prepareSaveRecovery;
  const saveRequest = operations.beginSave();
  let finishWrite;
  let writeSucceeded = false;
  let recoveryCleanup;
  let retainRecoveryOnFailure;
  try {
    const localFile = file instanceof File;
    await owner.emitter.emitAsync("will-save", { path: filePath });

    // Hooks can await a separate save. Serialize the backup, write and state
    // update after hooks finish, and discard any request overtaken there.
    while (operations.writeDone) await operations.writeDone;
    assertSaveTargetCurrent(owner, file, useCurrentFile, operation);
    if (owner.file === file && owner.getPathRevision() !== sourceRevision)
      throw new SaveCancelledError("Save cancelled because the backing file moved");
    const backingFile = owner.file;
    const backingPath = owner.getPath();
    const backingRevision = owner.getPathRevision();
    const assertWriteTarget = () => {
      if (
        owner.file !== backingFile ||
        owner.getPathRevision() !== backingRevision ||
        owner.getPath() !== backingPath ||
        file.getPath() !== filePath
      )
        throw new SaveCancelledError("Save cancelled because the backing file changed");
    };
    assertWriteTarget();
    finishWrite = operations.beginWrite(saveRequest);

    if (localFile) await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    let releaseRecovery;
    if (prepareRecovery) {
      releaseRecovery = await prepareRecovery.call(owner, filePath);
    }
    try {
      assertSaveTargetCurrent(owner, file, useCurrentFile, operation);
      assertWriteTarget();
      owner.assertDecodingAllowsSave(file, filePath);
    } catch (error) {
      await releaseRecovery?.();
      throw error;
    }

    const encoding = owner.getEncoding();
    retainRecoveryOnFailure = releaseRecovery;
    const destination = localFile ? filePath : file.createWriteStream();
    const writeTo = (target) => {
      if (operation) operation.writeRevision = owner.getTextRevision();
      return owner.buffer.save(target, encoding, { deferCommit: true });
    };
    let commit;
    try {
      commit = await writeTo(destination);
    } catch (error) {
      if (!["EACCES", "EPERM"].includes(error.code) || !localFile) throw error;

      const isWindows = process.platform === "win32";
      if (isWindows) {
        const winattr = await getWinattr();
        assertWriteTarget();
        const attrs = await winattr.getAttributes(filePath);
        assertWriteTarget();
        if (!attrs.hidden) throw error;

        try {
          await winattr.setAttributes(filePath, { hidden: false });
          try {
            assertWriteTarget();
            owner.assertDecodingAllowsSave(file, filePath);
            commit = await writeTo(filePath);
          } finally {
            await winattr.setAttributes(filePath, { hidden: true });
          }
        } catch (retryError) {
          if (retryError instanceof SaveCancelledError) throw retryError;
          throw error;
        }
      } else {
        assertWriteTarget();
        const fsAdmin = require("@lumine-code/fs-admin");
        try {
          owner.assertDecodingAllowsSave(file, filePath);
          commit = await writeTo(fsAdmin.createWriteStream(filePath));
        } catch {
          throw error;
        }
      }
    }

    retainRecoveryOnFailure = null;
    recoveryCleanup = releaseRecovery?.();
    const failedRecovery = owner.failedSaveRecovery?.get(filePath);
    if (failedRecovery) {
      owner.failedSaveRecovery.delete(filePath);
      recoveryCleanup = Promise.all([recoveryCleanup, failedRecovery()]);
    }
    operations.recordWrite(saveRequest);
    assertWriteTarget();
    commit();
    publish(encoding);
    writeSucceeded = true;
  } catch (error) {
    // Keep the pre-failure copy. The fresh lease also covers a retry after
    // recovery has already cleared the previous lease.
    if (retainRecoveryOnFailure) {
      const failedRecovery = (owner.failedSaveRecovery ??= new Map());
      const releasePrevious = failedRecovery.get(filePath);
      failedRecovery.set(filePath, retainRecoveryOnFailure);
      recoveryCleanup = releasePrevious?.();
    }
    throw error;
  } finally {
    finishWrite?.(writeSucceeded, recoveryCleanup);
    operations.endSave();
  }

  const event = { path: filePath };
  if (operation?.autoSave ?? autoSave) event.autoSave = true;
  owner.emitter.emit("did-save", event);
  return owner;
}

module.exports = { saveTo, writeFile };
