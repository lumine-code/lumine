const { TextEditor } = require("lumine");

describe("TextEditor visible buffer rows", () => {
  let editor, first, last;

  beforeEach(() => {
    editor = new TextEditor();
    editor.setText("zero\none\ntwo\nthree\nfour\nfive\nsix\nseven");
    first = spyOn(editor, "getFirstVisibleScreenRow");
    last = spyOn(editor, "getLastVisibleScreenRow");
  });

  afterEach(() => editor.destroy());

  it("pads in buffer coordinates after a fold and clamps both edges", () => {
    editor.foldBufferRange([
      [1, 2],
      [4, 1],
    ]);
    first.and.returnValue(1);
    last.and.returnValue(2);
    expect(editor.getVisibleBufferRowRange()).toEqual([1, 5]);
    expect(editor.getVisibleBufferRowRange({ margin: 1 })).toEqual([0, 6]);
    expect(editor.getVisibleBufferRowRange({ margin: 50 })).toEqual([0, 7]);
  });

  it("avoids a second projection when both edges share the same screen row", () => {
    first.and.returnValue(3);
    last.and.returnValue(3);
    const project = spyOn(editor, "bufferRowForScreenRow").and.callThrough();
    expect(editor.getVisibleBufferRowRange({ margin: 1 })).toEqual([2, 4]);
    expect(project).toHaveBeenCalledOnceWith(3);
  });

  it("does not translate invalid screen positions while awaiting measurement", () => {
    first.and.returnValue(NaN);
    last.and.returnValue(Infinity);
    spyOn(editor, "bufferRowForScreenRow").and.throwError("not measured");
    expect(editor.getVisibleBufferRowRange()).toEqual([0, 0]);
    expect(editor.getVisibleBufferRowRange({ margin: 3 })).toEqual([0, 3]);
    expect(editor.getVisibleBufferRowRange({ margin: 100 })).toEqual([0, 7]);
  });

  it("requires a non-negative integer margin", () => {
    for (const margin of [-1, 1.5, Infinity, NaN, "4"])
      expect(() => editor.getVisibleBufferRowRange({ margin })).toThrowError(RangeError);
  });
});
