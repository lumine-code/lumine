const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { beforeEach } = require("node:test");
const runtime = require("../../../../src/ui/scroll/overlay-scrollbar");
const fs = require("node:fs");
const path = require("node:path");
const stylesheet = fs.readFileSync(
  path.join(
    require("node:path").resolve(__dirname, "../../../../spec"),
    "../static/core-ui/scrollbars.css",
  ),
  "utf8",
);

async function createRoutingFixture(Runtime = runtime, { deferWrites = false } = {}) {
  const frame = document.createElement("iframe");
  frame.style.cssText = "width:1000px;height:800px;border:0";
  document.body.appendChild(frame);
  const doc = frame.contentDocument;
  const win = frame.contentWindow;
  const style = doc.createElement("style");
  style.textContent = stylesheet;
  doc.head.appendChild(style);
  const pending = [];
  const pendingWrites = [];
  const manager = new Runtime.DOMScrollbarManager({
    document: doc,
    scheduleRead(callback) {
      const request = { callback, disposed: false };
      pending.push(request);
      return { dispose: () => (request.disposed = true) };
    },
    scheduleWrite(callback) {
      const request = { callback, disposed: false };
      if (deferWrites) pendingWrites.push(request);
      else callback();
      return { dispose: () => (request.disposed = true) };
    },
  });
  const controllers = [];
  const hovered = new Set();
  const watched = new WeakSet();
  function watchHover(element) {
    if (watched.has(element)) return;
    watched.add(element);
    const matches = element.matches.bind(element);
    element.matches = (selector) =>
      selector === ":hover" ? hovered.has(element) : matches(selector);
  }
  function node(parent = doc.body, style = "") {
    const element = doc.createElement("div");
    element.style.cssText = style;
    parent.appendChild(element);
    return element;
  }
  function port({ owner, parent, autoOwner = false } = {}) {
    if (!autoOwner) owner ||= node(doc.body, "position:relative;width:260px");
    const element = node(
      parent || owner,
      "position:relative;width:100px;height:60px;overflow:auto",
    );
    const content = node(element, "width:200px;height:300px");
    const controller = manager.attach(element, {
      kind: "panel",
      policy: "hover",
      ...(autoOwner ? {} : { focusOwner: owner }),
    });
    controllers.push(controller);
    if (owner) watchHover(owner);
    watchHover(controller.layer);
    return { owner, element, content, controller };
  }
  function drainWrites() {
    for (const request of pendingWrites.splice(0)) if (!request.disposed) request.callback();
  }
  async function flush({ writes = true } = {}) {
    for (let pass = 0; pass < 8; pass++) {
      await Promise.resolve();
      const batch = pending.splice(0);
      for (const request of batch) if (!request.disposed) request.callback();
      if (writes) drainWrites();
    }
  }
  function pointer(target, type, relatedTarget = doc.body) {
    target.dispatchEvent(new win.PointerEvent(type, { bubbles: true, relatedTarget }));
  }
  function scroll(target) {
    target.dispatchEvent(new win.Event("scroll"));
  }
  function destroy() {
    manager.dispose();
    frame.remove();
  }
  await flush();
  return {
    frame,
    document: doc,
    window: win,
    manager,
    controllers,
    hovered,
    node,
    port,
    flush,
    drainWrites,
    pointer,
    scroll,
    destroy,
  };
}

module.exports = { createRoutingFixture };

describe("Scrollbar event routing", () => {
  let testMocks;
  beforeEach((t) => {
    testMocks = t.mock;
  });
  const fixtures = [];
  async function fixture(options) {
    const result = await createRoutingFixture(runtime, options);
    fixtures.push(result);
    return result;
  }
  afterEach(() => {
    for (const current of fixtures.splice(0)) current.destroy();
  });
  function visibilitySpies(fixture) {
    return fixture.controllers.map((controller) => testMocks.method(controller, "syncVisibility"));
  }

  it("reads initial offsets for a group of new ports before writing any scrollbar classes", async (t) => {
    const f = await fixture();
    const host = f.node();
    await f.flush();
    const ports = Array.from({ length: 12 }, (_, i) => {
      const port = f.node(host, "width:110px;height:60px;overflow:auto");
      f.node(port, "width:350px;height:350px");
      port.scrollTop = 50 + i;
      port.scrollLeft = 20 + i;
      return port;
    });
    const early = [];
    for (const element of ports) {
      for (const key of ["scrollTop", "scrollLeft"]) {
        const read = Object.getOwnPropertyDescriptor(f.window.Element.prototype, key).get;
        let first = true;
        t.mock.getter(element, key, () => {
          if (first && !ports.some((port) => port.classList.contains("lumine-scrollport")))
            early.push(key);
          first = false;
          return read.call(element);
        });
      }
    }
    await f.flush();
    assert.equal(early.length, 2 * ports.length);
    for (const [i, port] of ports.entries()) {
      const controller = f.manager.controllers.get(port);
      assert.equal(controller.scrollTop, 50 + i);
      assert.equal(controller.scrollLeft, 20 + i);
      assert.ok(controller.geometry.visible);
    }
  });

  it("skips a new port removed by an earlier attachment in the same scan", async () => {
    const f = await fixture();
    const host = f.node();
    const retired = f.node(host, "width:120px;height:60px;overflow:auto");
    f.window.customElements.define(
      "test-scroll-owner",
      class extends f.window.HTMLElement {
        static observedAttributes = ["class"];
        attributeChangedCallback() {
          if (this.classList.contains("lumine-scrollport")) retired.remove();
        }
      },
    );
    const first = f.document.createElement("test-scroll-owner");
    first.style.cssText = "display:block;width:120px;height:60px;overflow:auto";
    first.dataset.scrollbarKind = "panel";
    host.prepend(first);
    await f.flush();
    assert.ok(f.manager.controllers.has(first));
    assert.equal(f.manager.controllers.has(retired), false);
    assert.ok(!retired.classList.contains("lumine-scrollport"));
  });

  it("skips retained tab contents and discovers their latest scrollports on return", async (t) => {
    const f = await fixture();
    const host = f.node();
    const { owner, element, content, controller } = f.port({ owner: host });
    await f.flush();
    assert.ok(controller.geometry.visible);
    element.scrollTop = 90;
    f.scroll(element);
    const read = t.mock.method(controller, "read");
    const style = t.mock.method(f.window, "getComputedStyle");
    owner.setAttribute("data-pane-layout-inactive", "");
    const extra = f.node(owner, "width:90px;height:60px;overflow:auto");
    f.node(extra, "height:240px");
    content.style.height = "600px";
    f.manager.refresh();
    await f.flush();
    f.manager.resizePort(controller);
    assert.equal(read.mock.callCount(), 0);
    assert.ok(!style.mock.calls.some((call) => owner.contains(call.arguments[0])));
    assert.ok(!f.manager.controllers.has(extra));
    assert.ok(!f.manager.visibilityTargets.get(owner)?.has(controller));
    assert.equal(controller.layer.style.display, "none");
    owner.removeAttribute("data-pane-layout-inactive");
    await f.flush();
    assert.ok(f.manager.controllers.get(element) === controller);
    assert.ok(f.manager.controllers.has(extra));
    assert.equal(element.scrollTop, 90);
    assert.equal(controller.geometry.scrollHeight, element.scrollHeight);
    assert.ok(f.manager.visibilityTargets.get(owner)?.has(controller));
    assert.notEqual(controller.layer.style.display, "none");
  });

  it("skips collapsed pane items even during ancestor scans and resumes nested ports", async (t) => {
    const f = await fixture({ deferWrites: true });
    const pane = f.document.createElement("lumine-pane");
    f.document.body.append(pane);
    const items = f.node(pane);
    items.className = "item-views";
    const owner = f.node(items);
    const { controller, content, element } = f.port({ owner });
    await f.flush();
    assert.ok(controller.geometry.visible);
    f.manager.invalidate(controller);
    await f.flush({ writes: false });
    const read = t.mock.method(controller, "read");
    const style = t.mock.method(f.window, "getComputedStyle");
    owner.style.display = "none";
    f.drainWrites();
    assert.equal(controller.layer.style.display, "none");
    const extra = f.node(owner, "width:90px;height:60px;overflow:auto");
    f.node(extra, "height:240px");
    content.style.height = "600px";
    await f.flush();
    pane.classList.add("active");
    f.manager.refresh();
    await f.flush();
    f.manager.resizePort(controller);
    f.scroll(element);
    assert.equal(read.mock.callCount(), 0);
    assert.ok(!style.mock.calls.some((call) => owner.contains(call.arguments[0])));
    assert.ok(!f.manager.controllers.has(extra));
    owner.style.display = "";
    await f.flush();
    assert.ok(f.manager.controllers.get(element) === controller, "keep the old controller");
    assert.ok(f.manager.controllers.has(extra));
    assert.equal(controller.geometry.scrollHeight, element.scrollHeight);
    assert.notEqual(controller.layer.style.display, "none");
    owner.style.display = "none";
    f.scroll(element);
    owner.style.display = "";
    await f.flush();
    assert.notEqual(controller.layer.style.display, "none");
  });

  it("suspends a collapsed dock without measuring its full-size content and resumes on drop reveal", async (t) => {
    const f = await fixture({ deferWrites: true });
    const inner = f.node();
    inner.className = "lumine-dock-inner bottom lumine-dock-open";
    const mask = f.node(inner, "position:relative;height:180px;overflow:clip");
    const wrapper = f.node(mask, "position:absolute;width:260px;height:180px");
    wrapper.className = "lumine-dock-content-wrapper bottom";
    const { controller, element, content } = f.port({ owner: wrapper });
    await f.flush();
    element.scrollTop = 90;
    element.scrollLeft = 24;
    f.scroll(element);
    f.manager.invalidate(controller);
    await f.flush({ writes: false });
    const read = t.mock.method(controller, "read");
    const style = t.mock.method(f.window, "getComputedStyle");
    inner.classList.remove("lumine-dock-open");
    mask.style.height = "0px";
    wrapper.inert = true;
    f.drainWrites();
    assert.equal(controller.layer.style.display, "none");
    assert.equal(controller.vertical.motion, null);
    assert.equal(controller.horizontal.motion, null);
    assert.ok(!f.manager.visibilityTargets.get(wrapper)?.has(controller));
    assert.equal(wrapper.clientHeight, 180);
    content.style.height = "600px";
    const extra = f.node(wrapper, "width:100px;height:40px;overflow:auto");
    f.node(extra, "height:200px");
    f.manager.refresh();
    await f.flush();
    f.manager.resizePort(controller);
    f.scroll(element);
    assert.equal(read.mock.callCount(), 0);
    assert.ok(!style.mock.calls.some((call) => wrapper.contains(call.arguments[0])));
    assert.ok(!f.manager.controllers.has(extra));

    // Drop targets use the same open class and remove inert even though
    // the dock's model visibility has not changed yet.
    inner.classList.add("lumine-dock-open");
    mask.style.height = "180px";
    wrapper.inert = false;
    await f.flush();
    assert.ok(f.manager.controllers.get(element) === controller, "keep the dock controller");
    assert.ok(f.manager.controllers.has(extra));
    assert.ok(f.manager.visibilityTargets.get(wrapper)?.has(controller));
    assert.equal(controller.geometry.scrollHeight, element.scrollHeight);
    assert.equal(element.scrollTop, 90);
    assert.equal(element.scrollLeft, 24);
    assert.notEqual(controller.layer.style.display, "none");

    // A scroll can suspend the controller before either inert mutation
    // is delivered. A same-frame return still needs to rebind the rail.
    wrapper.inert = true;
    f.scroll(element);
    assert.equal(controller.layer.style.display, "none");
    wrapper.inert = false;
    await f.flush();
    assert.notEqual(controller.layer.style.display, "none");
    assert.equal(element.scrollTop, 90);
  });

  for (const first of ["tab", "dock"]) {
    it(`defers nested ports until both hosts return when the ${first} opens first`, async (t) => {
      const f = await fixture();
      const mask = f.node();
      const wrapper = f.node(mask);
      wrapper.className = "lumine-dock-content-wrapper left";
      wrapper.inert = true;
      const tab = f.node(wrapper);
      tab.setAttribute("data-pane-layout-inactive", "");
      const { controller, element } = f.port({ owner: tab });
      const read = t.mock.method(controller, "read");
      const automatic = f.node(tab, "width:100px;height:40px;overflow:auto");
      f.node(automatic, "height:200px");
      // The restoration placeholder is a sibling of the inert wrapper.
      // An unrelated inert control can still need visible chrome.
      const sibling = f.node(mask, "width:100px;height:40px;overflow:auto");
      sibling.inert = true;
      f.node(sibling, "height:200px");
      await f.flush();
      assert.ok(f.manager.controllers.has(sibling));
      assert.equal(read.mock.callCount(), 0);
      assert.ok(!f.manager.controllers.has(automatic));
      const open = {
        tab: () => tab.removeAttribute("data-pane-layout-inactive"),
        dock: () => {
          wrapper.inert = false;
        },
      };
      open[first]();
      await f.flush();
      assert.equal(read.mock.callCount(), 0);
      assert.ok(!f.manager.controllers.has(automatic));
      open[first === "tab" ? "dock" : "tab"]();
      await f.flush();
      assert.ok(f.manager.controllers.get(element) === controller, "resume manual attachment");
      assert.ok(controller.geometry?.visible);
      assert.ok(f.manager.controllers.get(automatic)?.geometry?.visible);
    });
  }

  it("remeasures the known rail without scanning unchanged siblings on every tab switch", async (t) => {
    const f = await fixture();
    const { owner, controller } = f.port();
    const unchanged = f.node(owner);
    const newPort = f.node(owner);
    await f.flush();
    const computed = t.mock.method(f.window, "getComputedStyle");
    const measured = t.mock.method(controller, "read");
    for (const change of [false, true]) {
      owner.setAttribute("data-pane-layout-inactive", "");
      await f.flush();
      if (change) {
        newPort.style.cssText = "width:100px;height:40px;overflow:auto";
        f.node(newPort, "height:200px");
        await f.flush();
      }
      assert.ok(!f.manager.controllers.has(newPort));
      owner.removeAttribute("data-pane-layout-inactive");
      await f.flush();
      assert.ok(measured.mock.callCount() > 0);
      measured.mock.resetCalls();
      assert.equal(f.manager.controllers.has(newPort), change);
      assert.ok(!computed.mock.calls.some((call) => call.arguments[0] === unchanged));
    }
  });

  it("ignores an already measured frame after its tab hides and releases removed ports", async () => {
    const f = await fixture({ deferWrites: true });
    const { owner, controller, element } = f.port();
    await f.flush();
    f.manager.invalidate(controller);
    await f.flush({ writes: false });
    owner.setAttribute("data-pane-layout-inactive", "");
    f.drainWrites();
    assert.equal(controller.layer.style.display, "none");
    await f.flush();
    element.remove();
    await f.flush();
    assert.equal(controller.destroyed, true);
    assert.equal(f.manager.controllers.has(element), false);
  });

  it("reattaches a retained scrollport moved out of a hidden ancestor", async () => {
    const f = await fixture();
    const { owner, controller, element } = f.port({ autoOwner: true, owner: f.node() });
    await f.flush();
    owner.setAttribute("data-pane-layout-inactive", "");
    await f.flush();
    assert.equal(controller.layer.style.display, "none");
    const next = f.node();
    next.moveBefore(element, null);
    await f.flush();
    assert.ok(f.manager.controllers.get(element) === controller);
    assert.ok(controller.geometry.visible);
    assert.notEqual(controller.layer.style.display, "none");
  });

  it("discovers editor popups without visiting rendered lines or embedded editor content", async (t) => {
    const { document, manager, node, flush } = await fixture();
    const items = node();
    items.className = "item-views";
    const editor = document.createElement("lumine-text-editor");
    editor.dataset.scrollbar = "auto";
    editor.style.cssText = "display:block;overflow:auto";
    const viewport = node(editor, "overflow:auto");
    const popup = document.createElement("lumine-overlay");
    popup.style.cssText = "position:fixed;top:10px;left:10px";
    const port = node(popup, "width:140px;height:60px;overflow:auto");
    node(port, "height:200px");
    const embedded = editor.cloneNode(true);
    port.append(embedded);
    const excluded = node(port, "overflow:auto");
    excluded.dataset.scrollbar = "none";
    node(excluded, "overflow:auto");
    editor.append(popup);
    items.append(editor);
    await flush();
    assert.deepEqual([...manager.controllers.keys()], [port]);
    const controller = manager.controllers.get(port);
    assert.equal(controller.geometry.layout, "gutter");
    assert.equal(controller.geometry.canScrollVertically, true);

    const scan = t.mock.method(manager, "scan");
    node(viewport, "overflow:auto");
    node(embedded.firstElementChild, "overflow:auto");
    popup.style.left = "80px";
    await flush();
    assert.equal(scan.mock.callCount(), 0);

    const late = node(port, "height:35px;overflow:auto");
    await flush();
    assert.equal(manager.controllers.has(late), true);
    popup.remove();
    await flush();
    assert.equal(manager.controllers.size, 0);
    assert.equal(controller.layer.isConnected, false);
    editor.append(popup);
    await flush();
    assert.deepEqual([...manager.controllers.keys()], [port, late]);
  });

  it("reveals inline tracks with a popup hidden during layout without needing a resize", async () => {
    const { document, window, manager, node, flush } = await fixture();
    const style = document.createElement("style");
    style.textContent = "lumine-overlay[data-pending] { visibility: hidden }";
    document.head.append(style);
    const editor = document.createElement("lumine-text-editor");
    document.body.append(editor);
    const popup = document.createElement("lumine-overlay");
    popup.style.position = "fixed";
    popup.dataset.pending = "";
    const port = node(popup, "height:60px;width:180px;overflow:auto");
    node(port, "height:300px");
    editor.append(popup);
    await flush();
    const { thumb } = manager.controllers.get(port).vertical;
    assert.equal(window.getComputedStyle(thumb).visibility, "hidden");
    delete popup.dataset.pending;
    assert.equal(window.getComputedStyle(thumb).visibility, "visible");
    assert.ok(thumb.getBoundingClientRect().height > 0);
  });

  it("visits only the hovered owner among many unrelated scrollports", async () => {
    const current = await fixture();
    const ports = Array.from({ length: 40 }, () => current.port());
    await current.flush();
    const calls = visibilitySpies(current);
    current.pointer(ports[17].content, "pointerover");
    assert.equal(calls[17].mock.callCount(), 1);
    for (const [index, call] of calls.entries())
      if (index !== 17) assert.equal(call.mock.callCount(), 0);
  });

  it("shares hover across an owner's ports and ignores transitions inside that owner", async () => {
    const current = await fixture();
    const first = current.port();
    const second = current.port({ owner: first.owner });
    const unrelated = current.port();
    await current.flush();
    current.hovered.add(first.owner);
    const calls = visibilitySpies(current);
    current.pointer(first.content, "pointerover");
    assert.equal(calls[0].mock.callCount(), 1);
    assert.equal(calls[1].mock.callCount(), 1);
    assert.equal(calls[2].mock.callCount(), 0);
    for (const call of calls) call.mock.resetCalls();
    current.pointer(first.content, "pointerout", second.content);
    current.pointer(second.content, "pointerover", first.content);
    assert.equal(first.controller.layer.classList.contains("is-revealed"), true);
    assert.equal(second.controller.layer.classList.contains("is-revealed"), true);
    for (const call of calls) assert.equal(call.mock.callCount(), 0);
    assert.equal(unrelated.controller.activity.active, false);
  });

  it("routes a portal rail even when its hover owner is outside the portal subtree", async () => {
    const current = await fixture();
    const owner = current.node();
    const port = current.port({ owner, parent: current.document.body });
    current.port();
    await current.flush();
    assert.equal(owner.contains(port.controller.layer), false);
    const calls = visibilitySpies(current);
    current.hovered.add(port.controller.layer);
    current.pointer(port.controller.vertical.thumb, "pointerover");
    assert.equal(calls[0].mock.callCount(), 1);
    assert.equal(calls[1].mock.callCount(), 0);
    assert.equal(port.controller.layer.classList.contains("is-revealed"), true);
  });

  it("shows wheel-scrolled content through hover without leaving an activity tail", async (t) => {
    const current = await fixture();
    const port = current.port();
    await current.flush();
    const reveal = t.mock.method(port.controller.activity, "reveal");
    current.hovered.add(port.owner);
    current.pointer(port.content, "pointerover");
    port.element.scrollTop = 100;
    current.scroll(port.element);
    assert.equal(port.controller.vertical.metrics.position, 100);
    assert.equal(port.controller.layer.classList.contains("is-revealed"), true);
    assert.equal(reveal.mock.callCount(), 0);
    current.hovered.delete(port.owner);
    current.pointer(port.content, "pointerout");
    assert.equal(port.controller.layer.classList.contains("is-revealed"), false);
  });

  it("leaves row hover to a local scope while still updating its scrollbar", async () => {
    const current = await fixture();
    const { owner, element, content, controller } = current.port();
    owner.dataset.scrollHoverScope = "local";
    await current.flush();
    current.hovered.add(owner);
    current.pointer(content, "pointerover");
    element.scrollTop = 100;
    current.scroll(element);
    assert.equal(controller.vertical.metrics.position, 100);
    assert.equal(controller.layer.classList.contains("is-revealed"), true);
    assert.equal(owner.hasAttribute("data-scroll-hover-muted"), false);
    assert.equal(owner.querySelector("[data-scroll-hover]"), null);
  });

  it("updates an own position once and invalidates only descendant portal geometry", async (t) => {
    const current = await fixture();
    const outer = current.port();
    const inner = current.port({ parent: outer.content });
    const unrelated = current.port();
    await current.flush();
    const position = current.controllers.map((controller) =>
      t.mock.method(controller, "syncPosition"),
    );
    const invalidate = t.mock.method(current.manager, "invalidate");
    current.scroll(outer.element);
    assert.equal(position[0].mock.callCount(), 1);
    assert.equal(position[1].mock.callCount(), 0);
    assert.equal(position[2].mock.callCount(), 0);
    assert.deepEqual(
      globalThis.callArgs(invalidate).map(([controller]) => controller),
      [inner.controller],
    );
    assert.ok(
      !invalidate.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [unrelated.controller]),
      ),
    );
  });

  it("skips empty inline rails and reindexes them when their content grows", async (t) => {
    const current = await fixture();
    const outer = current.port();
    const inner = current.port({ parent: outer.content });
    const controller = current.manager.attach(inner.element, { kind: "inline", layout: "gutter" });
    inner.content.style.cssText = "width:20px;height:20px";
    await current.flush();
    const invalidate = t.mock.method(current.manager, "invalidate");
    current.scroll(outer.element);
    assert.equal(invalidate.mock.callCount(), 0);
    inner.content.style.height = "500px";
    await current.flush();
    assert.ok(controller.geometry.canScrollVertically);
    invalidate.mock.resetCalls();
    current.scroll(outer.element);
    assert.deepEqual(globalThis.callArgs(invalidate), [[controller]]);
  });

  it("suspends distant nested rails, restores them on a jump and releases their routes", async (t) => {
    const current = await fixture();
    const outer = current.port();
    outer.content.style.height = "6000px";
    const near = current.port({ parent: outer.content });
    current.node(outer.content, "height:4000px");
    const far = current.port({ parent: outer.content });
    await current.flush();
    const routes = () => current.manager.scrollDependents.get(outer.element);
    await conditionPromise(() => far.controller.offscreen && !near.controller.offscreen);
    assert.ok(!routes().has(far.controller));
    assert.equal(far.controller.layer.style.display, "none");
    const invalidate = t.mock.method(current.manager, "invalidate");
    current.scroll(outer.element);
    assert.deepEqual(globalThis.callArgs(invalidate), [[near.controller]]);

    outer.element.scrollTop = 4060;
    await conditionPromise(() => near.controller.offscreen && !far.controller.offscreen);
    await current.flush();
    assert.equal(far.controller.layer.style.display, "");
    assert.ok(routes().has(far.controller));
    assert.ok(!routes().has(near.controller));
    far.controller.destroy();
    assert.equal(routes(), undefined);
    assert.equal(current.manager.controllers.has(far.element), false);
  });

  it("routes unmanaged ancestor and document scrolls to their actual dependents", async (t) => {
    const current = await fixture();
    const ancestor = current.node(current.document.body, "position:relative");
    const inside = current.port({ parent: ancestor });
    const outside = current.port();
    await current.flush();
    const invalidate = t.mock.method(current.manager, "invalidate");
    current.scroll(ancestor);
    assert.deepEqual(
      globalThis.callArgs(invalidate).map(([controller]) => controller),
      [inside.controller],
    );
    invalidate.mock.resetCalls();
    current.scroll(current.document);
    assert.deepEqual(
      new Set(globalThis.callArgs(invalidate).map(([controller]) => controller)),
      new Set([inside.controller, outside.controller]),
    );
  });

  it("reindexes the semantic owner and ancestors after a same-document reparent", async (t) => {
    const current = await fixture();
    function pane() {
      const ancestor = current.node();
      const owner = current.document.createElement("lumine-pane");
      ancestor.appendChild(owner);
      const items = current.node(owner);
      items.className = "item-views";
      return { ancestor, owner, item: current.node(items) };
    }
    const old = pane();
    const next = pane();
    const port = current.port({ parent: old.item, autoOwner: true });
    await current.flush();
    assert.equal(port.controller.owner, old.owner);
    next.item.appendChild(port.element);
    await current.flush();
    assert.equal(port.controller.owner, next.owner);
    const visibility = t.mock.method(port.controller, "syncVisibility");
    const invalidate = t.mock.method(current.manager, "invalidate");
    current.pointer(old.item, "pointerover");
    assert.equal(visibility.mock.callCount(), 0);
    current.pointer(next.item, "pointerover");
    assert.equal(visibility.mock.callCount(), 1);
    current.scroll(old.ancestor);
    assert.equal(invalidate.mock.callCount(), 0);
    current.scroll(next.ancestor);
    assert.deepEqual(globalThis.callArgs(invalidate), [[port.controller]]);
  });

  it("retires old-document routes when a scrollport is adopted", async (t) => {
    const first = await fixture();
    const second = await fixture();
    const old = first.port();
    const oldTarget = first.node(old.owner);
    await first.flush();
    const oldVisibility = t.mock.method(old.controller, "syncVisibility");
    const newOwner = second.node();
    newOwner.appendChild(second.document.adoptNode(old.element));
    const replacement = second.manager.attach(old.element, { kind: "panel", focusOwner: newOwner });
    await first.flush();
    await second.flush();
    assert.equal(first.manager.controllers.has(old.element), false);
    assert.equal(old.controller.destroyed, true);
    oldVisibility.mock.resetCalls();
    const visibility = t.mock.method(replacement, "syncVisibility");
    first.pointer(oldTarget, "pointerover");
    assert.equal(oldVisibility.mock.callCount(), 0);
    second.pointer(old.content, "pointerover");
    assert.equal(visibility.mock.callCount(), 1);
  });

  it("retires a queued write when the scrollport changed documents after measurement", async () => {
    const first = await fixture({ deferWrites: true });
    const second = await fixture();
    const { element, controller } = first.port();
    await first.flush();
    controller.refresh();
    await first.flush({ writes: false });
    second.document.body.appendChild(second.document.adoptNode(element));
    first.drainWrites();
    assert.equal(controller.destroyed, true);
    assert.equal(first.manager.controllers.has(element), false);
    assert.equal(controller.layer.isConnected, false);
  });

  it("remeasures a moved port before publishing its new overlay geometry", async () => {
    const current = await fixture({ deferWrites: true });
    const { element, controller } = current.port();
    const next = current.node();
    await current.flush();
    const previous = controller.geometry;
    controller.refresh();
    await current.flush({ writes: false });
    next.appendChild(element);
    current.drainWrites();
    assert.equal(controller.geometry, previous);
    await current.flush();
    assert.equal(controller.geometry.scrollAncestors[0], next);
  });

  it("retires routes on removal and unregisters the manager's document listeners", async (t) => {
    const current = await fixture();
    const port = current.port();
    const target = current.node(port.owner);
    await current.flush();
    const visibility = t.mock.method(port.controller, "syncVisibility");
    port.element.remove();
    await current.flush();
    assert.equal(current.manager.controllers.has(port.element), false);
    visibility.mock.resetCalls();
    current.pointer(target, "pointerover");
    assert.equal(visibility.mock.callCount(), 0);
    const route = t.mock.method(current.manager, "syncVisibility");
    current.manager.dispose();
    current.pointer(target, "pointerover");
    assert.equal(route.mock.callCount(), 0);
  });

  it("does not measure or scan unrelated elements during event dispatch", async (t) => {
    const current = await fixture();
    const port = current.port();
    for (let index = 0; index < 20; index++) current.port();
    await current.flush();
    const style = t.mock.method(current.window, "getComputedStyle");
    const read = t.mock.method(port.controller, "read");
    const scan = t.mock.method(current.manager, "scan");
    const contains = t.mock.method(port.element, "contains");
    current.pointer(port.content, "pointerover");
    current.scroll(port.element);
    assert.equal(style.mock.callCount(), 0);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(scan.mock.callCount(), 0);
    assert.ok(contains.mock.callCount() <= 2);
  });

  it("updates hover routing when a surface is hidden or becomes persistent", async (t) => {
    const current = await fixture();
    const port = current.port();
    await current.flush();
    const visibility = t.mock.method(port.controller, "syncVisibility");
    port.element.hidden = true;
    await current.flush();
    visibility.mock.resetCalls();
    current.pointer(port.content, "pointerover");
    assert.equal(visibility.mock.callCount(), 0);
    port.element.hidden = false;
    current.manager.attach(port.element, { policy: "always" });
    await current.flush();
    visibility.mock.resetCalls();
    current.pointer(port.content, "pointerover");
    assert.equal(visibility.mock.callCount(), 0);
    current.manager.attach(port.element, { policy: "hover" });
    await current.flush();
    visibility.mock.resetCalls();
    current.pointer(port.content, "pointerover");
    assert.equal(visibility.mock.callCount(), 1);
  });

  it("clears dependencies when destroyed between the first read and write", async (t) => {
    const current = await fixture({ deferWrites: true });
    const ancestor = current.node();
    const port = current.port({ parent: ancestor });
    await current.flush({ writes: false });
    assert.equal(port.controller.geometry, undefined);
    assert.equal(current.manager.scrollDependents.get(ancestor).has(port.controller), true);
    port.controller.destroy();
    const invalidate = t.mock.method(current.manager, "invalidate");
    current.scroll(ancestor);
    assert.equal(invalidate.mock.callCount(), 0);
    current.drainWrites();
    assert.equal(port.controller.geometry, undefined);
    assert.equal(port.controller.layer.isConnected, false);
    for (const index of [current.manager.scrollDependents, current.manager.visibilityTargets])
      for (const group of index.values()) assert.equal(group.has(port.controller), false);
  });

  it("indexes an unmanaged ancestor before the first scheduled geometry write", async (t) => {
    const current = await fixture({ deferWrites: true });
    const ancestor = current.node(
      current.document.body,
      "position:relative;height:100px;overflow:hidden",
    );
    const port = current.port({ parent: ancestor });
    current.node(ancestor, "height:500px");
    const read = t.mock.method(port.controller, "read");
    await current.flush({ writes: false });
    const firstSnapshot = read.mock.calls.at(-1).result;
    assert.equal(port.controller.geometry, undefined);
    const invalidate = t.mock.method(current.manager, "invalidate");
    ancestor.scrollTop = 30;
    current.scroll(ancestor);
    globalThis.assertCalledWith(invalidate, port.controller);
    current.drainWrites();
    assert.equal(port.controller.geometry, undefined);
    await current.flush();
    assert.notEqual(port.controller.geometry, undefined);
    assert.notEqual(port.controller.geometry, firstSnapshot);
  });

  it("updates scroll dependencies during a reparent read before publishing its new portal geometry", async (t) => {
    const current = await fixture({ deferWrites: true });
    const oldAncestor = current.node();
    const nextAncestor = current.node(
      current.document.body,
      "position:relative;height:100px;overflow:hidden",
    );
    const port = current.port({ parent: oldAncestor });
    await current.flush();
    const previous = port.controller.geometry;
    nextAncestor.appendChild(port.element);
    current.node(nextAncestor, "height:500px");
    const read = t.mock.method(port.controller, "read");
    await current.flush({ writes: false });
    const stale = read.mock.calls.at(-1).result;
    const invalidate = t.mock.method(current.manager, "invalidate");
    nextAncestor.scrollTop = 30;
    current.scroll(nextAncestor);
    globalThis.assertCalledWith(invalidate, port.controller);
    current.drainWrites();
    assert.equal(port.controller.geometry, previous);
    await current.flush();
    assert.notEqual(port.controller.geometry, previous);
    assert.notEqual(port.controller.geometry, stale);
  });
});
