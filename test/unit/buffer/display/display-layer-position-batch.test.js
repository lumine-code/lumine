const { describe, afterEach, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const { isWrapBoundary } = require("../../../../src/text/unicode");

describe("DisplayLayer buffer-position batches", () => {
  const buffers = [];

  afterEach(() => {
    while (buffers.length > 0) buffers.pop().destroy();
  });

  function buildLayer(text, options = {}) {
    const buffer = new TextBuffer({ text });
    buffers.push(buffer);
    return buffer.addDisplayLayer(options);
  }

  function assertMatchesScalar(layer, positions, options) {
    const expected = positions.map((position) => layer.translateBufferPosition(position, options));
    const actual = layer.translateBufferPositions(positions, options);
    assert.deepEqual(actual, expected);
    return actual;
  }

  function watchLookups(layer) {
    const patch = layer.spatialIndex;
    const packed = mock.fn((points) => patch.changesForOldPositions(points));
    const scalar = mock.fn((point) => patch.changeForOldPosition(point));
    layer.spatialIndex = new Proxy(patch, {
      get(target, key) {
        if (key === "changesForOldPositions") return packed;
        if (key === "changeForOldPosition") return scalar;
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return { packed, scalar };
  }

  it("matches scalar clipping across wraps, folds, tabs, paired characters and soft tabs", () => {
    const layer = buildLayer(
      "    alpha\tbeta😀 e\u0301 delta\r\nhidden middle\n  tail\twords/next\n",
      {
        softWrapColumn: 11,
        softWrapHangingIndent: 2,
        tabLength: 4,
        isWrapBoundary,
      },
    );
    layer.foldBufferRange([
      [0, 20],
      [2, 4],
    ]);
    const positions = [];
    for (let row = -1; row <= layer.buffer.getLineCount(); row++) {
      for (let column = -1; column < 40; column++) positions.push([row, column]);
      positions.push([row, Infinity]);
    }
    positions.push([Infinity, Infinity], [0, 9], [0, 9]);
    for (const clipDirection of ["backward", "closest", "forward"]) {
      assertMatchesScalar(layer, positions, { clipDirection });
      assertMatchesScalar(layer, positions.slice().reverse(), { clipDirection });
    }
  });

  it("uses one packed predecessor query and does not alias the temporary hunk", () => {
    const layer = buildLayer("x".repeat(1000), { softWrapColumn: 20 });
    layer.populateSpatialIndexIfNeeded(Infinity, Infinity);
    const positions = Array.from({ length: 100 }, (_, index) => [0, index * 7]);
    const expected = positions.map((position) => layer.translateBufferPosition(position));
    const { packed, scalar } = watchLookups(layer);
    const actual = layer.translateBufferPositions(positions);
    assert.deepEqual(actual, expected);
    assert.equal(packed.mock.callCount(), 1);
    assert.equal(scalar.mock.callCount(), 0);
    actual[0].column = 99;
    assert.deepEqual(actual[1], expected[1]);
    assert.deepEqual(layer.translateBufferPosition(positions[0]), expected[0]);
  });

  it("keeps small and identity batches on the scalar path", (t) => {
    const layer = buildLayer("alpha\nbeta");
    layer.populateSpatialIndexIfNeeded(Infinity, Infinity);
    const { packed } = watchLookups(layer);
    const positions = Array.from({ length: 100 }, () => [1, 2]);
    const expected = positions.map((point) => layer.translateBufferPosition(point));
    const clips = t.mock.method(layer.buffer, "clipPosition");
    assert.deepEqual(layer.translateBufferPositions(positions), expected);
    assert.equal(clips.mock.callCount(), positions.length);
    assert.equal(packed.mock.callCount(), 0);
    layer.reset({ softWrapColumn: 2 });
    layer.populateSpatialIndexIfNeeded(Infinity, Infinity);
    const smallLookups = watchLookups(layer);
    assertMatchesScalar(layer, [
      [0, 0],
      [0, 3],
    ]);
    assert.equal(smallLookups.packed.mock.callCount(), 0);
    assert.deepEqual(layer.translateBufferPositions([]), []);
  });

  it("populates only the required prefix and retains custom callback behavior", () => {
    const layer = buildLayer("alpha beta\n".repeat(200), {
      softWrapColumn: 8,
      ratioForCharacter: (character) => (character === "a" ? 2 : 1),
    });
    assertMatchesScalar(
      layer,
      Array.from({ length: 100 }, (_, index) => [index % 3, index % 11]),
    );
    assert.ok(layer.indexedBufferRowCount < layer.buffer.getLineCount());
  });

  it("falls back if character clipping reenters a buffer edit", (t) => {
    const layer = buildLayer("alpha_beta_gamma".repeat(20), { softWrapColumn: 12 });
    layer.populateSpatialIndexIfNeeded(Infinity, Infinity);
    const positions = Array.from({ length: 100 }, (_, index) => [0, index]);
    const readCharacter = layer.buffer.getCharacterAtPosition.bind(layer.buffer);
    let changed = false;
    t.mock.method(layer.buffer, "getCharacterAtPosition", (point) => {
      if (!changed) {
        changed = true;
        layer.buffer.insert([0, 0], "prefix ");
      }
      return readCharacter(point);
    });
    const actual = layer.translateBufferPositions(positions);
    assert.equal(changed, true);
    assert.deepEqual(
      actual,
      positions.map((point) => layer.translateBufferPosition(point)),
    );
  });
});
