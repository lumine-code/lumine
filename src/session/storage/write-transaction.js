"use strict";

// Only a failed BEGIN may yield. Keep the read/check, write and commit
// synchronous on the owning connection. Never hold a SQLite transaction
// across a promise, or retry a callback after a partial publication.
function writeTransaction(db, body, resume, committed) {
  function run() {
    let value;
    try {
      value = body();
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original error if the connection also became unusable.
      }
      throw error;
    }
    committed?.();
    return value;
  }

  // Background operations supply a liveness check. Explicit synchronous
  // callers retain the connection's ordinary busy handler.
  const policy = resume && db.prepare("PRAGMA busy_timeout");
  const timeout = policy && policy.get().timeout;
  if (timeout) {
    const deadline = performance.now() + timeout;
    const busy = tryBeginUpdate(db, timeout);
    if (busy) return retry(busy, deadline);
  } else db.exec("BEGIN IMMEDIATE");
  return run();

  async function retry(busy, deadline) {
    let delay = 1;
    while (busy) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw busy;
      await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
      resume();
      // Respect any new busy policy without extending the original deadline.
      const current = policy.get().timeout;
      if (!current) {
        db.exec("BEGIN IMMEDIATE");
        break;
      }
      busy = tryBeginUpdate(db, current);
      delay = Math.min(delay * 2, 16);
    }
    return run();
  }
}

// An ordinary SQLite busy handler sleeps on the calling thread. Probe once
// without that sleep and restore this connection's policy before returning
// to the event loop, including on failure.
function tryBeginUpdate(db, timeout) {
  const restore = "PRAGMA busy_timeout = " + timeout;
  db.exec("PRAGMA busy_timeout = 0");
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    db.exec(restore);
    if ((error.errcode & 0xff) === 5) return error; // SQLITE_BUSY
    throw error;
  }
  try {
    db.exec(restore);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

module.exports = writeTransaction;
