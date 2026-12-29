"use strict";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const path = require("node:path");
const fs = require("node:fs");
const useTestClock = require("../../../spec/helpers/test-clock");
const TextBuffer = require("../../../src/buffer/text-buffer");
const TextFileProbe = require("../../../src/workspace/items/text-file-probe");

describe("Foreground file loading", () => {
  const clock = useTestClock();

  async function pauseRead(t, options = {}) {
    const workspace = lumine.workspace;
    const surface = workspace.getElement();
    surface.style.cssText = "position:fixed;left:2px;top:3px;width:810px;height:345px;";
    globalThis.attachToDOM(surface);
    lumine.config.set("core.allowPendingPaneItems", true);
    const pane = workspace.getActivePane();
    const element = pane.getElement();
    const previous = workspace.buildTextEditor({
      buffer: new TextBuffer({ text: "visible until ready" }),
    });
    pane.activateItem(previous);
    await globalThis.waitForFrames(
      () =>
        previous.getElement().querySelector('.line[data-screen-row="0"]')?.textContent ===
        "visible until ready",
      { description: "the previous file to become readable" },
    );
    const start = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const controller = new AbortController();
    t.after(() => {
      controller.abort();
      gate.resolve();
    });
    t.mock.method(TextFileProbe.prototype, "size", async () => 120);
    const filePath = path.join(globalThis.createTempDirectory("loading-"), "delayed.txt");
    fs.writeFileSync(filePath, "ready");
    const load = TextBuffer.load.bind(TextBuffer);
    t.mock.method(TextBuffer, "load", async (...args) => {
      start.resolve();
      await gate.promise;
      return load(...args);
    });
    const opening = workspace.open(filePath, {
      pane,
      pathKind: "file",
      signal: controller.signal,
      ...options,
    });
    await start.promise;
    const progress = () => element.querySelector(":scope > .pane-file-progress");
    return {
      workspace,
      pane,
      element,
      previous,
      opening,
      load,
      finish: gate.resolve,
      abort: () => controller.abort(),
      progress,
    };
  }

  it("never flashes a progress bar for a quick open", async (t) => {
    const { pane, previous, opening, finish, progress } = await pauseRead(t);
    clock.tick(199);
    assert.ok(!progress());
    assert.ok(pane.getActiveItem() === previous);
    finish();
    const editor = await opening;
    clock.tick(1000);
    assert.ok(!progress());
    assert.ok(pane.getActiveItem() === editor);
  });

  it("keeps the previous view, dimensions and focus until the new file is ready", async (t) => {
    const { pane, element, previous, opening, finish, progress } = await pauseRead(t);
    const size = () => [element.itemViews.offsetHeight, element.itemViews.offsetWidth];
    const before = size();
    const focus = element.ownerDocument.activeElement;
    clock.tick(200);
    const bar = progress();
    assert.ok(bar);
    assert.equal(bar.getAttribute("role"), "progressbar");
    assert.match(bar.getAttribute("aria-label"), /delayed\.txt/);
    assert.equal(getComputedStyle(bar).pointerEvents, "none");
    assert.ok(element.ownerDocument.activeElement === focus);
    assert.deepEqual(size(), before);
    assert.ok(pane.getActiveItem() === previous);
    const line = previous.getElement().querySelector('.line[data-screen-row="0"]');
    assert.ok(line?.checkVisibility({ visibilityProperty: true }));
    assert.equal(line.textContent, "visible until ready");
    finish();
    const loaded = await opening;
    assert.ok(pane.getActiveItem() === loaded);
    assert.ok(!progress());
  });

  it("cleans up after cancellation while a provider still holds the read", async (t) => {
    const { pane, previous, opening, finish, abort, progress } = await pauseRead(t);
    clock.tick(400);
    assert.ok(progress());
    abort();
    assert.equal(await opening, undefined);
    assert.ok(!progress());
    assert.ok(pane.getActiveItem() === previous);
    finish();
  });

  it("never reports background reads on top of the selected document", async (t) => {
    const { pane, previous, opening, finish, progress } = await pauseRead(t, {
      activateItem: false,
      activatePane: false,
    });
    clock.tick(400);
    assert.ok(!progress());
    finish();
    assert.ok(await opening);
    assert.ok(pane.getActiveItem() === previous);
  });

  it("reports a visible preview that leaves focus in the launching panel", async (t) => {
    const { pane, previous, opening, finish, progress } = await pauseRead(t, {
      pending: true,
      activatePane: false,
    });
    const panel = document.createElement("button");
    globalThis.attachToDOM(panel);
    panel.focus();
    clock.tick(300);
    assert.ok(progress());
    assert.ok(document.activeElement === panel);
    assert.ok(pane.getActiveItem() === previous);
    finish();
    const editor = await opening;
    assert.ok(!progress());
    assert.ok(pane.getActiveItem() === editor);
    assert.ok(document.activeElement === panel);
  });

  it("leaves a new selection alone while file metadata is pending", async (t) => {
    const workspace = lumine.workspace;
    const pane = workspace.getActivePane();
    const previous = workspace.buildTextEditor();
    const newer = workspace.buildTextEditor();
    pane.activateItem(previous);
    const entered = Promise.withResolvers();
    const result = Promise.withResolvers();
    t.mock.method(TextFileProbe.prototype, "size", () => {
      entered.resolve();
      return result.promise;
    });
    const opening = workspace.open(__filename, { pane, pathKind: "file", pending: true });
    await entered.promise;
    pane.activateItem(newer);
    result.resolve(100);
    assert.ok((await opening) === undefined);
    assert.ok(pane.getActiveItem() === newer);
  });

  it("keeps a newer progress bar when the previous read finishes", async (t) => {
    const { workspace, pane, previous, opening, finish, progress, load } = await pauseRead(t);
    clock.tick(300);
    const old = progress();
    assert.ok(old);
    const newer = Promise.withResolvers();
    const started = Promise.withResolvers();
    TextBuffer.load.mock.mockImplementationOnce(async (...args) => {
      started.resolve();
      await newer.promise;
      return load(...args);
    });
    const target = path.join(globalThis.createTempDirectory("loading-"), "newer.txt");
    fs.writeFileSync(target, "ready");
    t.after(newer.resolve);
    const next = workspace.open(target, { pane, pathKind: "file" });
    await started.promise;
    clock.tick(300);
    const current = progress();
    assert.ok(current && current !== old);
    assert.equal(old.isConnected, false);
    finish();
    assert.ok(await opening);
    assert.ok(progress() === current);
    assert.ok(pane.getActiveItem() === previous);
    newer.resolve();
    assert.ok((await next) === pane.getActiveItem());
    assert.ok(!progress());
  });

  it("leaves a sibling pane active while the original tab finishes in the background", async (t) => {
    const { workspace, pane, previous, opening, finish, progress } = await pauseRead(t);
    clock.tick(300);
    const other = pane.splitRight({ copyActiveItem: true });
    other.activate();
    assert.ok(!progress());
    finish();
    assert.ok(pane.hasItem(await opening));
    assert.ok(workspace.getActivePane() === other);
    assert.ok(pane.getActiveItem() === previous);
  });

  for (const pending of [true, false]) {
    it(
      "respects a direct tab change during a " + (pending ? "preview" : "permanent open"),
      async (t) => {
        const { workspace, pane, previous, opening, finish, progress } = await pauseRead(t, {
          pending,
        });
        clock.tick(400);
        const selected = workspace.buildTextEditor();
        pane.activateItem(selected);
        assert.ok(!progress());
        finish();
        const result = await opening;
        assert.ok(pane.getActiveItem() === selected);
        assert.equal(pane.hasItem(previous), true);
        if (pending) assert.ok(result === undefined);
        else assert.equal(pane.hasItem(result), true);
      },
    );
  }
});
