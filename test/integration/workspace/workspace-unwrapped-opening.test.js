const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const path = require("node:path");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { LARGE_DOCUMENT_UNITS } = require("../../../src/editor/document-cost-policy");

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

describe("Opening very long unwrapped rows", () => {
  async function setup(t) {
    const workspace = lumine.workspace;
    const view = workspace.getElement();
    view.style.cssText = "position:fixed;left:0;top:0;width:800px;height:340px";
    globalThis.attachToDOM(view);
    const previous = await workspace.open();
    previous.setText("still visible");
    previous.getElement().getComponent().updateSync();

    // Share immutable subtrees instead of allocating a giant file per test.
    let text = TextBuffer.createTextSnapshot("a\t我한ｱe\u0301👩‍💻".repeat(1024));
    while (text.length < LARGE_DOCUMENT_UNITS) text = text.replace(text.length, text.length, text);
    const file = path.resolve("unwrapped-opening.txt");
    const buffer = new TextBuffer({ text, filePath: file });
    t.after(() => {
      if (!buffer.isDestroyed()) buffer.destroy();
    });
    const getBuffer = lumine.project.bufferForPath.bind(lumine.project);
    t.mock.method(lumine.project, "bufferForPath", async (uri, options) =>
      uri === file ? buffer : getBuffer(uri, options),
    );
    const factory = workspace.textEditorFactory;
    const build = factory.build.bind(factory);
    t.mock.method(factory, "build", (params) => {
      const editor = build(params);
      editor.getElement().setUpdatedSynchronously(false);
      return editor;
    });
    return { previous, buffer, file, workspace };
  }

  function pauseBeforePublication(t, previous) {
    const layer = previous.displayLayer;
    const prepare = layer.prepareUnwrappedMetrics.bind(layer);
    const ready = Promise.withResolvers();
    const resume = Promise.withResolvers();
    t.after(resume.resolve);
    t.mock.method(layer, "prepareUnwrappedMetrics", async (...args) => {
      const result = await prepare(...args);
      ready.resolve(result);
      await resume.promise;
      return result;
    });
    return { ready: ready.promise, resume: resume.resolve };
  }

  it("keeps the previous tab visible and paints the requested column on the first frame", async (t) => {
    const { workspace, previous, file } = await setup(t);
    const gate = pauseBeforePublication(t, previous);
    const column = 20_000_000;
    const opening = workspace.open(file, { initialColumn: column });
    const prepared = await gate.ready;
    await nextFrame();
    assert.equal(workspace.getActivePaneItem(), previous);
    assert.match(
      previous.getElement().querySelector(".line:not(.dummy)").textContent,
      /still visible/,
    );
    gate.resume();
    const editor = await opening;
    const component = editor.getElement().getComponent();
    const state = () => {
      const line = component.renderedScreenLineForRow(0);
      return {
        left: component.getScrollLeft(),
        width: component.getScrollWidth(),
        start: line.startScreenColumn,
        text: line.lineText,
      };
    };
    await nextFrame();
    assert.equal(editor.displayLayer.unwrappedPixelMetrics, prepared.pixels);
    const first = state();
    const target = editor.getCursorScreenPosition().column;
    assert.ok(first.left > 0 && first.start <= target && first.start + first.text.length > target);
    await nextFrame();
    assert.deepEqual(state(), first);
  });

  it("cancels a pending tab and opens the same buffer in a sibling pane", async (t) => {
    const { workspace, previous, buffer, file } = await setup(t);
    const left = workspace.getActivePane();
    const right = left.splitRight({ copyActiveItem: true });
    const gate = pauseBeforePublication(t, previous);
    const controller = new AbortController();
    const opening = workspace.open(file, { pane: left, signal: controller.signal });
    await gate.ready;
    controller.abort();
    const retry = workspace.open(file, { pane: right });
    assert.equal(await opening, undefined);
    const editor = await retry;
    gate.resume();
    await nextFrame();
    assert.equal(left.getActiveItem(), previous);
    assert.equal(right.getActiveItem(), editor);
    assert.equal(editor.getBuffer(), buffer);
    assert.equal(buffer.isDestroyed(), false);
    assert.equal(
      workspace.getTextEditors().filter((item) => item.getBuffer() === buffer).length,
      1,
    );
  });

  it("keeps a shared buffer alive if its last other view closes before publication", async (t) => {
    const { workspace, previous, buffer, file } = await setup(t);
    const left = workspace.getActivePane();
    const right = left.splitRight();
    const old = await workspace.open(file, { pane: right });
    const metrics = old.displayLayer.unwrappedPixelMetrics;
    t.mock.method(previous.displayLayer, "prepareUnwrappedMetrics", () => {
      assert.fail("yielded while the only other view could close");
    });
    const retain = buffer.retain.bind(buffer);
    const acquire = t.mock.method(buffer, "retain", () => {
      const owner = retain();
      old.destroy();
      return owner;
    });
    const editor = await workspace.open(file, { pane: left });
    assert.equal(acquire.mock.callCount(), 1);
    assert.equal(editor.displayLayer.unwrappedPixelMetrics.widths, metrics.widths);
    assert.notEqual(editor.displayLayer.unwrappedPixelMetrics, metrics);
    assert.equal(buffer.isDestroyed(), false);
    assert.equal(editor.getBuffer(), buffer);
    editor.destroy();
    assert.equal(buffer.isRetained(), false);
  });

  for (const { event, before, change, reuse = false } of [
    {
      event: "the previous tab closes",
      change: ({ previous }) => previous.destroy(),
      reuse: true,
    },
    {
      event: "the text changes",
      change: ({ buffer }) => buffer.insert([0, 0], "prefix"),
    },
    {
      event: "the font changes",
      before: ({ previous }) => previous.setDefaultCharWidth(10, 30, 8, 24),
      change: ({ previous }) => previous.setDefaultCharWidth(12, 21, 7, 23),
    },
    {
      event: "the tab length changes",
      change: () => lumine.config.set("editor.tabLength", 5),
    },
  ]) {
    it("checks measurements before publication when " + event, async (t) => {
      const fixture = await setup(t);
      const { workspace, previous, buffer, file } = fixture;
      before?.(fixture);
      const gate = pauseBeforePublication(t, previous);
      const opening = workspace.open(file);
      const prepared = await gate.ready;
      change(fixture);
      gate.resume();
      const editor = await opening;
      await nextFrame();
      const layer = editor.displayLayer;
      const line = layer.getScreenLineWindow(0, 0, 180);
      const reference = buffer.addDisplayLayer({
        softWrapColumn: Infinity,
        tabLength: editor.getTabLength(),
        ratioForCharacter: (character) => editor.ratioForCharacter(character),
      });
      t.after(() => reference.destroy());
      const expected = reference.getScreenLineWindow(0, 0, 180);
      assert.equal(line.totalPixelColumns, expected.totalPixelColumns);
      assert.equal(line.lineText, expected.lineText);
      assert.equal(layer.unwrappedPixelMetrics === prepared.pixels, reuse);
    });
  }

  it("skips preparation for ordinary rows and inactive tabs", async (t) => {
    const { workspace, previous, file } = await setup(t);
    const prepare = t.mock.method(previous.displayLayer, "prepareUnwrappedMetrics");
    await workspace.open(file, { activateItem: false });
    assert.equal(workspace.getActivePaneItem(), previous);
    await workspace.open();
    assert.equal(prepare.mock.callCount(), 0);
  });
});
