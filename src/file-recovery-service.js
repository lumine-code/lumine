const { dialog } = require("electron");
const crypto = require("crypto");
const Path = require("path");
const fs = require("@lumine-code/fs-plus");

module.exports = class FileRecoveryService {
  #nextLease = 1;
  #closedWindows = new WeakSet();

  constructor(recoveryDirectory) {
    this.recoveryDirectory = recoveryDirectory;
    this.recoveryFilesByFilePath = new Map();
    this.recoveryFilesByWindow = new WeakMap();
  }

  async willSavePath(window, path) {
    if (!window) return;
    let stats;
    let recoveryFile = this.recoveryFilesByFilePath.get(path);
    do {
      if (recoveryFile?.recoveryPromise) await recoveryFile.recoveryPromise;
      if (this.#closedWindows.has(window)) return;
      stats = await tryStatFile(path);
      if (this.#closedWindows.has(window)) return;
      recoveryFile = this.recoveryFilesByFilePath.get(path);
    } while (recoveryFile?.recoveryPromise);
    if (!stats) return;

    if (!recoveryFile) {
      const recoveryPath = Path.join(this.recoveryDirectory, RecoveryFile.fileNameForPath(path));
      recoveryFile = new RecoveryFile(path, stats.mode, recoveryPath);
      this.recoveryFilesByFilePath.set(path, recoveryFile);
    }

    if (!this.recoveryFilesByWindow.has(window)) {
      this.recoveryFilesByWindow.set(window, new Set());
    }
    if (!recoveryFile.leasesByWindow.has(window)) {
      recoveryFile.leasesByWindow.set(window, new Map());
    }

    const lease = this.#nextLease++;
    const leases = recoveryFile.leasesByWindow.get(window);
    this.recoveryFilesByWindow.get(window).add(recoveryFile);
    // Reserve the copy before waiting for it, so close can detach it immediately.
    leases.set(lease, false);
    try {
      await recoveryFile.storePromise;
    } catch (err) {
      this.#forgetLease(window, recoveryFile, lease);
      this.#forgetUnleasedFile(recoveryFile);
      console.log(
        `Couldn't retain ${recoveryFile.recoveryPath}. Code: ${err.code}. Message: ${err.message}`,
      );
      return;
    }

    if (recoveryFile.leasesByWindow.get(window) !== leases || !leases.has(lease)) return;
    if (recoveryFile.recoveryPromise) {
      await recoveryFile.recoveryPromise;
      return this.willSavePath(window, path);
    }
    leases.set(lease, true);
    return lease;
  }

  async didSavePath(window, path, lease) {
    const recoveryFile = this.recoveryFilesByFilePath.get(path);
    const leases = recoveryFile?.leasesByWindow.get(window);
    if (leases?.get(lease) !== true) return;

    this.#forgetLease(window, recoveryFile, lease);
    if (!this.#forgetUnleasedFile(recoveryFile)) return;
    try {
      await recoveryFile.remove();
    } catch (err) {
      console.log(
        `Couldn't release ${recoveryFile.recoveryPath}. Code: ${err.code}. Message: ${err.message}`,
      );
    }
  }

  async didCrashWindow(window) {
    const promises = [];
    for (const recoveryFile of this.recoveryFilesByWindow.get(window) ?? []) {
      // Only a writer that received a lease could have touched the file.
      const leases = recoveryFile.leasesByWindow.get(window);
      for (const [lease, granted] of leases) {
        if (!granted) leases.delete(lease);
      }
      if (leases.size === 0) {
        this.#forgetWindow(window, recoveryFile);
        this.#forgetUnleasedFile(recoveryFile);
        continue;
      }
      recoveryFile.recoveryPromise ??= this.#recoverFile(window, recoveryFile);
      promises.push(recoveryFile.recoveryPromise);
    }

    await Promise.all(promises);
  }

  didCloseWindow(window) {
    this.#closedWindows.add(window);
    for (const recoveryFile of this.recoveryFilesByWindow.get(window) ?? []) {
      this.#forgetWindow(window, recoveryFile);
      // Leave retired copies on disk for manual recovery.
      this.#forgetUnleasedFile(recoveryFile);
    }
  }

  async #recoverFile(window, recoveryFile) {
    try {
      await recoveryFile.recover();
    } catch (error) {
      const message = "A file that Lumine was saving could be corrupted";
      const detail =
        `Error ${error.code}. There was a crash while saving "${
          recoveryFile.originalPath
        }", so this file might be blank or corrupted.\n` +
        `Lumine couldn't recover it automatically, but a recovery file has been saved at: "${
          recoveryFile.recoveryPath
        }".`;
      console.log(detail);
      if (!this.#closedWindows.has(window)) {
        dialog.showMessageBox(window, { type: "info", buttons: ["OK"], message, detail });
      }
    } finally {
      for (const owner of recoveryFile.leasesByWindow.keys()) {
        this.#forgetWindow(owner, recoveryFile);
      }
      recoveryFile.recoveryPromise = null;
      this.#forgetUnleasedFile(recoveryFile);
    }
  }

  #forgetLease(window, recoveryFile, lease) {
    const leases = recoveryFile.leasesByWindow.get(window);
    if (leases?.delete(lease) && leases.size === 0) this.#forgetWindow(window, recoveryFile);
  }

  #forgetWindow(window, recoveryFile) {
    recoveryFile.leasesByWindow.delete(window);
    const files = this.recoveryFilesByWindow.get(window);
    if (files?.delete(recoveryFile) && files.size === 0) this.recoveryFilesByWindow.delete(window);
  }

  #forgetUnleasedFile(recoveryFile) {
    const path = recoveryFile.originalPath;
    if (
      recoveryFile.leasesByWindow.size > 0 ||
      recoveryFile.recoveryPromise ||
      this.recoveryFilesByFilePath.get(path) !== recoveryFile
    ) {
      return false;
    }
    return this.recoveryFilesByFilePath.delete(path);
  }
};

class RecoveryFile {
  static fileNameForPath(path) {
    const extension = Path.extname(path);
    const basename = Path.basename(path, extension).substring(0, 34);
    const randomSuffix = crypto.randomBytes(3).toString("hex");
    return `${basename}-${randomSuffix}${extension}`;
  }

  constructor(originalPath, fileMode, recoveryPath) {
    this.originalPath = originalPath;
    this.fileMode = fileMode;
    this.recoveryPath = recoveryPath;
    this.leasesByWindow = new Map();
    this.storePromise = copyFile(originalPath, recoveryPath, fileMode);
    this.recoveryPromise = null;
  }

  async recover() {
    await copyFile(this.recoveryPath, this.originalPath, this.fileMode);
    await this.remove();
  }

  async remove() {
    return new Promise((resolve, reject) =>
      fs.unlink(this.recoveryPath, (error) =>
        error && error.code !== "ENOENT" ? reject(error) : resolve(),
      ),
    );
  }
}

async function tryStatFile(path) {
  return new Promise((resolve, _reject) =>
    fs.stat(path, (error, result) => resolve(error == null && result)),
  );
}

async function copyFile(source, destination, mode) {
  return new Promise((resolve, reject) => {
    fs.mkdir(Path.dirname(destination), { recursive: true }, (error) => {
      if (error) return reject(error);
      const readStream = fs.createReadStream(source);
      readStream.on("error", reject).once("open", () => {
        const writeStream = fs.createWriteStream(destination, { mode });
        writeStream
          .on("error", reject)
          .on("open", () => readStream.pipe(writeStream))
          .once("close", () => resolve());
      });
    });
  });
}
