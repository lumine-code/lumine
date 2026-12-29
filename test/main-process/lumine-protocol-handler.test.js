const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const originalFs = require("original-fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { BrowserWindow, session } = require("electron");
const LumineProtocolHandler = require("../../src/app/main/lumine-protocol-handler");
const { mediaURL } = require("../../src/app/media-url");

describe("Window package resources", () => {
  let directory, windows, handlers;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-resource-spec-"));
    packageRoot("static", { "index.html": "<!doctype html><title>Editor</title>" });
    packageRoot("resources/app-icons", { "icon.txt": "icon" });
    windows = [];
    handlers = [];
  });

  afterEach(() => {
    for (const window of windows) window.destroy();
    for (const handler of handlers) handler.dispose();
    assert.strictEqual(fs.realpathSync(path.dirname(directory)), fs.realpathSync(os.tmpdir()));
    assert.equal(path.basename(directory).startsWith("lumine-resource-spec-"), true);
    originalFs.rmSync(directory, { recursive: true });
  });

  function packageRoot(dirname, contents) {
    const root = path.join(directory, dirname);
    fs.mkdirSync(root, { recursive: true });
    for (const [name, value] of Object.entries(contents))
      fs.writeFileSync(path.join(root, name), value);
    return root;
  }

  function createHandler(options = {}) {
    const ses = session.fromPartition(`lumine-resources-${crypto.randomUUID()}`, { cache: false });
    const handler = new LumineProtocolHandler({
      session: ses,
      assetsPath: path.join(directory, "assets"),
      resourcePath: directory,
      ...options,
    });
    handlers.push(handler);
    return handler;
  }

  function publish(handler, name, root, owner = crypto.randomUUID()) {
    handler.updatePackage({ generation: handler.generation, action: "add", name, root, owner });
    return owner;
  }

  async function renderer(handler) {
    const window = new BrowserWindow({
      show: false,
      webPreferences: { session: handler.session, offscreen: true },
    });
    windows.push(window);
    await window.loadURL("lumine-app://editor/static/index.html");
    return (url, options = {}) =>
      window.webContents.executeJavaScript(
        `fetch(${JSON.stringify(url)}, ${JSON.stringify(options)}).then(async response => ({ status: response.status, text: await response.text(), type: response.headers.get('content-type') })).catch(() => null)`,
      );
  }

  it("isolates the editor and serves just its static files and app icons", async () => {
    const handler = createHandler();
    const read = await renderer(handler);
    const contents = windows.at(-1).webContents;
    assert.equal(await contents.executeJavaScript("crossOriginIsolated"), true);
    const root = "lumine-app://editor";
    assert.equal((await read(root + "/resources/app-icons/icon.txt")).text, "icon");
    packageRoot("src", { "private.txt": "not a static resource" });
    for (const url of [
      root + "/src/private.txt",
      root + "/static/../src/private.txt",
      root + "/static/..%2fsrc%2fprivate.txt",
      root + "/static/",
      "lumine-app://other/static/index.html",
    ])
      assert.equal(await read(url), null, url);
    assert.equal(await read(root + "/static/index.html", { method: "POST" }), null);
    assert.ok(handler.session.protocol.getSource("lumine-app"));
  });

  it("switches native roots on a development restart and can return to the original", async () => {
    const handler = createHandler();
    await renderer(handler);
    const window = windows.at(-1);
    const other = path.join(directory, "checkout");
    packageRoot("checkout/static", { "index.html": "<!doctype html><title>Checkout</title>" });
    packageRoot("checkout/resources/app-icons", {});
    for (const [root, title] of [
      [other, "Checkout"],
      [directory, "Editor"],
    ]) {
      handler.setApplicationRoot(root);
      await window.loadURL("lumine-app://editor/static/index.html");
      assert.deepEqual(
        await window.webContents.executeJavaScript("[document.title, crossOriginIsolated]"),
        [title, true],
      );
    }
  });

  it("renders local media with anonymous CORS and rejects a different path, window or generation", async () => {
    const root = packageRoot("media", {
      "żółć #1%.svg":
        '<svg xmlns="http://www.w3.org/2000/svg" width="7" height="3"><rect width="7" height="3" fill="red"/></svg>',
      "other.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="4"/>',
    });
    const handler = createHandler();
    await renderer(handler);
    const first = windows.at(-1);
    const url = mediaURL(path.join(root, "żółć #1%.svg"), handler.mediaKey);
    const other = mediaURL(path.join(root, "other.svg"), handler.mediaKey);
    const decode = (window, src) =>
      window.webContents.executeJavaScript(`(async () => {
      const image = new Image();
      image.crossOrigin = "anonymous";
      image.src = ${JSON.stringify(src)};
      try { await image.decode(); } catch { return null; }
      const context = document.createElement('canvas').getContext('2d');
      context.drawImage(image, 0, 0);
      return [image.naturalWidth, image.naturalHeight, ...context.getImageData(0,0,1,1).data];
    })()`);
    assert.deepEqual(await decode(first, url + "?v=1#view"), [7, 3, 255, 0, 0, 255]);
    assert.equal(
      await decode(first, url.slice(0, url.lastIndexOf("/")) + other.slice(other.lastIndexOf("/"))),
      null,
    );
    await renderer(createHandler());
    assert.equal(await decode(windows.at(-1), url), null);
    handler.beginGeneration();
    assert.equal(await decode(first, url), null);
    assert.deepEqual(
      await decode(first, mediaURL(path.join(root, "other.svg"), handler.mediaKey)),
      [9, 4, 0, 0, 0, 0],
    );
  });

  it("passes media ranges through and refuses untrusted initiators and retired requests", async () => {
    const handler = createHandler();
    const root = packageRoot("media", { "recording.wav": "0123456789" });
    const file = path.join(root, "recording.wav");
    const url = mediaURL(file, handler.mediaKey);
    const request = {
      url,
      initiatorOrigin: "lumine-app://editor",
      method: "GET",
      headers: new Headers({ Range: "bytes=2-5" }),
    };
    for (const [range, text, bounds] of [
      ["2-5", "2345", "2-5"],
      ["6-", "6789", "6-9"],
      ["-3", "789", "7-9"],
      ["7-20", "789", "7-9"],
    ]) {
      request.headers.set("Range", "bytes=" + range);
      const response = await handler.handleRequest(request);
      assert.equal(response.status, 206);
      assert.equal(response.headers.get("Content-Range"), "bytes " + bounds + "/10");
      assert.equal(await response.text(), text);
    }
    for (const invalid of ["12-13", "5-1", "-", "-0", "0-1,4-5"]) {
      request.headers.set("Range", "bytes=" + invalid);
      const response = await handler.handleRequest(request);
      assert.equal(response.status, 416);
      assert.equal(response.headers.get("Content-Range"), "bytes */10");
    }
    request.headers.set("Range", "bytes=2-5");
    for (const initiatorOrigin of [
      undefined,
      "null",
      "file://",
      "lumine-app://other",
      "https://example.com",
    ])
      assert.equal((await handler.handleRequest({ ...request, initiatorOrigin })).type, "error");
    assert.equal((await handler.handleRequest({ ...request, method: "POST" })).type, "error");
    const pending = handler.handleRequest(request);
    handler.beginGeneration();
    assert.equal((await pending).type, "error");
  });

  it("reads small images directly and relays large images, HEAD and byte ranges", async (t) => {
    const handler = createHandler();
    const limit = 128 * 1024;
    const root = packageRoot("images", {
      "small.PNG": Buffer.alloc(limit, 67),
      "large.png": Buffer.alloc(limit + 1, 68),
    });
    const fetch = t.mock.method(handler.session, "fetch");
    const request = (name, method = "GET", headers) =>
      handler.handleRequest({
        url: mediaURL(path.join(root, name), handler.mediaKey),
        method,
        headers: new Headers(headers),
        initiatorOrigin: "lumine-app://editor",
      });

    const small = await request("small.PNG");
    assert.equal(small.status, 200);
    assert.equal(small.headers.get("content-type"), "image/png");
    assert.equal(small.headers.get("content-length"), String(limit));
    assert.equal(small.headers.get("access-control-allow-origin"), "lumine-app://editor");
    assert.equal(small.headers.get("cache-control"), "no-store");
    assert.equal(await small.text(), "C".repeat(limit));
    assert.equal(fetch.mock.callCount(), 0);

    const partial = await request("small.PNG", "GET", { Range: "bytes=0-2" });
    assert.equal(partial.status, 206);
    assert.equal(await partial.text(), "CCC");
    assert.equal(await (await request("small.PNG", "HEAD")).text(), "");
    assert.equal(await (await request("large.png")).text(), "D".repeat(limit + 1));
    assert.equal(fetch.mock.callCount(), 3);
  });

  it("relays excess thumbnails while direct reads are in flight and releases every slot", async (t) => {
    const handler = createHandler();
    const file = path.join(packageRoot("tiles", { "icon.png": "tile" }), "icon.png");
    const url = mediaURL(file, handler.mediaKey);
    const read = async () => {
      const response = await handler.handleRequest({
        url,
        method: "GET",
        headers: new Headers(),
        initiatorOrigin: "lumine-app://editor",
      });
      assert.equal(await response.text(), "tile");
    };
    const fetch = t.mock.method(handler.session, "fetch");
    const gate = Promise.withResolvers();
    const open = fs.promises.open;
    let direct = 0;
    t.mock.method(fs.promises, "open", async (name, ...args) => {
      if (name === file && ++direct <= 32) await gate.promise;
      return open(name, ...args);
    });
    const pending = Array.from({ length: 33 }, read);
    try {
      await Promise.race(pending);
      assert.equal(direct, 32);
      assert.equal(fetch.mock.callCount(), 1);
    } finally {
      gate.resolve();
      await Promise.all(pending);
    }
    await read();
    assert.equal(direct, 33);
    assert.equal(fetch.mock.callCount(), 1);
  });

  it("never sends a truncated thumbnail or a response from a retired image request", async (t) => {
    const handler = createHandler();
    const file = path.join(packageRoot("images", { "changing.png": "old" }), "changing.png");
    const read = () =>
      handler.handleRequest({
        url: mediaURL(file, handler.mediaKey),
        method: "GET",
        headers: new Headers(),
        initiatorOrigin: "lumine-app://editor",
      });
    const open = fs.promises.open;
    let retire = false;
    const calls = t.mock.method(fs.promises, "open", (name, ...args) => {
      if (name === file) {
        if (retire) handler.beginGeneration();
        else fs.appendFileSync(file, " and new");
      }
      return open(name, ...args);
    });
    assert.equal(await (await read()).text(), "old and new");
    retire = true;
    assert.equal((await read()).type, "error");
    assert.equal(calls.mock.calls.filter(({ arguments: args }) => args[0] === file).length, 2);
  });

  it("publishes the startup batch atomically and keeps replacements after late unloads", async () => {
    const handler = createHandler({ safeMode: true });
    const read = await renderer(handler);
    const root = packageRoot("node_modules/one", { "value.txt": "one" });
    const other = packageRoot("node_modules/two", { "value.txt": "two" });
    const first = { name: "one", root, owner: "first" };
    const second = { name: "two", root: other, owner: "second" };
    const generation = handler.generation;
    const batch = (...entries) =>
      handler.updatePackage({ generation, action: "add-batch", entries });
    assert.throws(() => batch(first, { ...second, root: directory }), /Safe mode/);
    assert.throws(() => batch(first, { ...second, root: "relative" }), /absolute/);
    assert.throws(() => batch(first, { ...second, name: "" }), /name/);
    const incomplete = [first];
    incomplete.length = 2;
    assert.throws(
      () => handler.updatePackage({ generation, action: "add-batch", entries: incomplete }),
      TypeError,
    );
    assert.equal(handler.packages.size, 0);
    assert.equal(handler.packageHosts.size, 0);
    assert.equal(batch(first, second), true);
    assert.equal((await read("lumine://one/value.txt")).text, "one");
    assert.equal((await read("lumine://two/value.txt")).text, "two");
    publish(handler, "one", other);
    handler.updatePackage({ generation, action: "remove", ...first });
    assert.equal((await read("lumine://one/value.txt")).text, "two");
    handler.beginGeneration();
    assert.equal(batch(first, second), false);
    assert.equal(handler.packages.size, 0);
  });

  it("serves the exact loaded generation after a live replacement in the same renderer", async () => {
    const bundled = packageRoot("node_modules/resource-package", {
      "value.txt": "bundled",
      "bundled-only.txt": "private to shadowed copy",
    });
    const installed = packageRoot("packages/different-install-name", { "value.txt": "installed" });
    const development = packageRoot("packages-dev/unrelated-link-name", {
      "value.txt": "development",
    });
    const handler = createHandler();
    const read = await renderer(handler);
    publish(handler, "resource-package", bundled);
    assert.strictEqual((await read("lumine://resource-package/value.txt")).text, "bundled");
    const installedOwner = publish(handler, "resource-package", installed);
    assert.strictEqual((await read("lumine://resource-package/value.txt")).text, "installed");
    publish(handler, "resource-package", development);
    assert.strictEqual((await read("lumine://resource-package/value.txt")).text, "development");
    assert.equal(await read("lumine://resource-package/bundled-only.txt"), null);
    assert.equal(await read("lumine://unrelated-link-name/value.txt"), null);
    handler.updatePackage({
      generation: handler.generation,
      action: "remove",
      name: "resource-package",
      root: installed,
      owner: installedOwner,
    });
    assert.strictEqual((await read("lumine://resource-package/value.txt")).text, "development");
    const current = handler.packages.get("resource-package");
    handler.updatePackage({
      generation: handler.generation,
      action: "remove",
      name: "resource-package",
      root: development,
      owner: current.owner,
    });
    assert.equal(await read("lumine://resource-package/value.txt"), null);
  });

  it("isolates safe and development windows and rejects stale renderer publications", async () => {
    const bundled = packageRoot("node_modules/resource-package", { "value.txt": "bundled" });
    const development = packageRoot("packages-dev/renamed", { "value.txt": "development" });
    const safe = createHandler({ safeMode: true });
    const dev = createHandler();
    publish(safe, "resource-package", bundled);
    publish(dev, "resource-package", development);
    const [readSafe, readDev] = await Promise.all([renderer(safe), renderer(dev)]);
    assert.strictEqual((await readSafe("lumine://resource-package/value.txt")).text, "bundled");
    assert.strictEqual((await readDev("lumine://resource-package/value.txt")).text, "development");
    assert.throws(() => publish(safe, "resource-package", development), /Safe mode/);
    const oldGeneration = dev.generation;
    dev.beginGeneration();
    assert.equal(
      dev.updatePackage({
        generation: oldGeneration,
        action: "add",
        name: "resource-package",
        root: development,
        owner: "old-renderer",
      }),
      false,
    );
    assert.equal(await readDev("lumine://resource-package/value.txt"), null);
  });

  it("preserves scoped package identity without exposing an invented directory hostname", async () => {
    const root = packageRoot("unrelated-scoped-directory", { "value.txt": "scoped" });
    const handler = createHandler();
    const owner = publish(handler, "@scope/resource-package", root);
    assert.strictEqual(handler.packages.get("@scope/resource-package").root, root);
    const read = await renderer(handler);
    assert.equal(await read("lumine://unrelated-scoped-directory/value.txt"), null);
    handler.updatePackage({
      generation: handler.generation,
      action: "remove",
      name: "@scope/resource-package",
      root,
      owner,
    });
    assert.equal(handler.packages.has("@scope/resource-package"), false);
  });

  it("denies file documents access to loaded packages and user assets", async () => {
    const handler = createHandler();
    const read = await renderer(handler);
    const root = packageRoot("development", { "value.txt": "package-private-data" });
    packageRoot("assets", { "value.txt": "user-asset" });
    publish(handler, "resource-package", root);
    assert.equal((await read("lumine-assets://local/value.txt")).text, "user-asset");
    await windows
      .at(-1)
      .loadFile(path.join(__dirname, "../../spec/fixtures/package-resource-probe.html"));
    assert.equal(await read("lumine://resource-package/value.txt"), null);
    assert.equal(await read("lumine-assets://local/value.txt"), null);
  });

  it("keeps package and personal resources unreadable to opaque sandbox previews", async () => {
    const root = packageRoot("development", { "value.txt": "package-private-data" });
    packageRoot("assets", { "value.txt": "user-asset" });
    const handler = createHandler();
    publish(handler, "resource-package", root);
    const read = await renderer(handler);
    assert.equal((await read("lumine-assets://local/value.txt")).text, "user-asset");
    assert.strictEqual(
      (await read("lumine://resource-package/value.txt")).text,
      "package-private-data",
    );
    const result = await windows.at(-1).webContents.executeJavaScript(`new Promise(resolve => {
      const frame = document.createElement('iframe');
      frame.sandbox = 'allow-scripts';
      const receive = event => {
        if (event.source !== frame.contentWindow) return;
        window.removeEventListener('message', receive);
        frame.remove();
        resolve(event.data);
      };
      window.addEventListener('message', receive);
      frame.srcdoc = '<script>' +
        'const urls = ["lumine://resource-package/value.txt", "lumine-assets://local/value.txt"];' +
        'Promise.all(urls.map(url => fetch(url).then(r => r.text(), () => null)))' +
        '.then(values => parent.postMessage(values, "*"));<\\/script>';
      document.body.append(frame);
    })`);
    assert.deepEqual(result, [null, null]);
  });

  it("serves personal assets, HEAD and encoded Unicode paths without exposing other hosts", async () => {
    const assets = packageRoot("assets", {
      "zażółć.txt": "asset",
      "icon.svg": '<svg xmlns="http://www.w3.org/2000/svg" />',
    });
    const outside = packageRoot("external", { "value.txt": "external" });
    fs.symlinkSync(
      outside,
      path.join(assets, "external"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const handler = createHandler();
    const read = await renderer(handler);
    assert.strictEqual(
      (await read("lumine-assets://local/za%C5%BC%C3%B3%C5%82%C4%87.txt")).text,
      "asset",
    );
    const svg = await read("lumine-assets://local/icon.svg", { method: "HEAD" });
    assert.strictEqual(svg.text, "");
    assert.ok(svg.type.includes("image/svg+xml"));
    const partial = await read("lumine-assets://local/za%C5%BC%C3%B3%C5%82%C4%87.txt", {
      headers: { Range: "bytes=1-3" },
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.text, "sse");
    assert.equal(await read("lumine-assets://other/icon.svg"), null);
    assert.equal(await read("lumine-assets://local/external/value.txt"), null);
    assert.equal(await read("lumine-assets://local/..%2fexternal%2fvalue.txt"), null);
    assert.equal(await read("lumine-assets://local/"), null);
    assert.equal(await read("lumine-assets://local/icon.svg", { method: "POST" }), null);
    assert.equal(handler.session.protocol.getSource("lumine-assets"), null);
    assert.ok(handler.session.protocol.getSource("lumine-app"));
    assert.equal(handler.session.protocol.getSource("lumine"), null);
  });

  it("rejects encoded traversal, alternate separators and symlinks outside the loaded root", async () => {
    const root = packageRoot("package", { "value.txt": "allowed" });
    const outside = packageRoot("outside", { "secret.txt": "secret" });
    fs.symlinkSync(
      outside,
      path.join(root, "escape"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const handler = createHandler();
    publish(handler, "resource-package", root);
    const read = await renderer(handler);
    for (const resource of [
      "..%2Foutside%2Fsecret.txt",
      "..%5Coutside%5Csecret.txt",
      "%00secret.txt",
      "escape/secret.txt",
      "%2Fsecret.txt",
      "missing.txt",
    ]) {
      assert.equal(await read(`lumine://resource-package/${resource}`), null, resource);
    }
    assert.equal(await read("lumine://resource-package/value.txt", { method: "POST" }), null);
    assert.strictEqual((await read("lumine://resource-package/value.txt")).text, "allowed");
  });

  it("serves resources from an ASAR package with native MIME types and byte ranges", async () => {
    const source = packageRoot("archive-source", {
      "value.txt": "0123456789",
      "icon.svg": '<svg xmlns="http://www.w3.org/2000/svg" />',
    });
    const archive = path.join(directory, "package.asar");
    packageRoot("archive-source/static", { "index.html": "<!doctype html><title>Archive</title>" });
    packageRoot("archive-source/resources/app-icons", { "icon.txt": "icon" });
    await require("@electron/asar").createPackage(source, archive);
    // Electron holds opened archives for the process lifetime. Keep that cache
    // in a child so Windows can remove the fixture when this test completes.
    const env = { ...process.env };
    delete env.CI;
    delete env.ELECTRON_RUN_AS_NODE;
    const result = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          "--no-sandbox",
          path.join(__dirname, "../../spec/fixtures/package-resource-asar-probe.cjs"),
          archive,
        ],
        { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
      );
      let output = "";
      child.stdout.on("data", (data) => (output += data));
      child.stderr.on("data", (data) => (output += data));
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("ASAR resource probe timed out"));
      }, 15000);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code, output });
      });
    });
    assert.strictEqual(result.code, 0, result.output);
    assert.ok(result.output.includes("ASAR_RESOURCE_PROBE_PASSED"));
  });
});
