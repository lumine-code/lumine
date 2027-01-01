"use strict";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const TextEditorComponent = require("../../../../src/editor/view/text-editor-component");
const {
  useEditorComponents,
  setEditorWidthInCharacters,
} = require("../../../helpers/editor-component");

describe("editor resize delivery around rapid pane changes", () => {
  const { buildComponent } = useEditorComponents();
  const flush = () => TextEditorComponent.getScheduler().performDocumentUpdate();
  const build = () =>
    buildComponent({
      height: 300,
      softWrapped: true,
      softWrapMinColumn: 0,
      softWrapMaxColumn: 0,
      text: "const result = calculate(a, b, c) + value * 7;\n".repeat(150),
    });
  it("listens for the next width again if a browser frame runs before the Node tick", (t) => {
    const { component, editor, element } = build();
    const observer = component.resizeObserver;
    setEditorWidthInCharacters(component, 22);
    const wrapped = editor.getScreenLineCount();
    assert.ok(wrapped > editor.getLineCount());
    const observe = t.mock.method(observer, "observe");
    // Run the frame verification immediately. Its measurement already
    // agrees, so only a new observation can report the next dock close.
    flush();
    for (const target of [element, component.refs.clientContainer])
      assert.ok(
        observe.mock.calls.some((call) => call.arguments[0] === target),
        "a layout target was still unobserved after the verification frame",
      );
    setEditorWidthInCharacters(component, 82);
    assert.ok(editor.getScreenLineCount() < wrapped);
    flush();
    assert.equal(component.getClientContainerWidth(), component.refs.clientContainer.offsetWidth);
  });
  it("does not reconnect an old resize callback to an editor attached again", async (t) => {
    const { component, element } = build();
    setEditorWidthInCharacters(component, 26);
    const previous = component.resizeObserver;
    element.remove();
    globalThis.attachToDOM(element);
    const active = component.resizeObserver;
    assert.ok(active !== previous);
    const observe = t.mock.method(active, "observe");
    await new Promise((resolve) => process.nextTick(resolve));
    assert.equal(observe.mock.callCount(), 0, "the older attachment repeated a registration");
  });

  it("cannot consume a fresh attachment's resize check by replaying the previous frame", (t) => {
    const { component, element } = build();
    flush();
    const writers = [];
    t.mock.method(TextEditorComponent.getScheduler(), "updateDocument", (writer) => {
      writers.push(writer);
    });
    component.scheduleResizeVerification();
    const old = writers.at(-1);
    assert.ok(old);
    element.remove();
    globalThis.attachToDOM(element);
    component.scheduleResizeVerification();
    const current = writers.at(-1);
    assert.ok(current && old !== current);
    const resize = t.mock.method(component, "didResize", () => {});
    old();
    assert.equal(resize.mock.callCount(), 0);
    current();
    assert.equal(resize.mock.callCount(), 1);
  });

  it("resumes its two observations once even if a synchronous view update throws", async (t) => {
    const { component, element } = build();
    flush();
    const observer = component.resizeObserver;
    const observe = t.mock.method(observer, "observe");
    const update = t.mock.method(component, "updateSync", () => {
      throw new Error("failed view update");
    });
    try {
      component.refs.clientContainer.style.width = "137px";
      element.style.width = "137px";
      assert.throws(() => component.didResize(), /failed view update/);
    } finally {
      update.mock.restore();
    }
    await new Promise((resolve) => process.nextTick(resolve));
    for (const target of [element, component.refs.clientContainer])
      assert.equal(observe.mock.calls.filter((call) => call.arguments[0] === target).length, 1);
  });
});
