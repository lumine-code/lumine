const { Checkpoint, Transaction } = require("./entries");
const { patchFromChanges } = require("../text-changes");

function snapshotFromCheckpoint(checkpoint) {
  return {
    type: "checkpoint",
    id: checkpoint.id,
    markers: checkpoint.snapshot,
  };
}

function checkpointFromSnapshot({ id, markers }) {
  return new Checkpoint(id, markers, false);
}

function snapshotFromTransaction(transaction) {
  const changes = [];
  const iterable = transaction.patch.getChanges();
  for (let i = 0; i < iterable.length; i++) {
    const change = iterable[i];
    const item = {
      oldStart: change.oldStart,
      oldEnd: change.oldEnd,
      newStart: change.newStart,
      newEnd: change.newEnd,
      get oldText() {
        return change.oldText;
      },
      get newText() {
        return change.newText;
      },
    };
    Object.defineProperties(item, {
      oldTextSource: { value: change.oldTextSource },
      newTextSource: { value: change.newTextSource },
    });
    changes.push(item);
  }

  return {
    type: "transaction",
    changes,
    ...(transaction.patch.coordinateMap ? { coordinateMap: transaction.patch.coordinateMap } : {}),
    markersBefore: transaction.markerSnapshotBefore,
    markersAfter: transaction.markerSnapshotAfter,
  };
}

function transactionFromSnapshot({ changes, coordinateMap, markersBefore, markersAfter }) {
  const patch = patchFromChanges(changes);
  patch.coordinateMap = coordinateMap;
  return new Transaction(markersBefore, patch, markersAfter);
}

function entryFromSnapshot(entry) {
  switch (entry.type) {
    case "transaction":
      return transactionFromSnapshot(entry);
    case "checkpoint":
      return checkpointFromSnapshot(entry);
    default:
      throw new Error(`Unknown history snapshot entry: ${entry.type}`);
  }
}

module.exports = { snapshotFromCheckpoint, snapshotFromTransaction, entryFromSnapshot };
