"use strict";

const TextEditor = require("../../src/editor/text-editor");

function mount(t, options = {}, rows = 1600) {
  const editor = new TextEditor({
    autoHeight: false,
    autoWidth: false,
    softWrapped: false,
    scrollPastEnd: false,
    wheelScrollMultiplier: 0.5,
    ...options,
  });
  editor.setText(Array.from({ length: rows }, (_, row) => "Line " + row).join("\n"));
  const element = editor.getElement();
  element.style.cssText = "width:550px;height:360px;line-height:20px;font-size:16px";
  const host = document.createElement("div");
  host.className = "item-views";
  host.append(element);
  globalThis.attachToDOM(host);
  t.after(() => {
    editor.destroy();
    host.remove();
  });
  element.setUpdatedSynchronously(true);
  const view = element.getComponent();
  view.updateSync();
  return { host, editor, element, view, port: view.refs.clientContainer };
}

function manualFrames({ scrollAnimator: animator }) {
  animator.raf = () => 1;
  animator.caf = () => {};
  animator.now = () => animator.lastUpdateTime ?? 0;
  return animator;
}

function replacementEditor(t) {
  const editor = new TextEditor({ autoHeight: false, autoWidth: false, softWrapped: false });
  editor.setText("Next\n".repeat(1600));
  t.after(() => editor.destroy());
  return editor;
}

module.exports = { mount, manualFrames, replacementEditor };
