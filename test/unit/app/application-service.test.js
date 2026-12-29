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

  it("addresses only absolute media paths without making a synchronous filesystem or IPC request", () => {
    const path = require("node:path");
    const { mediaPath } = require("../../../src/app/media-url");
    getWindowLoadSettings.set({ mediaKey: "test-window" });
    const file = path.resolve("image #1% ♫.png");
    for (const source of [
      file,
      path.resolve("a?b = żółć & +,c.jpg"),
      path.resolve("a/other.png"),
    ]) {
      const url = service.getMediaURL(source);
      assert.match(url, /^lumine-media:\/\/local\/[\w-]+\/[\w-]+$/);
      assert.equal(mediaPath(new URL(url + "?v=1#view"), "test-window"), source);
      assert.equal(mediaPath(new URL(url), "other-window"), null);
      assert.equal(mediaPath(new URL(url.replace("://local/", "://other/")), "test-window"), null);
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
