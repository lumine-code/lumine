const { afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const TextBuffer = require("../../src/buffer/text-buffer");

function createBuffer(t, options) {
  const buffer = new TextBuffer(options);
  t.after(() => buffer.destroy());
  return buffer;
}

// File-backed buffers have to release watchers before the renderer checks for leaks.
// A test context after hook runs too late, after the outer editor reset.
function useFileBuffers() {
  const owned = [];
  afterEach(() => {
    for (const buffer of owned.splice(0)) buffer.destroy();
  });
  function own(buffer) {
    if (buffer) owned.push(buffer);
    return buffer;
  }
  return {
    createBuffer: (options) => own(new TextBuffer(options)),
    loadBufferSync: (file) => own(TextBuffer.loadSync(file)),
    loadBuffer: async (file) => own(await TextBuffer.load(file)),
    deserializeBuffer: async (state) => own(await TextBuffer.deserialize(state)),
  };
}

function assertChangesEqual(actualChanges, expectedChanges) {
  assert.equal(actualChanges.length, expectedChanges.length);
  for (let i = 0; i < actualChanges.length; i++) {
    const actualChange = actualChanges[i];
    const expectedChange = expectedChanges[i];
    assert.ok(isEqual(actualChange.oldRange, expectedChange.oldRange));
    assert.ok(isEqual(actualChange.newRange, expectedChange.newRange));
    assert.deepEqual(actualChange.oldText, expectedChange.oldText);
    assert.deepEqual(actualChange.newText, expectedChange.newText);
  }
}

module.exports = { createBuffer, useFileBuffers, assertChangesEqual };
