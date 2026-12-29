const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const {
  waitForCaptureWindow,
  closeCaptureWindow,
  revisionInFrame,
  percentile,
  summarize,
} = require("../../benchmark/presentation-observer");

describe("presentation benchmark window ownership", () => {
  function captureWindow() {
    return {
      isVisible: () => true,
      isMinimized: () => false,
      isDestroyed: () => false,
      isFocused: () => true,
      webContents: {
        isDestroyed: () => false,
        isOffscreen: () => false,
        isFocused: () => true,
      },
    };
  }

  it("observes normal activation without requesting or stealing focus", async () => {
    const owner = captureWindow();
    let checks = 0;
    owner.isFocused = () => ++checks === 2;
    await waitForCaptureWindow(owner);
    assert.equal(checks, 2);
  });

  it("waits for native close before reporting the result", async () => {
    const owner = new EventEmitter();
    const steps = [];
    owner.close = () => {
      steps.push("close");
      queueMicrotask(() => {
        steps.push("closed");
        owner.emit("closed");
      });
    };
    await closeCaptureWindow(owner);
    steps.push("reported");
    assert.deepEqual(steps, ["close", "closed", "reported"]);
    assert.equal(owner.listenerCount("closed"), 0);
  });

  it("propagates close errors or cancellation and releases its listener", async () => {
    const owner = new EventEmitter();
    owner.close = () => {
      throw new Error("close failed");
    };
    await assert.rejects(closeCaptureWindow(owner), /close failed/);
    assert.equal(owner.listenerCount("closed"), 0);
    owner.close = () => {};
    await assert.rejects(closeCaptureWindow(owner, 1), /did not close/);
    assert.equal(owner.listenerCount("closed"), 0);
  });

  it("rejects every lost capture surface without reactivating it", async () => {
    for (const [target, method, value] of [
      ["window", "isVisible", false],
      ["window", "isMinimized", true],
      ["window", "isFocused", false],
      ["window", "isDestroyed", true],
      ["webContents", "isFocused", false],
      ["webContents", "isOffscreen", true],
      ["webContents", "isDestroyed", true],
    ]) {
      const owner = captureWindow();
      const object = target === "window" ? owner : owner.webContents;
      object[method] = () => value;
      await assert.rejects(waitForCaptureWindow(owner, 0), /visible focused window/);
    }
  });
});

describe("presentation benchmark frame boundaries", () => {
  function captured(revision, width = 4, height = 4) {
    const pixels = Buffer.alloc(width * height * 4);
    for (let offset = 0; offset < pixels.length; offset += 4) {
      pixels[offset] = 197;
      pixels[offset + 1] = revision & 255;
      pixels[offset + 2] = revision >> 8;
      pixels[offset + 3] = 255;
    }
    return { getSize: () => ({ width, height }), toBitmap: () => pixels };
  }
  it("decodes the rendered revision from the dirty crop", () => {
    assert.equal(revisionInFrame(captured(513), { x: 6, y: 6 }, { x: 8, y: 8 }, 1), 513);
  });
  it("does not accept a frame that repainted elsewhere", () => {
    assert.equal(revisionInFrame(captured(513), { x: 20, y: 20 }, { x: 8, y: 8 }, 1), null);
  });
  it("accounts for device scaling when locating marker pixels", () => {
    const image = captured(513, 8, 8);
    const pixels = image.toBitmap();
    const markerPixels = Buffer.from(pixels.subarray((4 * 8 + 4) * 4, (4 * 8 + 4) * 4 + 4));
    pixels.fill(0);
    markerPixels.copy(pixels, (4 * 8 + 4) * 4);
    assert.equal(revisionInFrame(image, { x: 12, y: 12 }, { x: 8, y: 8 }, 2), 513);
  });
  it("does not mistake unrelated pixels for the marker", () => {
    const image = captured(513);
    image.toBitmap().fill(0);
    assert.equal(revisionInFrame(image, { x: 6, y: 6 }, { x: 8, y: 8 }, 1), null);
  });
  it("reports no percentile for failed samples without valid frames", () => {
    assert.deepEqual(summarize([]), {
      count: 0,
      medianMs: null,
      p95Ms: null,
      minMs: null,
      maxMs: null,
    });
  });
  it("uses nearest-rank p95 and does not mutate raw samples", () => {
    const values = [3, 1, 2];
    assert.equal(percentile(values, 0.95), 3);
    assert.deepEqual(values, [3, 1, 2]);
  });
});
