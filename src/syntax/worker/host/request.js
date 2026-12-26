"use strict";

const waitWithSignal = require("../../../base/wait-with-signal");

function aborted(message = "Syntax snapshot is obsolete") {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function waitFor(promise, signal) {
  return waitWithSignal(promise, signal, (reason) => {
    throw reason ?? aborted();
  });
}

// Every stream packet and the final reply belong to the same live revision.
// Unregister the job before aborting it so its callbacks cannot retire it twice.
function beginQuery(host, session, operation, data, { signal, emit }) {
  const controller = new AbortController();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const revision = session.revision,
    generation = session.generation,
    mode = session.mode;
  const useQueryEpoch = operation === "view" || operation === "points";
  const queryEpoch = useQueryEpoch ? mode?.getSyntaxRequestEpoch?.() : null;
  if (data.revision !== undefined && data.revision !== revision) throw aborted();
  session.jobs.add(controller);
  if (operation === "analyze") host.configurationJobs.add(controller);
  const current = () => {
    combined.throwIfAborted();
    if (
      host.sessions.get(session.id) !== session ||
      session.revision !== revision ||
      session.generation !== generation ||
      session.mode !== mode ||
      (useQueryEpoch && mode?.getSyntaxRequestEpoch?.() !== queryEpoch)
    )
      throw aborted();
  };
  if (emit) {
    const deliver = emit;
    emit = (...args) => {
      current();
      // Session invalidation must release a paused stream even if its
      // consumer has not acknowledged the last packet yet.
      return waitFor(deliver(...args), combined);
    };
  }
  return {
    revision,
    generation,
    mode,
    current,
    signal: combined,
    emit,
    dispose() {
      session.jobs.delete(controller);
      if (operation === "analyze") host.configurationJobs.delete(controller);
      controller.abort(aborted("Syntax analysis finished"));
    },
  };
}

module.exports = { aborted, waitFor, beginQuery };
