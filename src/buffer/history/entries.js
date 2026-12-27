const { TextPatch: Patch } = require("../../text/model/text-model");

class Checkpoint {
  constructor(id, snapshot, isBarrier) {
    this.id = id;
    this.snapshot = snapshot;
    this.isBarrier = isBarrier;
    if (this.snapshot == null) {
      global.lumine?.assert(false, "Checkpoint created without snapshot");
      this.snapshot = {};
    }
  }
}

class Transaction {
  constructor(markerSnapshotBefore, patch, markerSnapshotAfter, groupingInterval = 0) {
    this.markerSnapshotBefore = markerSnapshotBefore;
    this.patch = patch;
    this.markerSnapshotAfter = markerSnapshotAfter;
    this.groupingInterval = groupingInterval;
    this.timestamp = Date.now();
  }

  shouldGroupWith(previousTransaction) {
    const timeBetweenTransactions = this.timestamp - previousTransaction.timestamp;
    return (
      timeBetweenTransactions <
      Math.min(this.groupingInterval, previousTransaction.groupingInterval)
    );
  }

  groupWith(previousTransaction) {
    return new Transaction(
      previousTransaction.markerSnapshotBefore,
      Patch.compose([previousTransaction.patch, this.patch]),
      this.markerSnapshotAfter,
      this.groupingInterval,
    );
  }
}

module.exports = { Checkpoint, Transaction };
