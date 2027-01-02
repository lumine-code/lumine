const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");
const fs = require("fs");
const path = require("path");
const IconRegistry = require("../../../src/ui/icons/icon-registry");
const { Icon } = require("../../../src/ui/icons/icon-descriptor");
// The same object a package reaches for, which is the only way it can express
// `Icon.none()` — the answer that stops the chain.
const { Emitter, Icon: PublicIcon } = require("lumine");

describe("IconRegistry", () => {
  let registry;
  let container;

  beforeEach(() => {
    registry = new IconRegistry();
    container = document.createElement("div");
    // Live re-application only reaches elements that are in the document, so
    // the specs work against attached elements like real consumers do.
    document.body.appendChild(container);
  });

  afterEach(() => {
    registry.destroy();
    container.remove();
  });

  const element = () => {
    const node = document.createElement("span");
    container.appendChild(node);
    return node;
  };

  const provider = (iconFor, extra = {}) => ({ iconFor, ...extra });

  it("hands packages the same Icon factories core uses", () => {
    assert.equal(PublicIcon, Icon);
    assert.equal(PublicIcon.none().render, "none");
    assert.deepEqual(PublicIcon.classes(["a"]).classes, ["a"]);
  });

  it("shares one generated mask across class-based controls and releases it on reset", () => {
    const icons = new IconRegistry({ styleManager: lumine.styles });
    const count = () =>
      lumine.styles
        .getStyleElements()
        .filter((style) => style.dataset.dynamicStyle === "lumine-icon-masks").length;
    const before = count();
    try {
      assert.equal(icons.classNameFor("gear"), "icon-gear");
      assert.equal(icons.classNameFor("type-array"), "icon-type-array");
      assert.equal(icons.classNameFor("custom-icon"), "icon-custom-icon");
      assert.throws(() => icons.classNameFor("two classes"), TypeError);
      assert.equal(count(), before);
      const token = icons.classNameFor("plus", { set: "svg" });
      assert.equal(icons.classNameFor("plus", { set: "svg" }), token);
      assert.equal(icons.classNameFor("plus"), "icon-plus");
      assert.equal(count(), before + 1);
      const host = element();
      host.classList.add("icon", token);
      const mask = getComputedStyle(host, "::before");
      assert.match(mask.maskImage, /image\/svg\+xml/);
      assert.equal(mask.backgroundColor, getComputedStyle(host).color);
      assert.ok(parseFloat(mask.width) > 0);
      icons.clear();
      assert.equal(count(), before);
      assert.equal(icons.classNameFor("plus", { set: "svg" }), token);
      assert.equal(count(), before + 1);
    } finally {
      icons.destroy();
    }
    assert.equal(count(), before);
  });

  it("creates independent outline icons in the requested document", () => {
    const other = document.implementation.createHTMLDocument();
    const first = lumine.icons.create("more", { document: other });
    const second = lumine.icons.create("more");
    assert.ok(first.ownerDocument === other, "The SVG belongs to the supplied document");
    assert.ok(first.firstElementChild.ownerDocument === other, "The path belongs to that document");
    assert.ok(second.ownerDocument === document, "The SVG defaults to the current document");
    assert.equal(first.namespaceURI, "http://www.w3.org/2000/svg");
    assert.equal(first.firstElementChild.namespaceURI, first.namespaceURI);
    assert.equal(first.getAttribute("stroke-width"), "2");
    first.firstElementChild.setAttribute("d", "M0 0");
    first.classList.add("custom-icon");
    assert.equal(second.firstElementChild.getAttribute("d"), "M3 8h.25M8 8h.25M13 8h.25");
    assert.equal(second.hasAttribute("class"), false);
    assert.equal(second.parentNode, null);
  });

  it("creates Octicons, Atomicons and SVG icons in the supplied document using a single API", () => {
    const other = document.implementation.createHTMLDocument();
    for (const [name, set] of [
      ["search", "octicons"],
      ["search", "svg"],
      ["type-array", "atomicons"],
    ]) {
      const icon = registry.create(name, { document: other, set });
      assert.ok(icon.ownerDocument === other, name);
      assert.equal(icon.getAttribute("aria-hidden"), "true");
      if (set === "svg") assert.ok(icon.querySelector("path"));
      else assert.ok(icon.matches(`span.icon.icon-${name}`));
    }
  });

  it("switches live names between sets and restores an SVG after provider changes", () => {
    const node = element();
    const events = new Emitter();
    let name = "plus";
    const item = { getIconName: () => name, onDidChangeIcon: (fn) => events.on("icon", fn) };
    const lease = registry.applyTo(node, { item });
    assert.ok(node.classList.contains("icon-plus"));
    name = "reload";
    events.emit("icon");
    const svg = node.querySelector("svg.icon-glyph");
    assert.equal(svg.getAttribute("aria-hidden"), "true");
    assert.equal(svg.querySelector("path").getAttribute("d"), registry.getData("reload").d);
    assert.equal(getComputedStyle(svg.querySelector("path")).fill, "none");
    assert.equal(node.classList.contains("icon-plus"), false);
    const override = registry.defineNames({ reload: "icon-plus" });
    assert.ok(node.classList.contains("icon-plus"));
    assert.equal(node.childElementCount, 0);
    assert.equal(registry.create("reload").localName, "svg");
    override.dispose();
    assert.equal(node.querySelectorAll("svg").length, 1);
    const external = registry.addProvider(provider(() => Icon.none()));
    assert.equal(node.childElementCount, 0);
    external.dispose();
    assert.equal(node.querySelectorAll("svg").length, 1);
    name = "type-array";
    events.emit("icon");
    assert.ok(node.classList.contains("icon-type-array"));
    assert.equal(node.childElementCount, 0);
    lease.dispose();
    events.dispose();
    assert.equal(node.classList.length, 0);
  });

  it("draws every catalog path inside its viewBox using the inherited control color", () => {
    const catalog = require("../../../src/ui/icons/svg-icons");
    container.style.color = "rgb(12, 34, 56)";
    for (const name of catalog.keys()) container.append(registry.create(name, { set: "svg" }));
    for (const [index, [name, data]] of [...catalog].entries()) {
      const svg = container.children[index];
      assert.equal(svg.getAttribute("viewBox"), "0 0 16 16", name);
      assert.equal(svg.getAttribute("aria-hidden"), "true", name);
      assert.equal(svg.childElementCount, 1, name);
      const path = svg.querySelector("path");
      assert.equal(path.getAttribute("d"), data.d, name);
      assert.ok(CSS.supports("d", `path("${data.d}")`), name);
      const style = getComputedStyle(path);
      assert.equal(style.stroke, container.style.color, name);
      assert.equal(style.strokeWidth, name === "more" ? "2px" : "1.25px", name);
      assert.equal(style.strokeLinecap, "round", name);
      assert.equal(style.strokeLinejoin, "round", name);
      assert.equal(style.fill, "none", name);
      const { x, y, width, height } = path.getBBox();
      const margin = parseFloat(style.strokeWidth) / 2;
      assert.ok(path.getTotalLength() > 0, name);
      assert.ok(x >= margin && y >= margin, name);
      assert.ok(x + width <= 16 - margin && y + height <= 16 - margin, name);
    }
  });

  describe("the provider chain", () => {
    it("asks the next provider when one returns null", () => {
      registry.addProvider(provider(() => null, { id: "quiet" }));
      assert.deepEqual(registry.iconFor({ path: "/a/b.png" }).classes, ["icon-file-media"]);
    });

    it("stops at the first provider that answers", (t) => {
      const low = t.mock.fn(mockResults.returns(Icon.classes(["low"])));
      registry.addProvider(provider(low), { priority: 1 });
      registry.addProvider(
        provider(() => Icon.classes(["high"])),
        { priority: 2 },
      );

      assert.deepEqual(registry.iconFor({ path: "/a/b.png" }).classes, ["high"]);
      assert.equal(low.mock.callCount(), 0);
    });

    it("orders by priority regardless of registration order", () => {
      registry.addProvider(
        provider(() => Icon.classes(["first"])),
        { priority: 1 },
      );
      registry.addProvider(
        provider(() => Icon.classes(["second"])),
        { priority: 9 },
      );
      assert.deepEqual(registry.iconFor({ path: "/a" }).classes, ["second"]);
    });

    it("breaks ties by registration order", () => {
      registry.addProvider(
        provider(() => Icon.classes(["first"])),
        { priority: 5 },
      );
      registry.addProvider(
        provider(() => Icon.classes(["second"])),
        { priority: 5 },
      );
      assert.deepEqual(registry.iconFor({ path: "/a" }).classes, ["first"]);
    });

    // The distinction provider authors most need: `null` passes the question
    // along, `Icon.none()` answers it.
    it("treats Icon.none() as an answer that ends the chain", () => {
      registry.addProvider(provider(() => Icon.none()));
      assert.equal(registry.iconFor({ path: "/a/b.png" }).render, "none");
    });

    it("rejects a provider answer that is not an Icon descriptor", (t) => {
      t.mock.method(console, "error", () => {});
      registry.addProvider(
        provider(() => "one two"),
        { priority: 2, id: "loose" },
      );
      registry.addProvider(
        provider(() => ({ render: "image" })),
        {
          priority: 3,
          id: "hand-rolled",
        },
      );

      assert.deepEqual(
        registry.iconFor({
          path: "/a",
          hints: { directory: false, symlink: false },
        }).classes,
        ["icon-file-text"],
      );
      assert.equal(console.error.mock.calls[0].arguments[0], 'Icon provider "hand-rolled" threw');
      assert.equal(console.error.mock.calls[1].arguments[0], 'Icon provider "loose" threw');
      assert.equal(
        console.error.mock.calls.at(-1).arguments[1].message,
        "Icon providers must return an Icon descriptor or null",
      );
    });

    it("never calls a provider for a type it does not declare", (t) => {
      const spy = t.mock.fn(mockResults.returns(Icon.classes(["k"])));
      registry.addProvider(provider(spy, { handles: ["kind"] }));
      registry.iconFor({ path: "/a" });
      assert.equal(spy.mock.callCount(), 0);
      assert.deepEqual(registry.iconFor({ kind: "class" }).classes, ["k"]);
    });

    it("skips a provider that throws rather than failing the chain", (t) => {
      t.mock.method(console, "error", () => {});
      registry.addProvider(
        provider(() => {
          throw new Error("boom");
        }),
        { priority: 5 },
      );
      assert.deepEqual(registry.iconFor({ path: "/a/b.png" }).classes, ["icon-file-media"]);
      assert.notEqual(console.error.mock.callCount(), 0);
    });

    it("falls back to the built-in answer once a provider is disposed", () => {
      const disposable = registry.addProvider(provider(() => Icon.classes(["mine"])));
      assert.deepEqual(registry.iconFor({ path: "/a/b.png" }).classes, ["mine"]);
      disposable.dispose();
      assert.deepEqual(registry.iconFor({ path: "/a/b.png" }).classes, ["icon-file-media"]);
    });

    it("rejects a provider with no iconFor", () => {
      assert.throws(() => registry.addProvider({}));
      assert.throws(() =>
        registry.addProvider(
          provider(() => null),
          { priority: NaN },
        ),
      );
    });

    it("stamps the answering provider onto the descriptor", () => {
      registry.addProvider(provider(() => Icon.classes(["mine"]), { id: "mine" }));
      assert.equal(registry.iconFor({ path: "/a" }).providerId, "mine");
    });
  });

  describe("skipFallback", () => {
    // What keeps a plain tab's title unadorned: an icon only appears when
    // something other than the built-in mapping had an opinion.
    it("renders nothing when only the built-in provider answered", () => {
      assert.equal(registry.iconFor({ path: "/a/b.png" }, { skipFallback: true }).render, "none");
    });

    it("renders once a real provider answers", () => {
      registry.addProvider(provider(() => Icon.classes(["mine"])));
      assert.deepEqual(registry.iconFor({ path: "/a/b.png" }, { skipFallback: true }).classes, [
        "mine",
      ]);
    });
  });

  describe("the vocabularies", () => {
    it("prefixes a semantic name", () => {
      assert.deepEqual(registry.iconFor({ name: "gear" }).classes, ["icon-gear"]);
    });

    it("resolves a pane item through its icon name", () => {
      const item = { getIconName: () => "markdown", getPath: () => "/a/b.md" };
      assert.deepEqual(registry.iconFor({ item }).classes, ["icon-markdown"]);
    });

    it("maps known kinds and badges unknown ones", () => {
      assert.deepEqual(registry.iconFor({ kind: "class" }).classes, ["icon-puzzle"]);
      assert.equal(registry.iconFor({ kind: "type-parameter" }).render, "none");

      const unknown = registry.iconFor({ kind: "macro" });
      assert.equal(unknown.render, "letter");
      assert.equal(unknown.letter, "m");
    });

    it("lets names and kinds be overridden and restored", () => {
      const disposable = registry.defineNames({ gear: "icon-tools" });
      assert.deepEqual(registry.iconFor({ name: "gear" }).classes, ["icon-tools"]);
      disposable.dispose();
      assert.deepEqual(registry.iconFor({ name: "gear" }).classes, ["icon-gear"]);
    });

    it("lets an override remove an icon entirely", () => {
      registry.defineKinds({ class: null });
      assert.equal(registry.iconFor({ kind: "class" }).render, "none");
    });
  });

  describe("central path metadata", () => {
    it("does not inspect a path the caller identifies as a file", (t) => {
      const lstat = t.mock.method(fs, "lstatSync", () => {});
      const filePath = path.resolve("known-file.js");

      assert.deepEqual(registry.iconFor({ path: filePath, hints: { directory: false } }).classes, [
        "icon-file-text",
      ]);
      assert.deepEqual(
        registry.iconFor({
          path: filePath,
          hints: { directory: false, symlink: true },
        }).classes,
        ["icon-file-symlink-file"],
      );
      assert.equal(lstat.mock.callCount(), 0);
    });

    it("inspects a missing path only once before classifying it by name", (t) => {
      const lstat = t.mock.method(
        fs,
        "lstatSync",
        mockResults.throws(Object.assign(new Error("missing"), { code: "ENOENT" })),
      );
      const filePath = path.resolve("missing.png");

      assert.deepEqual(registry.iconFor({ path: filePath }).classes, ["icon-file-media"]);
      assert.equal(lstat.mock.callCount(), 1);
    });

    it("derives and caches symlink state while explicit hints still win", (t) => {
      const filePath = path.resolve("linked-directory");
      const lstat = t.mock.method(
        fs,
        "lstatSync",
        mockResults.returns({
          isDirectory: () => false,
          isSymbolicLink: () => true,
        }),
      );
      t.mock.method(fs, "statSync", mockResults.returns({ isDirectory: () => true }));

      assert.deepEqual(registry.iconFor({ path: filePath, hints: { directory: true } }).classes, [
        "icon-file-symlink-directory",
      ]);
      registry.iconFor({ path: filePath, hints: { directory: true } });
      assert.equal(lstat.mock.callCount(), 1);

      lstat.mock.mockImplementation(
        mockResults.returns({
          isDirectory: () => true,
          isSymbolicLink: () => false,
        }),
      );
      registry.invalidate({ paths: [filePath] });
      assert.deepEqual(registry.iconFor({ path: filePath, hints: { directory: true } }).classes, [
        "icon-file-directory",
      ]);
      assert.equal(lstat.mock.callCount(), 2);

      assert.deepEqual(
        registry.iconFor({
          path: filePath,
          hints: { directory: true, symlink: false },
        }).classes,
        ["icon-file-directory"],
      );
    });

    it("derives repository roots and submodules and repaints on routing changes", (t) => {
      const changes = new Emitter();
      const repositoryPath = path.resolve("repository");
      const submodulePath = path.join(repositoryPath, "vendor");
      const lstat = t.mock.method(
        fs,
        "lstatSync",
        mockResults.returns({
          isDirectory: () => true,
          isSymbolicLink: () => false,
        }),
      );
      let repository = null;
      registry.attachRepositories({
        getForPath: () => repository,
        onDidChange: (callback) => changes.on("change", callback),
      });

      const node = element();
      registry.applyTo(node, {
        path: repositoryPath,
        hints: { directory: true },
      });
      assert.ok(node.classList.contains("icon-file-directory"));

      repository = {
        relativize: (filePath) => (filePath === repositoryPath ? "" : "vendor"),
        isSubmodule: (filePath) => filePath === submodulePath,
      };
      changes.emit("change", { routingChangedPrefixes: [repositoryPath] });
      registry.flushRepositoryInvalidations();
      assert.ok(node.classList.contains("icon-repo"));
      assert.ok(!node.classList.contains("icon-file-directory"));
      assert.equal(lstat.mock.callCount(), 1);
      assert.deepEqual(
        registry.iconFor({
          path: submodulePath,
          hints: { directory: true, symlink: false },
        }).classes,
        ["icon-file-submodule"],
      );

      assert.deepEqual(
        registry.iconFor({
          path: repositoryPath,
          hints: {
            directory: true,
            symlink: false,
            repositoryRoot: false,
            submodule: false,
          },
        }).classes,
        ["icon-file-directory"],
      );
    });

    it("ignores non-routing repository events and invalidates only changed prefixes", (t) => {
      const changes = new Emitter();
      const leftPath = path.resolve("left-repository");
      const rightPath = path.resolve("left-repository-sibling");
      let leftIsRepository = false;
      const getForPath = t.mock.fn((filePath) => {
        if (!leftIsRepository || filePath !== leftPath) return null;
        return {
          relativize: (candidate) => (candidate === leftPath ? "" : candidate),
          isSubmodule: () => false,
        };
      });
      registry.attachRepositories({
        getForPath,
        onDidChange: (callback) => changes.on("change", callback),
      });

      const left = element();
      const right = element();
      const hints = { directory: true, symlink: false };
      registry.applyTo(left, { path: leftPath, hints });
      registry.applyTo(right, { path: rightPath, hints });
      assert.equal(getForPath.mock.callCount(), 2);

      changes.emit("change", { routingChangedPrefixes: [] });
      registry.flushRepositoryInvalidations();
      assert.equal(getForPath.mock.callCount(), 2);

      leftIsRepository = true;
      changes.emit("change", {
        routingChangedPrefixes: [leftPath, path.join(leftPath, "nested")],
      });
      registry.flushRepositoryInvalidations();
      assert.ok(left.classList.contains("icon-repo"));
      assert.ok(right.classList.contains("icon-file-directory"));
      assert.equal(getForPath.mock.callCount(), 3);
    });

    it("keeps repository metadata indexed after its descriptor is evicted", () => {
      registry.destroy();
      registry = new IconRegistry({ cacheSizes: { path: 2, repository: 10 } });
      const changes = new Emitter();
      const repositoryPath = path.resolve("evicted-repository");
      let repository = null;
      registry.attachRepositories({
        getForPath: () => repository,
        onDidChange: (callback) => changes.on("change", callback),
      });
      const directoryHints = { directory: true, symlink: false };
      const fileHints = { directory: false, symlink: false };

      registry.iconFor({ path: repositoryPath, hints: directoryHints });
      registry.iconFor({ path: path.resolve("other-a.js"), hints: fileHints });
      registry.iconFor({ path: path.resolve("other-b.js"), hints: fileHints });
      assert.equal(registry.keysByPath.has(repositoryPath), false);
      assert.equal(registry.repositoryMetadata.has(repositoryPath), true);

      repository = {
        relativize: (filePath) => (filePath === repositoryPath ? "" : filePath),
        isSubmodule: () => false,
      };
      changes.emit("change", { routingChangedPrefixes: [repositoryPath] });
      registry.flushRepositoryInvalidations();
      assert.deepEqual(registry.iconFor({ path: repositoryPath, hints: directoryHints }).classes, [
        "icon-repo",
      ]);
    });

    it("protects repository metadata for live paths beyond the inactive LRU limit", (t) => {
      registry.destroy();
      registry = new IconRegistry({ cacheSizes: { path: 10, repository: 2 } });
      const changes = new Emitter();
      const getForPath = t.mock.fn(() => null);
      registry.attachRepositories({
        getForPath,
        onDidChange: (callback) => changes.on("change", callback),
      });
      const root = path.resolve("live-repositories");
      const hints = { directory: true, symlink: false };
      for (const name of ["a", "b", "c"]) {
        registry.applyTo(element(), { path: path.join(root, name), hints });
      }
      assert.equal(registry.activeRepositoryMetadata.size, 3);
      assert.equal(registry.repositoryMetadata.cache.size, 0);

      changes.emit("change", { routingChangedPrefixes: [root] });
      registry.flushRepositoryInvalidations();
      assert.equal(getForPath.mock.callCount(), 6);
      assert.equal(registry.activeRepositoryMetadata.size, 3);
    });

    it("does not inspect virtual paths", (t) => {
      const getForPath = t.mock.fn();
      t.mock.method(fs, "lstatSync", () => {});
      registry.attachRepositories({
        getForPath,
        onDidChange: () => ({ dispose() {} }),
      });

      assert.deepEqual(
        registry.iconFor({
          path: "/archive.zip/folder",
          hints: { directory: true, virtual: true },
        }).classes,
        ["icon-file-directory"],
      );
      assert.equal(fs.lstatSync.mock.callCount(), 0);
      assert.equal(getForPath.mock.callCount(), 0);
    });
  });

  describe("caching", () => {
    it("asks a provider once per distinct target", (t) => {
      const spy = t.mock.fn(mockResults.returns(Icon.classes(["x"])));
      registry.addProvider(provider(spy));

      registry.iconFor({ path: "/a/b.png" });
      registry.iconFor({ path: "/a/b.png" });
      assert.equal(spy.mock.callCount(), 1);
    });

    // The hint tri-state is part of the key, so a caller that knows and a
    // caller that is guessing never share an answer.
    it("keeps known and unknown hints apart", (t) => {
      const spy = t.mock.fn(mockResults.returns(Icon.classes(["x"])));
      registry.addProvider(provider(spy));

      registry.iconFor({ path: "/a" });
      registry.iconFor({ path: "/a", hints: { directory: true } });
      registry.iconFor({ path: "/a", hints: { directory: false } });
      assert.equal(spy.mock.callCount(), 3);
    });

    it("ignores context until a provider says it uses it", (t) => {
      const spy = t.mock.fn(mockResults.returns(Icon.classes(["x"])));
      const disposable = registry.addProvider(provider(spy));

      registry.iconFor({ path: "/a", context: "tabs" });
      registry.iconFor({ path: "/a", context: "tree-view" });
      assert.equal(spy.mock.callCount(), 1);

      disposable.dispose();
      registry.addProvider(provider(spy, { usesContext: true }));
      registry.iconFor({ path: "/a", context: "tabs" });
      registry.iconFor({ path: "/a", context: "tree-view" });
      assert.equal(spy.mock.callCount(), 3);
    });

    it("re-asks after invalidation", (t) => {
      const spy = t.mock.fn(mockResults.returns(Icon.classes(["x"])));
      registry.addProvider(provider(spy));

      registry.iconFor({ path: "/a" });
      registry.invalidate({ paths: ["/a"] });
      registry.iconFor({ path: "/a" });
      assert.equal(spy.mock.callCount(), 2);
    });

    it("treats an empty invalidation scope as everything", (t) => {
      const spy = t.mock.fn(mockResults.returns(Icon.classes(["x"])));
      registry.addProvider(provider(spy));

      registry.iconFor({ path: "/a" });
      registry.invalidate({});
      registry.iconFor({ path: "/a" });
      assert.equal(spy.mock.callCount(), 2);
    });

    it("invalidates only the named path", (t) => {
      const spy = t.mock.fn(mockResults.returns(Icon.classes(["x"])));
      registry.addProvider(provider(spy));

      registry.iconFor({ path: "/a" });
      registry.iconFor({ path: "/b" });
      registry.invalidate({ paths: ["/a"] });
      registry.iconFor({ path: "/a" });
      registry.iconFor({ path: "/b" });
      assert.equal(spy.mock.callCount(), 3);
    });

    it("invalidates a whole vocabulary by type", (t) => {
      const spy = t.mock.fn(mockResults.returns(Icon.classes(["x"])));
      registry.addProvider(provider(spy));

      registry.iconFor({ path: "/a" });
      registry.iconFor({ kind: "class" });
      registry.invalidate({ types: ["path"] });
      registry.iconFor({ path: "/a" });
      registry.iconFor({ kind: "class" });
      assert.equal(spy.mock.callCount(), 3);
    });

    it("bounds the path index with the descriptor cache", () => {
      registry.destroy();
      registry = new IconRegistry({ cacheSizes: { path: 2 } });
      const hints = { directory: false, symlink: false };

      registry.iconFor({ path: path.resolve("one.js"), hints });
      registry.iconFor({ path: path.resolve("two.js"), hints });
      registry.iconFor({ path: path.resolve("three.js"), hints });

      assert.equal(registry.caches.path.cache.size, 2);
      assert.equal(registry.keysByPath.size, 2);
      assert.equal(registry.pathByKey.size, 2);
    });
  });

  describe("applyTo", () => {
    it("adds the icon class and the resolved classes", () => {
      const node = element();
      registry.applyTo(node, { path: "/a/b.png" });
      assert.equal(node.classList.contains("icon"), true);
      assert.equal(node.classList.contains("icon-file-media"), true);
    });

    it("adds the caller's own classes too", () => {
      const node = element();
      registry.applyTo(node, { path: "/a/b.png" }, { classes: ["name"] });
      assert.equal(node.classList.contains("name"), true);
    });

    it("writes data-name and data-path", () => {
      const node = element();
      registry.applyTo(node, { path: "/a/b.png" });
      assert.equal(node.dataset.name, "b.png");
      assert.equal(node.dataset.path, "/a/b.png");
    });

    it("takes an explicit data-name over the basename", () => {
      const node = element();
      registry.applyTo(node, { path: "/a/b" }, { name: "bcd" });
      assert.equal(node.dataset.name, "bcd");
    });

    it("leaves the dataset alone when the caller owns it", () => {
      const node = element();
      node.dataset.name = "mine";
      registry.applyTo(node, { path: "/a/b.png" }, { setData: false });
      assert.equal(node.dataset.name, "mine");
      assert.equal(node.dataset.path, undefined);
    });

    it("adds no icon class at all when there is no icon", () => {
      const node = element();
      node.className = "title";
      registry.applyTo(node, { path: "/a/b.png" }, { skipFallback: true, setData: false });
      // A bare `icon` class would still reserve the glyph's right margin.
      assert.equal(node.className, "title");
    });

    describe("cleanup", () => {
      it("restores the original inline icon variables and priorities across replacements", () => {
        const node = element();
        node.style.setProperty("--icon-color", "teal", "important");
        node.style.setProperty("--icon-image", "var(--original)");
        let icon = Icon.classes(["custom"], { color: "red" });
        registry.addProvider(provider(() => icon));
        const application = registry.applyTo(node, { name: "badge" });
        assert.equal(node.style.getPropertyValue("--icon-color"), "red");

        icon = Icon.image("data:image/png;base64,AAAA");
        registry.invalidateAll();
        assert.equal(node.style.getPropertyValue("--icon-color"), "teal");
        assert.equal(node.style.getPropertyPriority("--icon-color"), "important");
        assert.match(node.style.getPropertyValue("--icon-image"), /image\/png/);
        application.dispose();
        assert.equal(node.style.getPropertyValue("--icon-image"), "var(--original)");
      });

      it("keeps a replacement installed while the old provider was resolving", () => {
        const node = element();
        let replacement;
        registry.addProvider(
          provider(({ name }) => {
            if (name === "older")
              replacement = registry.applyTo(node, { name: "newer" }, { name: "newer" });
            return Icon.classes([name]);
          }),
        );
        const retired = registry.applyTo(node, { name: "older" });
        assert.ok(retired.disposed);
        assert.ok(node.classList.contains("newer"));
        assert.ok(!node.classList.contains("older"));
        assert.equal(node.dataset.name, "newer");
        replacement.dispose();
        assert.equal(node.className, "");
      });

      it("removes only what it added", () => {
        const node = element();
        node.classList.add("name", "status-modified", "icon");
        const disposable = registry.applyTo(node, { path: "/a/b.png" }, { classes: ["name"] });
        assert.equal(node.classList.contains("icon-file-media"), true);

        disposable.dispose();
        assert.deepEqual(Array.from(node.classList).sort(), ["icon", "name", "status-modified"]);
      });

      it("restores attributes it overwrote", () => {
        const node = element();
        node.dataset.name = "original";
        const disposable = registry.applyTo(node, { path: "/a/b.png" });
        assert.equal(node.dataset.name, "b.png");

        disposable.dispose();
        assert.equal(node.dataset.name, "original");
        assert.equal(node.dataset.path, undefined);
      });

      it("is idempotent", () => {
        const node = element();
        const disposable = registry.applyTo(node, { path: "/a/b.png" });
        disposable.dispose();
        disposable.dispose();
        assert.equal(node.className, "");
        assert.equal(disposable.disposed, true);
      });

      it("replaces a previous application on the same element", () => {
        const node = element();
        registry.applyTo(node, { path: "/a/b.png" });
        registry.applyTo(node, { path: "/a/b.pdf" });
        assert.equal(node.classList.contains("icon-file-media"), false);
        assert.equal(node.classList.contains("icon-file-pdf"), true);
        assert.equal(node.dataset.name, "b.pdf");
      });
    });

    describe("descriptor kinds", () => {
      it("renders an image into a custom property", () => {
        registry.addProvider(provider(() => Icon.image("data:image/png;base64,AAAA")));
        const node = element();
        registry.applyTo(node, { path: "/a" });
        assert.equal(node.classList.contains("icon-image"), true);
        assert.equal(
          node.style.getPropertyValue("--icon-image"),
          'url("data:image/png;base64,AAAA")',
        );
      });

      it("renders a letter into a child element", () => {
        const node = element();
        registry.applyTo(node, { kind: "macro" });
        assert.equal(node.classList.contains("icon-letter"), true);
        assert.equal(node.querySelector(".icon-letter-glyph").textContent, "m");
      });

      it("renders svg markup into a child element", () => {
        registry.addProvider(
          provider(() => Icon.svg("<path d='M0 0'/>", { viewBox: "0 0 16 16" })),
        );
        const node = element();
        registry.applyTo(node, { path: "/a" });
        const svg = node.querySelector("svg.icon-glyph");
        assert.equal(svg.getAttribute("viewBox"), "0 0 16 16");
      });

      it("creates glyphs in the target document's realm", () => {
        const frame = document.createElement("iframe");
        container.appendChild(frame);
        const node = frame.contentDocument.createElement("span");
        frame.contentDocument.body.append(node);
        registry.applyTo(node, { kind: "macro" });
        assert.equal(node.firstElementChild instanceof frame.contentWindow.HTMLSpanElement, true);
        registry.addProvider(provider(() => Icon.svg("<path d='M0 0'/>")));
        registry.applyTo(node, { path: "/a" });
        assert.equal(node.firstElementChild instanceof frame.contentWindow.SVGSVGElement, true);
      });

      it("leaves no residue when the kind changes", () => {
        let descriptor = Icon.image("data:image/png;base64,AAAA");
        registry.addProvider(provider(() => descriptor));
        const node = element();
        registry.applyTo(node, { path: "/a" });

        descriptor = Icon.classes(["plain"]);
        registry.invalidateAll();
        assert.equal(node.classList.contains("icon-image"), false);
        assert.equal(node.style.getPropertyValue("--icon-image"), "");
        assert.equal(node.classList.contains("plain"), true);
      });

      it("applies a colour as a custom property", () => {
        registry.addProvider(provider(() => Icon.classes(["g"], { color: "#ff0000" })));
        const node = element();
        registry.applyTo(node, { path: "/a" });
        assert.equal(node.classList.contains("icon-tinted"), true);
        assert.equal(node.style.getPropertyValue("--icon-color"), "#ff0000");
      });

      it("applies classes only when asked not to render", () => {
        registry.addProvider(provider(() => Icon.image("data:image/png;base64,AAAA")));
        const node = element();
        registry.applyTo(node, { path: "/a" }, { render: false });
        assert.equal(node.classList.contains("icon-image"), true);
        assert.equal(node.style.getPropertyValue("--icon-image"), "");
      });
    });

    describe("live re-application", () => {
      it("reads a pane item's current icon exactly once for each change", (t) => {
        const changes = new Emitter();
        const item = {
          getIconName: t.mock.fn(() => "tools"),
          onDidChangeIcon: (callback) => changes.on("icon", callback),
        };
        const node = element();
        const application = registry.applyTo(node, { item });
        assert.equal(item.getIconName.mock.callCount(), 1);
        changes.emit("icon");
        assert.equal(item.getIconName.mock.callCount(), 2);
        application.dispose();
        changes.emit("icon");
        assert.equal(item.getIconName.mock.callCount(), 2);
      });

      it("keeps the newer answer when a provider unregisters during a lookup", () => {
        const node = element();
        const retired = registry.addProvider(
          provider(() => {
            retired.dispose();
            return Icon.classes(["retired"]);
          }),
        );
        registry.applyTo(node, { name: "tools" });
        assert.ok(node.classList.contains("icon-tools"));
        assert.ok(!node.classList.contains("retired"));
        assert.deepEqual(registry.iconFor({ name: "tools" }).classes, ["icon-tools"]);
      });

      it("does not reenter a provider while refreshing the same target", () => {
        let depth = 0;
        let maxDepth = 0;
        let first = true;
        registry.addProvider(
          provider(() => {
            maxDepth = Math.max(maxDepth, ++depth);
            const initial = first;
            first = false;
            if (initial) registry.invalidateAll();
            depth--;
            return Icon.classes([initial ? "old" : "new"]);
          }),
        );
        const node = element();
        registry.applyTo(node, { name: "tools" });
        assert.ok(node.classList.contains("new"));
        assert.equal(maxDepth, 1);
      });

      it("releases a partially subscribed item when the second observation fails", () => {
        const node = element();
        let disposed = 0;
        const item = {
          getIconName: () => "gear",
          onDidChangeIcon: () => ({ dispose: () => disposed++ }),
          onDidChangePath() {
            throw new Error("Cannot observe paths");
          },
        };
        assert.throws(() => registry.applyTo(node, { item }), /Cannot observe paths/);
        assert.equal(disposed, 1);
        assert.equal(registry.applications.size, 0);
        registry.invalidateAll();
        assert.equal(node.className, "");
      });

      it("re-reads a pane item when its icon name or path changes", () => {
        const changes = new Emitter();
        let iconName = "tools";
        let itemPath = path.resolve("item.js");
        const item = {
          getIconName: () => iconName,
          getPath: () => itemPath,
          onDidChangeIcon: (callback) => changes.on("icon", callback),
          onDidChangePath: (callback) => changes.on("path", callback),
        };
        const node = element();
        registry.applyTo(node, { item, context: "tabs" });
        assert.ok(node.classList.contains("icon-tools"));

        iconName = "gear";
        changes.emit("icon");
        assert.ok(node.classList.contains("icon-gear"));
        assert.ok(!node.classList.contains("icon-tools"));

        iconName = null;
        itemPath = path.resolve("item.pdf");
        changes.emit("path");
        assert.ok(node.classList.contains("icon-file-pdf"));
        assert.ok(!node.classList.contains("icon-gear"));
      });

      it("updates path data when the new target has the same descriptor", () => {
        const changes = new Emitter();
        let itemPath = path.resolve("first.js");
        const item = {
          getPath: () => itemPath,
          onDidChangePath: (callback) => changes.on("path", callback),
        };
        const node = element();
        registry.applyTo(node, { item });
        assert.equal(node.dataset.path, itemPath);
        assert.equal(node.dataset.name, "first.js");

        itemPath = path.resolve("second.js");
        changes.emit("path");
        assert.ok(node.classList.contains("icon-file-text"));
        assert.equal(node.dataset.path, itemPath);
        assert.equal(node.dataset.name, "second.js");
      });

      it("keeps explicit target fields as a snapshot across pane-item events", () => {
        const changes = new Emitter();
        let iconName = "tools";
        const item = {
          getIconName: () => iconName,
          onDidChangeIcon: (callback) => changes.on("icon", callback),
        };
        const target = {
          item,
          path: path.resolve("original.pdf"),
          hints: { directory: false },
        };
        const node = element();
        registry.applyTo(node, target);

        target.path = path.resolve("mutated.png");
        target.hints.directory = true;
        iconName = null;
        changes.emit("icon");
        assert.ok(node.classList.contains("icon-file-pdf"));
        assert.ok(!node.classList.contains("icon-file-media"));
        assert.ok(!node.classList.contains("icon-file-directory"));
      });

      it("tracks a live pane item while it has no icon target", () => {
        let iconName = null;
        let notify;
        let disposed = 0;
        const item = {
          getIconName: () => iconName,
          onDidChangeIcon(callback) {
            notify = callback;
            return {
              dispose() {
                disposed++;
                notify = null;
              },
            };
          },
        };
        const node = element();
        const application = registry.applyTo(node, { item });
        assert.equal(registry.applications.has(null), true);

        iconName = "gear";
        notify();
        assert.ok(node.classList.contains("icon-gear"));

        iconName = null;
        notify();
        assert.ok(!node.classList.contains("icon"));
        assert.equal(registry.applications.has(null), true);

        registry.clear();
        assert.equal(application.disposed, true);
        assert.equal(disposed, 1);
        assert.equal(notify, null);
      });

      it("repaints without the consumer subscribing to anything", () => {
        let classes = ["one"];
        registry.addProvider(provider(() => Icon.classes(classes)));
        const node = element();
        registry.applyTo(node, { path: "/a" });
        assert.equal(node.classList.contains("one"), true);

        classes = ["two"];
        registry.invalidateAll();
        assert.equal(node.classList.contains("one"), false);
        assert.equal(node.classList.contains("two"), true);
      });

      // A provider that resolves one extension asynchronously must repaint the
      // rows showing that extension, not every row in the tree.
      it("repaints only the elements bound to an invalidated path", () => {
        const answers = new Map([
          ["/a.js", ["js-one"]],
          ["/b.py", ["py-one"]],
        ]);
        registry.addProvider(provider((target) => Icon.classes(answers.get(target.path))));

        const js = element();
        const py = element();
        registry.applyTo(js, { path: "/a.js" });
        registry.applyTo(py, { path: "/b.py" });

        answers.set("/a.js", ["js-two"]);
        answers.set("/b.py", ["py-two"]);
        registry.invalidate({ paths: ["/a.js"] });

        assert.equal(js.classList.contains("js-two"), true);
        assert.equal(py.classList.contains("py-one"), true);
        assert.equal(py.classList.contains("py-two"), false);
      });

      it("does not touch the DOM when the answer has not changed", () => {
        registry.addProvider(provider(() => Icon.classes(["same"])));
        const node = element();
        registry.applyTo(node, { path: "/a" });

        // Take the class off by hand. A re-render would put it back, so its
        // absence afterwards is proof no DOM write happened.
        node.classList.remove("same");
        registry.invalidateAll();
        assert.equal(node.classList.contains("same"), false);
      });

      it("stops repainting a disposed application", () => {
        let classes = ["one"];
        registry.addProvider(provider(() => Icon.classes(classes)));
        const node = element();
        registry.applyTo(node, { path: "/a" }).dispose();

        classes = ["two"];
        registry.invalidateAll();
        assert.equal(node.classList.contains("two"), false);
      });

      // A select-list row is rebuilt on every keystroke and nothing disposes
      // it, so the registry must not be the thing keeping it alive. Held
      // strongly, every row ever rendered would stay until something happened
      // to invalidate its key.
      it("holds its live bindings weakly", () => {
        const application = registry.applyTo(element(), { path: "/a" });
        const bound = registry.applications.get(application.key);
        assert.equal(bound.size, 1);
        for (const ref of bound) assert.equal(ref instanceof WeakRef, true);
      });

      it("drops a binding whose application has been collected", () => {
        const application = registry.applyTo(element(), { path: "/a" });
        const key = application.key;

        // Stands in for a collected application: the registry cannot tell the
        // difference, and this is the branch that would otherwise accumulate.
        registry.applications.get(key).add({ deref: () => undefined });
        assert.equal(registry.applications.get(key).size, 2);

        registry.invalidate({ paths: ["/a"] });
        assert.equal(registry.applications.get(key).size, 1);
      });

      it("ignores a late finalizer from before a registry reset", () => {
        const filePath = path.resolve("same-path-after-reset.js");
        const hints = { directory: false, symlink: false };
        registry.applyTo(element(), { path: filePath, hints });
        const oldGeneration = registry.bindingGeneration;

        registry.clear();
        registry.applyTo(element(), { path: filePath, hints });
        assert.equal(registry.activePathCounts.get(filePath), 1);

        registry.finalizeBinding("old-key", { deref: () => undefined }, filePath, oldGeneration);
        assert.equal(registry.activePathCounts.get(filePath), 1);
      });

      // A consumer routinely builds a row, gives it an icon and appends it
      // afterwards — the tree view does exactly that. Skipping what is not in
      // the document yet left such a row wearing the classes of whichever icon
      // package was installed when it was built, for the rest of its life.
      it("keeps repainting an element that is not in the document", () => {
        let classes = ["one"];
        registry.addProvider(provider(() => Icon.classes(classes)));
        const node = document.createElement("span");
        registry.applyTo(node, { path: "/a" });
        assert.equal(node.classList.contains("one"), true);

        classes = ["two"];
        registry.invalidateAll();
        registry.invalidateAll();
        registry.invalidateAll();

        assert.equal(node.classList.contains("two"), true);
        assert.equal(node.classList.contains("one"), false);
      });

      it("repaints live paths whose descriptors were evicted", () => {
        registry.destroy();
        registry = new IconRegistry({ cacheSizes: { path: 2 } });
        let suffix = "one";
        registry.addProvider(
          provider((target) => Icon.classes([`${path.basename(target.path)}-${suffix}`])),
        );
        const hints = { directory: false, symlink: false };
        const nodes = ["a", "b", "c"].map((name) => {
          const node = element();
          registry.applyTo(node, { path: path.resolve(name), hints });
          return node;
        });
        assert.equal(registry.caches.path.cache.size, 2);

        suffix = "two";
        registry.invalidate({ types: ["path"] });
        for (const [index, name] of ["a", "b", "c"].entries()) {
          assert.ok(nodes[index].classList.contains(`${name}-two`));
          assert.ok(!nodes[index].classList.contains(`${name}-one`));
        }
      });

      it("repaints when a provider is added or removed", () => {
        const node = element();
        registry.applyTo(node, { path: "/a/b.png" });
        assert.equal(node.classList.contains("icon-file-media"), true);

        const disposable = registry.addProvider(provider(() => Icon.classes(["mine"])));
        assert.equal(node.classList.contains("mine"), true);
        assert.equal(node.classList.contains("icon-file-media"), false);

        disposable.dispose();
        assert.equal(node.classList.contains("icon-file-media"), true);
      });
    });

    // A provider whose answer is not ready yet returns null, so the chain still
    // produces something to paint, then reports the paths it can now answer.
    it("supports a provider that answers late", () => {
      let ready = false;
      let notify = null;
      registry.addProvider(
        provider((target) => (ready ? Icon.image(`data:${target.path}`) : null), {
          async: true,
          onDidChange(callback) {
            notify = callback;
            return { dispose() {} };
          },
        }),
      );

      const node = element();
      registry.applyTo(node, { path: "/a/b.png" });
      assert.equal(node.classList.contains("icon-file-media"), true);

      ready = true;
      notify({ paths: ["/a/b.png"] });
      assert.equal(node.classList.contains("icon-image"), true);
      assert.equal(node.classList.contains("icon-file-media"), false);
    });

    it("warns about an async provider that cannot report back", (t) => {
      t.mock.method(console, "warn", () => {});
      registry.addProvider(provider(() => null, { async: true }));
      assert.notEqual(console.warn.mock.callCount(), 0);
    });
  });

  describe("clear", () => {
    it("drops package providers and keeps the core chain", () => {
      registry.addProvider(provider(() => Icon.classes(["mine"])));
      assert.deepEqual(registry.iconFor({ path: "/a/b.png" }).classes, ["mine"]);

      registry.clear();
      assert.deepEqual(registry.iconFor({ path: "/a/b.png" }).classes, ["icon-file-media"]);
      assert.deepEqual(registry.iconFor({ name: "gear" }).classes, ["icon-gear"]);
    });
  });

  // Resetting the window runs PackageManager#reset, which clears every consumer
  // off the service hub. Subscribing only in the constructor would keep that
  // subscription in name alone and no provider would reach the chain again.
  describe("consuming icons.provider from the hub", () => {
    const ServiceHub = require("../../../src/packages/service-hub");

    it("receives providers registered on the hub", () => {
      const serviceHub = new ServiceHub();
      const hubRegistry = new IconRegistry({ packageManager: { serviceHub } });

      serviceHub.provide("icons.provider", "1.0.0", {
        iconFor: () => Icon.classes(["from-hub"]),
      });
      assert.deepEqual(hubRegistry.iconFor({ path: "/a" }).classes, ["from-hub"]);

      hubRegistry.destroy();
    });

    it("reconnects after clear, which the window reset relies on", () => {
      const serviceHub = new ServiceHub();
      const hubRegistry = new IconRegistry({ packageManager: { serviceHub } });

      serviceHub.clear();
      hubRegistry.clear();
      serviceHub.provide("icons.provider", "1.0.0", {
        iconFor: () => Icon.classes(["after-reset"]),
      });

      assert.deepEqual(hubRegistry.iconFor({ path: "/a" }).classes, ["after-reset"]);

      hubRegistry.destroy();
    });
  });

  describe("onDidChange", () => {
    it("fires on invalidation with the scope", (t) => {
      const spy = t.mock.fn();
      registry.onDidChange(spy);
      registry.invalidate({ paths: ["/a"] });
      globalThis.assertCalledWith(spy, { paths: ["/a"] });
    });
  });
});
