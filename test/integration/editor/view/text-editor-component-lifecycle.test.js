const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditorComponent = require("../../../../src/editor/view/text-editor-component");
const TextEditorElement = require("../../../../src/editor/view/text-editor-element");

describe("Mounted text editor component lifecycle", () => {
  const fixtures = [];
  let initialAttachedCount;

  function attachedCount() {
    return TextEditorComponent.attachedComponents?.size || 0;
  }

  function buildFixture() {
    const editor = lumine.workspace.buildTextEditor();
    editor.setText("first\nsecond");
    const element = editor.getElement();
    element.setUpdatedSynchronously(false);
    globalThis.attachToDOM(element);
    const component = element.component;
    const fixture = { editor, element, component };
    fixtures.push(fixture);
    return fixture;
  }

  beforeEach(() => {
    initialAttachedCount = attachedCount();
  });

  afterEach(() => {
    for (const { editor, element } of fixtures.splice(0)) {
      editor.destroy();
      element.remove();
    }
    lumine.views.performDocumentUpdate();
  });

  it("keeps the same model and component when a live element is reattached", () => {
    const { editor, element, component } = buildFixture();
    editor.setCursorBufferPosition([1, 3]);
    assert.equal(attachedCount(), initialAttachedCount + 1);

    element.remove();
    assert.equal(component.attached, false);
    assert.equal(attachedCount(), initialAttachedCount);
    assert.equal(editor.isAlive(), true);

    globalThis.attachToDOM(element);
    assert.equal(element.component === component, true);
    assert.equal(element.getModel() === editor, true);
    assert.deepEqual(editor.getCursorBufferPosition().toArray(), [1, 3]);
    assert.equal(component.attached, true);
    assert.equal(attachedCount(), initialAttachedCount + 1);
  });

  it("releases the attached component before a destroyed model loses its element", (t) => {
    const { editor, element, component } = buildFixture();
    const disconnectResize = t.mock.method(component.resizeObserver, "disconnect");
    const disconnectIntersection = t.mock.method(component.intersectionObserver, "disconnect");
    let attachedDuringDestroy;
    editor.onDidDestroy(() => {
      attachedDuringDestroy = component.attached;
    });

    editor.destroy();
    assert.equal(attachedDuringDestroy, false);
    assert.equal(attachedCount(), initialAttachedCount);
    assert.equal(disconnectResize.mock.callCount(), 1);
    assert.equal(disconnectIntersection.mock.callCount(), 1);
    assert.equal(element.component, null);

    const build = t.mock.method(lumine.workspace, "buildTextEditor");
    element.dispatchEvent(new FocusEvent("blur"));
    element.dispatchEvent(new FocusEvent("focus"));
    element.remove();
    assert.equal(build.mock.callCount(), 0);
    assert.equal(element.component, null);
    assert.equal(attachedCount(), initialAttachedCount);
  });

  it("does not initialize an unused element while handling detach or focus events", (t) => {
    const element = TextEditorElement.createTextEditorElement();
    const build = t.mock.method(lumine.workspace, "buildTextEditor");
    element.disconnectedCallback();
    element.dispatchEvent(new FocusEvent("focus"));
    element.dispatchEvent(new FocusEvent("blur"));
    assert.equal(build.mock.callCount(), 0);
    assert.equal(element.component, undefined);

    const editor = element.getModel();
    assert.equal(build.mock.callCount(), 1);
    assert.equal(editor.isAlive(), true);
    editor.destroy();
  });

  window.itWithDocumentFocus(
    "stops blinking and avoids phantom models when closing a focused editor",
    (t) => {
      const { editor, element, component } = buildFixture();
      element.focus();
      assert.equal(component.focused, true);
      assert.equal(component.cursorsBlinking, false);
      component.resumeCursorBlinking();
      assert.equal(component.cursorsBlinking, true);
      const build = t.mock.method(lumine.workspace, "buildTextEditor");

      editor.destroy();
      assert.equal(component.focused, false);
      assert.equal(component.cursorsBlinking, false);
      assert.equal(component.cursorBlinkIntervalHandle, null);
      element.remove();
      lumine.views.performDocumentUpdate();
      assert.equal(build.mock.callCount(), 0);
      assert.equal(element.component, null);
      assert.equal(attachedCount(), initialAttachedCount);
    },
  );

  it("does not accumulate components or recreate models across repeated mounted closes", (t) => {
    const build = t.mock.method(lumine.workspace, "buildTextEditor");
    for (let iteration = 0; iteration < 20; iteration++) {
      const { editor, element, component } = buildFixture();
      editor.destroy();
      element.remove();
      lumine.views.performDocumentUpdate();
      assert.equal(component.attached, false);
      assert.equal(element.component, null);
      assert.equal(attachedCount(), initialAttachedCount);
    }
    assert.equal(build.mock.callCount(), 20);
  });
});
