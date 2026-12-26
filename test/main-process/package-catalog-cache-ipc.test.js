const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { app, ipcMain } = require("electron");
const sinon = require("sinon");
const registerApplicationIpc = require("../../src/application-ipc");

const CATALOG = "https://catalog.example/index.json";
const BEGIN = { type: "begin", id: "refresh", sources: [CATALOG] };
const COMMIT = {
  type: "commit",
  id: BEGIN.id,
  cancelled: false,
  packages: {},
  manifests: {},
  catalogErrors: [],
  lastFetch: 100,
};

describe("Package catalog cache IPC", () => {
  let directory, originalApplication, sender, workspace, handler, bootstrap, sandbox;

  beforeEach(async () => {
    originalApplication = global.lumineApplication;
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "lumine-package-catalog-ipc-"));
    sandbox = sinon.createSandbox();
    sandbox.stub(app, "getPath").callThrough().withArgs("userData").returns(directory);
    sender = new EventEmitter();
    sender.mainFrame = { isDestroyed: () => false };
    sender.isDestroyed = () => false;
    workspace = {
      browserWindow: { webContents: sender },
      loadSettings: {},
      getLoadSettingsForRenderer: () => ({}),
      consumeStartupMarkers: () => [],
    };
    global.lumineApplication = {
      lumineWindowForSender(candidate) {
        if (candidate !== sender) throw new Error("Unknown window sender");
        return workspace;
      },
      createFileWatchSession: () => null,
      taskProgress: { beginGeneration: () => null },
    };

    const handle = sandbox.stub(ipcMain, "handle");
    const on = sandbox.stub(ipcMain, "on");
    try {
      registerApplicationIpc();
      handler = handle.withArgs("lumine:package-catalog-cache").firstCall?.args[1];
      bootstrap = handle.withArgs("lumine:window-bootstrap").firstCall?.args[1];
      assert.equal(typeof handler, "function");
    } finally {
      handle.restore();
      on.restore();
    }
  });

  afterEach(async () => {
    sandbox.restore();
    sender.emit("destroyed");
    global.lumineApplication = originalApplication;
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });

  function invoke(request, frame = sender.mainFrame) {
    return handler({ sender, senderFrame: frame }, request);
  }

  function bootstrapWorkspace() {
    const { loadSettings } = bootstrap({ sender, senderFrame: sender.mainFrame });
    assert.equal(loadSettings.packageCatalogCacheVersion, 1);
  }

  it("requires workspace bootstrap and rejects unknown senders and other frames", async () => {
    await assert.rejects(async () => invoke({ type: "read" }));
    bootstrapWorkspace();
    await assert.rejects(async () => invoke({ type: "read" }, { isDestroyed: () => false }));
    await assert.rejects(async () =>
      handler({ sender: {}, senderFrame: sender.mainFrame }, { type: "read" }),
    );
    sender.mainFrame.isDestroyed = () => true;
    await assert.rejects(async () => invoke({ type: "read" }));
  });

  it("retires an old refresh after the workspace renderer navigates", async () => {
    bootstrapWorkspace();
    const firstFrame = sender.mainFrame;
    assert.equal(await invoke(BEGIN), true);

    sender.emit("did-start-navigation", {}, "file:///editor", false, true);
    await assert.rejects(async () => invoke(COMMIT, firstFrame));
    sender.mainFrame = { isDestroyed: () => false };
    await assert.rejects(async () => invoke(COMMIT, firstFrame));
    await assert.rejects(async () => invoke(COMMIT));
    bootstrapWorkspace();
    assert.equal((await invoke(COMMIT)).published, false);

    assert.equal(await invoke(BEGIN), true);
    assert.equal((await invoke(COMMIT)).published, true);
    assert.deepEqual((await invoke({ type: "read" })).catalogSources, [CATALOG]);
  });

  it("allows publications while a reversible close prompt is awaiting a decision", async () => {
    bootstrapWorkspace();
    assert.equal(await invoke(BEGIN), true);

    workspace.isClosing = () => true;
    workspace.unloadRequest = { reason: "close", committed: false };
    assert.equal((await invoke(COMMIT)).published, true);

    workspace.unloadRequest.committed = true;
    await assert.rejects(async () => invoke(BEGIN));
  });
});
