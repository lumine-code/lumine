const { TextPatch: Patch } = require("../../text/model/text-model");
const { Checkpoint, Transaction } = require("./entries");
const { INLINE_TEXT_LIMIT } = require("../serialized-text");

function serializePatch(patch, options) {
  return options.textSnapshots || patch.coordinateMap || patch.getTextSize() > INLINE_TEXT_LIMIT
    ? patch.serializeSnapshot(options.textSnapshots === true)
    : patch.serialize().toString("base64");
}

function deserializePatch(value) {
  return Patch.deserialize(value?.version === 3 ? value : Buffer.from(value, "base64"));
}

function serializeStack(stack, options, markers) {
  const result = [];
  for (let entry of stack) {
    switch (entry.constructor) {
      case Checkpoint:
        result.push({
          type: "checkpoint",
          id: entry.id,
          snapshot: markers?.write(entry.snapshot),
          isBarrier: entry.isBarrier,
        });
        break;
      case Transaction:
        result.push({
          type: "transaction",
          markerSnapshotBefore: markers?.write(entry.markerSnapshotBefore),
          markerSnapshotAfter: markers?.write(entry.markerSnapshotAfter),
          patch: serializePatch(entry.patch, options),
        });
        break;
      case Patch:
        result.push({
          type: "patch",
          data: serializePatch(entry, options),
        });
        break;
      default:
        throw new Error(
          `Unexpected undoStack entry type during serialization: ${entry.constructor.name}`,
        );
    }
  }
  return result;
}

function deserializeStack(stack, readMarkers) {
  let result = [];
  for (let entry of stack) {
    switch (entry.type) {
      case "checkpoint":
        result.push(new Checkpoint(entry.id, readMarkers(entry.snapshot), entry.isBarrier));
        break;
      case "transaction":
        result.push(
          new Transaction(
            readMarkers(entry.markerSnapshotBefore),
            deserializePatch(entry.patch),
            readMarkers(entry.markerSnapshotAfter),
          ),
        );
        break;
      case "patch":
        result.push(deserializePatch(entry.data));
        break;
      default:
        throw new Error(`Unexpected undoStack entry type during deserialization: ${entry.type}`);
    }
  }
  return result;
}

module.exports = { serializeStack, deserializeStack };
