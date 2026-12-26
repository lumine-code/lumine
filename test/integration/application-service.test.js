const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../spec/helpers/mock-results");
const ApplicationService = require("../../src/application-service");
const getWindowLoadSettings = require("../../src/get-window-load-settings");

describe("ApplicationService", () => {
  const bootstrapSettings = getWindowLoadSettings();
  let delegate;
  let service;

  beforeEach((t) => {
    getWindowLoadSettings.set({
      appPaths: { userData: "C:\\Lumine", temp: "C:\\Temp" },
      appLocale: "pl-PL",
    });
    delegate = {
      invokeApp: t.mock.fn(mockResults.returns(Promise.resolve())),
    };
    service = new ApplicationService(delegate);
  });

  afterEach(() => getWindowLoadSettings.set(bootstrapSettings));

  it("reads application paths and locale synchronously from bootstrap state", () => {
    assert.equal(service.getPath("userData"), "C:\\Lumine");
    assert.equal(service.getLocale(), "pl-PL");
    assert.throws(() => service.getPath("not-supported"), /Unsupported application path/);
  });

  it("maps asynchronous application operations to fixed actions", async () => {
    await service.getUserDefault("AppleActionOnDoubleClick", "string");
    await service.isDefaultProtocolClient("lumine", "lumine.exe", ["--open"]);
    await service.setAsDefaultProtocolClient("lumine", "lumine.exe", ["--open"]);
    await service.getFileIcon("C:\\file.txt", { size: "normal" });
    await service.getAccentColor();
    await service.printToPDF("<html></html>", "C:\\out.pdf", { landscape: true });
    await service.printToPDF("<html></html>", "C:\\out.pdf");
    await service.restart();

    assert.deepEqual(
      delegate.invokeApp.mock.calls.map((call) => call.arguments),
      [
        ["getUserDefault", "AppleActionOnDoubleClick", "string"],
        ["isDefaultProtocolClient", "lumine", "lumine.exe", ["--open"]],
        ["setAsDefaultProtocolClient", "lumine", "lumine.exe", ["--open"]],
        ["getFileIcon", "C:\\file.txt", { size: "normal" }],
        ["getAccentColor"],
        ["printToPDF", "<html></html>", "C:\\out.pdf", { landscape: true }],
        // Options are optional, and the main process is never handed `undefined`
        // where it validates an object.
        ["printToPDF", "<html></html>", "C:\\out.pdf", {}],
        ["restart"],
      ],
    );
  });
});
