const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Pane = require("../../../src/workspace/panes/pane");
const PaneContainer = require("../../../src/workspace/panes/pane-container");
const TextBuffer = require("../../../src/buffer/text-buffer");
const TextEditor = require("../../../src/editor/text-editor");
const { conditionPromise } = require("../../../spec/helpers/async-spec-helpers");

describe("pane text editor sizing", () => {
  let workspaceElement, originalStyle, editors, subscriptions, containers;

  beforeEach(() => {
    editors = [];
    subscriptions = [];
    containers = [];
    workspaceElement = lumine.workspace.getElement();
    originalStyle = workspaceElement.style.cssText;
    workspaceElement.style.width = "800px";
    workspaceElement.style.height = "360px";
    globalThis.attachToDOM(workspaceElement);
  });

  afterEach(() => {
    for (const subscription of subscriptions) subscription.dispose();
    for (const editor of editors) editor.destroy();
    for (const container of containers) container.destroy();
    workspaceElement.style.cssText = originalStyle;
  });

  function buildEditor(params) {
    const editor = lumine.workspace.buildTextEditor(params);
    editor.setText(Array.from({ length: 240 }, (_, row) => `line ${row + 1}`).join("\n"));
    editor.update({ smoothScrolling: false });
    editors.push(editor);
    return editor;
  }

  function createContainer(location = "center") {
    const container = new PaneContainer({
      location,
      config: lumine.config,
      applicationDelegate: lumine.applicationDelegate,
      notificationManager: lumine.notifications,
      deserializerManager: lumine.deserializers,
      viewRegistry: lumine.views,
    });
    containers.push(container);
    const element = container.getElement();
    element.style.width = "800px";
    element.style.height = "360px";
    globalThis.attachToDOM(element);
    return container;
  }

  async function expectWheelScroll(editor) {
    await conditionPromise(() => {
      // Flush measurements even when an occluded test window pauses frames.
      lumine.views.performDocumentUpdate();
      const element = editor.getElement();
      const component = element.component;
      const client = component.refs.clientContainer;
      return (
        element.isConnected &&
        component.hasInitialMeasurements &&
        client.offsetHeight > 0 &&
        component.getClientContainerHeight() === client.offsetHeight
      );
    }, "pane editor measurements");

    const element = editor.getElement();
    const component = element.component;
    editor.update({ smoothScrolling: false });
    assert.ok(component.getScrollContainerClientHeight() < component.getContentHeight());
    assert.ok(component.getMaxScrollTop() > 0);
    const initialScrollTop = element.getScrollTop();
    element.dispatchEvent(
      new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }),
    );
    assert.ok(element.getScrollTop() > initialScrollTop);
    assert.ok(component.renderedScrollTop > initialScrollTop);
  }

  it("scrolls a built untitled editor opened as an existing model", async () => {
    const editor = buildEditor();
    assert.equal(editor.getAutoHeight(), true);
    assert.equal(await lumine.workspace.open(editor), editor);
    assert.equal(editor.getPath(), undefined);
    await expectWheelScroll(editor);
  });

  it("scrolls a text editor returned by a custom URI opener", async () => {
    const editor = buildEditor();
    subscriptions.push(
      lumine.workspace.addOpener((uri) => {
        if (uri === "pane-sizing://generated") return editor;
      }),
    );
    assert.equal(await lumine.workspace.open("pane-sizing://generated"), editor);
    await expectWheelScroll(editor);
  });

  it("scrolls an editor added directly to a pane before observers see it", async () => {
    const editor = buildEditor();
    const pane = lumine.workspace.getActivePane();
    const observedAutoHeight = [];
    subscriptions.push(
      pane.onDidAddItem(({ item }) => observedAutoHeight.push(item.getAutoHeight())),
    );
    pane.addItem(editor);
    assert.deepEqual(observedAutoHeight, [false]);
    await expectWheelScroll(editor);
  });

  it("scrolls a built editor supplied when constructing a split pane", async () => {
    const editor = buildEditor();
    const pane = lumine.workspace.getActivePane().splitRight({ items: [editor] });
    assert.equal(pane.getActiveItem(), editor);
    await expectWheelScroll(editor);
  });

  it("scrolls an editor copied from a detached editor when opened in a pane", async () => {
    const source = buildEditor();
    const copy = source.copy();
    editors.push(copy);
    copy.update({ smoothScrolling: false });
    assert.equal(source.getAutoHeight(), true);
    await lumine.workspace.open(copy);
    await expectWheelScroll(copy);
    assert.equal(source.getAutoHeight(), true);
  });

  it("scrolls a direct text editor in a dock's pane container", async () => {
    const editor = buildEditor();
    // This document fixture explicitly permits a dock; standard editors are center-only.
    editor.getAllowedLocations = () => ["bottom"];
    const container = createContainer("bottom");
    container.getActivePane().addItem(editor);
    await expectWheelScroll(editor);
  });

  it("scrolls a restored pane editor whose saved sizing option was unspecified", async () => {
    const source = buildEditor();
    const editorState = source.serialize();
    const bufferState = source.getBuffer().serialize();
    source.destroy();
    const buffer = await TextBuffer.deserialize(bufferState);
    const deserializers = {
      deserialize(state) {
        const editor = TextEditor.deserialize(state, {
          assert: lumine.assert.bind(lumine),
          project: { bufferForIdSync: () => buffer },
        });
        editors.push(editor);
        return editor;
      },
    };
    const pane = Pane.deserialize(
      { items: [editorState], activeItemIndex: 0 },
      {
        deserializers,
        applicationDelegate: lumine.applicationDelegate,
        config: lumine.config,
        notifications: lumine.notifications,
        views: lumine.views,
      },
    );
    const container = createContainer();
    container.setRoot(pane);
    const editor = pane.getActiveItem();
    assert.ok(editor.getText().includes("line 240"));
    await expectWheelScroll(editor);
  });

  for (const autoHeight of [true, false]) {
    it(`preserves an explicitly ${autoHeight ? "content" : "viewport"}-sized pane editor`, () => {
      const editor = buildEditor({ autoHeight });
      lumine.workspace.getActivePane().addItem(editor);
      assert.equal(editor.getAutoHeight(), autoHeight);
    });
  }

  it("keeps mini editors content-sized when they are added directly", () => {
    const editor = buildEditor({ mini: true });
    lumine.workspace.getActivePane().addItem(editor);
    assert.equal(editor.isMini(), true);
    assert.equal(editor.getAutoHeight(), true);
  });

  it("keeps an editor embedded within a composite pane item content-sized", () => {
    const editor = buildEditor();
    const item = document.createElement("div");
    item.canCopy = () => false;
    item.appendChild(editor.getElement());
    lumine.workspace.getActivePane().addItem(item);
    assert.equal(editor.getAutoHeight(), true);
    assert.equal(editor.getElement().parentNode, item);
  });
});
