const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { constant } = require("@lumine-code/underscore-plus");
const TextEditor = require("../../src/editor/text-editor");
const TextBuffer = require("../../src/buffer/text-buffer");
const ScopeDescriptor = require("../../src/syntax/scope-descriptor");

describe("Editor scroll modes", () => {
  let editor, requests;

  beforeEach(() => {
    editor = new TextEditor({ buffer: new TextBuffer({ text: "short line\n".repeat(60) }) });
    requests = [];
    editor.onDidRequestAutoscroll((request) => requests.push(request));
  });

  afterEach(() => {
    return editor.destroy();
  });

  function requestedMode() {
    return requests.at(-1).options.mode;
  }

  it("uses the current shared setting only for zone requests", () => {
    lumine.config.set("editor.scrollZone", [20, 70]);
    editor.scrollToZone();
    assert.deepEqual(requestedMode(), [20, 70]);
    lumine.config.set("editor.scrollZone", [75, 10]);
    assert.equal(requests.length, 1);
    editor.scrollToZone();
    assert.deepEqual(requestedMode(), [75, 10]);
    for (const [mode, bounds] of [
      ["nearest", [0, 100]],
      ["center", [50, 50]],
      [25, [25, 25]],
      [
        [10, 80],
        [10, 80],
      ],
    ]) {
      editor.scrollToBufferPosition([10, 0], { mode });
      assert.deepEqual(requestedMode(), bounds);
    }
  });

  it("resolves zone at the target editor's root scope", (t) => {
    lumine.config.set("editor.scrollZone", [0, 50]);
    lumine.config.set("editor.scrollZone", [30], { scopeSelector: ".source.python" });
    t.mock.method(
      editor,
      "getRootScopeDescriptor",
      constant(new ScopeDescriptor({ scopes: ["source.python"] })),
    );
    editor.scrollToZone();
    assert.deepEqual(requestedMode(), [30, 30]);
    editor.scrollToCursorPosition({ mode: "nearest" });
    assert.deepEqual(requestedMode(), [0, 100]);
  });

  it("keeps ordinary and mini editor movement nearest while forwarding explicit modes", () => {
    lumine.config.set("editor.scrollZone", [25]);
    editor.setCursorBufferPosition([10, 0]);
    assert.deepEqual(requestedMode(), [0, 100]);
    editor.setCursorBufferPosition([11, 0], { mode: "zone" });
    assert.deepEqual(requestedMode(), [25, 25]);
    const count = requests.length;
    editor.setCursorBufferPosition([12, 0], { mode: "zone", autoscroll: false });
    assert.equal(requests.length, count);
    editor.update({ mini: true });
    editor.setCursorBufferPosition([13, 0]);
    assert.deepEqual(requestedMode(), [0, 100]);
  });

  it("forwards the mode and active end for selection requests", () => {
    editor.setSelectedBufferRange(
      [
        [3, 0],
        [30, 0],
      ],
      { mode: [80, 20], reversed: true },
    );
    assert.deepEqual(requestedMode(), [80, 20]);
    assert.equal(requests.at(-1).options.reversed, true);
    assert.deepEqual(requests.at(-1).screenRange.serialize(), [
      [3, 0],
      [30, 0],
    ]);
    lumine.config.set("editor.scrollZone", [10, 60]);
    editor.setSelectedBufferRanges(
      [
        [
          [3, 0],
          [4, 0],
        ],
        [
          [20, 0],
          [22, 0],
        ],
      ],
      { mode: "zone" },
    );
    assert.deepEqual(requestedMode(), [10, 60]);
    assert.deepEqual(requests.at(-1).screenRange.serialize(), [
      [20, 0],
      [22, 0],
    ]);
  });

  it("dispatches the zone command through the same request path", () => {
    lumine.config.set("editor.scrollZone", [15, 60]);
    const element = lumine.views.getView(editor);
    globalThis.attachToDOM(element);
    lumine.commands.dispatch(element, "editor:scroll-to-zone");
    assert.deepEqual(requestedMode(), [15, 60]);
  });

  it("rejects unknown modes and removed option fields", () => {
    const sparsePair = [0, 50];
    delete sparsePair[0];
    for (const mode of ["unknown", NaN, Infinity, [], [0, 20, 80], new Array(2), sparsePair]) {
      assert.throws(() => editor.scrollToCursorPosition({ mode }), TypeError);
    }
    assert.throws(() => editor.scrollToCursorPosition({ center: true }), TypeError);
    assert.throws(() => editor.scrollToCursorPosition({ zone: [0, 50] }), TypeError);
    assert.equal(requests.length, 0);
  });

  it("does not mutate cursor scroll options or explicit numeric bounds", () => {
    const mode = Object.freeze([80, 20]);
    const options = Object.freeze({ mode });
    editor.scrollToCursorPosition(options);
    assert.deepEqual(requestedMode(), [80, 20]);
    assert.deepEqual(options, { mode: [80, 20] });
    assert.notEqual(requests.at(-1).options.mode, mode);
  });
});
