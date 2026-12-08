const { dialog } = require("electron");
const crypto = require("crypto");
const Path = require("path");
const fs = require("@lumine-code/fs-plus");

module.exports = class FileRecoveryService {
  #nextLease = 1;

  constructor(recoveryDirectory) {
    this.recoveryDirectory = recoveryDirectory;
    this.recoveryFilesByFilePath = new Map();
    this.recoveryFilesByWindow = new WeakMap();
  }

  async willSavePath(window, path) {
    const stats = await tryStatFile(path);
    if (!stats) return;

    let recoveryFile = this.recoveryFilesByFilePath.get(path);
    if (!recoveryFile) {
      const recoveryPath = Path.join(this.recoveryDirectory, RecoveryFile.fileNameForPath(path));
      recoveryFile = new RecoveryFile(path, stats.mode, recoveryPath);
      this.recoveryFilesByFilePath.set(path, recoveryFile);
    }

    try {
      await recoveryFile.retain();
    } catch (err) {
      if (recoveryFile.isReleased() && this.recoveryFilesByFilePath.get(path) === recoveryFile) {
        this.recoveryFilesByFilePath.delete(path);
      }
      console.log(
        `Couldn't retain ${recoveryFile.recoveryPath}. Code: ${err.code}. Message: ${err.message}`,
      );
      return;
    }

    if (!this.recoveryFilesByWindow.has(window)) {
      this.recoveryFilesByWindow.set(window, new Set());
    }
    if (!recoveryFile.leasesByWindow.has(window)) {
      recoveryFile.leasesByWindow.set(window, new Set());
    }

    const lease = this.#nextLease++;
    this.recoveryFilesByWindow.get(window).add(recoveryFile);
    recoveryFile.leasesByWindow.get(window).add(lease);
    return lease;
  }

  async didSavePath(window, path, lease) {
    const recoveryFile = this.recoveryFilesByFilePath.get(path);
    const leases = recoveryFile?.leasesByWindow.get(window);
    if (!leases?.delete(lease)) return;

    if (leases.size === 0) {
      this.recoveryFilesByWindow.get(window).delete(recoveryFile);
      recoveryFile.leasesByWindow.delete(window);
    }

    const removing = recoveryFile.release();
    if (recoveryFile.isReleased()) this.recoveryFilesByFilePath.delete(path);
    try {
      await removing;
    } catch (err) {
      console.log(
        `Couldn't release ${recoveryFile.recoveryPath}. Code: ${err.code}. Message: ${err.message}`,
      );
    }
  }

  async didCrashWindow(window) {
    if (!this.recoveryFilesByWindow.has(window)) return;

    const promises = [];
    for (const recoveryFile of this.recoveryFilesByWindow.get(window)) {
      promises.push(
        recoveryFile
          .recover()
          .catch((error) => {
            const message = "A file that Lumine was saving could be corrupted";
            const detail =
              `Error ${error.code}. There was a crash while saving "${
                recoveryFile.originalPath
              }", so this file might be blank or corrupted.\n` +
              `Lumine couldn't recover it automatically, but a recovery file has been saved at: "${
                recoveryFile.recoveryPath
              }".`;
            console.log(detail);
            dialog.showMessageBox(window, {
              type: "info",
              buttons: ["OK"],
              message,
              detail,
            });
          })
          .then(() => {
            for (const window of recoveryFile.leasesByWindow.keys()) {
              this.recoveryFilesByWindow.get(window).delete(recoveryFile);
            }
            recoveryFile.leasesByWindow.clear();
            if (this.recoveryFilesByFilePath.get(recoveryFile.originalPath) === recoveryFile) {
              this.recoveryFilesByFilePath.delete(recoveryFile.originalPath);
            }
          }),
      );
    }

    await Promise.all(promises);
  }

  didCloseWindow(window) {
    if (!this.recoveryFilesByWindow.has(window)) return;

    for (const recoveryFile of this.recoveryFilesByWindow.get(window)) {
      recoveryFile.leasesByWindow.delete(window);
    }
    this.recoveryFilesByWindow.delete(window);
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
    this.refCount = 0;
  }

  async store() {
    await copyFile(this.originalPath, this.recoveryPath, this.fileMode);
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

  async retain() {
    if (this.isReleased()) this.storePromise = this.store();
    this.refCount++;
    try {
      await this.storePromise;
    } catch (error) {
      this.refCount--;
      throw error;
    }
  }

  async release() {
    this.refCount--;
    if (this.isReleased()) await this.remove();
  }

  isReleased() {
    return this.refCount === 0;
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
