const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const DefaultHistoryProvider = require("../../../src/buffer/history/history-provider");
const { createBuffer, assertChangesEqual } = require("../../helpers/text-buffer");

describe("TextBuffer", () => {
  describe("with checkpointHistoryOnly", () => {
    it("releases ordinary edits but still publishes completed changes and rolls back an aborted transaction", (t) => {
      const doc = createBuffer(t, { text: "first\n", checkpointHistoryOnly: true });
      const updates = [];
      doc.onDidChangeText(({ changes }) => updates.push(changes.map((change) => change.newText)));
      doc.setTextViaDiff("second\n");
      doc.transact(() => {
        doc.append("ignored");
        doc.transact(() => doc.append("\nignored"));
        doc.abortTransaction();
      });
      assert.equal(doc.getText(), "second\n");
      assert.equal(updates.length, 1);
      assert.ok(updates[0].length);
      assert.deepEqual(doc.getHistory().undoStack, []);
      assert.equal(doc.undo(), false);
      assert.equal(doc.redo(), false);
      const plain = createBuffer(t, "a");
      plain.append("b");
      assert.ok(plain.undo());
      assert.equal(plain.getText(), "a");
    });

    it("honors checkpoints across refreshes and restores their marker state", (t) => {
      const doc = createBuffer(t, { text: "start\nbase\nend\n", checkpointHistoryOnly: true });
      const layer = doc.addMarkerLayer({ maintainHistory: true });
      doc.setTextViaDiff("start\nolder\nend\n");
      const marker = layer.markRange(
        [
          [1, 0],
          [1, 5],
        ],
        { invalidate: "inside" },
      );
      const c1 = doc.createCheckpoint();
      doc.setTextViaDiff("start\nfresh\nend\n");
      assert.equal(marker.isValid(), false);
      const c2 = doc.createCheckpoint();
      doc.append("tail");
      const changes = doc.getChangesSinceCheckpoint(c1);
      assert.ok(changes.length >= 1);
      assert.ok(changes.every(({ oldRange }) => oldRange.start.row > 0));
      assert.equal(doc.getChangesSinceCheckpoint(c2).at(-1).newText, "tail");
      assert.ok(doc.revertToCheckpoint(c2));
      assert.equal(doc.getText(), "start\nfresh\nend\n");
      assert.ok(doc.revertToCheckpoint(c1));
      assert.deepEqual(marker.getRange().serialize(), [
        [1, 0],
        [1, 5],
      ]);
      assert.ok(marker.isValid());
      assert.equal(doc.getText(), "start\nolder\nend\n");
      doc.append("next");
      assert.deepEqual(doc.getHistory().undoStack, []);
    });

    it("retains a checkpoint requested by a change observer and resumes dropping entries when cleared", (t) => {
      const doc = createBuffer(t, { checkpointHistoryOnly: true });
      let id;
      doc.onDidChangeText(() => {
        id ??= doc.createCheckpoint();
      });
      doc.append("a");
      doc.append("b");
      doc.append("c");
      assert.equal(doc.getChangesSinceCheckpoint(id)[0].newText, "bc");
      assert.ok(doc.groupChangesSinceCheckpoint(id));
      assert.ok(doc.undo());
      assert.equal(doc.getText(), "a");
      assert.ok(doc.redo());
      assert.equal(doc.getText(), "abc");
      doc.clearUndoStack();
      doc.append("d");
      assert.deepEqual(doc.getHistory().undoStack, []);
    });

    it("discards orphaned changes when the limit expires an older checkpoint", (t) => {
      const doc = createBuffer(t, { checkpointHistoryOnly: true, maxUndoEntries: 3 });
      const first = doc.createCheckpoint();
      doc.append("a");
      const next = doc.createCheckpoint();
      doc.append("b");
      assert.equal(doc.revertToCheckpoint(first), false);
      assert.equal(doc.getChangesSinceCheckpoint(next)[0].newText, "b");
      assert.equal(doc.getHistory().undoStack.length, 2);
      doc.append("c");
      doc.append("d");
      assert.equal(doc.getHistory().undoStack.length, 0);
      assert.equal(doc.getText(), "abcd");
      const none = createBuffer(t, { maxUndoEntries: 0 });
      const id = none.createCheckpoint();
      none.append("no undo");
      assert.equal(none.revertToCheckpoint(id), false);
      assert.deepEqual(none.getHistory().undoStack, []);
    });

    it("restores the policy and the checkpoint across a session without changing ordinary snapshots", async (t) => {
      const doc = createBuffer(t, { text: "a", checkpointHistoryOnly: true });
      doc.append("b");
      const checkpoint = doc.createCheckpoint();
      doc.append("c");
      const state = JSON.parse(JSON.stringify(doc.serialize()));
      const copy = await doc.constructor.deserialize(state);
      t.after(() => copy.destroy());
      assert.ok(copy.revertToCheckpoint(checkpoint));
      assert.equal(copy.getText(), "ab");
      copy.append("d");
      assert.deepEqual(copy.getHistory().undoStack, []);
      assert.ok(!Object.hasOwn(createBuffer(t, "test").serialize(), "checkpointHistoryOnly"));
    });
  });

  let buffer;
  for (const format of ["snapshot", "session"]) {
    it(`keeps both history stacks intact when a ${format} contains an invalid redo entry`, (t) => {
      const document = createBuffer(t, "a");
      document.append("b");
      document.append("c");
      document.undo();
      const history = document.historyProvider;
      const snapshot = format === "snapshot";
      const state = snapshot ? history.getSnapshot(10) : history.serialize({});
      state.nextCheckpointId = 1000;
      state.undoStack = [];
      state.redoStack.push({ type: "unknown" });
      assert.throws(
        () => (snapshot ? history.restoreFromSnapshot(state) : history.deserialize(state)),
        /unknown/i,
      );
      assert.notEqual(history.nextCheckpointId, 1000);
      document.undo();
      assert.equal(document.getText(), "a");
      document.redo();
      document.redo();
      assert.equal(document.getText(), "abc");
    });
  }

  describe("::undo() and ::redo()", function () {
    beforeEach((t) => {
      buffer = createBuffer(t, { text: "hello\nworld\r\nhow are you doing?" });
    });

    it("undoes and redoes multiple changes", function () {
      buffer.setTextInRange(
        [
          [0, 5],
          [0, 5],
        ],
        " there",
      );
      buffer.setTextInRange(
        [
          [1, 0],
          [1, 5],
        ],
        "friend",
      );
      assert.equal(buffer.getText(), "hello there\nfriend\r\nhow are you doing?");

      buffer.undo();
      assert.equal(buffer.getText(), "hello there\nworld\r\nhow are you doing?");

      buffer.undo();
      assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

      buffer.undo();
      assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

      buffer.redo();
      assert.equal(buffer.getText(), "hello there\nworld\r\nhow are you doing?");

      buffer.undo();
      assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

      buffer.redo();
      buffer.redo();
      assert.equal(buffer.getText(), "hello there\nfriend\r\nhow are you doing?");

      buffer.redo();
      assert.equal(buffer.getText(), "hello there\nfriend\r\nhow are you doing?");
    });

    it("clears the redo stack upon a fresh change", function () {
      buffer.setTextInRange(
        [
          [0, 5],
          [0, 5],
        ],
        " there",
      );
      buffer.setTextInRange(
        [
          [1, 0],
          [1, 5],
        ],
        "friend",
      );
      assert.equal(buffer.getText(), "hello there\nfriend\r\nhow are you doing?");

      buffer.undo();
      assert.equal(buffer.getText(), "hello there\nworld\r\nhow are you doing?");

      buffer.setTextInRange(
        [
          [1, 3],
          [1, 5],
        ],
        "m",
      );
      assert.equal(buffer.getText(), "hello there\nworm\r\nhow are you doing?");

      buffer.redo();
      assert.equal(buffer.getText(), "hello there\nworm\r\nhow are you doing?");

      buffer.undo();
      assert.equal(buffer.getText(), "hello there\nworld\r\nhow are you doing?");

      buffer.undo();
      assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");
    });

    it("does not allow the undo stack to grow without bound", function (t) {
      buffer = createBuffer(t, { maxUndoEntries: 12 });

      // Each transaction is treated as a single undo entry. We can undo up
      // to 12 of them.
      buffer.setText("");
      buffer.clearUndoStack();
      for (var i = 0; i < 13; i++) {
        buffer.transact(function () {
          buffer.append(String(i));
          buffer.append("\n");
        });
      }
      assert.equal(buffer.getLineCount(), 14);

      let undoCount = 0;
      while (buffer.undo()) {
        undoCount++;
      }
      assert.equal(undoCount, 12);
      assert.equal(buffer.getText(), "0\n");
    });

    for (const count of [2, 3, 4]) {
      it(`protects the outer checkpoint across ${count} transactions with a limit of 3`, (t) => {
        const document = createBuffer(t, { text: "q", maxUndoEntries: 3 });
        document.clearUndoStack();
        document.append("a");
        document.append("b");
        document.append("c");
        const edit = () => {
          for (let i = 0; i < count; i++) document.transact(() => document.append("!"));
        };
        document.transact(() => {
          edit();
          document.abortTransaction();
        });
        assert.equal(document.getText(), "qabc");
        const error = new Error("cancel edit");
        assert.throws(
          () =>
            document.transact(() => {
              edit();
              throw error;
            }),
          error,
        );
        assert.equal(document.getText(), "qabc");
        document.transact(edit);
        assert.equal(document.getText(), "qabc" + "!".repeat(count));
        document.undo();
        assert.equal(document.getText(), "qabc");
        document.redo();
        assert.equal(document.getText(), "qabc" + "!".repeat(count));
        for (let i = 0; i < 3; i++) document.undo();
        assert.equal(document.undo(), false);
        assert.equal(document.getText(), "qa");
      });
    }
  });

  describe("::createMarkerSnapshot", function () {
    let markerLayers = null;

    beforeEach(function (t) {
      buffer = createBuffer(t);

      markerLayers = [
        buffer.addMarkerLayer({ maintainHistory: true, role: "selections" }),
        buffer.addMarkerLayer({ maintainHistory: true }),
        buffer.addMarkerLayer({ maintainHistory: true, role: "selections" }),
        buffer.addMarkerLayer({ maintainHistory: true }),
      ];
    });

    describe("when selectionsMarkerLayer is not passed", () => {
      it("takes a snapshot of all markerLayers", function () {
        const snapshot = buffer.createMarkerSnapshot();
        const markerLayerIdsInSnapshot = Object.keys(snapshot);
        assert.equal(markerLayerIdsInSnapshot.length, 4);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[0].id), true);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[1].id), true);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[2].id), true);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[3].id), true);
      });
    });

    describe("when selectionsMarkerLayer is passed", () => {
      it("skips snapshotting of other 'selection' role marker layers", function () {
        let snapshot = buffer.createMarkerSnapshot(markerLayers[0]);
        let markerLayerIdsInSnapshot = Object.keys(snapshot);
        assert.equal(markerLayerIdsInSnapshot.length, 3);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[0].id), true);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[1].id), true);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[2].id), false);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[3].id), true);

        snapshot = buffer.createMarkerSnapshot(markerLayers[2]);
        markerLayerIdsInSnapshot = Object.keys(snapshot);
        assert.equal(markerLayerIdsInSnapshot.length, 3);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[0].id), false);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[1].id), true);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[2].id), true);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[3].id), true);
      });
    });
  });

  describe("selective snapshotting and restoration on transact/undo/redo for selections marker layer", function () {
    let markerLayers, marker0, marker1, marker2, textUndo, textRedo, rangesBefore, rangesAfter;
    const ensureMarkerLayer = function (markerLayer, range) {
      const markers = markerLayer.findMarkers({});
      assert.equal(markers.length, 1);
      assert.deepEqual(markers[0].getRange().serialize(), range);
    };

    const getFirstMarker = (markerLayer) => markerLayer.findMarkers({})[0];

    beforeEach(function (t) {
      buffer = createBuffer(t, { text: "00000000\n11111111\n22222222\n33333333\n" });

      markerLayers = [
        buffer.addMarkerLayer({ maintainHistory: true, role: "selections" }),
        buffer.addMarkerLayer({ maintainHistory: true, role: "selections" }),
        buffer.addMarkerLayer({ maintainHistory: true, role: "selections" }),
      ];

      textUndo = "00000000\n11111111\n22222222\n33333333\n";
      textRedo = "00000000\n11111111\n22222222\n33333333\n44444444\n";

      rangesBefore = [
        [
          [0, 1],
          [0, 1],
        ],
        [
          [0, 2],
          [0, 2],
        ],
        [
          [0, 3],
          [0, 3],
        ],
      ];
      rangesAfter = [
        [
          [2, 1],
          [2, 1],
        ],
        [
          [2, 2],
          [2, 2],
        ],
        [
          [2, 3],
          [2, 3],
        ],
      ];

      marker0 = markerLayers[0].markRange(rangesBefore[0]);
      marker1 = markerLayers[1].markRange(rangesBefore[1]);
      marker2 = markerLayers[2].markRange(rangesBefore[2]);
    });

    it("restores a snapshot from other selections marker layers on undo/redo", function () {
      // Snapshot is taken for markerLayers[0] only, markerLayer[1] and markerLayer[2] are skipped
      buffer.transact({ selectionsMarkerLayer: markerLayers[0] }, function () {
        buffer.append("44444444\n");
        marker0.setRange(rangesAfter[0]);
        marker1.setRange(rangesAfter[1]);
        marker2.setRange(rangesAfter[2]);
      });

      buffer.undo({ selectionsMarkerLayer: markerLayers[0] });
      assert.equal(buffer.getText(), textUndo);

      ensureMarkerLayer(markerLayers[0], rangesBefore[0]);
      ensureMarkerLayer(markerLayers[1], rangesAfter[1]);
      ensureMarkerLayer(markerLayers[2], rangesAfter[2]);
      assert.equal(getFirstMarker(markerLayers[0]), marker0);
      assert.equal(getFirstMarker(markerLayers[1]), marker1);
      assert.equal(getFirstMarker(markerLayers[2]), marker2);

      buffer.redo({ selectionsMarkerLayer: markerLayers[0] });
      assert.equal(buffer.getText(), textRedo);

      ensureMarkerLayer(markerLayers[0], rangesAfter[0]);
      ensureMarkerLayer(markerLayers[1], rangesAfter[1]);
      ensureMarkerLayer(markerLayers[2], rangesAfter[2]);
      assert.equal(getFirstMarker(markerLayers[0]), marker0);
      assert.equal(getFirstMarker(markerLayers[1]), marker1);
      assert.equal(getFirstMarker(markerLayers[2]), marker2);

      buffer.undo({ selectionsMarkerLayer: markerLayers[1] });
      assert.equal(buffer.getText(), textUndo);

      ensureMarkerLayer(markerLayers[0], rangesAfter[0]);
      ensureMarkerLayer(markerLayers[1], rangesBefore[0]);
      ensureMarkerLayer(markerLayers[2], rangesAfter[2]);
      assert.equal(getFirstMarker(markerLayers[0]), marker0);
      assert.notEqual(getFirstMarker(markerLayers[1]), marker1);
      assert.equal(getFirstMarker(markerLayers[2]), marker2);
      assert.equal(marker1.isDestroyed(), true);

      buffer.redo({ selectionsMarkerLayer: markerLayers[2] });
      assert.equal(buffer.getText(), textRedo);

      ensureMarkerLayer(markerLayers[0], rangesAfter[0]);
      ensureMarkerLayer(markerLayers[1], rangesBefore[0]);
      ensureMarkerLayer(markerLayers[2], rangesAfter[0]);
      assert.equal(getFirstMarker(markerLayers[0]), marker0);
      assert.notEqual(getFirstMarker(markerLayers[1]), marker1);
      assert.notEqual(getFirstMarker(markerLayers[2]), marker2);
      assert.equal(marker1.isDestroyed(), true);
      assert.equal(marker2.isDestroyed(), true);

      buffer.undo({ selectionsMarkerLayer: markerLayers[2] });
      assert.equal(buffer.getText(), textUndo);

      ensureMarkerLayer(markerLayers[0], rangesAfter[0]);
      ensureMarkerLayer(markerLayers[1], rangesBefore[0]);
      ensureMarkerLayer(markerLayers[2], rangesBefore[0]);
      assert.equal(getFirstMarker(markerLayers[0]), marker0);
      assert.notEqual(getFirstMarker(markerLayers[1]), marker1);
      assert.notEqual(getFirstMarker(markerLayers[2]), marker2);
      assert.equal(marker1.isDestroyed(), true);
      assert.equal(marker2.isDestroyed(), true);
    });

    it("can restore a snapshot taken at a destroyed selections marker layer given selectionsMarkerLayer", function () {
      buffer.transact({ selectionsMarkerLayer: markerLayers[1] }, function () {
        buffer.append("44444444\n");
        marker0.setRange(rangesAfter[0]);
        marker1.setRange(rangesAfter[1]);
        marker2.setRange(rangesAfter[2]);
      });

      markerLayers[1].destroy();
      assert.ok(buffer.getMarkerLayer(markerLayers[0].id));
      assert.ok(!buffer.getMarkerLayer(markerLayers[1].id));
      assert.ok(buffer.getMarkerLayer(markerLayers[2].id));
      assert.equal(marker0.isDestroyed(), false);
      assert.equal(marker1.isDestroyed(), true);
      assert.equal(marker2.isDestroyed(), false);

      buffer.undo({ selectionsMarkerLayer: markerLayers[0] });
      assert.equal(buffer.getText(), textUndo);

      ensureMarkerLayer(markerLayers[0], rangesBefore[1]);
      ensureMarkerLayer(markerLayers[2], rangesAfter[2]);
      assert.equal(marker0.isDestroyed(), true);
      assert.equal(marker2.isDestroyed(), false);

      buffer.redo({ selectionsMarkerLayer: markerLayers[0] });
      assert.equal(buffer.getText(), textRedo);
      ensureMarkerLayer(markerLayers[0], rangesAfter[1]);
      ensureMarkerLayer(markerLayers[2], rangesAfter[2]);

      markerLayers[3] = markerLayers[2].copy();
      ensureMarkerLayer(markerLayers[3], rangesAfter[2]);
      markerLayers[0].destroy();
      markerLayers[2].destroy();
      assert.ok(!buffer.getMarkerLayer(markerLayers[0].id));
      assert.ok(!buffer.getMarkerLayer(markerLayers[1].id));
      assert.ok(!buffer.getMarkerLayer(markerLayers[2].id));
      assert.ok(buffer.getMarkerLayer(markerLayers[3].id));

      buffer.undo({ selectionsMarkerLayer: markerLayers[3] });
      assert.equal(buffer.getText(), textUndo);
      ensureMarkerLayer(markerLayers[3], rangesBefore[1]);
      buffer.redo({ selectionsMarkerLayer: markerLayers[3] });
      assert.equal(buffer.getText(), textRedo);
      ensureMarkerLayer(markerLayers[3], rangesAfter[1]);
    });

    it("falls back to normal behavior when the snaphot includes multiple layerSnapshots of selections marker layers", function () {
      // Transact without selectionsMarkerLayer.
      // Taken snapshot includes layerSnapshot of markerLayer[0], markerLayer[1] and markerLayer[2]
      buffer.transact(function () {
        buffer.append("44444444\n");
        marker0.setRange(rangesAfter[0]);
        marker1.setRange(rangesAfter[1]);
        marker2.setRange(rangesAfter[2]);
      });

      buffer.undo({ selectionsMarkerLayer: markerLayers[0] });
      assert.equal(buffer.getText(), textUndo);

      ensureMarkerLayer(markerLayers[0], rangesBefore[0]);
      ensureMarkerLayer(markerLayers[1], rangesBefore[1]);
      ensureMarkerLayer(markerLayers[2], rangesBefore[2]);
      assert.equal(getFirstMarker(markerLayers[0]), marker0);
      assert.equal(getFirstMarker(markerLayers[1]), marker1);
      assert.equal(getFirstMarker(markerLayers[2]), marker2);

      buffer.redo({ selectionsMarkerLayer: markerLayers[0] });
      assert.equal(buffer.getText(), textRedo);

      ensureMarkerLayer(markerLayers[0], rangesAfter[0]);
      ensureMarkerLayer(markerLayers[1], rangesAfter[1]);
      ensureMarkerLayer(markerLayers[2], rangesAfter[2]);
      assert.equal(getFirstMarker(markerLayers[0]), marker0);
      assert.equal(getFirstMarker(markerLayers[1]), marker1);
      assert.equal(getFirstMarker(markerLayers[2]), marker2);
    });

    describe("selections marker layer's selective snapshotting on createCheckpoint, groupChangesSinceCheckpoint", () => {
      it("skips snapshotting of other marker layers with the same role as the selectionsMarkerLayer", function (t) {
        const args = [];
        t.mock.method(buffer, "createMarkerSnapshot", (arg) => args.push(arg));

        const checkpoint1 = buffer.createCheckpoint({ selectionsMarkerLayer: markerLayers[0] });
        const checkpoint2 = buffer.createCheckpoint();
        const checkpoint3 = buffer.createCheckpoint({ selectionsMarkerLayer: markerLayers[2] });
        const checkpoint4 = buffer.createCheckpoint({ selectionsMarkerLayer: markerLayers[1] });
        assert.equal(args.length, 4);
        assert.equal(args[0], markerLayers[0]);
        assert.equal(args[1], undefined);
        assert.equal(args[2], markerLayers[2]);
        assert.equal(args[3], markerLayers[1]);

        buffer.groupChangesSinceCheckpoint(checkpoint4, { selectionsMarkerLayer: markerLayers[0] });
        buffer.groupChangesSinceCheckpoint(checkpoint3, { selectionsMarkerLayer: markerLayers[2] });
        buffer.groupChangesSinceCheckpoint(checkpoint2);
        buffer.groupChangesSinceCheckpoint(checkpoint1, { selectionsMarkerLayer: markerLayers[1] });
        assert.equal(args.length, 8);
        assert.equal(args[0], markerLayers[0]);
        assert.equal(args[1], undefined);
        assert.equal(args[2], markerLayers[2]);
        assert.equal(args[3], markerLayers[1]);
        assert.equal(args[4], markerLayers[0]);
        assert.equal(args[5], markerLayers[2]);
        assert.equal(args[6], undefined);
        assert.equal(args[7], markerLayers[1]);
      });
    });
  });

  describe("transactions", function () {
    let now = null;

    beforeEach(function (t) {
      now = 0;
      t.mock.method(Date, "now", () => now);

      buffer = createBuffer(t, { text: "hello\nworld\r\nhow are you doing?" });
      buffer.setTextInRange(
        [
          [1, 3],
          [1, 5],
        ],
        "ms",
      );
    });

    describe("::transact(groupingInterval, fn)", function () {
      it("keeps an empty transaction from resetting the preceding undo grouping window", function (t) {
        buffer = createBuffer(t);
        buffer.transact(100, () => buffer.append("a"));
        now += 10;
        buffer.transact(() => {});
        buffer.transact(100, () => buffer.append("b"));
        buffer.undo();
        assert.equal(buffer.getText(), "");
      });

      it("retains the triggering edit's grouping window after a follow-up adjustment", function (t) {
        buffer = createBuffer(t);
        buffer.transact(100, () => buffer.append("a"));
        now += 10;
        buffer.append(" ");
        buffer.groupLastChanges();
        now += 10;
        buffer.transact(100, () => buffer.append("b"));
        buffer.undo();
        assert.equal(buffer.getText(), "");
      });

      it("does not extend the triggering edit's undo window to a delayed adjustment", function (t) {
        buffer = createBuffer(t);
        buffer.transact(100, () => buffer.append("a"));
        now += 150;
        buffer.append(" ");
        buffer.groupLastChanges();
        buffer.transact(100, () => buffer.append("b"));
        buffer.undo();
        assert.equal(buffer.getText(), "a ");
        buffer.undo();
        assert.equal(buffer.getText(), "");
      });

      it("groups all operations in the given function in a single transaction", function () {
        buffer.transact(function () {
          buffer.setTextInRange(
            [
              [0, 2],
              [0, 5],
            ],
            "y",
          );
          buffer.transact(() =>
            buffer.setTextInRange(
              [
                [2, 13],
                [2, 14],
              ],
              "igg",
            ),
          );
        });

        assert.equal(buffer.getText(), "hey\nworms\r\nhow are you digging?");
        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");
        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");
      });

      it("halts execution of the function if the transaction is aborted", function () {
        let innerContinued = false;
        let outerContinued = false;

        buffer.transact(function () {
          buffer.setTextInRange(
            [
              [0, 2],
              [0, 5],
            ],
            "y",
          );
          buffer.transact(function () {
            buffer.setTextInRange(
              [
                [2, 13],
                [2, 14],
              ],
              "igg",
            );
            buffer.abortTransaction();
            innerContinued = true;
          });
          outerContinued = true;
        });

        assert.equal(innerContinued, false);
        assert.equal(outerContinued, true);
        assert.equal(buffer.getText(), "hey\nworms\r\nhow are you doing?");
      });

      it("groups all operations performed within the given function into a single undo/redo operation", function () {
        buffer.transact(function () {
          buffer.setTextInRange(
            [
              [0, 2],
              [0, 5],
            ],
            "y",
          );
          buffer.setTextInRange(
            [
              [2, 13],
              [2, 14],
            ],
            "igg",
          );
        });

        assert.equal(buffer.getText(), "hey\nworms\r\nhow are you digging?");

        // subsequent changes are not included in the transaction
        buffer.setTextInRange(
          [
            [1, 0],
            [1, 0],
          ],
          "little ",
        );
        buffer.undo();
        assert.equal(buffer.getText(), "hey\nworms\r\nhow are you digging?");

        // this should undo all changes in the transaction
        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");

        // previous changes are not included in the transaction
        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

        buffer.redo();
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");

        // this should redo all changes in the transaction
        buffer.redo();
        assert.equal(buffer.getText(), "hey\nworms\r\nhow are you digging?");

        // this should redo the change following the transaction
        buffer.redo();
        assert.equal(buffer.getText(), "hey\nlittle worms\r\nhow are you digging?");
      });

      it("does not push the transaction to the undo stack if it is empty", function () {
        buffer.transact(function () {});
        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

        buffer.redo();
        buffer.transact(() => buffer.abortTransaction());
        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");
      });

      it("halts execution undoes all operations since the beginning of the transaction if ::abortTransaction() is called", function () {
        let continuedPastAbort = false;
        buffer.transact(function () {
          buffer.setTextInRange(
            [
              [0, 2],
              [0, 5],
            ],
            "y",
          );
          buffer.setTextInRange(
            [
              [2, 13],
              [2, 14],
            ],
            "igg",
          );
          buffer.abortTransaction();
          continuedPastAbort = true;
        });

        assert.equal(continuedPastAbort, false);

        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");

        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

        buffer.redo();
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");

        buffer.redo();
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");
      });

      it("preserves the redo stack until a content change occurs", function () {
        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

        // no changes occur in this transaction before aborting
        buffer.transact(function () {
          buffer.markRange([
            [0, 0],
            [0, 5],
          ]);
          buffer.abortTransaction();
          buffer.setTextInRange(
            [
              [0, 0],
              [0, 5],
            ],
            "hey",
          );
        });

        buffer.redo();
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");

        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

        buffer.transact(function () {
          buffer.setTextInRange(
            [
              [0, 0],
              [0, 5],
            ],
            "hey",
          );
          buffer.abortTransaction();
        });
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

        buffer.redo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");
      });

      it("allows nested transactions", function () {
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");

        buffer.transact(function () {
          buffer.setTextInRange(
            [
              [0, 2],
              [0, 5],
            ],
            "y",
          );
          buffer.transact(function () {
            buffer.setTextInRange(
              [
                [2, 13],
                [2, 14],
              ],
              "igg",
            );
            buffer.setTextInRange(
              [
                [2, 18],
                [2, 19],
              ],
              "'",
            );
          });
          assert.equal(buffer.getText(), "hey\nworms\r\nhow are you diggin'?");
          buffer.undo();
          assert.equal(buffer.getText(), "hey\nworms\r\nhow are you doing?");
          buffer.redo();
          assert.equal(buffer.getText(), "hey\nworms\r\nhow are you diggin'?");
        });

        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");

        buffer.redo();
        assert.equal(buffer.getText(), "hey\nworms\r\nhow are you diggin'?");

        buffer.undo();
        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");
      });

      it("groups adjacent transactions within each other's grouping intervals", function () {
        now += 1000;
        buffer.transact(101, () =>
          buffer.setTextInRange(
            [
              [0, 2],
              [0, 5],
            ],
            "y",
          ),
        );

        now += 100;
        buffer.transact(201, () =>
          buffer.setTextInRange(
            [
              [0, 3],
              [0, 3],
            ],
            "yy",
          ),
        );

        now += 200;
        buffer.transact(201, () =>
          buffer.setTextInRange(
            [
              [0, 5],
              [0, 5],
            ],
            "yy",
          ),
        );

        // not grouped because the previous transaction's grouping interval
        // is only 200ms and we've advanced 300ms
        now += 300;
        buffer.transact(301, () =>
          buffer.setTextInRange(
            [
              [0, 7],
              [0, 7],
            ],
            "!!",
          ),
        );

        assert.equal(buffer.getText(), "heyyyyy!!\nworms\r\nhow are you doing?");

        buffer.undo();
        assert.equal(buffer.getText(), "heyyyyy\nworms\r\nhow are you doing?");

        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");

        buffer.redo();
        assert.equal(buffer.getText(), "heyyyyy\nworms\r\nhow are you doing?");

        buffer.redo();
        assert.equal(buffer.getText(), "heyyyyy!!\nworms\r\nhow are you doing?");
      });

      it("allows undo/redo within transactions, but not beyond the start of the containing transaction", function () {
        buffer.setText("");
        buffer.markPosition([0, 0]);

        buffer.append("a");

        buffer.transact(function () {
          buffer.append("b");
          buffer.transact(() => buffer.append("c"));
          buffer.append("d");

          assert.equal(buffer.undo(), true);
          assert.equal(buffer.getText(), "abc");

          assert.equal(buffer.undo(), true);
          assert.equal(buffer.getText(), "ab");

          assert.equal(buffer.undo(), true);
          assert.equal(buffer.getText(), "a");

          assert.equal(buffer.undo(), false);
          assert.equal(buffer.getText(), "a");

          assert.equal(buffer.redo(), true);
          assert.equal(buffer.getText(), "ab");

          assert.equal(buffer.redo(), true);
          assert.equal(buffer.getText(), "abc");

          assert.equal(buffer.redo(), true);
          assert.equal(buffer.getText(), "abcd");

          assert.equal(buffer.redo(), false);
          assert.equal(buffer.getText(), "abcd");
        });

        assert.equal(buffer.undo(), true);
        assert.equal(buffer.getText(), "a");
      });

      it("does not error if the buffer is destroyed in a change callback within the transaction", function () {
        buffer.onDidChange(() => buffer.destroy());
        const result = buffer.transact(function () {
          buffer.append("!");
          return "hi";
        });
        assert.equal(result, "hi");
      });
    });
  });

  describe("checkpoints", function () {
    beforeEach((t) => {
      buffer = createBuffer(t);
    });

    describe("::getChangesSinceCheckpoint(checkpoint)", function () {
      it("returns a list of changes that have been made since the checkpoint", function () {
        buffer.setText("abc\ndef\nghi\njkl\n");
        buffer.append("mno\n");
        const checkpoint = buffer.createCheckpoint();
        buffer.transact(function () {
          buffer.append("pqr\n");
          buffer.append("stu\n");
        });
        buffer.append("vwx\n");
        buffer.setTextInRange(
          [
            [1, 0],
            [1, 2],
          ],
          "yz",
        );

        assert.equal(buffer.getText(), "abc\nyzf\nghi\njkl\nmno\npqr\nstu\nvwx\n");
        assertChangesEqual(buffer.getChangesSinceCheckpoint(checkpoint), [
          {
            oldRange: [
              [1, 0],
              [1, 2],
            ],
            newRange: [
              [1, 0],
              [1, 2],
            ],
            oldText: "de",
            newText: "yz",
          },
          {
            oldRange: [
              [5, 0],
              [5, 0],
            ],
            newRange: [
              [5, 0],
              [8, 0],
            ],
            oldText: "",
            newText: "pqr\nstu\nvwx\n",
          },
        ]);
      });

      it("returns an empty list of changes when no change has been made since the checkpoint", function () {
        const checkpoint = buffer.createCheckpoint();
        assert.deepEqual(buffer.getChangesSinceCheckpoint(checkpoint), []);
      });

      it("returns an empty list of changes when the checkpoint doesn't exist", function () {
        buffer.transact(function () {
          buffer.append("abc\n");
          buffer.append("def\n");
        });
        buffer.append("ghi\n");
        assert.deepEqual(buffer.getChangesSinceCheckpoint(-1), []);
      });
    });

    describe("::revertToCheckpoint(checkpoint)", () => {
      it("undoes all changes following the checkpoint", function () {
        buffer.append("hello");
        const checkpoint = buffer.createCheckpoint();

        buffer.transact(function () {
          buffer.append("\n");
          buffer.append("world");
        });

        buffer.append("\n");
        buffer.append("how are you?");

        const result = buffer.revertToCheckpoint(checkpoint);
        assert.equal(result, true);
        assert.equal(buffer.getText(), "hello");

        buffer.redo();
        assert.equal(buffer.getText(), "hello");
      });
    });

    describe("::groupChangesSinceCheckpoint(checkpoint)", function () {
      it("combines all changes since the checkpoint into a single transaction", function () {
        const historyLayer = buffer.addMarkerLayer({ maintainHistory: true });

        buffer.append("one\n");
        const marker = historyLayer.markRange([
          [0, 1],
          [0, 2],
        ]);
        marker.setProperties({ a: "b" });

        const checkpoint = buffer.createCheckpoint();
        buffer.append("two\n");
        buffer.transact(function () {
          buffer.append("three\n");
          buffer.append("four");
        });

        marker.setRange([
          [0, 1],
          [2, 3],
        ]);
        marker.setProperties({ a: "c" });
        const result = buffer.groupChangesSinceCheckpoint(checkpoint);

        assert.ok(result);
        assert.equal(
          buffer.getText(),
          `\
one
two
three
four\
`,
        );
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 1],
          [2, 3],
        ]);
        assert.deepEqual(marker.getProperties(), { a: "c" });

        buffer.undo();
        assert.equal(buffer.getText(), "one\n");
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 1],
          [0, 2],
        ]);
        assert.deepEqual(marker.getProperties(), { a: "b" });

        buffer.redo();
        assert.equal(
          buffer.getText(),
          `\
one
two
three
four\
`,
        );
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 1],
          [2, 3],
        ]);
        assert.deepEqual(marker.getProperties(), { a: "c" });
      });

      it("skips any later checkpoints when grouping changes", function () {
        buffer.append("one\n");
        const checkpoint = buffer.createCheckpoint();
        buffer.append("two\n");
        const checkpoint2 = buffer.createCheckpoint();
        buffer.append("three");

        buffer.groupChangesSinceCheckpoint(checkpoint);
        assert.equal(buffer.revertToCheckpoint(checkpoint2), false);

        assert.equal(
          buffer.getText(),
          `\
one
two
three\
`,
        );

        buffer.undo();
        assert.equal(buffer.getText(), "one\n");

        buffer.redo();
        assert.equal(
          buffer.getText(),
          `\
one
two
three\
`,
        );
      });

      it("does nothing when no changes have been made since the checkpoint", function () {
        buffer.append("one\n");
        const checkpoint = buffer.createCheckpoint();
        const result = buffer.groupChangesSinceCheckpoint(checkpoint);
        assert.ok(result);
        buffer.undo();
        assert.equal(buffer.getText(), "");
      });

      it("returns false and does nothing when the checkpoint is not in the buffer's history", function () {
        buffer.append("hello\n");
        const checkpoint = buffer.createCheckpoint();
        buffer.undo();
        buffer.append("world");
        const result = buffer.groupChangesSinceCheckpoint(checkpoint);
        assert.ok(!result);
        buffer.undo();
        assert.equal(buffer.getText(), "");
      });
    });

    it("skips checkpoints when undoing", function () {
      buffer.append("hello");
      buffer.createCheckpoint();
      buffer.createCheckpoint();
      buffer.createCheckpoint();
      buffer.undo();
      assert.equal(buffer.getText(), "");
    });

    it("preserves checkpoints across undo and redo", function () {
      buffer.append("a");
      buffer.append("b");
      const checkpoint1 = buffer.createCheckpoint();
      buffer.append("c");
      const checkpoint2 = buffer.createCheckpoint();

      buffer.undo();
      assert.equal(buffer.getText(), "ab");

      buffer.redo();
      assert.equal(buffer.getText(), "abc");

      buffer.append("d");

      assert.equal(buffer.revertToCheckpoint(checkpoint2), true);
      assert.equal(buffer.getText(), "abc");
      assert.equal(buffer.revertToCheckpoint(checkpoint1), true);
      assert.equal(buffer.getText(), "ab");
    });

    it("handles checkpoints created when there have been no changes", function () {
      const checkpoint = buffer.createCheckpoint();
      buffer.undo();
      buffer.append("hello");
      buffer.revertToCheckpoint(checkpoint);
      assert.equal(buffer.getText(), "");
    });

    it("returns false when the checkpoint is not in the buffer's history", function () {
      buffer.append("hello\n");
      const checkpoint = buffer.createCheckpoint();
      buffer.undo();
      buffer.append("world");
      assert.equal(buffer.revertToCheckpoint(checkpoint), false);
      assert.equal(buffer.getText(), "world");
    });

    it("does not allow changes based on checkpoints outside of the current transaction", function () {
      const checkpoint = buffer.createCheckpoint();

      buffer.append("a");

      buffer.transact(function () {
        assert.equal(buffer.revertToCheckpoint(checkpoint), false);
        assert.equal(buffer.getText(), "a");

        buffer.append("b");

        assert.ok(!buffer.groupChangesSinceCheckpoint(checkpoint));
      });

      buffer.undo();
      assert.equal(buffer.getText(), "a");
    });
  });

  describe("::groupLastChanges()", () => {
    it("groups the last two changes into a single transaction", function (t) {
      buffer = createBuffer(t);
      const layer = buffer.addMarkerLayer({ maintainHistory: true });

      buffer.append("a");

      // Group two transactions, ensure before/after markers snapshots are preserved
      const marker = layer.markPosition([0, 0]);
      buffer.transact(() => buffer.append("b"));
      buffer.createCheckpoint();
      buffer.transact(function () {
        buffer.append("ccc");
        marker.setHeadPosition([0, 2]);
      });

      assert.equal(buffer.groupLastChanges(), true);
      buffer.undo();
      assert.deepEqual(marker.getHeadPosition().serialize(), [0, 0]);
      assert.equal(buffer.getText(), "a");
      buffer.redo();
      assert.deepEqual(marker.getHeadPosition().serialize(), [0, 2]);
      buffer.undo();

      // Group two bare changes
      buffer.transact(function () {
        buffer.append("b");
        buffer.createCheckpoint();
        buffer.append("c");
        assert.equal(buffer.groupLastChanges(), true);
        buffer.undo();
        assert.equal(buffer.getText(), "a");
      });

      // Group a transaction with a bare change
      buffer.transact(function () {
        buffer.transact(function () {
          buffer.append("b");
          buffer.append("c");
        });
        buffer.append("d");
        assert.equal(buffer.groupLastChanges(), true);
        buffer.undo();
        assert.equal(buffer.getText(), "a");
      });

      // Group a bare change with a transaction
      buffer.transact(function () {
        buffer.append("b");
        buffer.transact(function () {
          buffer.append("c");
          buffer.append("d");
        });
        assert.equal(buffer.groupLastChanges(), true);
        buffer.undo();
        assert.equal(buffer.getText(), "a");
      });

      // Can't group past the beginning of an open transaction
      buffer.transact(function () {
        assert.equal(buffer.groupLastChanges(), false);
        buffer.append("b");
        assert.equal(buffer.groupLastChanges(), false);
        buffer.append("c");
        assert.equal(buffer.groupLastChanges(), true);
        buffer.undo();
        assert.equal(buffer.getText(), "a");
      });
    });
  });

  describe("::setHistoryProvider(provider)", () => {
    it("replaces the currently active history provider with the passed one", function (t) {
      buffer = createBuffer(t, { text: "" });
      buffer.insert([0, 0], "Lorem ");
      buffer.insert([0, 6], "ipsum ");
      assert.equal(buffer.getText(), "Lorem ipsum ");

      buffer.undo();
      assert.equal(buffer.getText(), "Lorem ");

      buffer.setHistoryProvider(new DefaultHistoryProvider(buffer));
      buffer.undo();
      assert.equal(buffer.getText(), "Lorem ");

      buffer.insert([0, 6], "dolor ");
      assert.equal(buffer.getText(), "Lorem dolor ");

      buffer.undo();
      assert.equal(buffer.getText(), "Lorem ");
    });
  });

  describe("::getHistory(maxEntries) and restoreDefaultHistoryProvider(history)", function () {
    it("returns a base text and the state of the last `maxEntries` entries in the undo and redo stacks", function (t) {
      buffer = createBuffer(t, { text: "" });
      const markerLayer = buffer.addMarkerLayer({ maintainHistory: true });

      buffer.append("Lorem ");
      buffer.append("ipsum ");
      buffer.append("dolor ");
      markerLayer.markPosition([0, 2]);
      const markersSnapshotAtCheckpoint1 = buffer.createMarkerSnapshot();
      const checkpoint1 = buffer.createCheckpoint();
      buffer.append("sit ");
      buffer.append("amet ");
      buffer.append("consecteur ");
      markerLayer.markPosition([0, 4]);
      const markersSnapshotAtCheckpoint2 = buffer.createMarkerSnapshot();
      const checkpoint2 = buffer.createCheckpoint();
      buffer.append("adipiscit ");
      buffer.append("elit ");
      buffer.undo();
      buffer.undo();
      buffer.undo();

      const history = buffer.getHistory(3);
      assert.equal(history.baseText, "Lorem ipsum dolor ");
      assert.equal(history.nextCheckpointId, buffer.createCheckpoint());
      assert.deepEqual(history.undoStack, [
        {
          type: "checkpoint",
          id: checkpoint1,
          markers: markersSnapshotAtCheckpoint1,
        },
        {
          type: "transaction",
          changes: [
            {
              oldStart: { row: 0, column: 18 },
              oldEnd: { row: 0, column: 18 },
              newStart: { row: 0, column: 18 },
              newEnd: { row: 0, column: 22 },
              oldText: "",
              newText: "sit ",
            },
          ],
          markersBefore: markersSnapshotAtCheckpoint1,
          markersAfter: markersSnapshotAtCheckpoint1,
        },
        {
          type: "transaction",
          changes: [
            {
              oldStart: { row: 0, column: 22 },
              oldEnd: { row: 0, column: 22 },
              newStart: { row: 0, column: 22 },
              newEnd: { row: 0, column: 27 },
              oldText: "",
              newText: "amet ",
            },
          ],
          markersBefore: markersSnapshotAtCheckpoint1,
          markersAfter: markersSnapshotAtCheckpoint1,
        },
      ]);
      assert.deepEqual(history.redoStack, [
        {
          type: "transaction",
          changes: [
            {
              oldStart: { row: 0, column: 38 },
              oldEnd: { row: 0, column: 38 },
              newStart: { row: 0, column: 38 },
              newEnd: { row: 0, column: 48 },
              oldText: "",
              newText: "adipiscit ",
            },
          ],
          markersBefore: markersSnapshotAtCheckpoint2,
          markersAfter: markersSnapshotAtCheckpoint2,
        },
        {
          type: "checkpoint",
          id: checkpoint2,
          markers: markersSnapshotAtCheckpoint2,
        },
        {
          type: "transaction",
          changes: [
            {
              oldStart: { row: 0, column: 27 },
              oldEnd: { row: 0, column: 27 },
              newStart: { row: 0, column: 27 },
              newEnd: { row: 0, column: 38 },
              oldText: "",
              newText: "consecteur ",
            },
          ],
          markersBefore: markersSnapshotAtCheckpoint1,
          markersAfter: markersSnapshotAtCheckpoint1,
        },
      ]);

      buffer.createCheckpoint();
      buffer.append("x");
      buffer.undo();
      buffer.clearUndoStack();

      assert.notDeepEqual(buffer.getHistory(), history);
      buffer.restoreDefaultHistoryProvider(history);
      assert.deepEqual(buffer.getHistory(), history);
    });

    it("throws an error when called within a transaction", function (t) {
      buffer = createBuffer(t);
      assert.throws(() => buffer.transact(() => buffer.getHistory(3)));
    });
  });
});
