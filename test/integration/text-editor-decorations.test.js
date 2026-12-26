const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const { openSampleEditor } = require("../helpers/text-editor");

describe("TextEditor", () => {
  let editor;
  beforeEach(async () => {
    editor = await openSampleEditor();
  });

  describe("gutters", () => {
    describe("the TextEditor constructor", () => {
      it("creates a line-number gutter", () => {
        assert.equal(editor.getGutters().length, 1);
        const lineNumberGutter = editor.gutterWithName("line-number");
        assert.equal(lineNumberGutter.name, "line-number");
        assert.equal(lineNumberGutter.priority, 0);
      });
    });

    describe("::addGutter", () => {
      it("can add a gutter", () => {
        assert.equal(editor.getGutters().length, 1); // line-number gutter
        const options = {
          name: "test-gutter",
          priority: 1,
        };
        const gutter = editor.addGutter(options);
        assert.equal(editor.getGutters().length, 2);
        assert.equal(editor.getGutters()[1], gutter);
        assert.equal(gutter.type, "decorated");
      });

      it("can add a custom line-number gutter", () => {
        assert.equal(editor.getGutters().length, 1);
        const options = {
          name: "another-gutter",
          priority: 2,
          type: "line-number",
        };
        const gutter = editor.addGutter(options);
        assert.equal(editor.getGutters().length, 2);
        assert.equal(editor.getGutters()[1], gutter);
        assert.equal(gutter.type, "line-number");
      });

      it("does not allow a custom gutter with the 'line-number' name.", () => {
        return assert.throws(editor.addGutter.bind(editor, { name: "line-number" }));
      });
    });

    describe("::decorateMarker", () => {
      let marker;

      beforeEach(() => {
        return (marker = editor.markBufferRange([
          [1, 0],
          [1, 0],
        ]));
      });

      it("reflects an added decoration when one of its custom gutters is decorated.", () => {
        const gutter = editor.addGutter({ name: "custom-gutter" });
        const decoration = gutter.decorateMarker(marker, {
          class: "custom-class",
        });
        const gutterDecorations = editor.getDecorations({
          type: "gutter",
          gutterName: "custom-gutter",
          class: "custom-class",
        });
        assert.equal(gutterDecorations.length, 1);
        assert.equal(gutterDecorations[0], decoration);
      });

      it("reflects an added decoration when its line-number gutter is decorated.", () => {
        const decoration = editor
          .gutterWithName("line-number")
          .decorateMarker(marker, { class: "test-class" });
        const gutterDecorations = editor.getDecorations({
          type: "line-number",
          gutterName: "line-number",
          class: "test-class",
        });
        assert.equal(gutterDecorations.length, 1);
        assert.equal(gutterDecorations[0], decoration);
      });
    });

    describe("::observeGutters", () => {
      let payloads, callback;

      beforeEach(() => {
        payloads = [];
        callback = (payload) => payloads.push(payload);
      });

      it("calls the callback immediately with each existing gutter, and with each added gutter after that.", () => {
        const lineNumberGutter = editor.gutterWithName("line-number");
        editor.observeGutters(callback);
        assert.ok(isEqual(payloads, [lineNumberGutter]));
        const gutter1 = editor.addGutter({ name: "test-gutter-1" });
        assert.ok(isEqual(payloads, [lineNumberGutter, gutter1]));
        const gutter2 = editor.addGutter({ name: "test-gutter-2" });
        assert.ok(isEqual(payloads, [lineNumberGutter, gutter1, gutter2]));
      });

      it("does not call the callback when a gutter is removed.", () => {
        const gutter = editor.addGutter({ name: "test-gutter" });
        editor.observeGutters(callback);
        payloads = [];
        gutter.destroy();
        assert.ok(isEqual(payloads, []));
      });

      it("does not call the callback after the subscription has been disposed.", () => {
        const subscription = editor.observeGutters(callback);
        payloads = [];
        subscription.dispose();
        editor.addGutter({ name: "test-gutter" });
        assert.ok(isEqual(payloads, []));
      });
    });

    describe("::onDidAddGutter", () => {
      let payloads, callback;

      beforeEach(() => {
        payloads = [];
        callback = (payload) => payloads.push(payload);
      });

      it("calls the callback with each newly-added gutter, but not with existing gutters.", () => {
        editor.onDidAddGutter(callback);
        assert.ok(isEqual(payloads, []));
        const gutter = editor.addGutter({ name: "test-gutter" });
        assert.ok(isEqual(payloads, [gutter]));
      });

      it("does not call the callback after the subscription has been disposed.", () => {
        const subscription = editor.onDidAddGutter(callback);
        payloads = [];
        subscription.dispose();
        editor.addGutter({ name: "test-gutter" });
        assert.ok(isEqual(payloads, []));
      });
    });

    describe("::onDidRemoveGutter", () => {
      let payloads, callback;

      beforeEach(() => {
        payloads = [];
        callback = (payload) => payloads.push(payload);
      });

      it("calls the callback when a gutter is removed.", () => {
        const gutter = editor.addGutter({ name: "test-gutter" });
        editor.onDidRemoveGutter(callback);
        assert.ok(isEqual(payloads, []));
        gutter.destroy();
        assert.ok(isEqual(payloads, ["test-gutter"]));
      });

      it("does not call the callback after the subscription has been disposed.", () => {
        const gutter = editor.addGutter({ name: "test-gutter" });
        const subscription = editor.onDidRemoveGutter(callback);
        subscription.dispose();
        gutter.destroy();
        assert.ok(isEqual(payloads, []));
      });
    });
  });

  describe("decorations", () => {
    describe("::decorateMarker", () => {
      it("includes the decoration in the object returned from ::decorationsStateForScreenRowRange", () => {
        const marker = editor.markBufferRange([
          [2, 4],
          [6, 8],
        ]);
        const decoration = editor.decorateMarker(marker, {
          type: "highlight",
          class: "foo",
        });
        assert.ok(
          isEqual(editor.decorationsStateForScreenRowRange(0, 5)[decoration.id], {
            properties: {
              id: decoration.id,
              order: Infinity,
              type: "highlight",
              class: "foo",
            },
            screenRange: marker.getScreenRange(),
            bufferRange: marker.getBufferRange(),
            rangeIsReversed: false,
          }),
        );
      });

      it("does not throw errors after the marker's containing layer is destroyed", () => {
        const layer = editor.addMarkerLayer();
        layer.markBufferRange([
          [2, 4],
          [6, 8],
        ]);

        layer.destroy();
        editor.decorationsStateForScreenRowRange(0, 5);
      });
    });

    describe("::decorateMarkerLayer", () => {
      it("based on the markers in the layer, includes multiple decoration objects with the same properties and different ranges in the object returned from ::decorationsStateForScreenRowRange", () => {
        const layer1 = editor.getBuffer().addMarkerLayer();
        const marker1 = layer1.markRange([
          [2, 4],
          [6, 8],
        ]);
        const marker2 = layer1.markRange([
          [11, 0],
          [11, 12],
        ]);
        const layer2 = editor.getBuffer().addMarkerLayer();
        const marker3 = layer2.markRange([
          [8, 0],
          [9, 0],
        ]);

        const layer1Decoration1 = editor.decorateMarkerLayer(layer1, {
          type: "highlight",
          class: "foo",
        });
        const layer1Decoration2 = editor.decorateMarkerLayer(layer1, {
          type: "highlight",
          class: "bar",
        });
        const layer2Decoration = editor.decorateMarkerLayer(layer2, {
          type: "highlight",
          class: "baz",
        });

        let decorationState = editor.decorationsStateForScreenRowRange(0, 13);

        assert.ok(
          isEqual(decorationState[`${layer1Decoration1.id}-${marker1.id}`], {
            properties: { type: "highlight", class: "foo" },
            screenRange: marker1.getRange(),
            bufferRange: marker1.getRange(),
            rangeIsReversed: false,
          }),
        );
        assert.ok(
          isEqual(decorationState[`${layer1Decoration1.id}-${marker2.id}`], {
            properties: { type: "highlight", class: "foo" },
            screenRange: marker2.getRange(),
            bufferRange: marker2.getRange(),
            rangeIsReversed: false,
          }),
        );
        assert.ok(
          isEqual(decorationState[`${layer1Decoration2.id}-${marker1.id}`], {
            properties: { type: "highlight", class: "bar" },
            screenRange: marker1.getRange(),
            bufferRange: marker1.getRange(),
            rangeIsReversed: false,
          }),
        );
        assert.ok(
          isEqual(decorationState[`${layer1Decoration2.id}-${marker2.id}`], {
            properties: { type: "highlight", class: "bar" },
            screenRange: marker2.getRange(),
            bufferRange: marker2.getRange(),
            rangeIsReversed: false,
          }),
        );
        assert.ok(
          isEqual(decorationState[`${layer2Decoration.id}-${marker3.id}`], {
            properties: { type: "highlight", class: "baz" },
            screenRange: marker3.getRange(),
            bufferRange: marker3.getRange(),
            rangeIsReversed: false,
          }),
        );

        layer1Decoration1.destroy();

        decorationState = editor.decorationsStateForScreenRowRange(0, 12);
        assert.equal(decorationState[`${layer1Decoration1.id}-${marker1.id}`], undefined);
        assert.equal(decorationState[`${layer1Decoration1.id}-${marker2.id}`], undefined);
        assert.ok(
          isEqual(decorationState[`${layer1Decoration2.id}-${marker1.id}`], {
            properties: { type: "highlight", class: "bar" },
            screenRange: marker1.getRange(),
            bufferRange: marker1.getRange(),
            rangeIsReversed: false,
          }),
        );
        assert.ok(
          isEqual(decorationState[`${layer1Decoration2.id}-${marker2.id}`], {
            properties: { type: "highlight", class: "bar" },
            screenRange: marker2.getRange(),
            bufferRange: marker2.getRange(),
            rangeIsReversed: false,
          }),
        );
        assert.ok(
          isEqual(decorationState[`${layer2Decoration.id}-${marker3.id}`], {
            properties: { type: "highlight", class: "baz" },
            screenRange: marker3.getRange(),
            bufferRange: marker3.getRange(),
            rangeIsReversed: false,
          }),
        );

        layer1Decoration2.setPropertiesForMarker(marker1, {
          type: "highlight",
          class: "quux",
        });
        decorationState = editor.decorationsStateForScreenRowRange(0, 12);
        assert.ok(
          isEqual(decorationState[`${layer1Decoration2.id}-${marker1.id}`], {
            properties: { type: "highlight", class: "quux" },
            screenRange: marker1.getRange(),
            bufferRange: marker1.getRange(),
            rangeIsReversed: false,
          }),
        );

        layer1Decoration2.setPropertiesForMarker(marker1, null);
        decorationState = editor.decorationsStateForScreenRowRange(0, 12);
        assert.ok(
          isEqual(decorationState[`${layer1Decoration2.id}-${marker1.id}`], {
            properties: { type: "highlight", class: "bar" },
            screenRange: marker1.getRange(),
            bufferRange: marker1.getRange(),
            rangeIsReversed: false,
          }),
        );
      });
    });
  });
});
