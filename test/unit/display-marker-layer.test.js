const { isEqual } = require("@lumine-code/underscore-plus");
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../src/buffer/text-buffer");
const { createBuffer } = require("../helpers/text-buffer");
const SampleText = require("../../spec/text-buffer-helpers/sample-text");

describe("DisplayMarkerLayer", function () {
  it("matches custom properties and every spatial filter through the display layer", function () {
    const buffer = new TextBuffer("ab\tc\nxyz");
    const layer = buffer.addDisplayLayer({ tabLength: 4 }).addMarkerLayer();
    const marker = layer.markBufferRange(
      [
        [0, 3],
        [1, 2],
      ],
      { kind: { name: "diagnostic" } },
    );
    const matching = [
      { kind: { name: "diagnostic" } },
      { startBufferPosition: [0, 3] },
      { endBufferPosition: [1, 2] },
      { startScreenPosition: [0, 4] },
      {
        startsInBufferRange: [
          [0, 2],
          [0, 4],
        ],
      },
      {
        startsInScreenRange: [
          [0, 4],
          [0, 5],
        ],
      },
      { containsBufferPosition: [1, 1] },
      {
        containsBufferRange: [
          [0, 4],
          [1, 1],
        ],
      },
      {
        containedInScreenRange: [
          [0, 3],
          [1, 3],
        ],
      },
      {
        intersectsBufferRange: [
          [1, 1],
          [1, 3],
        ],
      },
      {
        intersectsScreenRange: [
          [0, 4],
          [0, 5],
        ],
      },
      { startScreenRow: 0, endBufferRow: 1, valid: true },
    ];
    for (const params of matching) assert.equal(marker.matchesProperties(params), true);
    assert.equal(marker.matchesProperties({ kind: { name: "other" } }), false);
    assert.equal(
      marker.matchesProperties({
        startsInScreenRange: [
          [0, 0],
          [0, 3],
        ],
      }),
      false,
    );
    assert.equal(
      marker.matchesProperties({
        intersectsBufferRange: [
          [1, 3],
          [1, 3],
        ],
      }),
      false,
    );
    assert.equal(marker.matchesProperties({ containsBufferPosition: [1, 1], valid: false }), false);
    buffer.destroy();
  });

  it("reports property and tail changes even when the positions stay the same", function () {
    const buffer = new TextBuffer("abc");
    const marker = buffer
      .addDisplayLayer()
      .addMarkerLayer()
      .markBufferPosition([0, 1], { kind: "a" });
    const events = [];
    marker.onDidChange((event) => events.push(event));

    marker.setProperties({ kind: "b" });
    assert.equal(events.length, 1);
    assert.ok(isEqual(events[0].oldProperties, { kind: "a" }));
    assert.ok(isEqual(events[0].newProperties, { kind: "b" }));
    assert.equal(events[0].hadTail, false);
    assert.equal(events[0].hasTail, false);
    assert.ok(isEqual(events[0].newHeadBufferPosition, events[0].oldHeadBufferPosition));
    marker.setProperties({ kind: "b" });
    assert.equal(events.length, 1);

    marker.plantTail();
    assert.equal(events.length, 2);
    assert.equal(events[1].hadTail, false);
    assert.equal(events[1].hasTail, true);
    marker.clearTail();
    assert.equal(events.length, 3);
    assert.equal(events[2].hadTail, true);
    assert.equal(events[2].hasTail, false);
    buffer.destroy();
  });

  it("preserves property snapshots across reentrant changes", function () {
    const buffer = new TextBuffer("abc");
    const marker = buffer
      .addDisplayLayer()
      .addMarkerLayer()
      .markBufferPosition([0, 1], { kind: "a" });
    const events = [];
    marker.onDidChange((event) => {
      events.push(event);
      if (event.newProperties.kind === "b") marker.setProperties({ kind: "c" });
    });
    marker.setProperties({ kind: "b" });
    assert.ok(
      isEqual(
        events.map((event) => [event.oldProperties.kind, event.newProperties.kind]),
        [
          ["a", "b"],
          ["b", "c"],
        ],
      ),
    );
    assert.ok(isEqual(marker.getProperties(), { kind: "c" }));
    buffer.destroy();
  });

  it("allows DisplayMarkers to be created and manipulated in screen coordinates", function (t) {
    const buffer = createBuffer(t, { text: "abc\ndef\nghi\nj\tk\tl\nmno" });
    const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });
    const markerLayer = displayLayer.addMarkerLayer();

    const marker = markerLayer.markScreenRange([
      [3, 4],
      [4, 2],
    ]);
    assert.ok(
      isEqual(marker.getScreenRange().serialize(), [
        [3, 4],
        [4, 2],
      ]),
    );
    assert.ok(
      isEqual(marker.getBufferRange().serialize(), [
        [3, 2],
        [4, 2],
      ]),
    );

    let markerChangeEvents = [];
    marker.onDidChange((change) => markerChangeEvents.push(change));

    marker.setScreenRange([
      [3, 8],
      [4, 3],
    ]);

    assert.ok(
      isEqual(marker.getBufferRange().serialize(), [
        [3, 4],
        [4, 3],
      ]),
    );
    assert.ok(
      isEqual(marker.getScreenRange().serialize(), [
        [3, 8],
        [4, 3],
      ]),
    );
    assert.ok(
      isEqual(markerChangeEvents[0], {
        oldHeadBufferPosition: [4, 2],
        newHeadBufferPosition: [4, 3],
        oldTailBufferPosition: [3, 2],
        newTailBufferPosition: [3, 4],
        oldHeadScreenPosition: [4, 2],
        newHeadScreenPosition: [4, 3],
        oldTailScreenPosition: [3, 4],
        newTailScreenPosition: [3, 8],
        wasValid: true,
        isValid: true,
        hadTail: true,
        hasTail: true,
        oldProperties: {},
        newProperties: {},
        textChanged: false,
        origin: "edit",
      }),
    );

    markerChangeEvents = [];
    buffer.insert([4, 0], "\t");

    assert.ok(
      isEqual(marker.getBufferRange().serialize(), [
        [3, 4],
        [4, 4],
      ]),
    );
    assert.ok(
      isEqual(marker.getScreenRange().serialize(), [
        [3, 8],
        [4, 7],
      ]),
    );
    assert.ok(
      isEqual(markerChangeEvents[0], {
        oldHeadBufferPosition: [4, 3],
        newHeadBufferPosition: [4, 4],
        oldTailBufferPosition: [3, 4],
        newTailBufferPosition: [3, 4],
        oldHeadScreenPosition: [4, 3],
        newHeadScreenPosition: [4, 7],
        oldTailScreenPosition: [3, 8],
        newTailScreenPosition: [3, 8],
        wasValid: true,
        isValid: true,
        hadTail: true,
        hasTail: true,
        oldProperties: {},
        newProperties: {},
        textChanged: true,
        origin: "edit",
      }),
    );

    assert.equal(markerLayer.getMarker(marker.id), marker);

    markerChangeEvents = [];
    const foldId = displayLayer.foldBufferRange([
      [0, 2],
      [2, 2],
    ]);

    assert.ok(
      isEqual(marker.getBufferRange().serialize(), [
        [3, 4],
        [4, 4],
      ]),
    );
    assert.ok(
      isEqual(marker.getScreenRange().serialize(), [
        [1, 8],
        [2, 7],
      ]),
    );
    assert.ok(
      isEqual(markerChangeEvents[0], {
        oldHeadBufferPosition: [4, 4],
        newHeadBufferPosition: [4, 4],
        oldTailBufferPosition: [3, 4],
        newTailBufferPosition: [3, 4],
        oldHeadScreenPosition: [4, 7],
        newHeadScreenPosition: [2, 7],
        oldTailScreenPosition: [3, 8],
        newTailScreenPosition: [1, 8],
        wasValid: true,
        isValid: true,
        hadTail: true,
        hasTail: true,
        oldProperties: {},
        newProperties: {},
        textChanged: false,
        origin: "edit",
      }),
    );

    markerChangeEvents = [];
    displayLayer.destroyFold(foldId);

    assert.ok(
      isEqual(marker.getBufferRange().serialize(), [
        [3, 4],
        [4, 4],
      ]),
    );
    assert.ok(
      isEqual(marker.getScreenRange().serialize(), [
        [3, 8],
        [4, 7],
      ]),
    );
    assert.ok(
      isEqual(markerChangeEvents[0], {
        oldHeadBufferPosition: [4, 4],
        newHeadBufferPosition: [4, 4],
        oldTailBufferPosition: [3, 4],
        newTailBufferPosition: [3, 4],
        oldHeadScreenPosition: [2, 7],
        newHeadScreenPosition: [4, 7],
        oldTailScreenPosition: [1, 8],
        newTailScreenPosition: [3, 8],
        wasValid: true,
        isValid: true,
        hadTail: true,
        hasTail: true,
        oldProperties: {},
        newProperties: {},
        textChanged: false,
        origin: "edit",
      }),
    );

    markerChangeEvents = [];
    displayLayer.reset({ tabLength: 3 });

    assert.ok(
      isEqual(marker.getBufferRange().serialize(), [
        [3, 4],
        [4, 4],
      ]),
    );
    assert.ok(
      isEqual(marker.getScreenRange().serialize(), [
        [3, 6],
        [4, 6],
      ]),
    );
    assert.ok(
      isEqual(markerChangeEvents[0], {
        oldHeadBufferPosition: [4, 4],
        newHeadBufferPosition: [4, 4],
        oldTailBufferPosition: [3, 4],
        newTailBufferPosition: [3, 4],
        oldHeadScreenPosition: [4, 7],
        newHeadScreenPosition: [4, 6],
        oldTailScreenPosition: [3, 8],
        newTailScreenPosition: [3, 6],
        wasValid: true,
        isValid: true,
        hadTail: true,
        hasTail: true,
        oldProperties: {},
        newProperties: {},
        textChanged: false,
        origin: "edit",
      }),
    );
  });

  it("caches observed positions and invalidates the cache during buffer edits", function (testContext) {
    const buffer = createBuffer(testContext, { text: "abc\ndef\nghi" });
    const displayLayer = buffer.addDisplayLayer();
    const markerLayer = displayLayer.addMarkerLayer();
    const marker = markerLayer.markBufferRange([
      [1, 1],
      [2, 2],
    ]);
    marker.onDidChange(() => {});

    const rangeReads = testContext.mock.method(marker.bufferMarker, "getRange");
    const translations = testContext.mock.method(displayLayer, "translateBufferPosition");

    assert.ok(
      isEqual(marker.getBufferRange().serialize(), [
        [1, 1],
        [2, 2],
      ]),
    );
    assert.ok(
      isEqual(marker.getScreenRange().serialize(), [
        [1, 1],
        [2, 2],
      ]),
    );
    assert.equal(rangeReads.mock.callCount(), 0);
    assert.equal(translations.mock.callCount(), 0);

    buffer.transact(() => {
      buffer.insert([0, 0], "new\n");
      rangeReads.mock.resetCalls();
      assert.ok(
        isEqual(marker.getBufferRange().serialize(), [
          [2, 1],
          [3, 2],
        ]),
      );
      assert.notEqual(rangeReads.mock.callCount(), 0);
    });

    rangeReads.mock.resetCalls();
    translations.mock.resetCalls();
    assert.ok(
      isEqual(marker.getBufferRange().serialize(), [
        [2, 1],
        [3, 2],
      ]),
    );
    assert.ok(
      isEqual(marker.getScreenRange().serialize(), [
        [2, 1],
        [3, 2],
      ]),
    );
    assert.equal(rangeReads.mock.callCount(), 0);
    assert.equal(translations.mock.callCount(), 0);

    const cachedHead = marker.getHeadBufferPosition();
    cachedHead.column = 99;
    assert.ok(isEqual(marker.getHeadBufferPosition(), [3, 2]));
  });

  it("only translates endpoints that move in a direct marker change", function (testContext) {
    const buffer = createBuffer(testContext, { text: "abcdef" });
    const displayLayer = buffer.addDisplayLayer();
    const marker = displayLayer.addMarkerLayer().markBufferRange([
      [0, 1],
      [0, 3],
    ]);
    marker.onDidChange(() => {});
    const translations = testContext.mock.method(displayLayer, "translateBufferPosition");

    marker.setHeadBufferPosition([0, 4]);

    assert.equal(translations.mock.callCount(), 1);
    assert.ok(
      isEqual(marker.getScreenRange().serialize(), [
        [0, 1],
        [0, 4],
      ]),
    );
  });

  it("translates collapsed endpoints once in each observed display layer", function (testContext) {
    const buffer = new TextBuffer({ text: "abcdefghijkl\r\nmore\r\nend" });
    const markerLayer = buffer.addMarkerLayer();
    const marker = markerLayer.markPosition([0, 2]);
    const wrapped = buffer.addDisplayLayer({ softWrapColumn: 5 });
    const plain = buffer.addDisplayLayer();
    const watched = [wrapped, plain].map((layer) => {
      const displayMarker = layer.getMarkerLayer(markerLayer.id).getMarker(marker.id);
      const changed = testContext.mock.fn();
      displayMarker.onDidChange(changed);
      const translate = testContext.mock.method(layer, "translateBufferPosition");
      return { changed, translate };
    });

    marker.setHeadPosition([0, 7]);
    for (const [{ changed, translate }, expected] of [
      [watched[0], [1, 2]],
      [watched[1], [0, 7]],
    ]) {
      assert.equal(translate.mock.callCount(), 1);
      assert.equal(changed.mock.callCount(), 1);
      const event = changed.mock.calls.at(-1).arguments[0];
      assert.ok(isEqual(event.newHeadScreenPosition, expected));
      assert.ok(isEqual(event.newTailScreenPosition, expected));
      assert.notEqual(event.newHeadScreenPosition, event.newTailScreenPosition);
      assert.ok(isEqual(event.newHeadBufferPosition, [0, 7]));
      assert.ok(isEqual(event.newTailBufferPosition, [0, 7]));
    }
    const plainEvent = watched[1].changed.mock.calls.at(-1).arguments[0];
    assert.equal(plainEvent.newTailScreenPosition, plainEvent.newTailBufferPosition);

    buffer.transact(() => buffer.insert([0, 0], "x"));
    assert.ok(
      isEqual(watched[0].changed.mock.calls.at(-1).arguments[0].newTailScreenPosition, [1, 3]),
    );
    assert.ok(
      isEqual(watched[1].changed.mock.calls.at(-1).arguments[0].newTailScreenPosition, [0, 8]),
    );
    buffer.destroy();
  });

  it("translates both endpoints when a reversed range moves to two distinct positions", function (testContext) {
    const buffer = new TextBuffer({ text: "abcdefghijkl" });
    const displayLayer = buffer.addDisplayLayer({ softWrapColumn: 5 });
    const marker = displayLayer.addMarkerLayer().markBufferRange(
      [
        [0, 1],
        [0, 6],
      ],
      { reversed: true },
    );
    const changed = testContext.mock.fn();
    marker.onDidChange(changed);
    const translate = testContext.mock.method(displayLayer, "translateBufferPosition");

    marker.setBufferRange([
      [0, 2],
      [0, 7],
    ]);

    assert.equal(translate.mock.callCount(), 2);
    const event = changed.mock.calls.at(-1).arguments[0];
    assert.ok(isEqual(event.newHeadScreenPosition, [0, 2]));
    assert.ok(isEqual(event.newTailScreenPosition, [1, 2]));
    buffer.destroy();
  });

  it("keeps every display marker current after a reentrant buffer-marker change", function (t) {
    const buffer = createBuffer(t, { text: "abcdef" });
    const bufferMarkerLayer = buffer.addMarkerLayer();
    const bufferMarker = bufferMarkerLayer.markPosition([0, 0]);
    const displayMarker1 = buffer
      .addDisplayLayer()
      .getMarkerLayer(bufferMarkerLayer.id)
      .getMarker(bufferMarker.id);
    const displayMarker2 = buffer
      .addDisplayLayer()
      .getMarkerLayer(bufferMarkerLayer.id)
      .getMarker(bufferMarker.id);
    let movedReentrantly = false;
    const secondMarkerPositionsDuringFirstCallbacks = [];
    displayMarker1.onDidChange(() => {
      secondMarkerPositionsDuringFirstCallbacks.push(displayMarker2.getHeadBufferPosition());
      if (!movedReentrantly) {
        movedReentrantly = true;
        bufferMarker.setHeadPosition([0, 2]);
      }
    });
    displayMarker2.onDidChange(() => {});

    bufferMarker.setHeadPosition([0, 1]);

    assert.ok(isEqual(bufferMarker.getHeadPosition().serialize(), [0, 2]));
    assert.ok(
      isEqual(secondMarkerPositionsDuringFirstCallbacks, [
        [0, 1],
        [0, 2],
      ]),
    );
    assert.ok(isEqual(displayMarker1.getHeadBufferPosition(), [0, 2]));
    assert.ok(isEqual(displayMarker2.getHeadBufferPosition(), [0, 2]));
  });

  it("invalidates cached screen positions before reset observers run", function (t) {
    const buffer = createBuffer(t, { text: "a\tb" });
    const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });
    const marker = displayLayer.addMarkerLayer().markBufferPosition([0, 2]);
    marker.onDidChange(() => {});
    assert.ok(isEqual(marker.getHeadScreenPosition(), [0, 4]));
    let positionDuringReset = null;
    displayLayer.onDidReset(() => {
      positionDuringReset = marker.getHeadScreenPosition();
    });

    displayLayer.reset({ tabLength: 2 });

    assert.ok(isEqual(positionDuringReset, [0, 2]));
    assert.ok(isEqual(marker.getHeadScreenPosition(), [0, 2]));
  });

  it("lazily refreshes screen positions when an edit changes only the display mapping", function (t) {
    const buffer = createBuffer(t, { text: "ab" });
    const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });
    const marker = displayLayer.addMarkerLayer().markBufferPosition([0, 2]);
    marker.onDidChange(() => {});
    assert.ok(isEqual(marker.getHeadScreenPosition(), [0, 2]));

    buffer.setTextInRange(
      [
        [0, 0],
        [0, 1],
      ],
      "\t",
    );

    assert.ok(isEqual(marker.getHeadBufferPosition(), [0, 2]));
    assert.ok(isEqual(marker.getHeadScreenPosition(), [0, 5]));
  });

  it("does not reuse an endpoint cached before a display-only text change", function (t) {
    const buffer = createBuffer(t, { text: "abcd" });
    const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });
    const marker = displayLayer.addMarkerLayer().markBufferRange([
      [0, 1],
      [0, 2],
    ]);
    marker.onDidChange(() => {});
    assert.ok(
      isEqual(marker.getScreenRange().serialize(), [
        [0, 1],
        [0, 2],
      ]),
    );

    buffer.setTextInRange(
      [
        [0, 0],
        [0, 1],
      ],
      "\t",
    );
    marker.setHeadBufferPosition([0, 3]);

    assert.ok(
      isEqual(marker.getScreenRange().serialize(), [
        [0, 4],
        [0, 6],
      ]),
    );
  });

  it("invalidates generations again for a reentrant text change", function (t) {
    const buffer = createBuffer(t, { text: "xabc" });
    const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });
    const marker = displayLayer.addMarkerLayer().markBufferPosition([0, 4]);
    let changedReentrantly = false;
    marker.onDidChange(() => {
      if (!changedReentrantly) {
        changedReentrantly = true;
        buffer.setTextInRange(
          [
            [0, 1],
            [0, 2],
          ],
          "\t",
        );
      }
    });

    buffer.insert([0, 0], "y");

    assert.equal(buffer.getText(), "y\tabc");
    assert.ok(isEqual(marker.getHeadBufferPosition(), [0, 5]));
    assert.ok(isEqual(marker.getHeadScreenPosition(), [0, 7]));
  });

  it("invalidates cached screen positions before fold-change observers run", function (t) {
    const buffer = createBuffer(t, { text: "abc\ndef\nghi" });
    const displayLayer = buffer.addDisplayLayer();
    const marker = displayLayer.addMarkerLayer().markBufferPosition([2, 1]);
    marker.onDidChange(() => {});
    assert.ok(isEqual(marker.getHeadScreenPosition(), [2, 1]));
    let positionDuringChange = null;
    displayLayer.onDidChange(() => {
      positionDuringChange = marker.getHeadScreenPosition();
    });

    displayLayer.foldBufferRange([
      [0, 1],
      [1, 1],
    ]);

    assert.ok(isEqual(positionDuringChange, [1, 1]));
    assert.ok(isEqual(marker.getHeadScreenPosition(), [1, 1]));
  });

  it("keeps buffer-position caches dirty when a change observer throws", function (t) {
    const buffer = createBuffer(t, { text: "abcdef" });
    const displayLayer = buffer.addDisplayLayer();
    const markerLayer = displayLayer.addMarkerLayer();
    const marker1 = markerLayer.markBufferPosition([0, 1]);
    const marker2 = markerLayer.markBufferPosition([0, 3]);
    marker1.onDidChange(() => {
      throw new Error("marker observer");
    });
    marker2.onDidChange(() => {});

    assert.throws(
      () => buffer.insert([0, 0], "x"),
      (error) => error instanceof Error && error.message === "marker observer",
    );

    assert.equal(markerLayer.bufferMarkerPositionsDirty, true);
    assert.ok(isEqual(marker2.getHeadBufferPosition(), marker2.bufferMarker.getHeadPosition()));
    assert.ok(isEqual(marker2.getHeadBufferPosition(), [0, 4]));
  });

  it("keeps screen-position caches dirty when a fold observer throws", function (t) {
    const buffer = createBuffer(t, { text: "abc\ndef\nghi\njkl" });
    const displayLayer = buffer.addDisplayLayer();
    const markerLayer = displayLayer.addMarkerLayer();
    const marker1 = markerLayer.markBufferPosition([2, 0]);
    const marker2 = markerLayer.markBufferPosition([3, 1]);
    marker1.onDidChange(() => {
      throw new Error("fold observer");
    });
    marker2.onDidChange(() => {});

    assert.throws(
      () =>
        displayLayer.foldBufferRange([
          [0, 1],
          [1, 1],
        ]),
      (error) => error instanceof Error && error.message === "fold observer",
    );

    assert.equal(markerLayer.screenPositionsDirty, true);
    assert.ok(
      isEqual(
        marker2.getHeadScreenPosition(),
        displayLayer.translateBufferPosition(marker2.bufferMarker.getHeadPosition()),
      ),
    );
    assert.ok(isEqual(marker2.getHeadScreenPosition(), [2, 1]));
  });

  it("does not create duplicate DisplayMarkers when it has onDidCreateMarker observers (regression)", function (t) {
    const buffer = createBuffer(t, { text: "abc\ndef\nghi\nj\tk\tl\nmno" });
    const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });
    const markerLayer = displayLayer.addMarkerLayer();

    let emittedMarker = null;
    markerLayer.onDidCreateMarker((marker) => (emittedMarker = marker));

    const createdMarker = markerLayer.markBufferRange([
      [0, 1],
      [2, 3],
    ]);
    assert.equal(createdMarker, emittedMarker);
  });

  it("emits events when markers are created and destroyed", function (t) {
    const buffer = createBuffer(t, { text: "hello world" });
    const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });
    const markerLayer = displayLayer.addMarkerLayer();
    const createdMarkers = [];
    markerLayer.onDidCreateMarker((m) => createdMarkers.push(m));
    const marker = markerLayer.markScreenRange([
      [0, 4],
      [1, 4],
    ]);

    assert.ok(isEqual(createdMarkers, [marker]));

    let destroyEventCount = 0;
    marker.onDidDestroy(() => destroyEventCount++);

    marker.destroy();
    assert.equal(destroyEventCount, 1);
  });

  it("emits update events when markers are created, updated directly, updated indirectly, or destroyed", async (t) => {
    const { promise, resolve } = Promise.withResolvers();
    const buffer = new TextBuffer({ text: "hello world" });
    t.after(() => buffer.destroy());
    const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });
    const markerLayer = displayLayer.addMarkerLayer();
    let marker = null;

    let updateEventCount = 0;
    markerLayer.onDidUpdate(function () {
      updateEventCount++;
      if (updateEventCount === 1) {
        marker.setScreenRange([
          [0, 5],
          [1, 0],
        ]);
      } else if (updateEventCount === 2) {
        buffer.insert([0, 0], "\t");
      } else if (updateEventCount === 3) {
        marker.destroy();
      } else if (updateEventCount === 4) {
        resolve();
      }
    });

    buffer.transact(
      () =>
        (marker = markerLayer.markScreenRange([
          [0, 4],
          [1, 4],
        ])),
    );
    await promise;
    assert.equal(updateEventCount, 4);
    assert.equal(marker.isDestroyed(), true);
    assert.equal(markerLayer.getMarkerCount(), 0);
  });

  it("allows markers to be copied", function (t) {
    const buffer = createBuffer(t, { text: "\ta\tbc\tdef\tg\n\th" });
    const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });
    const markerLayer = displayLayer.addMarkerLayer();

    const markerA = markerLayer.markScreenRange(
      [
        [0, 4],
        [1, 4],
      ],
      { a: 1, b: 2 },
    );
    const markerB = markerA.copy({ b: 3, c: 4 });

    assert.notEqual(markerB.id, markerA.id);
    assert.ok(isEqual(markerB.getProperties(), { a: 1, b: 3, c: 4 }));
    assert.ok(isEqual(markerB.getScreenRange(), markerA.getScreenRange()));
  });

  describe("::destroy()", function () {
    it("only destroys the underlying buffer MarkerLayer if the DisplayMarkerLayer was created by calling addMarkerLayer on its parent DisplayLayer", function (t) {
      const buffer = createBuffer(t, { text: "abc\ndef\nghi\nj\tk\tl\nmno" });
      const displayLayer1 = buffer.addDisplayLayer({ tabLength: 2 });
      const displayLayer2 = buffer.addDisplayLayer({ tabLength: 4 });
      const bufferMarkerLayer = buffer.addMarkerLayer();
      const bufferMarker1 = bufferMarkerLayer.markRange([
        [2, 1],
        [2, 2],
      ]);
      const displayMarkerLayer1 = displayLayer1.getMarkerLayer(bufferMarkerLayer.id);
      const displayMarker1 = displayMarkerLayer1.markBufferRange([
        [1, 0],
        [1, 2],
      ]);
      const displayMarkerLayer2 = displayLayer2.getMarkerLayer(bufferMarkerLayer.id);
      const displayMarker2 = displayMarkerLayer2.markBufferRange([
        [2, 0],
        [2, 1],
      ]);
      const displayMarkerLayer3 = displayLayer2.addMarkerLayer();
      const displayMarker3 = displayMarkerLayer3.markBufferRange([
        [0, 0],
        [0, 0],
      ]);

      let displayMarkerLayer1DestroyEventCount = 0;
      displayMarkerLayer1.onDidDestroy(() => displayMarkerLayer1DestroyEventCount++);
      let displayMarkerLayer2DestroyEventCount = 0;
      displayMarkerLayer2.onDidDestroy(() => displayMarkerLayer2DestroyEventCount++);
      let displayMarkerLayer3DestroyEventCount = 0;
      displayMarkerLayer3.onDidDestroy(() => displayMarkerLayer3DestroyEventCount++);

      displayMarkerLayer1.destroy();
      assert.equal(bufferMarkerLayer.isDestroyed(), false);
      assert.equal(displayMarkerLayer1.isDestroyed(), true);
      assert.equal(displayMarkerLayer1DestroyEventCount, 1);
      assert.equal(bufferMarker1.isDestroyed(), false);
      assert.equal(displayMarker1.isDestroyed(), true);
      assert.equal(displayMarker2.isDestroyed(), false);
      assert.equal(displayMarker3.isDestroyed(), false);

      displayMarkerLayer2.destroy();
      assert.equal(bufferMarkerLayer.isDestroyed(), false);
      assert.equal(displayMarkerLayer2.isDestroyed(), true);
      assert.equal(displayMarkerLayer2DestroyEventCount, 1);
      assert.equal(bufferMarker1.isDestroyed(), false);
      assert.equal(displayMarker1.isDestroyed(), true);
      assert.equal(displayMarker2.isDestroyed(), true);
      assert.equal(displayMarker3.isDestroyed(), false);

      bufferMarkerLayer.destroy();
      assert.equal(bufferMarkerLayer.isDestroyed(), true);
      assert.equal(displayMarkerLayer1DestroyEventCount, 1);
      assert.equal(displayMarkerLayer2DestroyEventCount, 1);
      assert.equal(bufferMarker1.isDestroyed(), true);
      assert.equal(displayMarker1.isDestroyed(), true);
      assert.equal(displayMarker2.isDestroyed(), true);
      assert.equal(displayMarker3.isDestroyed(), false);

      displayMarkerLayer3.destroy();
      assert.equal(displayMarkerLayer3.bufferMarkerLayer.isDestroyed(), true);
      assert.equal(displayMarkerLayer3.isDestroyed(), true);
      assert.equal(displayMarkerLayer3DestroyEventCount, 1);
      assert.equal(displayMarker3.isDestroyed(), true);
    });

    it("destroys the layer's markers", function (testContext) {
      const buffer = createBuffer(testContext);
      const displayLayer = buffer.addDisplayLayer();
      const displayMarkerLayer = displayLayer.addMarkerLayer();

      const marker1 = displayMarkerLayer.markBufferRange([
        [0, 0],
        [0, 0],
      ]);
      const marker2 = displayMarkerLayer.markBufferRange([
        [0, 0],
        [0, 0],
      ]);

      const destroyListener = testContext.mock.fn();
      marker1.onDidDestroy(destroyListener);

      displayMarkerLayer.destroy();

      assert.notEqual(destroyListener.mock.callCount(), 0);
      assert.equal(marker1.isDestroyed(), true);

      // Markers states are updated regardless of whether they have an
      // ::onDidDestroy listener
      assert.equal(marker2.isDestroyed(), true);
    });
  });

  it("destroys display markers when their underlying buffer markers are destroyed", function (t) {
    const buffer = createBuffer(t, { text: "\tabc" });
    const displayLayer1 = buffer.addDisplayLayer({ tabLength: 2 });
    const displayLayer2 = buffer.addDisplayLayer({ tabLength: 4 });
    const bufferMarkerLayer = buffer.addMarkerLayer();
    const displayMarkerLayer1 = displayLayer1.getMarkerLayer(bufferMarkerLayer.id);
    const displayMarkerLayer2 = displayLayer2.getMarkerLayer(bufferMarkerLayer.id);

    const bufferMarker = bufferMarkerLayer.markRange([
      [0, 1],
      [0, 2],
    ]);

    const displayMarker1 = displayMarkerLayer1.getMarker(bufferMarker.id);
    const displayMarker2 = displayMarkerLayer2.getMarker(bufferMarker.id);
    assert.ok(
      isEqual(displayMarker1.getScreenRange().serialize(), [
        [0, 2],
        [0, 3],
      ]),
    );
    assert.ok(
      isEqual(displayMarker2.getScreenRange().serialize(), [
        [0, 4],
        [0, 5],
      ]),
    );

    let displayMarker1DestroyCount = 0;
    let displayMarker2DestroyCount = 0;
    displayMarker1.onDidDestroy(() => displayMarker1DestroyCount++);
    displayMarker2.onDidDestroy(() => displayMarker2DestroyCount++);

    bufferMarker.destroy();
    assert.equal(displayMarker1DestroyCount, 1);
    assert.equal(displayMarker2DestroyCount, 1);
  });

  it("does not throw exceptions when buffer markers are destroyed that don't have corresponding display markers", (t) => {
    const buffer = new TextBuffer({ text: "\tabc" });
    t.after(() => buffer.destroy());
    const displayLayer1 = buffer.addDisplayLayer({ tabLength: 2 });
    const displayLayer2 = buffer.addDisplayLayer({ tabLength: 4 });
    const bufferMarkerLayer = buffer.addMarkerLayer();
    const first = displayLayer1.getMarkerLayer(bufferMarkerLayer.id);
    const second = displayLayer2.getMarkerLayer(bufferMarkerLayer.id);

    const bufferMarker = bufferMarkerLayer.markRange([
      [0, 1],
      [0, 2],
    ]);
    assert.equal(first.getMarkerCount(), 1);
    assert.equal(second.getMarkerCount(), 1);
    bufferMarker.destroy();
    assert.equal(first.getMarkerCount(), 0);
    assert.equal(second.getMarkerCount(), 0);
  });

  it("destroys itself when the underlying buffer marker layer is destroyed", function (t) {
    const buffer = createBuffer(t, { text: "abc\ndef\nghi\nj\tk\tl\nmno" });
    const displayLayer1 = buffer.addDisplayLayer({ tabLength: 2 });
    const displayLayer2 = buffer.addDisplayLayer({ tabLength: 4 });

    const bufferMarkerLayer = buffer.addMarkerLayer();
    const displayMarkerLayer1 = displayLayer1.getMarkerLayer(bufferMarkerLayer.id);
    const displayMarkerLayer2 = displayLayer2.getMarkerLayer(bufferMarkerLayer.id);
    let displayMarkerLayer1DestroyEventCount = 0;
    displayMarkerLayer1.onDidDestroy(() => displayMarkerLayer1DestroyEventCount++);
    let displayMarkerLayer2DestroyEventCount = 0;
    displayMarkerLayer2.onDidDestroy(() => displayMarkerLayer2DestroyEventCount++);

    bufferMarkerLayer.destroy();
    assert.equal(displayMarkerLayer1.isDestroyed(), true);
    assert.equal(displayMarkerLayer1DestroyEventCount, 1);
    assert.equal(displayMarkerLayer2.isDestroyed(), true);
    assert.equal(displayMarkerLayer2DestroyEventCount, 1);
  });

  describe("findMarkers(params)", function () {
    let markerLayer, displayLayer;

    beforeEach(function (t) {
      const buffer = createBuffer(t, { text: SampleText });
      displayLayer = buffer.addDisplayLayer({ tabLength: 4 });
      markerLayer = displayLayer.addMarkerLayer();
    });

    it("allows the startBufferRow and endBufferRow to be specified", function () {
      const marker1 = markerLayer.markBufferRange(
        [
          [0, 0],
          [3, 0],
        ],
        { class: "a" },
      );
      const marker2 = markerLayer.markBufferRange(
        [
          [0, 0],
          [5, 0],
        ],
        { class: "a" },
      );
      const marker3 = markerLayer.markBufferRange(
        [
          [9, 0],
          [10, 0],
        ],
        { class: "b" },
      );

      assert.ok(
        isEqual(markerLayer.findMarkers({ class: "a", startBufferRow: 0 }), [marker2, marker1]),
      );
      assert.ok(
        isEqual(markerLayer.findMarkers({ class: "a", startBufferRow: 0, endBufferRow: 3 }), [
          marker1,
        ]),
      );
      assert.ok(isEqual(markerLayer.findMarkers({ endBufferRow: 10 }), [marker3]));
    });

    it("allows the startScreenRow and endScreenRow to be specified", function () {
      const marker1 = markerLayer.markBufferRange(
        [
          [6, 0],
          [7, 0],
        ],
        { class: "a" },
      );
      const marker2 = markerLayer.markBufferRange(
        [
          [9, 0],
          [10, 0],
        ],
        { class: "a" },
      );
      displayLayer.foldBufferRange([
        [4, 0],
        [7, 0],
      ]);
      assert.ok(
        isEqual(markerLayer.findMarkers({ class: "a", startScreenRow: 6, endScreenRow: 7 }), [
          marker2,
        ]),
      );

      displayLayer.destroyFoldsIntersectingBufferRange([
        [4, 0],
        [7, 0],
      ]);
      displayLayer.foldBufferRange([
        [0, 20],
        [12, 2],
      ]);
      const marker3 = markerLayer.markBufferRange(
        [
          [12, 0],
          [12, 0],
        ],
        { class: "a" },
      );
      assert.ok(
        isEqual(markerLayer.findMarkers({ class: "a", startScreenRow: 0 }), [
          marker1,
          marker2,
          marker3,
        ]),
      );
      assert.ok(
        isEqual(markerLayer.findMarkers({ class: "a", endScreenRow: 0 }), [
          marker1,
          marker2,
          marker3,
        ]),
      );
    });

    it("allows the startsInBufferRange/endsInBufferRange and startsInScreenRange/endsInScreenRange to be specified", function () {
      const marker1 = markerLayer.markBufferRange(
        [
          [5, 2],
          [5, 4],
        ],
        { class: "a" },
      );
      const marker2 = markerLayer.markBufferRange(
        [
          [8, 0],
          [8, 2],
        ],
        { class: "a" },
      );
      displayLayer.foldBufferRange([
        [4, 0],
        [7, 0],
      ]);
      assert.ok(
        isEqual(
          markerLayer.findMarkers({
            class: "a",
            startsInBufferRange: [
              [5, 1],
              [5, 3],
            ],
          }),
          [marker1],
        ),
      );
      assert.ok(
        isEqual(
          markerLayer.findMarkers({
            class: "a",
            endsInBufferRange: [
              [8, 1],
              [8, 3],
            ],
          }),
          [marker2],
        ),
      );
      assert.ok(
        isEqual(
          markerLayer.findMarkers({
            class: "a",
            startsInScreenRange: [
              [4, 0],
              [4, 1],
            ],
          }),
          [marker1],
        ),
      );
      assert.ok(
        isEqual(
          markerLayer.findMarkers({
            class: "a",
            endsInScreenRange: [
              [5, 1],
              [5, 3],
            ],
          }),
          [marker2],
        ),
      );
    });

    it("allows intersectsBufferRowRange to be specified", function () {
      const marker1 = markerLayer.markBufferRange(
        [
          [5, 0],
          [5, 0],
        ],
        { class: "a" },
      );
      markerLayer.markBufferRange(
        [
          [8, 0],
          [8, 0],
        ],
        { class: "a" },
      );
      displayLayer.foldBufferRange([
        [4, 0],
        [7, 0],
      ]);
      assert.ok(
        isEqual(markerLayer.findMarkers({ class: "a", intersectsBufferRowRange: [5, 6] }), [
          marker1,
        ]),
      );
    });

    it("allows intersectsScreenRowRange to be specified", function () {
      const marker1 = markerLayer.markBufferRange(
        [
          [5, 0],
          [5, 0],
        ],
        { class: "a" },
      );
      const marker2 = markerLayer.markBufferRange(
        [
          [8, 0],
          [8, 0],
        ],
        { class: "a" },
      );
      displayLayer.foldBufferRange([
        [4, 0],
        [7, 0],
      ]);
      assert.ok(
        isEqual(markerLayer.findMarkers({ class: "a", intersectsScreenRowRange: [5, 10] }), [
          marker2,
        ]),
      );

      displayLayer.destroyAllFolds();
      displayLayer.foldBufferRange([
        [0, 20],
        [12, 2],
      ]);
      assert.ok(
        isEqual(markerLayer.findMarkers({ class: "a", intersectsScreenRowRange: [0, 0] }), [
          marker1,
          marker2,
        ]),
      );

      displayLayer.destroyAllFolds();
      displayLayer.reset({ softWrapColumn: 10 });
      marker1.setHeadScreenPosition([6, 5]);
      marker2.setHeadScreenPosition([9, 2]);
      assert.ok(
        isEqual(markerLayer.findMarkers({ class: "a", intersectsScreenRowRange: [5, 7] }), [
          marker1,
        ]),
      );
    });

    it("allows containedInScreenRange to be specified", function () {
      markerLayer.markBufferRange(
        [
          [5, 0],
          [5, 0],
        ],
        { class: "a" },
      );
      const marker2 = markerLayer.markBufferRange(
        [
          [8, 0],
          [8, 0],
        ],
        { class: "a" },
      );
      displayLayer.foldBufferRange([
        [4, 0],
        [7, 0],
      ]);
      assert.ok(
        isEqual(
          markerLayer.findMarkers({
            class: "a",
            containedInScreenRange: [
              [5, 0],
              [7, 0],
            ],
          }),
          [marker2],
        ),
      );
    });

    it("allows intersectsBufferRange to be specified", function () {
      const marker1 = markerLayer.markBufferRange(
        [
          [5, 0],
          [5, 0],
        ],
        { class: "a" },
      );
      markerLayer.markBufferRange(
        [
          [8, 0],
          [8, 0],
        ],
        { class: "a" },
      );
      displayLayer.foldBufferRange([
        [4, 0],
        [7, 0],
      ]);
      assert.ok(
        isEqual(
          markerLayer.findMarkers({
            class: "a",
            intersectsBufferRange: [
              [5, 0],
              [6, 0],
            ],
          }),
          [marker1],
        ),
      );
    });

    it("allows intersectsScreenRange to be specified", function () {
      markerLayer.markBufferRange(
        [
          [5, 0],
          [5, 0],
        ],
        { class: "a" },
      );
      const marker2 = markerLayer.markBufferRange(
        [
          [8, 0],
          [8, 0],
        ],
        { class: "a" },
      );
      displayLayer.foldBufferRange([
        [4, 0],
        [7, 0],
      ]);
      assert.ok(
        isEqual(
          markerLayer.findMarkers({
            class: "a",
            intersectsScreenRange: [
              [5, 0],
              [10, 0],
            ],
          }),
          [marker2],
        ),
      );
    });

    it("allows containsBufferPosition to be specified", function () {
      markerLayer.markBufferRange(
        [
          [5, 0],
          [5, 0],
        ],
        { class: "a" },
      );
      const marker2 = markerLayer.markBufferRange(
        [
          [8, 0],
          [8, 0],
        ],
        { class: "a" },
      );
      displayLayer.foldBufferRange([
        [4, 0],
        [7, 0],
      ]);
      assert.ok(
        isEqual(markerLayer.findMarkers({ class: "a", containsBufferPosition: [8, 0] }), [marker2]),
      );
    });

    it("allows containsScreenPosition to be specified", function () {
      markerLayer.markBufferRange(
        [
          [5, 0],
          [5, 0],
        ],
        { class: "a" },
      );
      const marker2 = markerLayer.markBufferRange(
        [
          [8, 0],
          [8, 0],
        ],
        { class: "a" },
      );
      displayLayer.foldBufferRange([
        [4, 0],
        [7, 0],
      ]);
      assert.ok(
        isEqual(markerLayer.findMarkers({ class: "a", containsScreenPosition: [5, 0] }), [marker2]),
      );
    });

    it("allows containsBufferRange to be specified", function () {
      markerLayer.markBufferRange(
        [
          [5, 0],
          [5, 10],
        ],
        { class: "a" },
      );
      const marker2 = markerLayer.markBufferRange(
        [
          [8, 0],
          [8, 10],
        ],
        { class: "a" },
      );
      displayLayer.foldBufferRange([
        [4, 0],
        [7, 0],
      ]);
      assert.ok(
        isEqual(
          markerLayer.findMarkers({
            class: "a",
            containsBufferRange: [
              [8, 2],
              [8, 4],
            ],
          }),
          [marker2],
        ),
      );
    });

    it("allows containsScreenRange to be specified", function () {
      markerLayer.markBufferRange(
        [
          [5, 0],
          [5, 10],
        ],
        { class: "a" },
      );
      const marker2 = markerLayer.markBufferRange(
        [
          [8, 0],
          [8, 10],
        ],
        { class: "a" },
      );
      displayLayer.foldBufferRange([
        [4, 0],
        [7, 0],
      ]);
      assert.ok(
        isEqual(
          markerLayer.findMarkers({
            class: "a",
            containsScreenRange: [
              [5, 2],
              [5, 4],
            ],
          }),
          [marker2],
        ),
      );
    });

    it("works when used from within a Marker.onDidDestroy callback (regression)", function () {
      const displayMarker = markerLayer.markBufferRange([
        [0, 3],
        [0, 6],
      ]);
      displayMarker.onDidDestroy(() =>
        assert.ok(
          !markerLayer.findMarkers({ containsBufferPosition: [0, 4] }).includes(displayMarker),
        ),
      );
      displayMarker.destroy();
    });
  });
});
