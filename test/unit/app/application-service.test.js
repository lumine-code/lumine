const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const ApplicationService = require("../../../src/app/renderer/application-service");
const getWindowLoadSettings = require("../../../src/platform/get-window-load-settings");

describe("ApplicationService", () => {
  let delegate;
  let service;

  beforeEach((t) => {
    getWindowLoadSettings.set({
      appPaths: { userData: "C:\\Lumine", temp: "C:\\Temp" },
      appLocale: "pl-PL",
    });
    delegate = {
      invokeApp: t.mock.fn(async () => {}),
    };
    service = new ApplicationService(delegate);
  });

  afterEach(() => getWindowLoadSettings.reset());

  it("reads application paths and locale synchronously from bootstrap state", () => {
    assert.equal(service.getPath("userData"), "C:\\Lumine");
    assert.equal(service.getLocale(), "pl-PL");
    assert.throws(() => service.getPath("not-supported"), /Unsupported application path/);
  });

  it("addresses local media without inspecting the filesystem or invoking the main process", () => {
    const path = require("node:path");
    const file = path.resolve("image #1% ♫.png");
    for (const source of [
      file,
      path.resolve("a?b = żółć & +,c.jpg"),
      path.resolve("a/other.png"),
    ]) {
      const url = new URL(service.getMediaURL(source));
      assert.equal(url.href, service.getMediaURL(source));
      assert.equal(url.search, "");
      assert.equal(url.hash, "");
    }
    assert.throws(() => service.getMediaURL("../relative.png"), /absolute/);
    assert.throws(() => service.getMediaURL(file + "\0"), /absolute/);
    assert.equal(delegate.invokeApp.mock.callCount(), 0);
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
