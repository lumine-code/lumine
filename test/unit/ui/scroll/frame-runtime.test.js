"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const vm = require("node:vm");
const ScrollbarManager = require("../../../../src/ui/scroll/scrollbar-manager");
const { createScrollbarRuntime } = require("../../../../src/ui/scroll/overlay-scrollbar");

test("isolated documents receive the same scrollbar controls without Node or editor globals", () => {
  const script = new vm.Script(ScrollbarManager.prototype.getFrameSource());
  function load() {
    const styles = [];
    const document = {
      createElement(tag) {
        assert.equal(tag, "style");
        return { dataset: {} };
      },
      head: { appendChild: (style) => styles.push(style) },
    };
    const window = {};
    script.runInNewContext({ window, document });
    assert.equal(styles.length, 1);
    assert.equal(styles[0].dataset.scrollbarChrome, "");
    assert.match(styles[0].textContent, /\.lumine-scrollbar/);
    return window.LumineScrollbars;
  }
  const first = load();
  const second = load();
  const local = createScrollbarRuntime();
  assert.deepEqual(Object.keys(first), Object.keys(local));
  for (const name of Object.keys(first)) {
    assert.equal(typeof first[name], "function");
    assert.notEqual(first[name], second[name]);
    assert.notEqual(first[name], local[name]);
  }
  const element = {
    ownerDocument: {
      defaultView: { getComputedStyle: () => ({ getPropertyValue: () => "100px" }) },
    },
  };
  assert.equal(first.scrollbarSize(element), 40);
});
