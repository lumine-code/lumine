const { describe, beforeEach, afterEach, after, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { createHash } = require("node:crypto");

const baselineDirectory = process.env.LUMINE_OVERLAY_BENCHMARK_BASELINE;
const baseline = !!baselineDirectory;
const sourceDirectory = path.join(__dirname, "..", "src", "ui", "scroll");
const coreRequire = createRequire(path.join(sourceDirectory, "scrollbar-manager.js"));
const scrollbarSources = require("./helpers/scrollbar-sources");
const sourceHashes = Object.fromEntries(
  [...scrollbarSources(baselineDirectory || sourceDirectory), "scrollbar-manager"].map((name) => [
    name,
    createHash("sha256")
      .update(fs.readFileSync(path.join(baselineDirectory || sourceDirectory, `${name}.js`)))
      .digest("hex"),
  ]),
);
let runtime;

// A local frozen source snapshot uses the same Electron, DOM, core scheduler,
// services and fixtures as production. No alternate scrollbar implementation.
function loadFrozen(name) {
  const filename = path.join(baselineDirectory, `${name}.js`);
  const source = fs.readFileSync(filename, "utf8");
  const exported = { exports: {} };
  const compile = vm.runInThisContext(
    `(function(exports, require, module, __filename, __dirname) {\n${source}\n})`,
    { filename },
  );
  compile(
    exported.exports,
    (request) => {
      if (request === "./overlay-scrollbar") return runtime;
      if (request.startsWith("./overlay/")) return loadFrozen(request.slice(2));
      return coreRequire(request);
    },
    exported,
    filename,
    sourceDirectory,
  );
  return exported.exports;
}

runtime = baseline
  ? loadFrozen("overlay-scrollbar")
  : require("../src/ui/scroll/overlay-scrollbar");
const ScrollbarManager = baseline
  ? loadFrozen("scrollbar-manager")
  : require("../src/ui/scroll/scrollbar-manager");
const results = [];
const chromeStyle = fs.readFileSync(
  path.join(__dirname, "..", "static", "core-ui", "scrollbars.css"),
  "utf8",
);

function record(scenario, counts) {
  const value = { scenario, ...counts };
  results.push(value);
  console.log(`OVERLAY_SCROLLBAR_BENCHMARK ${JSON.stringify({ baseline, ...value })}`);
}

describe("Overlay scrollbar work budgets", () => {
  let frame, document, manager, dom, widgets;

  const flush = () =>
    new Promise((resolve) => lumine.views.readDocument(() => lumine.views.updateDocument(resolve)));
  async function settle() {
    for (let index = 0; index < 3; index++) {
      await flush();
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    await flush();
  }

  beforeEach(() => {
    widgets = [];
    frame = window.document.createElement("iframe");
    frame.style.cssText = "width:600px;height:400px;border:0";
    globalThis.attachToDOM(frame);
    document = frame.contentDocument;
    document.body.style.margin = "0";
    const style = document.createElement("style");
    style.textContent = chromeStyle + "\n.marker { background: red; min-height: 1px; }";
    document.head.appendChild(style);
    manager = new ScrollbarManager({ views: lumine.views, themes: lumine.themes });
    dom = manager.forDocument(document);
  });

  afterEach(() => {
    for (const widget of widgets) widget.destroy();
    manager.destroy();
    frame.remove();
  });

  after(() => {
    const output = process.env.LUMINE_OVERLAY_BENCHMARK_OUTPUT;
    if (output)
      fs.writeFileSync(
        output,
        JSON.stringify(
          {
            baseline,
            source: baselineDirectory || sourceDirectory,
            sourceHashes,
            electron: process.versions.electron,
            results,
          },
          null,
          2,
        ) + "\n",
      );
  });

  function fixture({ overflow = "auto" } = {}) {
    const host = document.createElement("div");
    host.style.cssText = "position:relative;width:400px;height:180px";
    const element = document.createElement("div");
    element.style.cssText = `width:100%;height:100%;overflow:${overflow}`;
    const content = document.createElement("div");
    content.style.cssText = "width:1200px;height:20000px";
    element.appendChild(content);
    host.appendChild(element);
    document.body.appendChild(host);
    return { host, element, content };
  }

  async function bindMap(t, element) {
    // This integration benchmark runs against the flat workspace sources,
    // including the optional scrollmap package absent from a core-only install.
    await lumine.packages.activatePackage(path.join(__dirname, "..", "..", "marker"));
    const pack = await lumine.packages.activatePackage(
      path.join(__dirname, "..", "..", "scrollmap"),
    );
    const style = document.createElement("style");
    style.textContent = fs.readFileSync(path.join(pack.path, "styles", "main.css"), "utf8");
    document.head.appendChild(style);
    for (const name of ["getGeometry", "getVerticalTrack", "observe"]) {
      const original = lumine.scrollbars[name].bind(lumine.scrollbars);
      t.mock.method(lumine.scrollbars, name, (target, ...args) =>
        target.ownerDocument === document
          ? manager[name](target, ...args)
          : original(target, ...args),
      );
    }
    const Widget = pack.mainModule.provideScrollmapWidget();
    const widget = new Widget({ scrollElement: element });
    widgets.push(widget);
    widget.setItems([{ prc: 5, end: 15 }, { prc: 50 }]);
    return widget;
  }

  it("handles 1000 scroll events without discovery, geometry reads or marker paints", async (t) => {
    const { element } = fixture();
    const controller = manager.attach(element);
    const callback = t.mock.fn();
    const observation = manager.observe(element, callback);
    const widget = await bindMap(t, element);
    await settle();
    callback.mock.resetCalls();
    const scan = t.mock.method(dom, "scan");
    const read = t.mock.method(controller, "read");
    const draw = t.mock.method(widget.canvas, "draw");
    const start = performance.now();
    for (let index = 0; index < 1000; index++) {
      element.scrollTop = (index * 17) % 19000;
      element.dispatchEvent(new frame.contentWindow.Event("scroll"));
    }
    const dispatchMs = performance.now() - start;
    await settle();
    const counts = {
      events: 1000,
      discoveryScans: scan.mock.callCount(),
      geometryReads: read.mock.callCount(),
      markerPaints: draw.mock.callCount(),
      geometryNotifications: callback.mock.callCount(),
      dispatchMs,
    };
    record("scroll", counts);
    assert.equal(counts.discoveryScans, 0);
    assert.equal(counts.geometryReads, 0);
    assert.equal(counts.markerPaints, 0);
    assert.equal(counts.geometryNotifications, 0);
    assert.equal(controller.vertical.metrics.position, element.scrollTop);
    observation.dispose();
  });

  it("does not notify maps or invalidate layout for unchanged cached getters", async (t) => {
    const { element } = fixture();
    const controller = manager.attach(element);
    const callback = t.mock.fn();
    const observation = manager.observe(element, callback);
    await settle();
    callback.mock.resetCalls();
    const invalidate = t.mock.method(dom, "invalidate");
    const read = t.mock.method(controller, "read");
    for (let index = 0; index < 1000; index++) {
      manager.getVerticalTrack(element);
      manager.getGeometry(element);
    }
    await settle();
    record("cached-getters", {
      calls: 1000,
      invalidations: invalidate.mock.callCount(),
      geometryReads: read.mock.callCount(),
      geometryNotifications: callback.mock.callCount(),
    });
    assert.equal(invalidate.mock.callCount(), 0);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(callback.mock.callCount(), 0);
    for (let index = 0; index < 1000; index++) controller.refresh();
    await settle();
    record("unchanged-invalidation", {
      requests: 1000,
      geometryReads: read.mock.callCount(),
      geometryNotifications: callback.mock.callCount(),
    });
    assert.equal(read.mock.callCount(), 1);
    assert.equal(callback.mock.callCount(), 0);
    assert.ok(!Object.keys(manager.getGeometry(element)).includes("parent"));
    assert.ok(!Object.keys(manager.getGeometry(element)).includes("clip"));
    observation.dispose();
  });

  it("prunes 5000 token nodes before discovery visits their subtree", async (t) => {
    const editor = document.createElement("lumine-text-editor");
    const tokens = document.createDocumentFragment();
    for (let index = 0; index < 5000; index++) {
      const token = document.createElement("div");
      token.dataset.overlayBenchmarkToken = "";
      tokens.appendChild(token);
    }
    editor.appendChild(tokens);
    document.body.appendChild(editor);
    await settle();
    const closest = t.mock.method(frame.contentWindow.Element.prototype, "closest");
    const styles = t.mock.method(frame.contentWindow, "getComputedStyle");
    const start = performance.now();
    dom.scan(document.body);
    const discoveryMs = performance.now() - start;
    const tokenVisits = closest.mock.calls.filter((call) =>
      call.this.hasAttribute("data-overlay-benchmark-token"),
    ).length;
    const tokenStyles = styles.mock.calls.filter(({ arguments: [element] }) =>
      element.hasAttribute("data-overlay-benchmark-token"),
    ).length;
    record("token-discovery", { tokens: 5000, tokenVisits, tokenStyles, discoveryMs });
    if (!baseline) assert.equal(tokenVisits, 0);
    assert.equal(tokenStyles, 0);
    assert.equal(dom.controllers.has(editor), false);
  });

  it("batches descendant mutations without reobserving unchanged direct children", async (t) => {
    const { element, content } = fixture();
    const controller = manager.attach(element);
    await settle();
    const rebind = t.mock.method(controller, "observeChildren");
    const read = t.mock.method(controller, "read");
    for (let index = 0; index < 100; index++) content.appendChild(document.createElement("span"));
    await settle();
    record("descendant-mutations", {
      records: 100,
      observerRebinds: rebind.mock.callCount(),
      geometryReads: read.mock.callCount(),
    });
    if (!baseline) {
      assert.equal(rebind.mock.callCount(), 0);
      assert.equal(read.mock.callCount(), 1);
    }
  });

  it("discovers class-driven overflow and refreshes an existing track's policy", async () => {
    const { element } = fixture({ overflow: "visible" });
    element.dataset.scrollbar = "hover";
    const style = document.createElement("style");
    style.textContent = ".benchmark-scrollable { overflow: auto !important; }";
    document.head.appendChild(style);
    await settle();
    assert.equal(dom.controllers.has(element), false);
    element.classList.add("benchmark-scrollable");
    await settle();
    const controller = dom.controllers.get(element);
    if (!baseline) assert.equal(controller.layer.classList.contains("is-persistent"), false);
    element.dataset.scrollbar = "always";
    await settle();
    const persistent = !!controller?.layer.classList.contains("is-persistent");
    record("attribute-discovery", { discovered: !!controller, persistent });
    if (!baseline) {
      assert.notEqual(controller, undefined);
      assert.equal(persistent, true);
      element.classList.add("another-class");
      element.dataset.scrollbar = "none";
      await settle();
      assert.equal(controller.destroyed, true);
      assert.equal(dom.controllers.has(element), false);
    }
  });

  it("remounts a same-size surface after a same-document move", async () => {
    const { host, element } = fixture();
    const controller = manager.attach(element);
    await settle();
    const next = host.cloneNode(false);
    document.body.appendChild(next);
    next.appendChild(element);
    await settle();
    const remounted = controller.layer.parentNode === next;
    record("same-document-move", {
      remounted,
      width: controller.geometry.viewportWidth,
      height: controller.geometry.viewportHeight,
    });
    if (!baseline) assert.equal(remounted, true);
  });

  it("refreshes overflow when text changes inside a fixed-size child", async () => {
    const { element, content } = fixture();
    content.style.width = "400px";
    content.style.whiteSpace = "nowrap";
    const text = document.createTextNode("short");
    content.appendChild(text);
    manager.attach(element);
    await settle();
    const before = manager.getGeometry(element).scrollWidth;
    text.data = "W".repeat(5000);
    await settle();
    const after = manager.getGeometry(element).scrollWidth;
    record("fixed-child-text", { before, after, refreshed: after > before });
    if (!baseline) assert.ok(after > before);
  });

  it("keeps observing a surface after its controller retires in the same document", async (t) => {
    const { host, element, content } = fixture();
    const first = manager.attach(element);
    const release = t.mock.method(first.callbacks, "delete");
    const callback = t.mock.fn();
    const observation = manager.observe(element, callback);
    await settle();
    element.remove();
    await settle();
    assert.equal(first.destroyed, true);
    host.appendChild(element);
    await settle();
    const next = dom.controllers.get(element);
    assert.notEqual(next, undefined);
    assert.notEqual(next, first);
    callback.mock.resetCalls();
    content.style.height = "21000px";
    next.refresh();
    await settle();
    const notified = callback.mock.calls.some(
      ({ arguments: [geometry] }) => geometry.scrollHeight === 21000,
    );
    record("same-document-controller-replacement", {
      notified,
      geometryNotifications: callback.mock.callCount(),
      retiredEdgeReleased: release.mock.callCount() > 0,
    });
    if (!baseline) {
      assert.equal(notified, true);
      assert.ok(release.mock.callCount() > 0);
    }
    observation.dispose();
  });

  it("jumps synchronously even when authored scrolling is smooth", async () => {
    const { element } = fixture();
    element.style.scrollBehavior = "smooth";
    const controller = manager.attach(element);
    await settle();
    const bounds = controller.vertical.element.getBoundingClientRect();
    controller.vertical.element.dispatchEvent(
      new frame.contentWindow.PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: bounds.left + 5,
        clientY: bounds.top + bounds.height / 2,
      }),
    );
    const immediateOffset = element.scrollTop;
    const wantedOffset = controller.vertical.metrics.position;
    record("smooth-authored-track-jump", { immediateOffset, wantedOffset });
    if (!baseline) {
      assert.ok(immediateOffset > 0);
      assert.ok(Math.abs(immediateOffset - wantedOffset) < 1);
    }
    controller.vertical.endDrag();
  });
});
