const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { TextEditor } = require("lumine");

describe("TextEditor visible buffer rows", () => {
  let editor, first, last;

  beforeEach((t) => {
    editor = new TextEditor();
    editor.setText("zero\none\ntwo\nthree\nfour\nfive\nsix\nseven");
    first = t.mock.method(editor, "getFirstVisibleScreenRow", () => {});
    last = t.mock.method(editor, "getLastVisibleScreenRow", () => {});
  });

  afterEach(() => {
    return editor.destroy();
  });

  it("pads in buffer coordinates after a fold and clamps both edges", () => {
    editor.foldBufferRange([
      [1, 2],
      [4, 1],
    ]);
    first.mock.mockImplementation(() => 1);
    last.mock.mockImplementation(() => 2);
    assert.deepEqual(editor.getVisibleBufferRowRange(), [1, 5]);
    assert.deepEqual(editor.getVisibleBufferRowRange({ margin: 1 }), [0, 6]);
    assert.deepEqual(editor.getVisibleBufferRowRange({ margin: 50 }), [0, 7]);
  });

  it("avoids a second projection when both edges share the same screen row", (t) => {
    first.mock.mockImplementation(() => 3);
    last.mock.mockImplementation(() => 3);
    const project = t.mock.method(editor, "bufferRowForScreenRow");
    assert.deepEqual(editor.getVisibleBufferRowRange({ margin: 1 }), [2, 4]);
    assert.deepEqual(
      project.mock.calls.map((call) => call.arguments),
      [[3]],
    );
  });

  it("does not translate invalid screen positions while awaiting measurement", (t) => {
    first.mock.mockImplementation(() => NaN);
    last.mock.mockImplementation(() => Infinity);
    t.mock.method(editor, "bufferRowForScreenRow", () => {
      throw new Error("not measured");
    });
    assert.deepEqual(editor.getVisibleBufferRowRange(), [0, 0]);
    assert.deepEqual(editor.getVisibleBufferRowRange({ margin: 3 }), [0, 3]);
    assert.deepEqual(editor.getVisibleBufferRowRange({ margin: 100 }), [0, 7]);
  });

  it("requires a non-negative integer margin", () => {
    for (const margin of [-1, 1.5, Infinity, NaN, "4"])
      assert.throws(() => editor.getVisibleBufferRowRange({ margin }), RangeError);
  });
});
