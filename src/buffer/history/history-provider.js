const { TextPatch: Patch } = require("../../text/model/text-model");
const markerHistory = require("../markers/marker-history-serialization");
const { Checkpoint, Transaction } = require("./entries");
const { serializeStack, deserializeStack } = require("./serialization");
const {
  snapshotFromCheckpoint,
  snapshotFromTransaction,
  entryFromSnapshot,
} = require("./snapshot");

const SerializationVersion = 8;

// Manages undo/redo for {@link TextBuffer}
class DefaultHistoryProvider {
  constructor(buffer) {
    this.buffer = buffer;
    this.maxUndoEntries = this.buffer.maxUndoEntries;
    this.nextCheckpointId = 1;
    this.undoStack = [];
    this.redoStack = [];
  }

  createCheckpoint(options) {
    const checkpoint = new Checkpoint(
      this.nextCheckpointId++,
      options?.markers,
      options?.isBarrier,
    );
    this.undoStack.push(checkpoint);
    return checkpoint.id;
  }

  groupChangesSinceCheckpoint(checkpointId, options) {
    const deleteCheckpoint = options?.deleteCheckpoint ?? false;
    const markerSnapshotAfter = options?.markers;
    let checkpointIndex = null;
    let markerSnapshotBefore = null;
    const patchesSinceCheckpoint = [];

    for (let i = this.undoStack.length - 1; i >= 0; i--) {
      const entry = this.undoStack[i];
      if (checkpointIndex != null) {
        break;
      }

      switch (entry.constructor) {
        case Checkpoint:
          if (entry.id === checkpointId) {
            checkpointIndex = i;
            markerSnapshotBefore = entry.snapshot;
          } else if (entry.isBarrier) {
            return false;
          }
          break;
        case Transaction:
          patchesSinceCheckpoint.unshift(entry.patch);
          break;
        case Patch:
          patchesSinceCheckpoint.unshift(entry);
          break;
        default:
          throw new Error(`Unexpected undo stack entry type: ${entry.constructor.name}`);
      }
    }

    if (checkpointIndex != null) {
      const composedPatches = Patch.compose(patchesSinceCheckpoint);
      if (options?.coordinateMap) composedPatches.coordinateMap = options.coordinateMap;
      if (patchesSinceCheckpoint.length > 0) {
        this.undoStack.splice(checkpointIndex + 1);
        this.undoStack.push(
          new Transaction(markerSnapshotBefore, composedPatches, markerSnapshotAfter),
        );
      }
      if (deleteCheckpoint) {
        this.undoStack.splice(checkpointIndex, 1);
      }
      // Internal transaction completion only needs the grouped history entry.
      // Public callers retain the existing materialized-change return value.
      return options?.returnChanges === false ? true : composedPatches.getChanges();
    } else {
      return false;
    }
  }

  getChangesSinceCheckpoint(checkpointId) {
    let checkpointIndex = null;
    const patchesSinceCheckpoint = [];

    for (let i = this.undoStack.length - 1; i >= 0; i--) {
      const entry = this.undoStack[i];
      if (checkpointIndex != null) {
        break;
      }

      switch (entry.constructor) {
        case Checkpoint:
          if (entry.id === checkpointId) {
            checkpointIndex = i;
          }
          break;
        case Transaction:
          patchesSinceCheckpoint.unshift(entry.patch);
          break;
        case Patch:
          patchesSinceCheckpoint.unshift(entry);
          break;
        default:
          throw new Error(`Unexpected undo stack entry type: ${entry.constructor.name}`);
      }
    }

    if (checkpointIndex != null) {
      return Patch.compose(patchesSinceCheckpoint).getChanges();
    } else {
      return null;
    }
  }

  groupLastChanges() {
    let markerSnapshotAfter = null;
    let markerSnapshotBefore = null;
    let previousTransaction = null;
    const patchesSinceCheckpoint = [];

    for (let i = this.undoStack.length - 1; i >= 0; i--) {
      const entry = this.undoStack[i];
      switch (entry.constructor) {
        case Checkpoint:
          if (entry.isBarrier) {
            return false;
          }
          break;
        case Transaction:
          if (patchesSinceCheckpoint.length === 0) {
            ({ markerSnapshotAfter } = entry);
          } else if (patchesSinceCheckpoint.length === 1) {
            ({ markerSnapshotBefore } = entry);
            previousTransaction = entry;
          }
          patchesSinceCheckpoint.unshift(entry.patch);
          break;
        case Patch:
          patchesSinceCheckpoint.unshift(entry);
          break;
        default:
          throw new Error(`Unexpected undo stack entry type: ${entry.constructor.name}`);
      }

      if (patchesSinceCheckpoint.length === 2) {
        const composedPatch = Patch.compose(patchesSinceCheckpoint);
        this.undoStack.splice(i);
        const grouped = new Transaction(
          markerSnapshotBefore,
          composedPatch,
          markerSnapshotAfter,
          previousTransaction?.groupingInterval ?? 0,
        );
        // A follow-up adjustment belongs to the triggering edit's undo window;
        // its completion time must neither close nor extend that window.
        if (previousTransaction) grouped.timestamp = previousTransaction.timestamp;
        this.undoStack.push(grouped);
        return true;
      }
    }
  }

  enforceUndoStackSizeLimit() {
    if (this.undoStack.length > this.maxUndoEntries) {
      this.undoStack.splice(0, this.undoStack.length - this.maxUndoEntries);
    }
    // This runs only after the outer transaction releases its rollback
    // checkpoint. A caller may still need the text and marker changes
    // from an explicit checkpoint, including one created on a prior edit.
    if (
      this.buffer.checkpointHistoryOnly &&
      this.undoStack.length &&
      !(this.undoStack[0] instanceof Checkpoint)
    ) {
      const first = this.undoStack.findIndex((entry) => entry instanceof Checkpoint);
      if (first === -1) this.undoStack.length = 0;
      else this.undoStack.splice(0, first);
    }
  }

  applyGroupingInterval(groupingInterval) {
    const topEntry = this.undoStack[this.undoStack.length - 1];
    const previousEntry = this.undoStack[this.undoStack.length - 2];

    if (topEntry instanceof Transaction) {
      topEntry.groupingInterval = groupingInterval;
    } else {
      return;
    }

    if (groupingInterval === 0) {
      return;
    }

    if (previousEntry instanceof Transaction && topEntry.shouldGroupWith(previousEntry)) {
      this.undoStack.splice(this.undoStack.length - 2, 2, topEntry.groupWith(previousEntry));
    }
  }

  pushPatch(patch) {
    this.undoStack.push(patch);
    this.clearRedoStack();
  }

  undo() {
    let snapshotBelow = null;
    let patch = null;
    let spliceIndex = null;

    for (let i = this.undoStack.length - 1; i >= 0; i--) {
      const entry = this.undoStack[i];
      if (spliceIndex != null) {
        break;
      }

      switch (entry.constructor) {
        case Checkpoint:
          if (entry.isBarrier) {
            return false;
          }
          break;
        case Transaction:
          snapshotBelow = entry.markerSnapshotBefore;
          patch = entry.patch.invert();
          spliceIndex = i;
          break;
        case Patch:
          patch = entry.invert();
          spliceIndex = i;
          break;
        default:
          throw new Error(
            `Unexpected entry type when popping undoStack: ${entry.constructor.name}`,
          );
      }
    }

    if (spliceIndex != null) {
      // This feels strange, but what it actually does is remove N elements
      // from the undo stack in place (as is expected)… and then the `reverse`
      // is applied to the items that were removed from the stack. That's
      // appropriate, since they're suppopsed to flip their order when going
      // onto the redo stack.
      this.redoStack.push(...(this.undoStack.splice(spliceIndex).reverse() || []));
      return {
        textUpdates: patch.getChanges(),
        markers: snapshotBelow,
      };
    } else {
      return false;
    }
  }

  redo() {
    let snapshotBelow = null;
    let patch = null;
    let spliceIndex = null;

    for (let i = this.redoStack.length - 1; i >= 0; i--) {
      const entry = this.redoStack[i];
      if (spliceIndex != null) {
        break;
      }

      switch (entry.constructor) {
        case Checkpoint:
          if (entry.isBarrier) {
            throw new Error("Invalid redo stack state");
          }
          break;
        case Transaction:
          snapshotBelow = entry.markerSnapshotAfter;
          ({ patch } = entry);
          spliceIndex = i;
          break;
        case Patch:
          patch = entry;
          spliceIndex = i;
          break;
        default:
          throw new Error(
            `Unexpected entry type when popping redoStack: ${entry.constructor.name}`,
          );
      }
    }

    while (this.redoStack[spliceIndex - 1] instanceof Checkpoint) {
      spliceIndex--;
    }

    if (spliceIndex != null) {
      // This feels strange, but what it actually does is remove N elements
      // from the redo stack in place (as is expected)… and then the `reverse`
      // is applied to the items that were removed from the stack. That's
      // appropriate, since they're suppopsed to flip their order when going
      // onto the undo stack.
      this.undoStack.push(...(this.redoStack.splice(spliceIndex).reverse() || []));
      return {
        textUpdates: patch.getChanges(),
        markers: snapshotBelow,
      };
    } else {
      return false;
    }
  }

  revertToCheckpoint(checkpointId) {
    let snapshotBelow = null;
    let spliceIndex = null;
    const patchesSinceCheckpoint = [];

    for (let i = this.undoStack.length - 1; i >= 0; i--) {
      const entry = this.undoStack[i];
      if (spliceIndex != null) {
        break;
      }

      switch (entry.constructor) {
        case Checkpoint:
          if (entry.id === checkpointId) {
            snapshotBelow = entry.snapshot;
            spliceIndex = i;
          } else if (entry.isBarrier) {
            return false;
          }
          break;
        case Transaction:
          patchesSinceCheckpoint.push(entry.patch.invert());
          break;
        default:
          patchesSinceCheckpoint.push(entry.invert());
      }
    }

    if (spliceIndex != null) {
      this.undoStack.splice(spliceIndex);
      return {
        textUpdates: Patch.compose(patchesSinceCheckpoint).getChanges(),
        markers: snapshotBelow,
      };
    } else {
      return false;
    }
  }

  clear() {
    this.clearUndoStack();
    this.clearRedoStack();
  }

  clearUndoStack() {
    this.undoStack.length = 0;
  }

  clearRedoStack() {
    this.redoStack.length = 0;
  }

  toString() {
    let output = "";
    for (let entry of this.undoStack) {
      switch (entry.constructor) {
        case Checkpoint:
          output += "Checkpoint, ";
          break;
        case Transaction:
          output += "Transaction, ";
          break;
        case Patch:
          output += "Patch, ";
          break;
        default:
          output += `Unknown {${JSON.stringify(entry)}}, `;
      }
    }
    return "[" + output.slice(0, -2) + "]";
  }

  serialize(options) {
    const markers = options.markerLayers ? markerHistory.createWriter(this.buffer) : null;
    return {
      version: SerializationVersion,
      nextCheckpointId: this.nextCheckpointId,
      undoStack: serializeStack(this.undoStack, options, markers),
      redoStack: serializeStack(this.redoStack, options, markers),
      markerTables: markers?.tables,
      maxUndoEntries: this.maxUndoEntries,
    };
  }

  deserialize(state) {
    if (state.version !== SerializationVersion && state.version !== 7) return;
    const readMarkers =
      state.version === 7
        ? markerHistory.createLegacyReader()
        : markerHistory.createReader(state.markerTables);
    const undoStack = deserializeStack(state.undoStack, readMarkers);
    const redoStack = deserializeStack(state.redoStack, readMarkers);
    this.nextCheckpointId = state.nextCheckpointId;
    this.maxUndoEntries = state.maxUndoEntries;
    this.undoStack = undoStack;
    this.redoStack = redoStack;
  }

  getSnapshot(maxEntries) {
    let entry;
    const undoStackPatches = [];
    const undoStack = [];
    for (let i = this.undoStack.length - 1; i >= 0; i--) {
      entry = this.undoStack[i];
      switch (entry.constructor) {
        case Checkpoint:
          undoStack.unshift(snapshotFromCheckpoint(entry));
          break;
        case Transaction:
          undoStack.unshift(snapshotFromTransaction(entry));
          undoStackPatches.unshift(entry.patch);
          break;
      }

      if (undoStack.length === maxEntries) {
        break;
      }
    }

    const redoStack = [];
    for (let j = this.redoStack.length - 1; j >= 0; j--) {
      entry = this.redoStack[j];
      switch (entry.constructor) {
        case Checkpoint:
          redoStack.unshift(snapshotFromCheckpoint(entry));
          break;
        case Transaction:
          redoStack.unshift(snapshotFromTransaction(entry));
          break;
      }

      if (redoStack.length === maxEntries) {
        break;
      }
    }

    return {
      nextCheckpointId: this.nextCheckpointId,
      undoPatch: Patch.compose(undoStackPatches).invert(),
      undoStack,
      redoStack,
    };
  }

  restoreFromSnapshot({ nextCheckpointId, undoStack, redoStack }) {
    const restoredUndo = undoStack.map(entryFromSnapshot);
    const restoredRedo = redoStack.map(entryFromSnapshot);
    this.nextCheckpointId = nextCheckpointId;
    this.undoStack = restoredUndo;
    this.redoStack = restoredRedo;
    return restoredRedo;
  }

  /**
   * @category Private
   */

  getCheckpointIndex(checkpointId) {
    for (let i = this.undoStack.length - 1; i >= 0; i--) {
      const entry = this.undoStack[i];
      if (entry instanceof Checkpoint && entry.id === checkpointId) {
        return i;
      }
    }
    return null;
  }
}

module.exports = DefaultHistoryProvider;
