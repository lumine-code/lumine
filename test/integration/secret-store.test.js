const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { constant } = require("@lumine-code/underscore-plus");
const fs = require("fs");
const path = require("path");

const temp = require("@lumine-code/fs-temp").track();

const SecretStore = require("../../src/secret-store");

// A stand-in for Electron's safeStorage that "encrypts" by prefixing, so the
// spec never depends on the OS keyring (unavailable on headless CI) and never
// touches the user's real secret store.
function fakeSafeStorage(available = true) {
  return {
    available,
    isEncryptionAvailable() {
      return this.available;
    },
    encryptString(value) {
      return Buffer.from(`enc:${value}`, "utf8");
    },
    decryptString(buffer) {
      return buffer.toString("utf8").replace(/^enc:/, "");
    },
  };
}

describe("SecretStore", () => {
  let storagePath;

  beforeEach(() => {
    storagePath = path.join(temp.mkdirSync("secret-store"), "secret-store.json");
  });

  it("encrypts, persists, and reads back a secret", async () => {
    const safeStorage = fakeSafeStorage(true);
    const store = new SecretStore({ safeStorage, storagePath });

    await store.set("gh:token", "hunter2");
    assert.equal(await store.get("gh:token"), "hunter2");

    // On disk it is ciphertext, not the plaintext value.
    assert.ok(!fs.readFileSync(storagePath, "utf8").includes("hunter2"));

    // A fresh store over the same file decrypts it.
    const reopened = new SecretStore({ safeStorage, storagePath });
    assert.equal(await reopened.get("gh:token"), "hunter2");
  });

  it("returns null for a missing key and after delete", async () => {
    const store = new SecretStore({ safeStorage: fakeSafeStorage(), storagePath });

    assert.equal(await store.get("absent"), null);
    await store.set("k", "v");
    await store.delete("k");
    assert.equal(await store.get("k"), null);
  });

  it("emits did-change on set and delete", async () => {
    const store = new SecretStore({ safeStorage: fakeSafeStorage(), storagePath });
    const changed = [];
    store.onDidChange(({ key }) => changed.push(key));

    await store.set("a", "1");
    await store.delete("a");
    assert.deepEqual(changed, ["a", "a"]);
    store.dispose();
  });

  it("keeps secrets in session-only memory and warns once when encryption is unavailable", async () => {
    const warnings = [];
    const store = new SecretStore({
      safeStorage: fakeSafeStorage(false),
      storagePath,
      notify: (message, options) => warnings.push({ message, ...options }),
    });

    await store.set("k", "v");
    assert.equal(await store.get("k"), "v"); // usable within the session
    assert.equal(fs.existsSync(storagePath), false); // never written to disk

    await store.get("other"); // a second operation must not warn again
    assert.deepEqual(warnings, [
      {
        message: "Secret storage encryption is unavailable",
        description:
          "Secrets such as access tokens are kept only for this session and are not saved to disk.",
      },
    ]);
  });

  it("reports watcher diagnostics as literal details under a concise summary", (t) => {
    const callbacks = new Map();
    const subscription = { dispose() {} };
    const watcher = {
      ready: Promise.resolve(),
      dispose() {},
      onDidChange: () => subscription,
      onDidInvalidate: () => subscription,
      onDidError: (callback) => {
        callbacks.set("error", callback);
        return subscription;
      },
    };
    const notify = t.mock.fn();
    const store = new SecretStore({
      storagePath,
      notify,
      fileWatchClient: { watchFile: () => watcher },
    });
    store.startWatching();
    const error = new Error("Cannot watch [settings] _cache");
    callbacks.get("error")(error);

    assert.deepEqual(
      notify.mock.calls.map((call) => call.arguments),
      [
        [
          "Unable to observe secret storage",
          {
            detail: `Path: ${storagePath}\n${error.message}`,
          },
        ],
      ],
    );
    store.dispose();
  });

  it("retries native encryption and persists a session value after a transient failure", async () => {
    const safeStorage = fakeSafeStorage(false);
    const store = new SecretStore({ safeStorage, storagePath });

    await store.set("k", "v");
    assert.equal(fs.existsSync(storagePath), false);

    safeStorage.available = true;
    assert.equal(await store.get("k"), "v");
    const reopened = new SecretStore({ safeStorage, storagePath });
    assert.equal(await reopened.get("k"), "v");
  });

  it("reloads other windows' entries before writing", async () => {
    const safeStorage = fakeSafeStorage();
    const first = new SecretStore({ safeStorage, storagePath });
    const second = new SecretStore({ safeStorage, storagePath });

    await first.set("a", "one");
    assert.equal(await second.get("a"), "one");
    await first.set("b", "two");
    await second.set("c", "three");

    const reopened = new SecretStore({ safeStorage, storagePath });
    assert.equal(await reopened.get("a"), "one");
    assert.equal(await reopened.get("b"), "two");
    assert.equal(await reopened.get("c"), "three");
  });

  it("emits changes written by another window", async () => {
    const safeStorage = fakeSafeStorage();
    const first = new SecretStore({ safeStorage, storagePath });
    const second = new SecretStore({ safeStorage, storagePath });
    const externalChange = new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("external secret change timed out")),
        2_000,
      );
      second.onDidChange(({ key }) => {
        clearTimeout(timeout);
        resolve(key);
      });
    });
    assert.equal(await second.get("shared"), null);

    await first.set("shared", "value");

    assert.equal(await externalChange, "shared");
    assert.equal(await second.get("shared"), "value");
    first.dispose();
    second.dispose();
  });

  it("uses the asynchronous safe-storage contract and persists replacement ciphertext", async (t) => {
    let encryptedValue = "enc:first";
    const safeStorage = {
      isAsyncEncryptionAvailable: t.mock.fn(constant(Promise.resolve(true))),
      encryptStringAsync: t.mock.fn(async (value) => {
        encryptedValue = `enc:${value}:new`;
        return Buffer.from(encryptedValue);
      }),
      decryptStringAsync: t.mock.fn(
        constant(
          Promise.resolve({
            result: "first",
            replacementCiphertext: Buffer.from("enc:first:new").toString("base64"),
          }),
        ),
      ),
    };
    const store = new SecretStore({ safeStorage, storagePath });
    store.entries = new Map([["key", Buffer.from("enc:first").toString("base64")]]);
    store.persistEntries();

    assert.equal(await store.isEncryptionAvailable(), true);
    assert.equal(await store.get("key"), "first");
    assert.equal(
      JSON.parse(fs.readFileSync(storagePath, "utf8")).key,
      Buffer.from("enc:first:new").toString("base64"),
    );
    assert.equal(encryptedValue, "enc:first");
  });

  it("returns null when asynchronous decryption fails", async () => {
    const safeStorage = {
      isAsyncEncryptionAvailable: async () => true,
      decryptStringAsync: async () => {
        throw new Error("credential store was reset");
      },
    };
    const store = new SecretStore({ safeStorage, storagePath });
    store.entries = new Map([["key", Buffer.from("bad").toString("base64")]]);
    assert.equal(await store.get("key"), null);
  });
});
