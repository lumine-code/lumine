const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const DecorationManager = require("../../../src/editor/decorations/decoration-manager");
const TextEditor = require("../../../src/editor/text-editor");

describe("DecorationManager", function () {
  let decorationManager, buffer, editor, markerLayer1, markerLayer2;

  beforeEach(async function () {
    buffer = lumine.project.bufferForPathSync("sample.js");
    editor = new TextEditor({ buffer });
    markerLayer1 = editor.addMarkerLayer();
    markerLayer2 = editor.addMarkerLayer();
    decorationManager = new DecorationManager(editor);

    await lumine.packages.activatePackage("language-javascript");
  });

  afterEach(() => buffer.destroy());

  describe("decoration layer teardown", () => {
    it("shares viewport translation across nonempty layers and skips undecorated markers", (t) => {
      const unused = editor.addMarkerLayer();
      const ignored = t.mock.method(unused, "findMarkers");
      decorationManager.decorateMarkerLayer(unused, { type: "line", class: "unpopulated" });
      const first = markerLayer1.markBufferPosition([0, 0]);
      const second = markerLayer2.markBufferPosition([0, 0]);
      const plain = markerLayer2.markBufferPosition([0, 0]);
      const base = decorationManager.decorateMarkerLayer(markerLayer1, {
        type: "text",
        class: "base",
      });
      const added = decorationManager.decorateMarker(first, { type: "highlight", class: "extra" });
      const own = decorationManager.decorateMarker(second, { type: "line", class: "own" });
      const translate = t.mock.method(editor.displayLayer, "translateScreenPosition");
      const visible = decorationManager.decorationPropertiesByMarkerForScreenRowRange(0, 1);
      assert.equal(ignored.mock.callCount(), 0);
      assert.equal(translate.mock.callCount(), 2);
      assert.equal(visible.has(plain), false);
      assert.deepEqual(visible.get(first), [base.getProperties(), added.getProperties()]);
      assert.deepEqual(visible.get(second), [own.getProperties()]);
      const later = unused.markBufferPosition([0, 1]);
      assert.equal(
        decorationManager.decorationPropertiesByMarkerForScreenRowRange(0, 1).has(later),
        true,
      );
    });

    it("keeps dense layer overrides, individual decorations and marker positions current", () => {
      buffer.setText("abcdef\n".repeat(90));
      const markers = Array.from({ length: 80 }, (_, row) =>
        markerLayer1.markBufferRange(
          [
            [row, 0],
            [row, 3],
          ],
          { invalidate: "never" },
        ),
      );
      const layer = decorationManager.decorateMarkerLayer(markerLayer1, {
        type: "text",
        class: "base",
      });
      const query = () => decorationManager.decorationPropertiesByMarkerForScreenRowRange(10, 70);
      const target = markers[20];
      const classes = () =>
        query()
          .get(target)
          .map((properties) => properties.class);
      assert.deepEqual(
        [...query().keys()].map((marker) => marker.id),
        markers.slice(10, 70).map((marker) => marker.id),
      );
      query().get(target).length = 0;
      assert.deepEqual(classes(), ["base"]);
      layer.setPropertiesForMarker(target, { type: "text", class: "override" });
      assert.deepEqual(classes(), ["override"]);
      const extra = decorationManager.decorateMarker(target, { type: "line", class: "local" });
      const added = decorationManager.decorateMarkerLayer(markerLayer1, {
        type: "text",
        class: "also",
      });
      assert.deepEqual(classes(), ["override", "also", "local"]);
      extra.destroy();
      added.destroy();
      assert.deepEqual(classes(), ["override"]);
      buffer.insert([0, 0], "\n".repeat(55));
      assert.equal(query().has(target), false);
      buffer.undo();
      assert.deepEqual(classes(), ["override"]);
      target.destroy();
      assert.equal(query().has(target), false);
    });

    it("releases all layer bookkeeping when layer decorations are repeatedly destroyed", (t) => {
      for (let i = 0; i < 3; i++) {
        const layer = editor.addMarkerLayer();
        const decoration = decorationManager.decorateMarkerLayer(layer, {
          type: "text",
          class: "semantic-tokens",
        });
        const subscription = decorationManager.layerUpdateDisposablesByLayer.get(layer);
        t.mock.method(subscription, "dispose");
        assert.equal(decorationManager.decorationCountsByLayer.get(layer), 1);

        decoration.destroy();
        decoration.destroy();
        assert.equal(decorationManager.decorationCountsByLayer.size, 0);
        assert.equal(decorationManager.markerDecorationCountsByLayer.size, 0);
        assert.equal(decorationManager.layerDecorationsByMarkerLayer.size, 0);
        assert.equal(decorationManager.layerUpdateDisposablesByLayer.has(layer), false);
        assert.equal(subscription.dispose.mock.callCount(), 1);
        layer.destroy();
      }
    });

    it("counts marker decorations separately when their layer decoration is destroyed", () => {
      const layer = editor.addMarkerLayer();
      const marker = layer.markBufferRange([
        [0, 0],
        [0, 1],
      ]);
      const layerDecoration = decorationManager.decorateMarkerLayer(layer, { type: "text" });
      const first = decorationManager.decorateMarker(marker, { type: "highlight", class: "one" });
      const second = decorationManager.decorateMarker(marker, { type: "highlight", class: "two" });
      assert.equal(decorationManager.decorationCountsByLayer.get(layer), 3);
      assert.equal(decorationManager.markerDecorationCountsByLayer.get(layer), 2);

      layerDecoration.destroy();
      assert.equal(decorationManager.decorationCountsByLayer.get(layer), 2);
      assert.equal(decorationManager.markerDecorationCountsByLayer.get(layer), 2);
      first.destroy();
      assert.equal(decorationManager.decorationCountsByLayer.get(layer), 1);
      assert.equal(decorationManager.markerDecorationCountsByLayer.get(layer), 1);
      assert.deepEqual(
        decorationManager.decorationPropertiesByMarkerForScreenRowRange(0, 1).get(marker),
        [second.getProperties()],
      );

      second.destroy();
      assert.equal(decorationManager.decorationCountsByLayer.size, 0);
      assert.equal(decorationManager.markerDecorationCountsByLayer.size, 0);
      assert.equal(decorationManager.decorationsByMarker.size, 0);
      assert.equal(decorationManager.layerDecorationsByMarkerLayer.size, 0);
      assert.equal(decorationManager.layerUpdateDisposablesByLayer.has(layer), false);
    });

    it("keeps a layer decoration active after its marker decoration is destroyed", (t) => {
      const layer = editor.addMarkerLayer();
      const marker = layer.markBufferRange([
        [0, 0],
        [0, 1],
      ]);
      const layerDecoration = decorationManager.decorateMarkerLayer(layer, {
        type: "text",
        class: "semantic-tokens",
      });
      const markerDecoration = decorationManager.decorateMarker(marker, { type: "highlight" });
      const subscription = decorationManager.layerUpdateDisposablesByLayer.get(layer);
      t.mock.method(subscription, "dispose");

      markerDecoration.destroy();
      assert.equal(decorationManager.decorationCountsByLayer.get(layer), 1);
      assert.equal(decorationManager.markerDecorationCountsByLayer.size, 0);
      assert.equal(subscription.dispose.mock.callCount(), 0);
      assert.deepEqual(
        decorationManager.decorationPropertiesByMarkerForScreenRowRange(0, 1).get(marker),
        [layerDecoration.getProperties()],
      );

      layerDecoration.destroy();
      assert.equal(decorationManager.decorationCountsByLayer.size, 0);
      assert.equal(decorationManager.layerDecorationsByMarkerLayer.size, 0);
      assert.equal(decorationManager.layerUpdateDisposablesByLayer.has(layer), false);
      assert.equal(subscription.dispose.mock.callCount(), 1);
    });
  });

  describe("decorations", function () {
    let [
      layer1Marker,
      layer2Marker,
      layer1MarkerDecoration,
      layer2MarkerDecoration,
      decorationProperties,
    ] = [];
    beforeEach(function () {
      layer1Marker = markerLayer1.markBufferRange([
        [2, 13],
        [3, 15],
      ]);
      decorationProperties = { type: "line-number", class: "one" };
      layer1MarkerDecoration = decorationManager.decorateMarker(layer1Marker, decorationProperties);
      layer2Marker = markerLayer2.markBufferRange([
        [2, 13],
        [3, 15],
      ]);
      layer2MarkerDecoration = decorationManager.decorateMarker(layer2Marker, decorationProperties);
    });

    it("can add decorations associated with markers and remove them", function () {
      assert.notEqual(layer1MarkerDecoration, undefined);
      assert.equal(layer1MarkerDecoration.getProperties(), decorationProperties);
      assert.deepEqual(decorationManager.decorationsForScreenRowRange(2, 3), {
        [layer1Marker.id]: [layer1MarkerDecoration],
        [layer2Marker.id]: [layer2MarkerDecoration],
      });

      layer1MarkerDecoration.destroy();
      assert.equal(
        decorationManager.decorationsForScreenRowRange(2, 3)[layer1Marker.id],
        undefined,
      );
      layer2MarkerDecoration.destroy();
      assert.equal(
        decorationManager.decorationsForScreenRowRange(2, 3)[layer2Marker.id],
        undefined,
      );
    });

    it("will not fail if the decoration is removed twice", (t) => {
      const destroyed = t.mock.fn();
      layer1MarkerDecoration.onDidDestroy(destroyed);
      layer1MarkerDecoration.destroy();
      layer1MarkerDecoration.destroy();
      assert.equal(destroyed.mock.callCount(), 1);
      assert.deepEqual(decorationManager.decorationsForScreenRowRange(2, 3), {
        [layer2Marker.id]: [layer2MarkerDecoration],
      });
    });

    it("does not allow destroyed markers to be decorated", function () {
      layer1Marker.destroy();
      assert.throws(
        () =>
          decorationManager.decorateMarker(layer1Marker, {
            type: "overlay",
            item: document.createElement("div"),
          }),
        { message: "Cannot decorate a destroyed marker" },
      );
      assert.deepEqual(decorationManager.getOverlayDecorations(), []);
    });

    it("does not allow destroyed marker layers to be decorated", function () {
      const layer = editor.addMarkerLayer();
      layer.destroy();
      assert.throws(() => decorationManager.decorateMarkerLayer(layer, { type: "highlight" }), {
        message: "Cannot decorate a destroyed marker layer",
      });
    });

    describe("when a decoration is updated via Decoration::update()", () =>
      it("emits an 'updated' event containing the new and old params", function (t) {
        let updatedSpy;
        layer1MarkerDecoration.onDidChangeProperties((updatedSpy = t.mock.fn()));
        layer1MarkerDecoration.setProperties({
          type: "line-number",
          class: "two",
        });

        const { oldProperties, newProperties } = updatedSpy.mock.calls.at(-1).arguments[0];
        assert.deepEqual(oldProperties, decorationProperties);
        assert.equal(newProperties.type, "line-number");
        assert.equal(newProperties.gutterName, "line-number");
        assert.equal(newProperties.class, "two");
      }));

    describe("::getDecorations(properties)", () =>
      it("returns decorations matching the given optional properties", function () {
        assert.deepEqual(decorationManager.getDecorations(), [
          layer1MarkerDecoration,
          layer2MarkerDecoration,
        ]);
        assert.deepEqual(decorationManager.getDecorations({ class: "two" }).length, 0);
        assert.deepEqual(decorationManager.getDecorations({ class: "one" }).length, 2);
      }));
  });

  describe("::decorateMarker", () =>
    describe("when decorating gutters", function () {
      let [layer1Marker] = [];

      beforeEach(
        () =>
          (layer1Marker = markerLayer1.markBufferRange([
            [1, 0],
            [1, 0],
          ])),
      );

      it("creates a decoration that is both of 'line-number' and 'gutter' type when called with the 'line-number' type", function () {
        const decorationProperties = { type: "line-number", class: "one" };
        const layer1MarkerDecoration = decorationManager.decorateMarker(
          layer1Marker,
          decorationProperties,
        );
        assert.equal(layer1MarkerDecoration.isType("line-number"), true);
        assert.equal(layer1MarkerDecoration.isType("gutter"), true);
        assert.equal(layer1MarkerDecoration.isType(["highlight", "gutter"]), true);
        assert.equal(layer1MarkerDecoration.isType(["highlight", "overlay"]), false);
        assert.equal(layer1MarkerDecoration.isType([]), false);
        assert.equal(layer1MarkerDecoration.getProperties().gutterName, "line-number");
        assert.equal(layer1MarkerDecoration.getProperties().class, "one");
      });

      it("creates a decoration that is only of 'gutter' type if called with the 'gutter' type and a 'gutterName'", function () {
        const decorationProperties = {
          type: "gutter",
          gutterName: "test-gutter",
          class: "one",
        };
        const layer1MarkerDecoration = decorationManager.decorateMarker(
          layer1Marker,
          decorationProperties,
        );
        assert.equal(layer1MarkerDecoration.isType("gutter"), true);
        assert.equal(layer1MarkerDecoration.isType("line-number"), false);
        assert.equal(layer1MarkerDecoration.getProperties().gutterName, "test-gutter");
        assert.equal(layer1MarkerDecoration.getProperties().class, "one");
      });
    }));

  it("matches any requested type when the decoration itself has multiple types", function () {
    const marker = markerLayer1.markBufferPosition([0, 0]);
    const decoration = decorationManager.decorateMarker(marker, {
      type: ["line", "line-number"],
      class: "multi-type",
    });
    assert.equal(decoration.isType(["highlight", "line"]), true);
    assert.equal(decoration.isType(["overlay", "gutter"]), true);
    assert.equal(decoration.isType(["highlight", "overlay"]), false);
  });
});
