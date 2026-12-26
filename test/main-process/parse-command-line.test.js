const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const parseCommandLine = require("../../src/app/cli/parse-arguments");

describe("parseCommandLine", () => {
  // `LUMINE_DEV_MODE` forces dev mode regardless of arguments, so a developer
  // who exports it persistently would otherwise see every `devMode` assertion
  // here answer for their shell instead of for the arguments under test. Start
  // each spec from an unset variable and hand the real one back afterwards.
  let originalDevMode;

  beforeEach(() => {
    originalDevMode = process.env.LUMINE_DEV_MODE;
    delete process.env.LUMINE_DEV_MODE;
  });

  afterEach(() => {
    if (originalDevMode === undefined) {
      delete process.env.LUMINE_DEV_MODE;
    } else {
      process.env.LUMINE_DEV_MODE = originalDevMode;
    }
  });

  describe("when --uri-handler is not passed", () => {
    it("parses arguments as normal", () => {
      const args = parseCommandLine([
        "-d",
        "--safe",
        "--test",
        "/some/path",
        "lumine://test/url",
        "lumine://other/url",
      ]);
      assert.equal(args.devMode, true);
      assert.equal(args.safeMode, true);
      assert.equal(args.test, true);
      assert.deepEqual(args.urlsToOpen, ["lumine://test/url", "lumine://other/url"]);
      assert.deepEqual(args.pathsToOpen, ["/some/path"]);
    });

    it("opens file URLs and paths with spaces from a desktop launcher", () => {
      const file = path.resolve("directory with spaces", "notes # 100%.txt");
      const folder = path.resolve("other directory");
      const plainPath = "another directory/plain path.txt";
      const args = parseCommandLine([
        "--new-window",
        pathToFileURL(file).href,
        pathToFileURL(folder).href,
        plainPath,
        "lumine://test/url",
      ]);

      assert.equal(args.newWindow, true);
      assert.deepEqual(args.pathsToOpen, [file, folder, plainPath]);
      assert.deepEqual(args.urlsToOpen, ["lumine://test/url"]);
    });

    it("reports malformed file URLs and processes the remaining arguments", (t) => {
      const invalid = `${pathToFileURL(path.resolve("invalid")).href}%2Ffile`;
      const logError = t.mock.method(console, "error", () => {});
      const args = parseCommandLine([invalid, "plain path.txt"]);

      assert.deepEqual(args.pathsToOpen, ["plain path.txt"]);
      assert.strictEqual(logError.mock.callCount(), 1);
      assert.ok(logError.mock.calls.at(-1).arguments[0].includes(invalid));
    });

    // The "underscore flag" with no "non-flag argument" after it
    // is the minimal reproducer for the macOS Gatekeeper startup bug.
    // By default, it causes the addition of boolean "true"s into yargs' "non-flag argument" array: `argv._`
    // Whereas we do string-only operations on these arguments, expecting them to be paths or URIs.
    describe("and --_ or -_ are passed", () => {
      it("does not attempt to parse booleans as paths or URIs", () => {
        const args = parseCommandLine([
          "--_",
          "/some/path",
          "-_",
          "-_",
          "some/other/path",
          "lumine://test/url",
          "--_",
          "lumine://other/url",
          "-_",
          "./another-path.file",
          "-_",
          "-_",
          "-_",
        ]);
        assert.deepEqual(args.urlsToOpen, ["lumine://test/url", "lumine://other/url"]);
        assert.deepEqual(args.pathsToOpen, [
          "/some/path",
          "some/other/path",
          "./another-path.file",
        ]);
      });
    });

    describe("and a numeric name is passed as an argument", () => {
      it("preserves numeric file and directory names", () => {
        const args = parseCommandLine([
          "43",
          "/some/path",
          "22",
          "97",
          "some/other/path",
          "lumine://test/url",
          "885",
          "lumine://other/url",
          "42",
          "./another-path.file",
        ]);
        assert.deepEqual(args.urlsToOpen, ["lumine://test/url", "lumine://other/url"]);
        assert.deepEqual(args.pathsToOpen, [
          "43",
          "/some/path",
          "22",
          "97",
          "some/other/path",
          "885",
          "42",
          "./another-path.file",
        ]);
      });
    });

    it("preserves option-like and numeric names after --", () => {
      const args = parseCommandLine(["--", "-psn_project", "--safe", "43", "-43"]);

      assert.deepEqual(args.pathsToOpen, ["-psn_project", "--safe", "43", "-43"]);
      assert.equal(args.safeMode, undefined);
    });
  });

  describe("when --uri-handler is passed", () => {
    it("ignores other arguments and limits to one URL", () => {
      const args = parseCommandLine([
        "-d",
        "--uri-handler",
        "--safe",
        "--test",
        "/some/path",
        pathToFileURL(path.resolve("not a protocol target.txt")).href,
        "lumine://test/url",
        "lumine://other/url",
      ]);
      assert.equal(args.devMode, undefined);
      assert.equal(args.safeMode, undefined);
      assert.equal(args.test, undefined);
      assert.deepEqual(args.urlsToOpen, ["lumine://test/url"]);
      assert.deepEqual(args.pathsToOpen, []);
    });

    it("ignores numeric names without failing to open the URL", () => {
      const args = parseCommandLine(["--uri-handler", "43", "lumine://test/url"]);

      assert.deepEqual(args.urlsToOpen, ["lumine://test/url"]);
      assert.deepEqual(args.pathsToOpen, []);
    });
  });

  describe("when LUMINE_DEV_MODE is set", () => {
    it("enables development mode without --dev", () => {
      process.env.LUMINE_DEV_MODE = "1";

      const args = parseCommandLine([]);

      assert.equal(args.devMode, true);
    });

    // The variable is the developer's own machine-wide choice and a URL cannot
    // reach it, so `--uri-handler` sanitizing the arguments is not a reason to
    // ignore it: a developer who opted into dev mode wants their `lumine://` URLs
    // to land in the dev instance too.
    it("still applies under --uri-handler, which only strips arguments", () => {
      process.env.LUMINE_DEV_MODE = "1";

      const args = parseCommandLine(["--uri-handler", "lumine://test/url"]);

      assert.equal(args.devMode, true);
      assert.deepEqual(args.urlsToOpen, ["lumine://test/url"]);
    });

    it("takes precedence over --no-dev", () => {
      process.env.LUMINE_DEV_MODE = "1";

      const args = parseCommandLine(["--no-dev"]);

      assert.equal(args.devMode, true);
    });

    it("does not enable development mode for other values", () => {
      process.env.LUMINE_DEV_MODE = "0";

      const args = parseCommandLine([]);

      assert.equal(args.devMode, undefined);
    });
  });

  describe('when evil macOS Gatekeeper flag "-psn_0_[six or seven digits here]" is passed', () => {
    it('ignores any arguments starting with "-psn_"', () => {
      const getPsnFlag = () => {
        return `-psn_0_${Math.floor(Math.random() * 10_000_000)}`;
      };
      const args = parseCommandLine([
        getPsnFlag(),
        "/some/path",
        getPsnFlag(),
        getPsnFlag(),
        "some/other/path",
        "lumine://test/url",
        getPsnFlag(),
        "lumine://other/url",
        '-psn_ Any argument starting with "-psn_" should be ignored, even this one.',
        "./another-path.file",
      ]);
      assert.deepEqual(args.urlsToOpen, ["lumine://test/url", "lumine://other/url"]);
      assert.deepEqual(args.pathsToOpen, ["/some/path", "some/other/path", "./another-path.file"]);
    });
  });

  describe("package-management commands", () => {
    it("parses --install", () => {
      const args = parseCommandLine(["--install", "owner/repo"]);
      assert.deepEqual(args.packageCommand, { name: "install", arg: "owner/repo", dev: false });
      assert.deepEqual(args.pathsToOpen, []);
    });

    it("parses --uninstall", () => {
      const args = parseCommandLine(["--uninstall", "my-package"]);
      assert.deepEqual(args.packageCommand, { name: "uninstall", arg: "my-package", dev: false });
    });

    it("parses --list", () => {
      const args = parseCommandLine(["--list"]);
      assert.deepEqual(args.packageCommand, { name: "list", arg: null, dev: false });
    });

    it("parses --link with --dev", () => {
      const args = parseCommandLine(["--link", "/some/path", "--dev"]);
      assert.deepEqual(args.packageCommand, { name: "link", arg: "/some/path", dev: true });
    });

    it("defaults --link to the current directory", () => {
      const args = parseCommandLine(["--link"]);
      assert.deepEqual(args.packageCommand, { name: "link", arg: ".", dev: false });
    });

    it("keeps package commands headless when their required argument is missing", () => {
      for (const name of ["install", "uninstall", "unlink"]) {
        const args = parseCommandLine([`--${name}`]);

        assert.deepEqual(args.packageCommand, { name, arg: null, dev: false });
        assert.deepEqual(args.pathsToOpen, []);
      }
    });

    it("parses --unlink", () => {
      const args = parseCommandLine(["--unlink", "my-package"]);
      assert.deepEqual(args.packageCommand, { name: "unlink", arg: "my-package", dev: false });
    });

    it("is null for a normal launch", () => {
      const args = parseCommandLine(["/some/path"]);
      assert.equal(args.packageCommand, null);
    });
  });
});
