const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const ChildProcess = require("child_process");
const Registry = require("../../src/win-registry");
const path = require("path");
const winShell = require("../../src/win-shell");

// Regression coverage for the winreg replacement. The whole point of this module
// is to talk to reg.exe *without* `shell: true`, which Node deprecates (DEP0190)
// when arguments are passed as an array. Most specs stub execFile so they run on
// every CI platform; one Windows-only smoke test exercises the real reg.exe.

describe("win-registry", function () {
  describe("constructor", function () {
    it("rejects an unknown hive", function () {
      assert.throws(() => new Registry({ hive: "BOGUS", key: "\\x" }));
    });

    it("builds an unquoted reg path from hive and key", function () {
      const reg = new Registry({ hive: "HKCU", key: "\\Software\\Lumine" });
      assert.equal(reg.path, "HKCU\\Software\\Lumine");
    });
  });

  describe("when talking to reg.exe", function () {
    let execFileSpy;

    beforeEach(function (t) {
      execFileSpy = t.mock.method(ChildProcess, "execFile", () => {});
    });

    function lastCall() {
      return execFileSpy.mock.calls.at(-1).arguments;
    }

    it("never spawns with a shell (avoids DEP0190)", function () {
      execFileSpy.mock.mockImplementation((file, args, options, cb) => cb(null, ""));

      new Registry({ hive: "HKCU", key: "\\Software\\Lumine" }).keyExists(() => {});

      const [file, args, options] = lastCall();
      assert.ok(file.includes("reg.exe"));
      assert.equal(Array.isArray(args), true);
      assert.notEqual(options.shell, true);
      assert.equal(options.shell, undefined);
      assert.equal(options.windowsHide, true);
    });

    if (process.platform === "win32") {
      it("uses SystemRoot before windir instead of searching PATH", () => {
        const previousRoot = process.env.SystemRoot;
        const previousWindir = process.env.windir;
        try {
          process.env.SystemRoot = "C:\\Windows Root";
          process.env.windir = "C:\\Other Windows";
          execFileSpy.mock.mockImplementation((file, args, options, cb) => cb(null, ""));

          new Registry({ key: "\\Software\\Lumine" }).keyExists(() => {});

          assert.equal(lastCall()[0], path.join(process.env.SystemRoot, "System32", "reg.exe"));
          delete process.env.SystemRoot;
          new Registry({ key: "\\Software\\Lumine" }).keyExists(() => {});
          assert.equal(lastCall()[0], path.join(process.env.windir, "System32", "reg.exe"));
        } finally {
          if (previousRoot === undefined) delete process.env.SystemRoot;
          else process.env.SystemRoot = previousRoot;
          if (previousWindir === undefined) delete process.env.windir;
          else process.env.windir = previousWindir;
        }
      });
    }

    it("writes string values with literal quotes, spaces and shell placeholders", () => {
      execFileSpy.mock.mockImplementation((file, args, options, cb) => cb(null, ""));
      const value = '"C:\\Program Files\\Lumine\\lumine.exe" "%1" & %V';
      let result;

      new Registry({ key: "\\Software\\Lumine Test" }).setString("", value, (error) => {
        result = error;
      });

      assert.deepEqual(lastCall()[1], [
        "ADD",
        "HKLM\\Software\\Lumine Test",
        "/ve",
        "/t",
        "REG_SZ",
        "/d",
        value,
        "/f",
      ]);
      assert.notEqual(lastCall()[2].shell, true);
      assert.equal(lastCall()[2].windowsHide, true);
      assert.equal(result, null);
    });

    it("registers every application and context-menu value through the same writer", (t) => {
      execFileSpy.mock.mockImplementation((file, args, options, cb) => cb(null, ""));

      for (const option of [
        winShell.fileHandler,
        winShell.fileContextMenu,
        winShell.folderContextMenu,
        winShell.folderBackgroundContextMenu,
      ]) {
        execFileSpy.mock.resetCalls();
        const callback = t.mock.fn();
        option.register(callback);

        const writes = execFileSpy.mock.calls
          .map((call) => call.arguments)
          .filter(([, args]) => args[0] === "ADD");
        assert.equal(writes.length, option.parts.length);
        for (const [index, [file, args, options]] of writes.entries()) {
          const part = option.parts[index];
          assert.ok(file.includes("reg.exe"));
          assert.equal(options.windowsHide, true);
          assert.notEqual(options.shell, true);
          assert.equal(args[args.indexOf("/d") + 1], part.value);
        }
        assert.equal(callback.mock.callCount(), 1);
      }
    });

    it("reports registration failures without claiming success or deleting obsolete keys", (t) => {
      const error = Object.assign(new Error("access denied"), { code: 5 });
      execFileSpy.mock.mockImplementation((file, args, options, cb) => cb(error, ""));
      const callback = t.mock.fn();

      winShell.fileContextMenu.register(callback);

      assert.deepEqual(
        callback.mock.calls.map((call) => call.arguments),
        [[error]],
      );
      assert.equal(
        execFileSpy.mock.calls.map((call) => call.arguments).every(([, args]) => args[0] === "ADD"),
        true,
      );
    });

    it("queries the default value and parses it", function () {
      execFileSpy.mock.mockImplementation((file, args, options, cb) =>
        cb(null, "\r\nHKEY_CLASSES_ROOT\\.txt\r\n    (Default)    REG_SZ    txtfilelegacy\r\n\r\n"),
      );

      let result;
      new Registry({ hive: "HKCR", key: "\\.txt" }).get("", (err, item) => {
        result = { err, item };
      });

      assert.deepEqual(lastCall()[1], ["QUERY", "HKCR\\.txt", "/ve"]);
      assert.equal(result.err, null);
      assert.equal(result.item.type, "REG_SZ");
      assert.equal(result.item.value, "txtfilelegacy");
    });

    it("queries a named value", function () {
      execFileSpy.mock.mockImplementation((file, args, options, cb) =>
        cb(null, "\r\nHKEY_CURRENT_USER\\X\r\n    Hidden    REG_DWORD    0x1\r\n\r\n"),
      );

      let result;
      new Registry({ hive: "HKCU", key: "\\X" }).get("Hidden", (err, item) => {
        result = { err, item };
      });

      assert.deepEqual(lastCall()[1], ["QUERY", "HKCU\\X", "/v", "Hidden"]);
      assert.equal(result.item.name, "Hidden");
      assert.equal(result.item.value, "0x1");
    });

    it("reports a missing value as null with the error forwarded", function () {
      const err = new Error("not found");
      err.code = 1;
      execFileSpy.mock.mockImplementation((file, args, options, cb) => cb(err, ""));

      let result;
      new Registry({ hive: "HKCU", key: "\\Missing" }).get("", (e, item) => {
        result = { e, item };
      });

      assert.equal(result.e, err);
      assert.equal(result.item, null);
    });

    it("maps exit code 1 to keyExists=false", function () {
      const err = new Error("not found");
      err.code = 1;
      execFileSpy.mock.mockImplementation((file, args, options, cb) => cb(err));

      let result;
      new Registry({ hive: "HKCU", key: "\\Missing" }).keyExists((e, exists) => {
        result = { e, exists };
      });

      assert.equal(result.e, null);
      assert.equal(result.exists, false);
    });

    it("reports keyExists=true when reg.exe succeeds", function () {
      execFileSpy.mock.mockImplementation((file, args, options, cb) => cb(null, "some output"));

      let result;
      new Registry({ hive: "HKLM", key: "\\SOFTWARE" }).keyExists((e, exists) => {
        result = { e, exists };
      });

      assert.equal(result.exists, true);
    });

    it("deletes a key with DELETE /f", function () {
      execFileSpy.mock.mockImplementation((file, args, options, cb) => cb(null, ""));

      let called = false;
      new Registry({ hive: "HKCU", key: "\\Gone" }).destroy(() => {
        called = true;
      });

      assert.deepEqual(lastCall()[1], ["DELETE", "HKCU\\Gone", "/f"]);
      assert.equal(called, true);
    });
  });

  if (process.platform === "win32") {
    describe("against the real registry (win32)", function () {
      it("round-trips a literal command in an isolated registry key", async () => {
        const key = new Registry({
          hive: "HKCU",
          key: `\\Software\\LumineTests\\Registry-${process.pid}-${Date.now()}`,
        });
        const value = '"C:\\Program Files\\Lumine\\lumine.exe" "%1" & %V';
        try {
          await new Promise((resolve, reject) =>
            key.setString("", value, (error) => (error ? reject(error) : resolve())),
          );
          const item = await new Promise((resolve, reject) =>
            key.get("", (error, item) => (error ? reject(error) : resolve(item))),
          );
          assert.equal(item.value, value);
        } finally {
          await new Promise((resolve, reject) =>
            key.destroy((error) => (error ? reject(error) : resolve())),
          );
        }
      });

      it("reports a well-known key as existing and a bogus one as missing", async function () {
        const exists = await new Promise((resolve, reject) =>
          new Registry({ hive: "HKLM", key: "\\SOFTWARE\\Microsoft" }).keyExists((err, e) =>
            err ? reject(err) : resolve(e),
          ),
        );
        assert.equal(exists, true);

        const missing = await new Promise((resolve, reject) =>
          new Registry({ hive: "HKCU", key: "\\Software\\LumineNoSuchKey_ZZZ" }).keyExists(
            (err, e) => (err ? reject(err) : resolve(e)),
          ),
        );
        assert.equal(missing, false);
      });
    });
  }
});
