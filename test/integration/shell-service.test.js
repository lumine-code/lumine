const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../spec/helpers/mock-results");
const { isDeepStrictEqual } = require("node:util");
const ShellService = require("../../src/shell-service");
const path = require("path");

describe("ShellService", () => {
  it("reports a missing path from the main process without opening a system dialog", async () => {
    const missingPath = path.join(lumine.getConfigDirPath(), "missing-shell-path-not-present");

    await assert.rejects(lumine.shell.openPath(missingPath), { code: "ENOENT" });
  });

  it("routes an application executable and literal arguments through the delegate", async (t) => {
    const delegate = {
      openApplication: t.mock.fn(mockResults.returns(Promise.resolve(42))),
    };
    const service = new ShellService(delegate);
    const args = ["a file.gra", "&literal", ""];
    const options = { cwd: "/project" };

    assert.equal(await service.openApplication("/applications/wingraf", args, options), 42);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        delegate.openApplication.mock.calls,
        ["/applications/wingraf", args, options],
      ),
    );
    await service.openApplication("/applications/wingraf");
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        delegate.openApplication.mock.calls,
        ["/applications/wingraf", [], {}],
      ),
    );
  });

  it("preserves application startup failures", async () => {
    const error = { message: "Application does not exist", code: "ENOENT" };
    const service = new ShellService({ openApplication: () => Promise.reject(error) });

    await assert.rejects(
      service.openApplication("/missing/application"),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
  });

  it("reports real main-process startup failures through the public shell service", async () => {
    const missingApplication = path.join(
      lumine.getConfigDirPath(),
      "missing-application-executable-not-present",
      "app.exe",
    );

    await assert.rejects(lumine.shell.openApplication(missingApplication), { code: "ENOENT" });
    await assert.rejects(lumine.shell.openApplication("relative.exe"), {
      message: "executablePath must be an absolute path",
    });
  });
});
