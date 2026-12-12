const path = require("path");
const { pathToFileURL } = require("url");
const { CompositeDisposable, Emitter } = require("@lumine-code/event-kit");
const TextEditor = require("../src/text-editor");

describe("Path openers", () => {
  const filePath = path.join(__dirname, "fixtures", "sample.js");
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
      open: jasmine.createSpy("open viewer").and.callFake((uri) => makeItem(uri)),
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
    it("discovers descriptors on the first query after local URI and kind normalization", () => {
      let descriptor;
      const prepare = jasmine.createSpy("prepare openers").and.callFake(({ uri, options }) => {
        expect(uri).toBe(filePath);
        expect(options).toEqual(
          jasmine.objectContaining({ pathKind: "file", uriFragment: "#page=2" }),
        );
        descriptor ??= register().descriptor;
      });
      registrations.add(workspace.onWillResolvePathOpeners(prepare));
      expect(prepare).not.toHaveBeenCalled();
      const uri = `${pathToFileURL(filePath).href}#page=2`;
      expect(workspace.getAvailablePathOpeners(uri)[0].id).toBe("test-viewer");
      expect(workspace.getAvailablePathOpeners(uri)[0].id).toBe("test-viewer");
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(descriptor.open).not.toHaveBeenCalled();
    });

    it("prepares an explicit opener ID before its first opening", async () => {
      let descriptor;
      registrations.add(
        workspace.onWillResolvePathOpeners(({ uri, options }) => {
          expect(uri).toBe(filePath);
          expect(options.opener).toBe("late-viewer");
          descriptor ??= register({ id: "late-viewer" }).descriptor;
        }),
      );
      const item = await workspace.open(`${pathToFileURL(filePath).href}#part`, {
        opener: "late-viewer",
      });
      expect(item.type).toBe("viewer");
      expect(descriptor.open).toHaveBeenCalledTimes(1);
      const [openedURI, openedOptions] = descriptor.open.calls.mostRecent().args;
      expect(openedURI).toBe(filePath);
      expect(openedOptions.opener).toBe("late-viewer");
      expect(openedOptions.uriFragment).toBe("#part");
    });

    it("retains destination restrictions for descriptors discovered during explicit lookup", () => {
      let descriptor;
      registrations.add(
        workspace.onWillResolvePathOpeners(({ options }) => {
          expect(options.destination).toBe("detached-window");
          expect(options.pathKind).toBe("file");
          descriptor ??= register({ id: "local-action", destinations: ["current"] }).descriptor;
        }),
      );
      expect(() =>
        workspace.resolvePathOpener(pathToFileURL(filePath).href, {
          opener: "local-action",
          destination: "detached-window",
        }),
      ).toThrowError(/does not support.*detached-window/);
      expect(descriptor.open).not.toHaveBeenCalled();
    });

    it("provides directory kind before discovering a directory-specific opener", () => {
      const directory = path.dirname(filePath);
      registrations.add(
        workspace.onWillResolvePathOpeners(({ uri, options }) => {
          expect(uri).toBe(directory);
          expect(options.pathKind).toBe("directory");
          register({ id: "late-directory", pathKinds: ["directory"], canOpen: () => true });
        }),
      );
      expect(workspace.getAvailablePathOpeners(directory)[0].id).toBe("late-directory");
    });

    it("removes callbacks independently of the descriptors they registered", () => {
      let descriptor;
      const prepare = jasmine.createSpy("prepare").and.callFake(() => {
        descriptor ??= register().descriptor;
      });
      const discovery = workspace.onWillResolvePathOpeners(prepare);
      registrations.add(discovery);
      workspace.getAvailablePathOpeners(filePath);
      discovery.dispose();
      expect(workspace.getAvailablePathOpeners(filePath)[0].id).toBe("test-viewer");
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(descriptor.open).not.toHaveBeenCalled();
    });

    it("retires discovery subscriptions on reset without letting old disposers retire new ones", () => {
      const prepare = jasmine.createSpy("prepare");
      const previous = workspace.onWillResolvePathOpeners(prepare);
      registrations.add(previous);
      workspace.reset(lumine.packages);
      workspace.getAvailablePathOpeners(filePath);
      expect(prepare).not.toHaveBeenCalled();
      registrations.add(workspace.onWillResolvePathOpeners(prepare));
      previous.dispose();
      workspace.getAvailablePathOpeners(filePath);
      expect(prepare).toHaveBeenCalledTimes(1);
    });

    it("skips a running callback during reentrant resolution and can retire a pending callback", () => {
      const skipped = jasmine.createSpy("retired listener");
      let second;
      const first = jasmine.createSpy("reentrant prepare").and.callFake(() => {
        second.dispose();
        expect(workspace.getAvailablePathOpeners(filePath)[0].id).toBe("text-editor");
        expect(workspace.resolvePathOpener(filePath).id).toBe("text-editor");
      });
      registrations.add(workspace.onWillResolvePathOpeners(first));
      second = workspace.onWillResolvePathOpeners(skipped);
      registrations.add(second);
      workspace.getAvailablePathOpeners(filePath);
      expect(first).toHaveBeenCalledTimes(1);
      expect(skipped).not.toHaveBeenCalled();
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
      expect(() => workspace.getAvailablePathOpeners(filePath)).toThrow(failure);
      expect(workspace.getAvailablePathOpeners(filePath)[0].id).toBe("test-viewer");
      expect(calls).toBe(2);
    });

    it("rejects Promise-returning callbacks and allows disposal after rejection", () => {
      expect(() => workspace.onWillResolvePathOpeners(null)).toThrowError(/function/);
      const discovery = workspace.onWillResolvePathOpeners(() => Promise.resolve());
      registrations.add(discovery);
      expect(() => workspace.getAvailablePathOpeners(filePath)).toThrowError(/synchronously/);
      discovery.dispose();
      expect(workspace.getAvailablePathOpeners(filePath)[0].id).toBe("text-editor");
    });

    it("does not discover for internal or remote URIs or an invalid path kind", () => {
      const prepare = jasmine.createSpy("prepare local paths");
      registrations.add(workspace.onWillResolvePathOpeners(prepare));
      for (const uri of [
        "lumine://settings",
        `markdown-preview://${filePath}`,
        "https://example.test/file.js",
        "ssh://example.test/file.js",
      ]) {
        expect(workspace.getAvailablePathOpeners(uri)).toEqual([]);
        expect(workspace.resolvePathOpener(uri)).toBeNull();
        expect(() => workspace.resolvePathOpener(uri, { opener: "missing" })).toThrowError(
          /not available/,
        );
      }
      expect(() =>
        workspace.getAvailablePathOpeners(filePath, { pathKind: "unknown" }),
      ).toThrowError(/path kind/);
      expect(prepare).not.toHaveBeenCalled();
    });
  });

  it("discovers the default and Text Editor without opening either", () => {
    const { descriptor } = register();
    expect(workspace.getAvailablePathOpeners(filePath)).toEqual([
      { id: "test-viewer", label: "Test Viewer", isDefault: true, destinations },
      { id: "text-editor", label: "Text Editor", isDefault: false, destinations },
    ]);
    expect(descriptor.open).not.toHaveBeenCalled();
    expect(pane.getItems()).toEqual([]);
  });

  it("keeps manual choices available and computes the default from current preferences", async () => {
    let automatic = false;
    register({ isDefaultEligible: () => automatic });
    expect(workspace.getAvailablePathOpeners(filePath)[0].id).toBe("text-editor");
    expect(workspace.getAvailablePathOpeners(filePath)[1].id).toBe("test-viewer");
    const text = await workspace.open(filePath);
    expect(text instanceof TextEditor).toBe(true);
    automatic = true;
    expect(workspace.getAvailablePathOpeners(filePath)[0].id).toBe("test-viewer");
    const viewer = await workspace.open(filePath);
    expect(viewer.type).toBe("viewer");
    expect(viewer).not.toBe(text);
  });

  it("resolves role fallbacks from current availability, preferences and registrations", async () => {
    let available = true;
    let automatic = true;
    const { descriptor: fallback } = register({
      id: "source-import",
      fallbackFor: "test-role",
      open: jasmine.createSpy("import source").and.returnValue(""),
    });
    const { descriptor: preferred, lease } = register({
      defaultRole: "test-role",
      canOpen: (uri) => available && uri === filePath,
      isDefaultEligible: () => automatic,
    });

    expect(
      workspace.getAvailablePathOpeners(filePath).map(({ id, isDefault }) => [id, isDefault]),
    ).toEqual([
      ["test-viewer", true],
      ["source-import", false],
      ["text-editor", false],
    ]);
    const viewer = await workspace.open(filePath);
    expect(preferred.open).toHaveBeenCalledTimes(1);
    expect(fallback.open).not.toHaveBeenCalled();
    await pane.destroyItem(viewer, true);
    await workspace.open(filePath, { opener: "source-import" });
    expect(fallback.open).toHaveBeenCalledTimes(1);

    automatic = false;
    expect(workspace.resolvePathOpener(filePath).id).toBe("source-import");
    automatic = true;
    available = false;
    expect(workspace.resolvePathOpener(filePath).id).toBe("source-import");
    available = true;
    lease.dispose();
    expect(workspace.getAvailablePathOpeners(filePath).map(({ id }) => id)).toEqual([
      "source-import",
      "text-editor",
    ]);
    await workspace.open(filePath);
    expect(fallback.open).toHaveBeenCalledTimes(2);
  });

  it("keeps registration order between a role and unrelated automatic openers", () => {
    let automatic = true;
    register({ id: "source-import", fallbackFor: "test-role" });
    register({ id: "other-viewer" });
    register({ defaultRole: "test-role", isDefaultEligible: () => automatic });

    const choices = () => workspace.getAvailablePathOpeners(filePath).map(({ id }) => id);
    expect(choices()).toEqual(["other-viewer", "source-import", "test-viewer", "text-editor"]);
    expect(workspace.resolvePathOpener(filePath).id).toBe("other-viewer");
    automatic = false;
    expect(choices()).toEqual(["source-import", "other-viewer", "test-viewer", "text-editor"]);
    expect(workspace.resolvePathOpener(filePath).id).toBe("source-import");
  });

  it("rejects malformed or conflicting default role declarations", () => {
    expect(() => register({ defaultRole: "" })).toThrowError(/defaultRole/);
    expect(() => register({ fallbackFor: true })).toThrowError(/fallbackFor/);
    expect(() => register({ defaultRole: "first", fallbackFor: "second" })).toThrowError(
      /defaultRole.*fallbackFor/,
    );
  });

  it("uses the first eligible opener for both discovery and ordinary opening", async () => {
    const first = register({ isDefaultEligible: () => false });
    const second = register({
      id: "second-viewer",
      label: "Second Viewer",
      open: jasmine.createSpy("second viewer").and.callFake((uri) => makeItem(uri, "second")),
      handlesItem: (item) => item.type === "second",
    });
    expect(workspace.getAvailablePathOpeners(filePath)[0].id).toBe("second-viewer");
    const item = await workspace.open(filePath);
    expect(item.type).toBe("second");
    expect(first.descriptor.open).not.toHaveBeenCalled();
    expect(second.descriptor.open).toHaveBeenCalledTimes(1);
  });

  it("explicitly chooses a manual opener instead of an existing text editor", async () => {
    register({ isDefaultEligible: () => false });
    const text = await workspace.open(filePath);
    const viewer = await workspace.open(filePath, { opener: "test-viewer" });
    expect(viewer.type).toBe("viewer");
    expect(pane.getItems()).toEqual([text, viewer]);
    expect(await workspace.open(filePath, { opener: "test-viewer" })).toBe(viewer);
    expect(await workspace.open(filePath, { opener: "text-editor" })).toBe(text);
  });

  it("opens Text Editor alongside a default viewer without changing the default", async () => {
    const { descriptor } = register();
    const viewer = await workspace.open(filePath);
    const text = await workspace.open(filePath, { opener: "text-editor" });
    expect(text instanceof TextEditor).toBe(true);
    expect(pane.getItems()).toEqual([viewer, text]);
    expect(await workspace.open(filePath)).toBe(viewer);
    expect(descriptor.open).toHaveBeenCalledTimes(1);
    expect(workspace.getAvailablePathOpeners(filePath)[0].id).toBe("test-viewer");
  });

  it("finds a restored matching viewer by its file path despite a different URI", async () => {
    const { descriptor } = register();
    const restored = makeItem(filePath, "viewer", true);
    const dock = workspace.getRightDock().getActivePane();
    dock.addItem(restored);
    expect(await workspace.open(filePath, { opener: "test-viewer", searchAllPanes: true })).toBe(
      restored,
    );
    expect(descriptor.open).not.toHaveBeenCalled();
  });

  it("finds path hits and misses without copying the tab list or reading unrelated editors", () => {
    register();
    const opener = workspace.resolvePathOpener(filePath, { pathKind: "file" });
    const other = workspace.buildTextEditor();
    pane.addItem(other);
    const viewer = makeItem(filePath, "viewer", true);
    pane.addItem(viewer);

    const items = spyOn(pane, "getItems").and.callThrough();
    const uri = spyOn(other, "getURI").and.callThrough();
    const source = spyOn(other, "getPath").and.callThrough();
    expect(workspace.itemForPathOpener(pane, filePath, opener)).toBe(viewer);
    expect(workspace.paneForPathOpener(filePath, opener)).toBe(pane);
    expect(workspace.paneForPathOpener(filePath + ".missing", opener)).toBeUndefined();
    expect(workspace.itemForPathOpener(pane, filePath, null)).toBeUndefined();
    expect(workspace.itemForPathOpener(pane, viewer.getURI(), null)).toBe(viewer);
    expect(items).not.toHaveBeenCalled();
    expect(uri).not.toHaveBeenCalled();
    expect(source).not.toHaveBeenCalled();
  });

  it("checks each matching view once in current tab order and keeps fragment identity", () => {
    const handlesItem = jasmine
      .createSpy("handlesItem")
      .and.callFake((item, uri, options) => item.fragment === options.uriFragment);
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
    expect(lookup()).toBe(second);
    expect(handlesItem.calls.allArgs()).toEqual([
      [first, filePath, options],
      [second, filePath, options],
    ]);

    pane.moveItem(second, 0);
    handlesItem.calls.reset();
    expect(lookup()).toBe(second);
    expect(handlesItem).toHaveBeenCalledOnceWith(second, filePath, options);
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
    expect(workspace.itemForPathOpener(pane, filePath, opener)).toBe(current);
  });

  it("rechecks the URI when a prepared viewer changes while opening yields", async () => {
    const { descriptor } = register();
    const original = makeItem(filePath, "viewer", true);
    pane.addItem(original);
    const opening = workspace.open(filePath, { opener: descriptor.id, searchAllPanes: true });
    original.setURI(filePath + ".other");
    const opened = await opening;
    expect(opened).not.toBe(original);
    expect(opened.getURI()).toBe(filePath);
    expect(descriptor.open).toHaveBeenCalledTimes(1);
  });

  it("reuses unmarked items only in the registration that created them", async () => {
    const { lease } = register({ handlesItem: undefined });
    const viewer = await workspace.open(filePath);
    const first = workspace.resolvePathOpener(filePath, { pathKind: "file" });
    expect(workspace.itemForPathOpener(pane, filePath, first)).toBe(viewer);
    lease.dispose();
    register({ handlesItem: undefined });
    const replacement = workspace.resolvePathOpener(filePath, { pathKind: "file" });
    expect(workspace.itemForPathOpener(pane, filePath, first)).toBeUndefined();
    expect(workspace.itemForPathOpener(pane, filePath, replacement)).toBeUndefined();
    expect(await workspace.open(filePath)).not.toBe(viewer);
  });

  it("honors searchAllPanes before a picker's captured destination pane", async () => {
    register();
    const viewer = await workspace.open(filePath);
    const destination = pane.splitRight();
    expect(
      await workspace.open(filePath, {
        opener: "test-viewer",
        pane: destination,
        searchAllPanes: true,
      }),
    ).toBe(viewer);
    expect(destination.getItems()).toEqual([]);
    const text = await workspace.open(filePath, {
      opener: "text-editor",
      pane: destination,
      searchAllPanes: true,
    });
    expect(text instanceof TextEditor).toBe(true);
    expect(destination.getItems()).toContain(text);
  });

  it("finds the viewer in another pane after waiting for its opening", async () => {
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const { descriptor } = register({
      open: jasmine.createSpy("open viewer").and.callFake(async (uri) => {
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
    expect(await duplicate).toBe(viewer);
    expect(pane.getItems()).toEqual([viewer]);
    expect(destination.getItems()).toEqual([]);
    expect(descriptor.open).toHaveBeenCalledTimes(1);
  });

  it("reuses a text editor that moves to another pane before reopening resumes", async () => {
    const destination = pane.splitRight({ activate: false });
    const editor = await workspace.open(filePath, { pane, opener: "text-editor" });

    const reopening = workspace.open(filePath, { opener: "text-editor", searchAllPanes: true });
    pane.moveItemToPane(editor, destination, undefined, { preserveSourcePane: true });

    expect(await reopening).toBe(editor);
    expect(pane.getItems()).toEqual([]);
    expect(destination.getItems()).toEqual([editor]);
  });

  it("finds a viewer added during the persisted location lookup", async () => {
    const { descriptor } = register();
    const destination = pane.splitRight({ activate: false });
    const location = Promise.withResolvers();
    workspace.enablePersistence = true;
    const load = spyOn(workspace.itemLocationStore, "load").and.returnValue(location.promise);

    const opening = workspace.open(filePath, { opener: "test-viewer", searchAllPanes: true });
    expect(load).toHaveBeenCalledOnceWith(filePath);
    const viewer = makeItem(filePath);
    destination.addItem(viewer);
    location.resolve("right");

    expect(await opening).toBe(viewer);
    expect(destination.getItems()).toEqual([viewer]);
    expect(workspace.getRightDock().getPaneItems()).toEqual([]);
    expect(descriptor.open).not.toHaveBeenCalled();
  });

  it("opens concurrent choices as distinct types for the same file", async () => {
    const { descriptor } = register();
    const [viewer, text] = await Promise.all([
      workspace.open(filePath, { opener: "test-viewer" }),
      workspace.open(filePath, { opener: "text-editor" }),
    ]);
    expect(viewer.type).toBe("viewer");
    expect(text instanceof TextEditor).toBe(true);
    expect(pane.getItems()).toContain(viewer);
    expect(pane.getItems()).toContain(text);
    expect(descriptor.open).toHaveBeenCalledTimes(1);
  });

  it("refuses unavailable and retired explicit choices without falling back", async () => {
    const { lease, descriptor } = register();
    await expectAsync(
      workspace.open(`${filePath}.other`, { opener: "test-viewer" }),
    ).toBeRejected();
    lease.dispose();
    await expectAsync(workspace.open(filePath, { opener: "test-viewer" })).toBeRejected();
    expect(descriptor.open).not.toHaveBeenCalled();
    expect(pane.getItems()).toEqual([]);
    expect(workspace.getAvailablePathOpeners(filePath)).toEqual([
      { id: "text-editor", label: "Text Editor", isDefault: true, destinations },
    ]);
  });

  it("opens the fallback text type after a viewer loses availability", async () => {
    let supported = true;
    register({ canOpen: (uri) => supported && uri === filePath });
    const viewer = await workspace.open(filePath);
    supported = false;
    expect(workspace.getAvailablePathOpeners(filePath)[0].id).toBe("text-editor");
    const text = await workspace.open(filePath);
    expect(text instanceof TextEditor).toBe(true);
    expect(pane.getItems()).toEqual([viewer, text]);
  });

  it("normalizes local file URLs for discovery, opening and reuse", async () => {
    const { descriptor } = register();
    const url = `${pathToFileURL(filePath).href}#page=3`;
    expect(workspace.getAvailablePathOpeners(url)).toEqual(
      workspace.getAvailablePathOpeners(filePath),
    );
    const viewer = await workspace.open(url);
    expect(descriptor.open.calls.mostRecent().args[0]).toBe(filePath);
    expect(descriptor.open.calls.mostRecent().args[1].uriFragment).toBe("#page=3");
    expect(await workspace.open(filePath)).toBe(viewer);
    const text = await workspace.open(url, { opener: "text-editor" });
    expect(text instanceof TextEditor).toBe(true);
    expect(text.getPath()).toBe(filePath);
    expect(await workspace.open(filePath, { opener: "text-editor" })).toBe(text);
  });

  it("does not silently fall back when the selected opener cancels", async () => {
    register({ open: () => Promise.resolve(undefined) });
    expect(await workspace.open(filePath)).toBeUndefined();
    expect(pane.getItems()).toEqual([]);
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
      expect(item).toBe(pane.getPendingItem());
      expect(item.getURI()).toBe(filePath);
      expect(opened).toEqual([filePath]);
      expect(await workspace.open(filePath)).toBe(item);
      expect(open).toHaveBeenCalledTimes(1);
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
      expect(options.pane).toBe(destination);
      destination.destroy();
      expect(options.signal.aborted).toBeTrue();
      expect(await opening).toBeUndefined();
      const late = makeItem(filePath);
      ready.resolve(late);
      await conditionPromise(() => late.destroyed);
      expect(pane.getItems()).toEqual([]);
    });

    it("rejects conflicting responsibilities and discards an unpresented result", async () => {
      expect(() => register({ presentsItem: "yes" })).toThrowError(/boolean/);
      expect(() => register({ presentsItem: true })).toThrowError(/reuse/);
      expect(() =>
        register({ presentsItem: true, handlesItem: undefined, sideEffect: true }),
      ).toThrowError(/side effects/);
      const unpresented = makeItem(filePath);
      registerFolder(() => unpresented);
      expect(await workspace.open(directory)).toBeUndefined();
      expect(unpresented.isDestroyed()).toBeTrue();
      expect(pane.getItems()).toEqual([]);
    });
  });

  it("allows side-effect openers to handle a file without creating a pane item", async () => {
    const { descriptor } = register({
      destinations: ["current"],
      open: jasmine.createSpy("external").and.resolveTo(""),
    });
    expect(await workspace.open(filePath)).toBeUndefined();
    expect(descriptor.open).toHaveBeenCalledTimes(1);
    expect(pane.getItems()).toEqual([]);
  });

  it("opens a file in a viewer while its external opener is still pending", async () => {
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const { descriptor } = register({
      id: "external",
      destinations: ["current"],
      sideEffect: true,
      handlesItem: undefined,
      open: jasmine.createSpy("open externally").and.callFake(() => {
        entered.resolve();
        return finish.promise;
      }),
    });
    register();
    expect(workspace.getAvailablePathOpeners(filePath)[0].sideEffect).toBe(true);
    const external = workspace.open(filePath, { pane, opener: "external" });
    await entered.promise;
    const secondExternal = workspace.open(filePath, { pane, opener: "external" });
    const viewer = workspace.open(filePath, { pane, opener: "test-viewer" });

    try {
      await flushMicrotasks();
      expect(pane.getItems().map((item) => item.type)).toEqual(["viewer"]);
      expect(descriptor.open).toHaveBeenCalledTimes(1);
    } finally {
      finish.resolve("");
      await Promise.all([external, secondExternal, viewer]);
    }
    expect(descriptor.open).toHaveBeenCalledTimes(2);
  });

  it("keeps a pending text opening when an external action starts for the same file", async () => {
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const editor = workspace.buildTextEditor();
    spyOn(workspace, "openTextFile").and.callFake(() => {
      entered.resolve();
      return finish.promise;
    });
    const { descriptor } = register({
      id: "external",
      destinations: ["current"],
      sideEffect: true,
      handlesItem: undefined,
      open: jasmine.createSpy("open externally").and.returnValue(""),
    });
    const text = workspace.open(filePath, { pane, opener: "text-editor", pending: true });
    await entered.promise;
    const external = workspace.open(filePath, { pane, opener: "external", pending: true });

    try {
      await flushMicrotasks();
      expect(descriptor.open).toHaveBeenCalledTimes(1);
    } finally {
      finish.resolve(editor);
    }
    expect(await external).toBeUndefined();
    expect(await text).toBe(editor);
    expect(pane.getPendingItem()).toBe(editor);
  });

  it("lists directory openers with Project Root and never offers Text Editor", async () => {
    const directory = path.dirname(filePath);
    const filePredicate = jasmine.createSpy("file applicability").and.returnValue(true);
    register({ canOpen: filePredicate });
    const external = register({
      id: "external",
      label: "Open Externally",
      description: "Use the default application.",
      pathKinds: ["file", "directory"],
      destinations: ["current"],
      canOpen: () => true,
      isDefaultEligible: (_uri, options) => options.pathKind !== "directory",
      open: jasmine.createSpy("external").and.returnValue(""),
    });
    expect(workspace.getAvailablePathOpeners(directory)).toEqual([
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
    expect(filePredicate).not.toHaveBeenCalled();
    const setState = spyOn(lumine.project, "setState").and.resolveTo(true);
    expect(await workspace.open(directory)).toBeUndefined();
    expect(setState).toHaveBeenCalledOnceWith([directory]);
    expect(external.descriptor.open).not.toHaveBeenCalled();
    expect(pane.getItems()).toEqual([]);
    await expectAsync(workspace.open(directory, { opener: "text-editor" })).toBeRejected();
    await expectAsync(
      workspace.open(directory, { opener: "project-folder", destination: "detached-window" }),
    ).toBeRejected();
  });

  it("resolves the selected viewer before requesting a new independent window", async () => {
    register({ isDefaultEligible: () => false });
    const projectRoots = [__dirname, path.dirname(filePath)];
    spyOn(lumine.project, "getPaths").and.returnValue(projectRoots);
    const openWindow = spyOn(lumine.applicationDelegate, "open");
    const { devMode, safeMode } = lumine.applicationDelegate.getWindowLoadSettings();
    await workspace.openPathInNewWindow(filePath, { opener: "test-viewer" });
    expect(openWindow).toHaveBeenCalledOnceWith({
      pathsToOpen: [...projectRoots, filePath],
      opener: "test-viewer",
      openerPath: filePath,
      newWindow: true,
      reuseEmptyWindow: false,
      devMode,
      safeMode,
    });
    expect(pane.getItems()).toEqual([]);
  });

  it("requests the default project opener for a folder in an independent window", async () => {
    const directory = path.dirname(filePath);
    const openWindow = spyOn(lumine.applicationDelegate, "open");
    const setState = spyOn(lumine.project, "setState");
    const { devMode, safeMode } = lumine.applicationDelegate.getWindowLoadSettings();
    await workspace.openPathInNewWindow(directory);
    expect(openWindow).toHaveBeenCalledOnceWith({
      pathsToOpen: [directory],
      opener: "project-folder",
      openerPath: directory,
      newWindow: true,
      reuseEmptyWindow: false,
      devMode,
      safeMode,
    });
    expect(setState).not.toHaveBeenCalled();
    expect(pane.getItems()).toEqual([]);
  });

  it("carries a target file's cursor position into an independent window", async () => {
    const openWindow = spyOn(lumine.applicationDelegate, "open");
    await workspace.openPathInNewWindow(filePath, {
      opener: "text-editor",
      initialLine: 12,
      initialColumn: 3,
      uriFragment: "#nameddest=GROUP",
    });

    expect(openWindow.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({
        openerPath: filePath,
        initialLine: 12,
        initialColumn: 3,
        uriFragment: "#nameddest=GROUP",
      }),
    );
  });

  it("does not request a window for an already cancelled opening", async () => {
    const { descriptor } = register();
    const openWindow = spyOn(lumine.applicationDelegate, "open");
    const controller = new AbortController();
    controller.abort();
    expect(
      await workspace.openPathInNewWindow(filePath, {
        opener: "test-viewer",
        signal: controller.signal,
      }),
    ).toBeUndefined();
    expect(openWindow).not.toHaveBeenCalled();
    expect(descriptor.open).not.toHaveBeenCalled();
  });

  it("keeps side-effect actions as defaults while refusing window destinations", async () => {
    const { descriptor } = register({
      destinations: ["current"],
      open: jasmine.createSpy("external").and.returnValue(""),
    });
    const openWindow = spyOn(lumine.applicationDelegate, "open");
    expect(workspace.getAvailablePathOpeners(filePath)[0]).toEqual({
      id: "test-viewer",
      label: "Test Viewer",
      isDefault: true,
      destinations: ["current"],
    });
    await expectAsync(workspace.openPathInNewWindow(filePath)).toBeRejectedWithError(
      /does not support.*new-window/,
    );
    await expectAsync(
      workspace.open(filePath, { opener: "test-viewer", destination: "detached-window" }),
    ).toBeRejectedWithError(/does not support.*detached-window/);
    expect(openWindow).not.toHaveBeenCalled();
    expect(descriptor.open).not.toHaveBeenCalled();
    expect(pane.getItems()).toEqual([]);
    expect(await workspace.open(filePath)).toBeUndefined();
    expect(descriptor.open).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed kinds and destination declarations", () => {
    expect(() => register({ description: "  " })).toThrowError(/description/);
    expect(() => register({ description: () => "Run" })).toThrowError(/description/);
    expect(() => register({ pathKinds: ["folder"] })).toThrowError(/pathKinds/);
    expect(() => register({ destinations: [] })).toThrowError(/destinations/);
    expect(() => register({ destinations: ["new-window"] })).toThrowError(/current/);
    expect(() => register({ id: "project-folder" })).toThrowError(/already registered/);
    expect(() => workspace.getAvailablePathOpeners(filePath, { pathKind: "unknown" })).toThrowError(
      /path kind/,
    );
  });

  it("retains the core pending-item reuse lifecycle for a chosen opener", async () => {
    register({
      canOpen: (uri) => uri.startsWith(filePath),
      canReusePendingItem: (item) => item.type === "viewer",
      reusePendingItem: async (item, uri, _options, { signal }) => {
        expect(signal.aborted).toBe(false);
        item.setURI(uri);
      },
    });
    const first = await workspace.open(filePath, { opener: "test-viewer", pending: true });
    const next = await workspace.open(`${filePath}.next`, { opener: "test-viewer", pending: true });
    expect(next).toBe(first);
    expect(next.getURI()).toBe(`${filePath}.next`);
    expect(pane.getItems()).toEqual([first]);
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
    expect(await opening).toBeUndefined();
    expect(item.isDestroyed()).toBe(true);
    expect(pane.getItems()).toEqual([]);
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
    expect(await opening).toBeUndefined();
    expect(item.isDestroyed()).toBe(true);
    expect(pane.getItems()).toEqual([]);
  });

  it("rejects duplicate IDs and asynchronous applicability predicates", () => {
    register();
    expect(() => register()).toThrowError(/already registered/);
    register({ id: "async-viewer", canOpen: () => Promise.resolve(true) });
    expect(() => workspace.getAvailablePathOpeners(filePath)).toThrowError(/synchronously/);
  });

  it("does not advertise path openers for internal workspace URIs", () => {
    register();
    expect(workspace.getAvailablePathOpeners("lumine://settings")).toEqual([]);
    expect(workspace.getAvailablePathOpeners(`markdown-preview://${filePath}`)).toEqual([]);
  });
});
