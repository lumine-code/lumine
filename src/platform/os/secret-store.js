const fs = require("fs");
const path = require("path");
const { Emitter, CompositeDisposable } = require("@lumine-code/event-kit");
const { watchFile } = require("../file-watch/file-watch");

/**
 * @public
 * @status public
 *
 * Somewhere to keep an access token, available as `lumine.secrets`.
 *
 * For the sensitive strings a package must remember between sessions — a
 * forge token, an API key, a password. Never `lumine.config`: everything in
 * there is written to disk in plain text and shown in the settings view.
 *
 * Keys are opaque strings and values are strings. Namespace your own keys, by
 * convention with the package name:
 *
 * ```js
 * await lumine.secrets.set('github.token', token)
 * const token = await lumine.secrets.get('github.token')
 * ```
 *
 * ## Storage
 *
 * Values are encrypted with the operating system's own facility — DPAPI on
 * Windows, the Keychain on macOS, libsecret or kwallet on Linux — and kept as
 * base64 in one file under the config directory.
 *
 * Where the OS offers no encryption, typically a headless Linux box with no
 * keyring, the store keeps values in memory for the session only and warns the
 * user once. It never writes a secret to disk in the clear. A package should
 * therefore expect {@link #get} to return `null` for something it stored in an
 * earlier session, and ask again rather than fail.
 */
class SecretStore {
  constructor({
    safeStorage,
    applicationDelegate,
    storagePath,
    notify,
    withStorageLock,
    fileWatchClient,
  } = {}) {
    this._safeStorage = safeStorage;
    this.applicationDelegate = applicationDelegate;
    this.storagePath = storagePath;
    this.fileWatchClient = fileWatchClient;
    this.notify = notify || null;
    this.withStorageLock =
      withStorageLock ||
      ((callback) => {
        const locks = globalThis.window?.navigator?.locks;
        return locks
          ? locks.request(
              `lumine-secrets:${path.resolve(this.storagePath).toLowerCase()}`,
              callback,
            )
          : callback();
      });
    this.emitter = new Emitter();
    this.entries = null; // Map<key, base64 ciphertext>, loaded on first use
    this.memory = new Map(); // session-only fallback when encryption is off
    this.encryptionAvailable = null;
    this.warned = false;
    this.watching = false;
    this.handleStorageChange = this.handleStorageChange.bind(this);
  }

  /**
   * @category Storing Secrets
   */

  /**
   * @public
   * @status extended
   *
   * Whether the operating system will encrypt what is stored.
   *
   * When it will not, secrets last for this session only. Worth checking before
   * telling the user that a token has been saved — the first call warns them
   * once on its own.
   *
   * @returns {Promise<Boolean>} resolving to a `Boolean`.
   * @category Encryption
   */
  async isEncryptionAvailable() {
    if (this.encryptionAvailable === true) return true;
    if (this.encryptionAvailable) return this.encryptionAvailable;

    const availability = (async () => {
      try {
        if (this._safeStorage) {
          const method =
            this._safeStorage.isAsyncEncryptionAvailable || this._safeStorage.isEncryptionAvailable;
          return Boolean(await method.call(this._safeStorage));
        }
        return Boolean(await this.applicationDelegate.invokeSafeStorage("isEncryptionAvailable"));
      } catch {
        return false;
      }
    })();

    this.encryptionAvailable = availability;
    const available = await availability;
    // A transient IPC/keyring failure must not condemn the whole window to
    // session-only storage. Cache success, but retry a failure next time.
    this.encryptionAvailable = available ? true : null;
    if (!available) this.warnUnavailable();
    return available;
  }

  warnUnavailable() {
    if (this.warned) return;
    this.warned = true;
    const message = "Secret storage encryption is unavailable";
    const description =
      "Secrets such as access tokens are kept only for this session and are not saved to disk.";
    if (this.notify) {
      this.notify(message, { description });
    } else {
      console.warn(`${message}. ${description}`);
    }
  }

  readEntries() {
    const entries = new Map();
    try {
      const parsed = JSON.parse(fs.readFileSync(this.storagePath, "utf8"));
      for (const key of Object.keys(parsed)) {
        if (typeof parsed[key] === "string") entries.set(key, parsed[key]);
      }
    } catch {
      // No store yet, or an unreadable/corrupt file: start empty.
    }
    return entries;
  }

  loadEntries({ reload = false } = {}) {
    if (this.entries && !reload) return this.entries;
    this.entries = this.readEntries();
    return this.entries;
  }

  persistEntries(entries = this.loadEntries()) {
    const object = {};
    for (const [key, value] of entries) object[key] = value;
    fs.mkdirSync(path.dirname(this.storagePath), { recursive: true });
    fs.writeFileSync(this.storagePath, JSON.stringify(object), { mode: 0o600 });
    this.entries = entries;
  }

  startWatching() {
    if (this.watching) return;
    this.watching = true;
    const watcher = this.fileWatchClient
      ? this.fileWatchClient.watchFile(this.storagePath)
      : watchFile(this.storagePath);
    this.watchSubscriptions = new CompositeDisposable(
      watcher,
      watcher.onDidChange(this.handleStorageChange),
      watcher.onDidInvalidate(this.handleStorageChange),
      watcher.onDidError((error) => {
        if (this.notify)
          this.notify("Unable to observe secret storage", {
            detail: `Path: ${this.storagePath}\n${error.message}`,
          });
        else console.error(error);
      }),
    );
    this.watchReady = watcher.ready;
    watcher.ready.then(
      () => {
        if (this.watching) this.handleStorageChange();
      },
      () => {},
    );
  }

  handleStorageChange() {
    const previous = this.entries || new Map();
    const current = this.readEntries();
    this.entries = current;
    const keys = new Set([...previous.keys(), ...current.keys()]);
    for (const key of keys) {
      if (previous.get(key) !== current.get(key)) this.emitter.emit("did-change", { key });
    }
  }

  /**
   * @public
   * @status essential
   *
   * Read a secret.
   *
   * @param {String} key - The `String` key it was stored under.
   * @returns {Promise<String|null>} that resolves to the `String` value, or to `null` when nothing is stored under the key or it can no longer be decrypted — which happens after the OS credential store is reset, or when this session has no encryption and an earlier one did.
   */
  async get(key) {
    if (!(await this.isEncryptionAvailable())) {
      return this.memory.has(key) ? this.memory.get(key) : null;
    }
    if (this.memory.has(key)) {
      const value = this.memory.get(key);
      await this.set(key, value);
      return value;
    }
    const ciphertext = this.loadEntries({ reload: true }).get(key);
    if (ciphertext == null) return null;
    try {
      let decrypted;
      if (this._safeStorage) {
        const buffer = Buffer.from(ciphertext, "base64");
        if (this._safeStorage.decryptStringAsync) {
          decrypted = await this._safeStorage.decryptStringAsync(buffer);
        } else {
          decrypted = { result: this._safeStorage.decryptString(buffer) };
        }
      } else {
        decrypted = await this.applicationDelegate.invokeSafeStorage("decrypt", ciphertext);
      }

      if (decrypted.replacementCiphertext) {
        await this.withStorageLock(async () => {
          const entries = this.loadEntries({ reload: true });
          // Do not let a re-encryption of the value we just read overwrite a
          // newer value written by another window while decryption was pending.
          if (entries.get(key) === ciphertext) {
            entries.set(key, decrypted.replacementCiphertext);
            this.persistEntries(entries);
          }
        });
      }
      return decrypted.result;
    } catch {
      return null;
    }
  }

  /**
   * @public
   * @status essential
   *
   * Store a secret.
   *
   * @param {String} key - The `String` key to store it under.
   * @param {String|null|undefined} value - The `String` to store. `null` or `undefined` deletes the key, as {@link #delete} would.
   * @returns {Promise<void>} that resolves once the value is written.
   */
  async set(key, value) {
    if (value == null) return this.delete(key);
    if (!(await this.isEncryptionAvailable())) {
      this.memory.set(key, String(value));
      this.emitter.emit("did-change", { key });
      return;
    }
    let ciphertext;
    if (this._safeStorage) {
      const encrypted = this._safeStorage.encryptStringAsync
        ? await this._safeStorage.encryptStringAsync(String(value))
        : this._safeStorage.encryptString(String(value));
      ciphertext = encrypted.toString("base64");
    } else {
      ciphertext = await this.applicationDelegate.invokeSafeStorage("encrypt", String(value));
    }
    await this.withStorageLock(async () => {
      const entries = this.loadEntries({ reload: true });
      entries.set(key, ciphertext);
      this.persistEntries(entries);
    });
    this.memory.delete(key);
    this.emitter.emit("did-change", { key });
  }

  /**
   * @public
   * @status public
   *
   * Forget a secret.
   *
   * Deleting a key that was never stored is not an error and emits nothing.
   *
   * @param {String} key - The `String` key to remove.
   * @returns {Promise<void>} that resolves once the key is gone.
   */
  async delete(key) {
    let changed = this.memory.delete(key);
    await this.withStorageLock(async () => {
      const entries = this.loadEntries({ reload: true });
      if (entries.delete(key)) {
        this.persistEntries(entries);
        changed = true;
      }
    });
    if (changed) this.emitter.emit("did-change", { key });
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status public
   *
   * Invoke the callback when a secret is stored or removed.
   *
   * The event names the key but never carries the value; read it with {@link #get}
   * if you need it.
   *
   * @param {Function} callback - called with an `Object`.
   * @param {String} callback.key - The `String` key that changed.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChange(callback) {
    this.startWatching();
    return this.emitter.on("did-change", callback);
  }

  dispose() {
    if (this.watching) {
      this.watchSubscriptions.dispose();
      this.watching = false;
    }
    this.emitter.dispose();
  }
}

module.exports = SecretStore;
