const { describe, mock, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { pathToFileURL } = require("url");
const { CompositeDisposable, Emitter } = require("@lumine-code/event-kit");
const TextEditor = require("../../src/text-editor");

describe("Path openers", () => {
  const filePath = path.join(
    require("node:path").resolve(__dirname, "../../spec"),
    "fixtures",
    "sample.js",
  );
  const destinations = ["current", "new-window", "detached-window"];
  let workspace, pane, registrations, persistence;

  function makeItem(uri, type = "viewer", protocolURI = false) {
    const emitter = new Emitter();
    return {
      uri,
      type,
      element: document.createElement("div"),
      getURI() {
        return protocolURI ? `viewer://${this.uri}` : this.uri;
      },
      getPath() {
        return this.uri;
      },
      getTitle: () => type,
      getDefaultLocation: () => "center",
      getAllowedLocations: () => ["center", "right"],
      onDidChangeURI: (callback) => emitter.on("did-change-uri", callback),
      onDidDestroy: (callback) => emitter.on("did-destroy", callback),
      setURI(uri) {
        this.uri = uri;
        emitter.emit("did-change-uri");
      },
      isDestroyed() {
        return Boolean(this.destroyed);
      },
      destroy() {
        this.destroyed = true;
        emitter.emit("did-destroy");
        emitter.dispose();
      },
    };
  }

  function register(overrides = {}) {
    const descriptor = {
      id: "test-viewer",
      label: "Test Viewer",
      canOpen: (uri) => uri === filePath,
      open: mock.fn((uri) => makeItem(uri)),
      handlesItem: (item) => item.type === "viewer",
      ...overrides,
    };
    const lease = workspace.addPathOpener(descriptor);
    registrations.add(lease);
    return { descriptor, lease };
  }

  beforeEach(() => {
    workspace = lumine.workspace;
    pane = workspace.getCenter().getActivePane();
    persistence = workspace.enablePersistence;
    workspace.enablePersistence = false;
    registrations = new CompositeDisposable();
    lumine.config.set("core.allowPendingPaneItems", true);
  });

  afterEach(() => {
    registrations.dispose();
    workspace.enablePersistence = persistence;
  });

  describe("preparing path opener descriptors", () => {
    it("discovers descriptors on the first query after local URI and kind normalization", (t) => {
      let descriptor;
      const prepare = t.mock.fn(({ uri, options }) => {
        assert.equal(uri, filePath);
        assert.partialDeepStrictEqual(options, { pathKind: "file", uriFragment: "#page=2" });
        descriptor ??= register().descriptor;
      });
      registrations.add(workspace.onWillResolvePathOpeners(prepare));
      assert.equal(prepare.mock.callCount(), 0);
      const uri = `${pathToFileURL(filePath).href}#page=2`;
      assert.equal(workspace.getAvailablePathOpeners(uri)[0].id, "test-viewer");
      assert.equal(workspace.getAvailablePathOpeners(uri)[0].id, "test-viewer");
      assert.equal(prepare.mock.callCount(), 2);
      assert.equal(descriptor.open.mock.callCount(), 0);
    });

    it("prepares an explicit opener ID before its first opening", async () => {
      let descriptor;
      registrations.add(
        workspace.onWillResolvePathOpeners(({ uri, options }) => {
          assert.equal(uri, filePath);
          assert.equal(options.opener, "late-viewer");
          descriptor ??= register({ id: "late-viewer" }).descriptor;
        }),
      );
      const item = await workspace.open(`${pathToFileURL(filePath).href}#part`, {
        opener: "late-viewer",
      });
      assert.equal(item.type, "viewer");
      assert.equal(descriptor.open.mock.callCount(), 1);
      const [openedURI, openedOptions] = descriptor.open.mock.calls.at(-1).arguments;
      assert.equal(openedURI, filePath);
      assert.equal(openedOptions.opener, "late-viewer");
      assert.equal(openedOptions.uriFragment, "#part");
    });

    it("retains destination restrictions for descriptors discovered during explicit lookup", () => {
      let descriptor;
      registrations.add(
        workspace.onWillResolvePathOpeners(({ options }) => {
          assert.equal(options.destination, "detached-window");
          assert.equal(options.pathKind, "file");
          descriptor ??= register({ id: "local-action", destinations: ["current"] }).descriptor;
        }),
      );
      assert.throws(
        () =>
          workspace.resolvePathOpener(pathToFileURL(filePath).href, {
            opener: "local-action",
            destination: "detached-window",
          }),
        { message: /does not support.*detached-window/ },
      );
      assert.equal(descriptor.open.mock.callCount(), 0);
    });

    it("provides directory kind before discovering a directory-specific opener", () => {
      const directory = path.dirname(filePath);
      registrations.add(
        workspace.onWillResolvePathOpeners(({ uri, options }) => {
          assert.equal(uri, directory);
          assert.equal(options.pathKind, "directory");
          register({ id: "late-directory", pathKinds: ["directory"], canOpen: () => true });
        }),
      );
      assert.equal(workspace.getAvailablePathOpeners(directory)[0].id, "late-directory");
    });

    it("removes callbacks independently of the descriptors they registered", (t) => {
      let descriptor;
      const prepare = t.mock.fn(() => {
        descriptor ??= register().descriptor;
      });
      const discovery = workspace.onWillResolvePathOpeners(prepare);
      registrations.add(discovery);
      workspace.getAvailablePathOpeners(filePath);
      discovery.dispose();
      assert.equal(workspace.getAvailablePathOpeners(filePath)[0].id, "test-viewer");
      assert.equal(prepare.mock.callCount(), 1);
      assert.equal(descriptor.open.mock.callCount(), 0);
    });

    it("retires discovery subscriptions on reset without letting old disposers retire new ones", (t) => {
      const prepare = t.mock.fn();
      const previous = workspace.onWillResolvePathOpeners(prepare);
      registrations.add(previous);
      workspace.reset(lumine.packages);
      workspace.getAvailablePathOpeners(filePath);
      assert.equal(prepare.mock.callCount(), 0);
      registrations.add(workspace.onWillResolvePathOpeners(prepare));
      previous.dispose();
      workspace.getAvailablePathOpeners(filePath);
      assert.equal(prepare.mock.callCount(), 1);
    });

    it("skips a running callback during reentrant resolution and can retire a pending callback", (t) => {
      const skipped = t.mock.fn();
      let second;
      const first = t.mock.fn(() => {
        second.dispose();
        assert.equal(workspace.getAvailablePathOpeners(filePath)[0].id, "text-editor");
        assert.equal(workspace.resolvePathOpener(filePath).id, "text-editor");
      });
      registrations.add(workspace.onWillResolvePathOpeners(first));
      second = workspace.onWillResolvePathOpeners(skipped);
      registrations.add(second);
      workspace.getAvailablePathOpeners(filePath);
      assert.equal(first.mock.callCount(), 1);
      assert.equal(skipped.mock.callCount(), 0);
    });

    it("releases its reentrancy guard after a discovery error so the next query can retry", () => {
      const failure = new Error("discovery failed");
      let calls = 0;
      registrations.add(
        workspace.onWillResolvePathOpeners(() => {
          if (++calls === 1) throw failure;
          register();
        }),
      );
      assert.throws(
        () => workspace.getAvailablePathOpeners(filePath),
        (thrown) => thrown === failure,
      );
      assert.equal(workspace.getAvailablePathOpeners(filePath)[0].id, "test-viewer");
      assert.equal(calls, 2);
    });

    it("rejects Promise-returning callbacks and allows disposal after rejection", () => {
      assert.throws(() => workspace.onWillResolvePathOpeners(null), { message: /function/ });
      const discovery = workspace.onWillResolvePathOpeners(() => Promise.resolve());
      registrations.add(discovery);
      assert.throws(() => workspace.getAvailablePathOpeners(filePath), {
        message: /synchronously/,
      });
      discovery.dispose();
      assert.equal(workspace.getAvailablePathOpeners(filePath)[0].id, "text-editor");
    });

    it("does not discover for internal or remote URIs or an invalid path kind", (t) => {
      const prepare = t.mock.fn();
      registrations.add(workspace.onWillResolvePathOpeners(prepare));
      for (const uri of [
        "lumine://settings",
        `markdown-preview://${filePath}`,
        "https://example.test/file.js",
        "ssh://example.test/file.js",
      ]) {
        assert.deepEqual(workspace.getAvailablePathOpeners(uri), []);
        assert.equal(workspace.resolvePathOpener(uri), null);
        assert.throws(() => workspace.resolvePathOpener(uri, { opener: "missing" }), {
          message: /not available/,
        });
      }
      assert.throws(() => workspace.getAvailablePathOpeners(filePath, { pathKind: "unknown" }), {
        message: /path kind/,
      });
      assert.equal(prepare.mock.callCount(), 0);
    });
  });

  it("discovers the default and Text Editor without opening either", () => {
    const { descriptor } = register();
    assert.deepEqual(workspace.getAvailablePathOpeners(filePath), [
      { id: "test-viewer", label: "Test Viewer", isDefault: true, destinations },
      { id: "text-editor", label: "Text Editor", isDefault: false, destinations },
    ]);
    assert.equal(descriptor.open.mock.callCount(), 0);
    assert.deepEqual(pane.getItems(), []);
  });

  it("keeps manual choices available and computes the default from current preferences", async () => {
    let automatic = false;
    register({ isDefaultEligible: () => automatic });
    assert.equal(workspace.getAvailablePathOpeners(filePath)[0].id, "text-editor");
    assert.equal(workspace.getAvailablePathOpeners(filePath)[1].id, "test-viewer");
    const text = await workspace.open(filePath);
    assert.equal(text instanceof TextEditor, true);
    automatic = true;
    assert.equal(workspace.getAvailablePathOpeners(filePath)[0].id, "test-viewer");
    const viewer = await workspace.open(filePath);
    assert.equal(viewer.type, "viewer");
    assert.notEqual(viewer, text);
  });

  it("resolves role fallbacks from current availability, preferences and registrations", async (t) => {
    let available = true;
    let automatic = true;
    const { descriptor: fallback } = register({
      id: "source-import",
      fallbackFor: "test-role",
      open: t.mock.fn(() => ""),
    });
    const { descriptor: preferred, lease } = register({
      defaultRole: "test-role",
      canOpen: (uri) => available && uri === filePath,
      isDefaultEligible: () => automatic,
    });

    assert.deepEqual(
      workspace.getAvailablePathOpeners(filePath).map(({ id, isDefault }) => [id, isDefault]),
      [
        ["test-viewer", true],
        ["source-import", false],
        ["text-editor", false],
      ],
    );
    const viewer = await workspace.open(filePath);
    assert.equal(preferred.open.mock.callCount(), 1);
    assert.equal(fallback.open.mock.callCount(), 0);
    await pane.destroyItem(viewer, true);
    await workspace.open(filePath, { opener: "source-import" });
    assert.equal(fallback.open.mock.callCount(), 1);

    automatic = false;
    assert.equal(workspace.resolvePathOpener(filePath).id, "source-import");
    automatic = true;
    available = false;
    assert.equal(workspace.resolvePathOpener(filePath).id, "source-import");
    available = true;
    lease.dispose();
    assert.deepEqual(
      workspace.getAvailablePathOpeners(filePath).map(({ id }) => id),
      ["source-import", "text-editor"],
    );
    await workspace.open(filePath);
    assert.equal(fallback.open.mock.callCount(), 2);
  });

  it("keeps registration order between a role and unrelated automatic openers", () => {
    let automatic = true;
    register({ id: "source-import", fallbackFor: "test-role" });
    register({ id: "other-viewer" });
    register({ defaultRole: "test-role", isDefaultEligible: () => automatic });

    const choices = () => workspace.getAvailablePathOpeners(filePath).map(({ id }) => id);
    assert.deepEqual(choices(), ["other-viewer", "source-import", "test-viewer", "text-editor"]);
    assert.equal(workspace.resolvePathOpener(filePath).id, "other-viewer");
    automatic = false;
    assert.deepEqual(choices(), ["source-import", "other-viewer", "test-viewer", "text-editor"]);
    assert.equal(workspace.resolvePathOpener(filePath).id, "source-import");
  });

  it("rejects malformed or conflicting default role declarations", () => {
    assert.throws(() => register({ defaultRole: "" }), { message: /defaultRole/ });
    assert.throws(() => register({ fallbackFor: true }), { message: /fallbackFor/ });
    assert.throws(() => register({ defaultRole: "first", fallbackFor: "second" }), {
      message: /defaultRole.*fallbackFor/,
    });
  });

  it("uses the first eligible opener for both discovery and ordinary opening", async (t) => {
    const first = register({ isDefaultEligible: () => false });
    const second = register({
      id: "second-viewer",
      label: "Second Viewer",
      open: t.mock.fn((uri) => makeItem(uri, "second")),
      handlesItem: (item) => item.type === "second",
    });
    assert.equal(workspace.getAvailablePathOpeners(filePath)[0].id, "second-viewer");
    const item = await workspace.open(filePath);
    assert.equal(item.type, "second");
    assert.equal(first.descriptor.open.mock.callCount(), 0);
    assert.equal(second.descriptor.open.mock.callCount(), 1);
  });

  it("explicitly chooses a manual opener instead of an existing text editor", async () => {
    register({ isDefaultEligible: () => false });
    const text = await workspace.open(filePath);
    const viewer = await workspace.open(filePath, { opener: "test-viewer" });
    assert.equal(viewer.type, "viewer");
    assert.deepEqual(pane.getItems(), [text, viewer]);
    assert.equal(await workspace.open(filePath, { opener: "test-viewer" }), viewer);
    assert.equal(await workspace.open(filePath, { opener: "text-editor" }), text);
  });

  it("opens Text Editor alongside a default viewer without changing the default", async () => {
    const { descriptor } = register();
    const viewer = await workspace.open(filePath);
    const text = await workspace.open(filePath, { opener: "text-editor" });
    assert.equal(text instanceof TextEditor, true);
    assert.deepEqual(pane.getItems(), [viewer, text]);
    assert.equal(await workspace.open(filePath), viewer);
    assert.equal(descriptor.open.mock.callCount(), 1);
    assert.equal(workspace.getAvailablePathOpeners(filePath)[0].id, "test-viewer");
  });

  it("finds a restored matching viewer by its file path despite a different URI", async () => {
    const { descriptor } = register();
    const restored = makeItem(filePath, "viewer", true);
    const dock = workspace.getRightDock().getActivePane();
    dock.addItem(restored);
    assert.equal(
      await workspace.open(filePath, { opener: "test-viewer", searchAllPanes: true }),
      restored,
    );
    assert.equal(descriptor.open.mock.callCount(), 0);
  });

  it("finds path hits and misses without copying the tab list or reading unrelated editors", (t) => {
    register();
    const opener = workspace.resolvePathOpener(filePath, { pathKind: "file" });
    const other = workspace.buildTextEditor();
    pane.addItem(other);
    const viewer = makeItem(filePath, "viewer", true);
    pane.addItem(viewer);

    const items = t.mock.method(pane, "getItems");
    const uri = t.mock.method(other, "getURI");
    const source = t.mock.method(other, "getPath");
    assert.equal(workspace.itemForPathOpener(pane, filePath, opener), viewer);
    assert.equal(workspace.paneForPathOpener(filePath, opener), pane);
    assert.equal(workspace.paneForPathOpener(filePath + ".missing", opener), undefined);
    assert.equal(workspace.itemForPathOpener(pane, filePath, null), undefined);
    assert.equal(workspace.itemForPathOpener(pane, viewer.getURI(), null), viewer);
    assert.equal(items.mock.callCount(), 0);
    assert.equal(uri.mock.callCount(), 0);
    assert.equal(source.mock.callCount(), 0);
  });

  it("checks each matching view once in current tab order and keeps fragment identity", (t) => {
    const handlesItem = t.mock.fn((item, uri, options) => item.fragment === options.uriFragment);
    register({ handlesItem });
    const opener = workspace.resolvePathOpener(filePath, { pathKind: "file" });
    const first = makeItem(filePath);
    first.fragment = "#first";
    const second = makeItem(filePath, "viewer", true);
    second.fragment = "#second";
    pane.addItem(first);
    pane.addItem(second);
    const options = { uriFragment: "#second" };
    const lookup = () => workspace.itemForPathOpener(pane, filePath, opener, options);
    assert.equal(lookup(), second);
    assert.deepEqual(
      handlesItem.mock.calls.map((call) => call.arguments),
      [
        [first, filePath, options],
        [second, filePath, options],
      ],
    );

    pane.moveItem(second, 0);
    handlesItem.mock.resetCalls();
    assert.equal(lookup(), second);
    assert.deepEqual(
      handlesItem.mock.calls.map((call) => call.arguments),
      [[second, filePath, options]],
    );
  });

  it("continues past a viewer retargeted while its opener recognizes it", () => {
    const old = makeItem(filePath);
    const current = makeItem(filePath);
    pane.addItem(old);
    pane.addItem(current);
    register({
      handlesItem(item) {
        if (item === old) old.setURI(filePath + ".other");
        return true;
      },
    });
    const opener = workspace.resolvePathOpener(filePath, { pathKind: "file" });
    assert.equal(workspace.itemForPathOpener(pane, filePath, opener), current);
  });

  it("rechecks the URI when a prepared viewer changes while opening yields", async () => {
    const { descriptor } = register();
    const original = makeItem(filePath, "viewer", true);
    pane.addItem(original);
    const opening = workspace.open(filePath, { opener: descriptor.id, searchAllPanes: true });
    original.setURI(filePath + ".other");
    const opened = await opening;
    assert.notEqual(opened, original);
    assert.equal(opened.getURI(), filePath);
    assert.equal(descriptor.open.mock.callCount(), 1);
  });

  it("reuses unmarked items only in the registration that created them", async () => {
    const { lease } = register({ handlesItem: undefined });
    const viewer = await workspace.open(filePath);
    const first = workspace.resolvePathOpener(filePath, { pathKind: "file" });
    assert.equal(workspace.itemForPathOpener(pane, filePath, first), viewer);
    lease.dispose();
    register({ handlesItem: undefined });
    const replacement = workspace.resolvePathOpener(filePath, { pathKind: "file" });
    assert.equal(workspace.itemForPathOpener(pane, filePath, first), undefined);
    assert.equal(workspace.itemForPathOpener(pane, filePath, replacement), undefined);
    assert.notEqual(await workspace.open(filePath), viewer);
  });

  it("honors searchAllPanes before a picker's captured destination pane", async () => {
    register();
    const viewer = await workspace.open(filePath);
    const destination = pane.splitRight();
    assert.equal(
      await workspace.open(filePath, {
        opener: "test-viewer",
        pane: destination,
        searchAllPanes: true,
      }),
      viewer,
    );
    assert.deepEqual(destination.getItems(), []);
    const text = await workspace.open(filePath, {
      opener: "text-editor",
      pane: destination,
      searchAllPanes: true,
    });
    assert.equal(text instanceof TextEditor, true);
    assert.ok(destination.getItems().includes(text));
  });

  it("finds the viewer in another pane after waiting for its opening", async (t) => {
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const { descriptor } = register({
      open: t.mock.fn(async (uri) => {
        entered.resolve();
        await finish.promise;
        return makeItem(uri);
      }),
    });
    const destination = pane.splitRight({ activate: false });
    const opening = workspace.open(filePath, { pane, opener: "test-viewer" });
    await entered.promise;

    const duplicate = workspace.open(filePath, {
      pane: destination,
      opener: "test-viewer",
      searchAllPanes: true,
    });
    finish.resolve();

    const viewer = await opening;
    assert.equal(await duplicate, viewer);
    assert.deepEqual(pane.getItems(), [viewer]);
    assert.deepEqual(destination.getItems(), []);
    assert.equal(descriptor.open.mock.callCount(), 1);
  });

  it("reuses a text editor that moves to another pane before reopening resumes", async () => {
    const destination = pane.splitRight({ activate: false });
    const editor = await workspace.open(filePath, { pane, opener: "text-editor" });

    const reopening = workspace.open(filePath, { opener: "text-editor", searchAllPanes: true });
    pane.moveItemToPane(editor, destination, undefined, { preserveSourcePane: true });

    assert.equal(await reopening, editor);
    assert.deepEqual(pane.getItems(), []);
    assert.deepEqual(destination.getItems(), [editor]);
  });

  it("finds a viewer added during the persisted location lookup", async (t) => {
    const { descriptor } = register();
    const destination = pane.splitRight({ activate: false });
    const location = Promise.withResolvers();
    workspace.enablePersistence = true;
    const load = t.mock.method(workspace.itemLocationStore, "load", () => location.promise);

    const opening = workspace.open(filePath, { opener: "test-viewer", searchAllPanes: true });
    assert.deepEqual(
      load.mock.calls.map((call) => call.arguments),
      [[filePath]],
    );
    const viewer = makeItem(filePath);
    destination.addItem(viewer);
    location.resolve("right");

    assert.equal(await opening, viewer);
    assert.deepEqual(destination.getItems(), [viewer]);
    assert.deepEqual(workspace.getRightDock().getPaneItems(), []);
    assert.equal(descriptor.open.mock.callCount(), 0);
  });

  it("opens concurrent choices as distinct types for the same file", async () => {
    const { descriptor } = register();
    const [viewer, text] = await Promise.all([
      workspace.open(filePath, { opener: "test-viewer" }),
      workspace.open(filePath, { opener: "text-editor" }),
    ]);
    assert.equal(viewer.type, "viewer");
    assert.equal(text instanceof TextEditor, true);
    assert.ok(pane.getItems().includes(viewer));
    assert.ok(pane.getItems().includes(text));
    assert.equal(descriptor.open.mock.callCount(), 1);
  });

  it("refuses unavailable and retired explicit choices without falling back", async () => {
    const { lease, descriptor } = register();
    await assert.rejects(workspace.open(`${filePath}.other`, { opener: "test-viewer" }));
    lease.dispose();
    await assert.rejects(workspace.open(filePath, { opener: "test-viewer" }));
    assert.equal(descriptor.open.mock.callCount(), 0);
    assert.deepEqual(pane.getItems(), []);
    assert.deepEqual(workspace.getAvailablePathOpeners(filePath), [
      { id: "text-editor", label: "Text Editor", isDefault: true, destinations },
    ]);
  });

  it("opens the fallback text type after a viewer loses availability", async () => {
    let supported = true;
    register({ canOpen: (uri) => supported && uri === filePath });
    const viewer = await workspace.open(filePath);
    supported = false;
    assert.equal(workspace.getAvailablePathOpeners(filePath)[0].id, "text-editor");
    const text = await workspace.open(filePath);
    assert.equal(text instanceof TextEditor, true);
    assert.deepEqual(pane.getItems(), [viewer, text]);
  });

  it("normalizes local file URLs for discovery, opening and reuse", async () => {
    const { descriptor } = register();
    const url = `${pathToFileURL(filePath).href}#page=3`;
    assert.deepEqual(
      workspace.getAvailablePathOpeners(url),
      workspace.getAvailablePathOpeners(filePath),
    );
    const viewer = await workspace.open(url);
    assert.equal(descriptor.open.mock.calls.at(-1).arguments[0], filePath);
    assert.equal(descriptor.open.mock.calls.at(-1).arguments[1].uriFragment, "#page=3");
    assert.equal(await workspace.open(filePath), viewer);
    const text = await workspace.open(url, { opener: "text-editor" });
    assert.equal(text instanceof TextEditor, true);
    assert.equal(text.getPath(), filePath);
    assert.equal(await workspace.open(filePath, { opener: "text-editor" }), text);
  });

  it("does not silently fall back when the selected opener cancels", async () => {
    register({ open: () => Promise.resolve(undefined) });
    assert.equal(await workspace.open(filePath), undefined);
    assert.deepEqual(pane.getItems(), []);
  });

  describe("openers that present their own item", () => {
    const directory = path.dirname(filePath);
    function registerFolder(open) {
      return register({
        id: "folder-viewer",
        pathKinds: ["directory"],
        canOpen: () => true,
        handlesItem: undefined,
        presentsItem: true,
        open,
      });
    }

    it("returns the actual opened item without changing its opener, URI or preview", async () => {
      const opened = [];
      registrations.add(workspace.onDidOpen(({ uri }) => opened.push(uri)));
      const { open } = register({ handlesItem: undefined }).descriptor;
      registerFolder((_uri, options) =>
        workspace.open(filePath, { ...options, opener: "test-viewer", pathKind: "file" }),
      );
      const item = await workspace.open(directory, { pending: true });
      assert.equal(item, pane.getPendingItem());
      assert.equal(item.getURI(), filePath);
      assert.deepEqual(opened, [filePath]);
      assert.equal(await workspace.open(filePath), item);
      assert.equal(open.mock.callCount(), 1);
    });

    it("cancels a delegated open when its captured destination pane closes", async () => {
      const started = Promise.withResolvers();
      const ready = Promise.withResolvers();
      const destination = pane.splitRight();
      registerFolder((_uri, options) => {
        started.resolve(options);
        return ready.promise;
      });
      const opening = workspace.open(directory);
      const options = await started.promise;
      assert.equal(options.pane, destination);
      destination.destroy();
      assert.equal(options.signal.aborted, true);
      assert.equal(await opening, undefined);
      const late = makeItem(filePath);
      ready.resolve(late);
      await conditionPromise(() => late.destroyed);
      assert.deepEqual(pane.getItems(), []);
    });

    it("rejects conflicting responsibilities and discards an unpresented result", async () => {
      assert.throws(() => register({ presentsItem: "yes" }), { message: /boolean/ });
      assert.throws(() => register({ presentsItem: true }), { message: /reuse/ });
      assert.throws(
        () => register({ presentsItem: true, handlesItem: undefined, sideEffect: true }),
        { message: /side effects/ },
      );
      const unpresented = makeItem(filePath);
      registerFolder(() => unpresented);
      assert.equal(await workspace.open(directory), undefined);
      assert.equal(unpresented.isDestroyed(), true);
      assert.deepEqual(pane.getItems(), []);
    });
  });

  it("allows side-effect openers to handle a file without creating a pane item", async (t) => {
    const { descriptor } = register({
      destinations: ["current"],
      open: t.mock.fn(async () => ""),
    });
    assert.equal(await workspace.open(filePath), undefined);
    assert.equal(descriptor.open.mock.callCount(), 1);
    assert.deepEqual(pane.getItems(), []);
  });

  it("opens a file in a viewer while its external opener is still pending", async (t) => {
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const { descriptor } = register({
      id: "external",
      destinations: ["current"],
      sideEffect: true,
      handlesItem: undefined,
      open: t.mock.fn(() => {
        entered.resolve();
        return finish.promise;
      }),
    });
    register();
    assert.equal(workspace.getAvailablePathOpeners(filePath)[0].sideEffect, true);
    const external = workspace.open(filePath, { pane, opener: "external" });
    await entered.promise;
    const secondExternal = workspace.open(filePath, { pane, opener: "external" });
    const viewer = workspace.open(filePath, { pane, opener: "test-viewer" });

    try {
      await flushMicrotasks();
      assert.deepEqual(
        pane.getItems().map((item) => item.type),
        ["viewer"],
      );
      assert.equal(descriptor.open.mock.callCount(), 1);
    } finally {
      finish.resolve("");
      await Promise.all([external, secondExternal, viewer]);
    }
    assert.equal(descriptor.open.mock.callCount(), 2);
  });

  it("keeps a pending text opening when an external action starts for the same file", async (t) => {
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const editor = workspace.buildTextEditor();
    t.mock.method(workspace, "openTextFile", () => {
      entered.resolve();
      return finish.promise;
    });
    const { descriptor } = register({
      id: "external",
      destinations: ["current"],
      sideEffect: true,
      handlesItem: undefined,
      open: t.mock.fn(() => ""),
    });
    const text = workspace.open(filePath, { pane, opener: "text-editor", pending: true });
    await entered.promise;
    const external = workspace.open(filePath, { pane, opener: "external", pending: true });

    try {
      await flushMicrotasks();
      assert.equal(descriptor.open.mock.callCount(), 1);
    } finally {
      finish.resolve(editor);
    }
    assert.equal(await external, undefined);
    assert.equal(await text, editor);
    assert.equal(pane.getPendingItem(), editor);
  });

  it("lists directory openers with Project Root and never offers Text Editor", async (t) => {
    const directory = path.dirname(filePath);
    const filePredicate = t.mock.fn(() => true);
    register({ canOpen: filePredicate });
    const external = register({
      id: "external",
      label: "Open Externally",
      description: "Use the default application.",
      pathKinds: ["file", "directory"],
      destinations: ["current"],
      canOpen: () => true,
      isDefaultEligible: (_uri, options) => options.pathKind !== "directory",
      open: t.mock.fn(() => ""),
    });
    assert.deepEqual(workspace.getAvailablePathOpeners(directory), [
      {
        id: "project-folder",
        label: "Project Root",
        isDefault: true,
        destinations: ["current", "new-window"],
      },
      {
        id: "external",
        label: "Open Externally",
        description: "Use the default application.",
        isDefault: false,
        destinations: ["current"],
      },
    ]);
    assert.equal(filePredicate.mock.callCount(), 0);
    const setState = t.mock.method(lumine.project, "setState", async () => true);
    assert.equal(await workspace.open(directory), undefined);
    assert.deepEqual(
      setState.mock.calls.map((call) => call.arguments),
      [[[directory]]],
    );
    assert.equal(external.descriptor.open.mock.callCount(), 0);
    assert.deepEqual(pane.getItems(), []);
    await assert.rejects(workspace.open(directory, { opener: "text-editor" }));
    await assert.rejects(
      workspace.open(directory, { opener: "project-folder", destination: "detached-window" }),
    );
  });

  it("resolves the selected viewer before requesting a new independent window", async (t) => {
    register({ isDefaultEligible: () => false });
    const projectRoots = [
      require("node:path").resolve(__dirname, "../../spec"),
      path.dirname(filePath),
    ];
    t.mock.method(lumine.project, "getPaths", () => projectRoots);
    const openWindow = t.mock.method(lumine.applicationDelegate, "open", () => {});
    const { devMode, safeMode } = lumine.applicationDelegate.getWindowLoadSettings();
    await workspace.openPathInNewWindow(filePath, { opener: "test-viewer" });
    assert.deepEqual(
      openWindow.mock.calls.map((call) => call.arguments),
      [
        [
          {
            pathsToOpen: [...projectRoots, filePath],
            opener: "test-viewer",
            openerPath: filePath,
            newWindow: true,
            reuseEmptyWindow: false,
            devMode,
            safeMode,
          },
        ],
      ],
    );
    assert.deepEqual(pane.getItems(), []);
  });

  it("requests the default project opener for a folder in an independent window", async (t) => {
    const directory = path.dirname(filePath);
    const openWindow = t.mock.method(lumine.applicationDelegate, "open", () => {});
    const setState = t.mock.method(lumine.project, "setState", () => {});
    const { devMode, safeMode } = lumine.applicationDelegate.getWindowLoadSettings();
    await workspace.openPathInNewWindow(directory);
    assert.deepEqual(
      openWindow.mock.calls.map((call) => call.arguments),
      [
        [
          {
            pathsToOpen: [directory],
            opener: "project-folder",
            openerPath: directory,
            newWindow: true,
            reuseEmptyWindow: false,
            devMode,
            safeMode,
          },
        ],
      ],
    );
    assert.equal(setState.mock.callCount(), 0);
    assert.deepEqual(pane.getItems(), []);
  });

  it("carries a target file's cursor position into an independent window", async (t) => {
    const openWindow = t.mock.method(lumine.applicationDelegate, "open", () => {});
    await workspace.openPathInNewWindow(filePath, {
      opener: "text-editor",
      initialLine: 12,
      initialColumn: 3,
      uriFragment: "#nameddest=GROUP",
    });

    assert.partialDeepStrictEqual(openWindow.mock.calls.at(-1).arguments[0], {
      openerPath: filePath,
      initialLine: 12,
      initialColumn: 3,
      uriFragment: "#nameddest=GROUP",
    });
  });

  it("does not request a window for an already cancelled opening", async (t) => {
    const { descriptor } = register();
    const openWindow = t.mock.method(lumine.applicationDelegate, "open", () => {});
    const controller = new AbortController();
    controller.abort();
    assert.equal(
      await workspace.openPathInNewWindow(filePath, {
        opener: "test-viewer",
        signal: controller.signal,
      }),
      undefined,
    );
    assert.equal(openWindow.mock.callCount(), 0);
    assert.equal(descriptor.open.mock.callCount(), 0);
  });

  it("keeps side-effect actions as defaults while refusing window destinations", async (t) => {
    const { descriptor } = register({
      destinations: ["current"],
      open: t.mock.fn(() => ""),
    });
    const openWindow = t.mock.method(lumine.applicationDelegate, "open", () => {});
    assert.deepEqual(workspace.getAvailablePathOpeners(filePath)[0], {
      id: "test-viewer",
      label: "Test Viewer",
      isDefault: true,
      destinations: ["current"],
    });
    await assert.rejects(workspace.openPathInNewWindow(filePath), {
      message: /does not support.*new-window/,
    });
    await assert.rejects(
      workspace.open(filePath, { opener: "test-viewer", destination: "detached-window" }),
      { message: /does not support.*detached-window/ },
    );
    assert.equal(openWindow.mock.callCount(), 0);
    assert.equal(descriptor.open.mock.callCount(), 0);
    assert.deepEqual(pane.getItems(), []);
    assert.equal(await workspace.open(filePath), undefined);
    assert.equal(descriptor.open.mock.callCount(), 1);
  });

  it("rejects malformed kinds and destination declarations", () => {
    assert.throws(() => register({ description: "  " }), { message: /description/ });
    assert.throws(() => register({ description: () => "Run" }), { message: /description/ });
    assert.throws(() => register({ pathKinds: ["folder"] }), { message: /pathKinds/ });
    assert.throws(() => register({ destinations: [] }), { message: /destinations/ });
    assert.throws(() => register({ destinations: ["new-window"] }), { message: /current/ });
    assert.throws(() => register({ id: "project-folder" }), { message: /already registered/ });
    assert.throws(() => workspace.getAvailablePathOpeners(filePath, { pathKind: "unknown" }), {
      message: /path kind/,
    });
  });

  it("retains the core pending-item reuse lifecycle for a chosen opener", async () => {
    register({
      canOpen: (uri) => uri.startsWith(filePath),
      canReusePendingItem: (item) => item.type === "viewer",
      reusePendingItem: async (item, uri, _options, { signal }) => {
        assert.equal(signal.aborted, false);
        item.setURI(uri);
      },
    });
    const first = await workspace.open(filePath, { opener: "test-viewer", pending: true });
    const next = await workspace.open(`${filePath}.next`, { opener: "test-viewer", pending: true });
    assert.equal(next, first);
    assert.equal(next.getURI(), `${filePath}.next`);
    assert.deepEqual(pane.getItems(), [first]);
  });

  it("disposes an unpresented result when its opener retires during loading", async () => {
    let finish, entered;
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    const result = new Promise((resolve) => {
      finish = resolve;
    });
    const { lease } = register({
      open: () => {
        entered();
        return result;
      },
    });
    const opening = workspace.open(filePath);
    await started;
    lease.dispose();
    const item = makeItem(filePath);
    finish(item);
    assert.equal(await opening, undefined);
    assert.equal(item.isDestroyed(), true);
    assert.deepEqual(pane.getItems(), []);
  });

  it("cancels a picker-owned opening and disposes its late viewer", async () => {
    let finish, entered;
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    const result = new Promise((resolve) => {
      finish = resolve;
    });
    register({
      open: () => {
        entered();
        return result;
      },
    });
    const controller = new AbortController();
    const opening = workspace.open(filePath, { opener: "test-viewer", signal: controller.signal });
    await started;
    controller.abort();
    const item = makeItem(filePath);
    finish(item);
    assert.equal(await opening, undefined);
    assert.equal(item.isDestroyed(), true);
    assert.deepEqual(pane.getItems(), []);
  });

  it("rejects duplicate IDs and asynchronous applicability predicates", () => {
    register();
    assert.throws(() => register(), { message: /already registered/ });
    register({ id: "async-viewer", canOpen: () => Promise.resolve(true) });
    assert.throws(() => workspace.getAvailablePathOpeners(filePath), { message: /synchronously/ });
  });

  it("does not advertise path openers for internal workspace URIs", () => {
    register();
    assert.deepEqual(workspace.getAvailablePathOpeners("lumine://settings"), []);
    assert.deepEqual(workspace.getAvailablePathOpeners(`markdown-preview://${filePath}`), []);
  });
});
