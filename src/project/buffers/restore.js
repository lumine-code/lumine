"use strict";

const TextBuffer = require("../../buffer/text-buffer");

async function restoreBuffers(project, state, options, assertCurrent) {
  const { preserveRetainedBuffers = false } = options;
  const loads = project.loadPromisesByPath;
  let cancelled = false;
  const checkCurrent = () => {
    try {
      assertCurrent();
      if (!project.isAlive() || project.loadPromisesByPath !== loads) {
        throw Object.assign(new Error("Project restoration was cancelled"), {
          code: "ABORT_ERR",
        });
      }
    } catch (error) {
      cancelled = true;
      throw error;
    }
  };
  checkCurrent();

  // Buffer reads can finish after reset replaces this bookkeeping. Keep each
  // restoration's metadata local until its buffers can be adopted together.
  const retiredBufferIDs = new Set();
  const retiredBufferPaths = new Set();
  const restoredBufferAliases = new Map();
  const retainedBuffers = new Set(
    preserveRetainedBuffers ? project.buffers.filter((buffer) => buffer.isRetained()) : [],
  );
  const ownedBuffers = new Set();
  const cleanupFailures = [];
  const disposeOwnedBuffer = (buffer) => {
    ownedBuffers.delete(buffer);
    // A listener can open a document while another grammar is still being
    // registered. The editor now owns that draft, even if the batch fails.
    if (buffer.isRetained?.()) return;
    try {
      buffer.destroy();
    } catch (error) {
      cleanupFailures.push(error);
    }
  };
  let abandoned = false;
  let adopted = false;

  const handleBufferState = (bufferState) => {
    // Docks remain in this window when only the center follows the project.
    // Their live buffers take precedence over copies from the saved session.
    const retained = project.bufferIndex.retainedFor(bufferState, retainedBuffers);
    if (retained) {
      restoredBufferAliases.set(bufferState.id, { buffer: retained, state: bufferState });
      return Promise.resolve(retained);
    }
    // A clean file that disappeared should stay closed. A dirty file may
    // contain the only copy of a draft. Leave the saved snapshot reusable.
    return TextBuffer.deserialize({
      ...bufferState,
      mustExist:
        bufferState.fileState === "unmodified" && bufferState.digestWhenLastPersisted !== false,
      fileWatchClient: project.fileWatchClient,
    }).then(
      (buffer) => {
        // Unsupported serialized versions intentionally produce no buffer.
        if (!buffer) {
          if (!abandoned && !cancelled) checkCurrent();
          return buffer;
        }
        // Another read may have cancelled the aggregate before this one
        // finishes. Such a buffer never belonged to the current project.
        if (abandoned || cancelled) {
          disposeOwnedBuffer(buffer);
          return null;
        }
        ownedBuffers.add(buffer);
        checkCurrent();
        return buffer;
      },
      () => {
        if (abandoned || cancelled) return null;
        checkCurrent();
        retiredBufferIDs.add(bufferState.id);
        retiredBufferPaths.add(bufferState.filePath);
        return null;
      },
    );
  };

  const bufferPromises = [];
  try {
    for (let bufferState of state.buffers) {
      checkCurrent();
      bufferPromises.push(handleBufferState(bufferState));
    }
    const buffers = await Promise.all(bufferPromises);
    // Disk reads can run during startup resource discovery. Choose the
    // language once, after every installed grammar and setting can compete.
    const startup = ownedBuffers.size > 0 && project.packageManager.getPendingInitialActivation();
    if (startup) await startup;
    checkCurrent();
    project.buffers = [...retainedBuffers, ...buffers];
    for (const buffer of project.buffers) {
      if (retainedBuffers.has(buffer)) continue;
      checkCurrent();
      project.initializeBuffer(buffer, true, checkCurrent);
    }
    checkCurrent();
    // Registration can fail after indexing all incoming documents. Own the
    // entire batch until every grammar and path subscription is in place.
    project.retiredBufferIDs = retiredBufferIDs;
    project.retiredBufferPaths = retiredBufferPaths;
    project.restoredBufferAliases = restoredBufferAliases;
    adopted = true;
    project.setPaths(state.paths || [], { mustExist: true, exact: true });
    checkCurrent();
  } catch (error) {
    if (cancelled || !adopted) {
      abandoned = true;
      for (const buffer of ownedBuffers) disposeOwnedBuffer(buffer);
      // Every started read still owns its eventual result. Observe late
      // completions and their cleanup before this aggregate releases ownership.
      await Promise.allSettled(bufferPromises);
      for (const buffer of ownedBuffers) disposeOwnedBuffer(buffer);
      if (cleanupFailures.length > 0) {
        throw new AggregateError(
          [error, ...cleanupFailures],
          "Unable to cancel project restoration and dispose its buffers",
          { cause: error },
        );
      }
    }
    throw error;
  } finally {
    ownedBuffers.clear();
  }
}

module.exports = restoreBuffers;
