const path = require("node:path");
const fs = require("node:fs");
const { Disposable } = require("@lumine-code/event-kit");

const MAX_PREPARATION_PASSES = 4;

function relativeWithin(parent, candidate) {
  if (candidate === parent) return "";
  const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return candidate.startsWith(prefix) ? candidate.slice(prefix.length) : null;
}

function canonicalPath(value) {
  const resolved = path.resolve(value);
  let current = resolved;
  const missing = [];
  while (true) {
    try {
      return path.join(fs.realpathSync.native(current), ...missing);
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

function normalizeMoves(moves) {
  if (!Array.isArray(moves)) throw new TypeError("File moves must be an array");
  return moves.map(({ oldPath, newPath, isDirectory = false }) => {
    if (typeof oldPath !== "string" || !oldPath || typeof newPath !== "string" || !newPath) {
      throw new TypeError("A file move requires oldPath and newPath");
    }
    return { oldPath: path.resolve(oldPath), newPath: path.resolve(newPath), isDirectory };
  });
}

function movedPath(filePath, moves) {
  let target = filePath;
  for (const move of moves) {
    const relative = relativeWithin(move.oldPath, target);
    if (relative === "" || (move.isDirectory && relative !== null)) {
      target = relative ? path.join(move.newPath, relative) : move.newPath;
    }
  }
  return target;
}

function includesPath(parent, candidate, isDirectory) {
  return parent === candidate || (isDirectory && relativeWithin(parent, candidate) !== null);
}

function moveTouchesPath({ oldPath, newPath, isDirectory }, candidate) {
  return (
    includesPath(oldPath, candidate, isDirectory) || includesPath(newPath, candidate, isDirectory)
  );
}

function preparedSourcePath(filePath, requested, planned) {
  for (let index = 0; index < requested.length; index++) {
    const { oldPath, isDirectory } = requested[index];
    const relative = relativeWithin(oldPath, filePath);
    if (relative === "" || (isDirectory && relative !== null)) {
      return relative ? path.join(planned[index].oldPath, relative) : planned[index].oldPath;
    }
  }
  return filePath;
}

module.exports = class FileDocumentRegistry {
  #moves = new Set();

  constructor() {
    this.documents = new Map();
  }

  register(descriptor) {
    if (
      !descriptor?.owner ||
      typeof descriptor.getPath !== "function" ||
      typeof descriptor.setPath !== "function"
    ) {
      throw new TypeError("A file document requires owner, getPath and setPath");
    }
    let entry = this.documents.get(descriptor.owner);
    if (!entry) {
      entry = { descriptor, refs: 0 };
      this.documents.set(descriptor.owner, entry);
    }
    entry.refs++;
    return new Disposable(() => {
      if (--entry.refs === 0 && this.documents.get(descriptor.owner) === entry) {
        this.documents.delete(descriptor.owner);
      }
    });
  }

  #affectedDocuments(planned, resolve) {
    const all = [...this.documents.values()].flatMap((entry) => {
      const current = entry.descriptor.getPath();
      if (!current) return [];
      const filePath = path.resolve(current);
      return [{ entry, filePath, original: resolve(filePath) }];
    });
    const affected = all.filter(({ original }) => movedPath(original, planned) !== original);
    const affectedEntries = new Set(affected.map(({ entry }) => entry));
    const unaffectedPaths = new Set(
      all.filter(({ entry }) => !affectedEntries.has(entry)).map(({ original }) => original),
    );
    const destinations = new Map();
    for (const { original } of affected) {
      const target = resolve(movedPath(original, planned));
      if (
        (destinations.has(target) && destinations.get(target) !== original) ||
        unaffectedPaths.has(target)
      ) {
        throw new Error(`Cannot move a document onto another open document: ${target}`);
      }
      destinations.set(target, original);
    }
    return affected;
  }

  getPendingFileMoves(filePath) {
    if (this.#moves.size === 0) return [];
    const requestedPath = path.resolve(filePath);
    let resolved = requestedPath;
    try {
      resolved = canonicalPath(requestedPath);
    } catch (error) {
      // An inaccessible open may still match the move's original spelling.
      // Looking up an alias must not make unrelated moves depend on that open.
      if (typeof error?.code !== "string") throw error;
    }
    const pending = [];
    for (const { paths, token, spellings } of this.#moves) {
      const prepared = spellings.get(requestedPath);
      if (
        paths.some(
          (move) =>
            moveTouchesPath(move, requestedPath) ||
            moveTouchesPath(move, resolved) ||
            (prepared !== undefined && moveTouchesPath(move, prepared)),
        )
      ) {
        if (!spellings.has(requestedPath)) spellings.set(requestedPath, resolved);
        pending.push(token);
      }
    }
    return pending;
  }

  beginFileMove(plannedRenames) {
    const requested = normalizeMoves(plannedRenames);
    const spellings = new Map();
    const resolve = (filePath) => {
      if (!spellings.has(filePath)) spellings.set(filePath, canonicalPath(filePath));
      return spellings.get(filePath);
    };
    const planned = requested.map((move) => ({ ...move, oldPath: resolve(move.oldPath) }));
    const directorySources = planned
      .filter(({ isDirectory }) => isDirectory)
      .map(({ oldPath }) => oldPath);
    const paths = [
      ...requested,
      ...planned.map((move) => ({ ...move, newPath: resolve(move.newPath) })),
    ];
    let affected = this.#affectedDocuments(planned, resolve);
    const begun = new Map();
    const ready = Promise.withResolvers();
    const settled = Promise.withResolvers();
    ready.promise.catch(() => {});
    settled.promise.catch(() => {});
    let confirmed = [];
    let completion;
    let releasePromise;
    const releaseBegun = () => {
      if (releasePromise) return releasePromise;
      releasePromise = (async () => {
        const failures = [];
        for (const [owner, descriptor] of begun) {
          if (!this.documents.has(owner)) continue;
          try {
            await descriptor.endFileOperation?.();
          } catch (error) {
            failures.push(error);
          }
        }
        return failures;
      })();
      return releasePromise;
    };

    const prepare = async () => {
      for (let pass = 0; pass < MAX_PREPARATION_PASSES; pass++) {
        const beginnings = [];
        for (const { entry, original } of affected) {
          const descriptor = entry.descriptor;
          if (begun.has(descriptor.owner) || this.documents.get(descriptor.owner) !== entry)
            continue;
          begun.set(descriptor.owner, descriptor);
          try {
            const movesParentDirectory = directorySources.some(
              (directory) => relativeWithin(directory, original) !== null,
            );
            beginnings.push(
              Promise.resolve(descriptor.beginFileOperation?.({ movesParentDirectory })),
            );
          } catch (error) {
            beginnings.push(Promise.reject(error));
            break;
          }
        }
        const failures = (await Promise.allSettled(beginnings))
          .filter(({ status }) => status === "rejected")
          .map(({ reason }) => reason);
        if (record.disposalError) throw record.disposalError;
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1)
          throw new AggregateError(failures, "Unable to prepare moved documents");

        // A new document can finish opening while another owner prepares.
        // Take its guard before giving the disk worker permission to start.
        affected = this.#affectedDocuments(planned, resolve);
        if (affected.every(({ entry }) => begun.has(entry.descriptor.owner))) return;
      }
      throw new Error("Document ownership kept changing while preparing the move");
    };

    const token = Object.freeze({
      ready: ready.promise,
      settled: settled.promise,
      // Resolve an intent captured while the move was pending. A new owner of
      // the old spelling after readiness is an independent document.
      remapPath(filePath) {
        const originalPath = path.resolve(filePath);
        const source = preparedSourcePath(originalPath, requested, planned);
        const original = spellings.get(source) ?? source;
        const target = movedPath(original, confirmed);
        return target === original ? filePath : target;
      },
      complete: (confirmedRenames = []) => {
        if (completion) return completion;
        completion = (async () => {
          const failures = [];
          await ready.promise;
          if (record.disposalError) throw record.disposalError;
          try {
            confirmed = normalizeMoves(confirmedRenames).map((move) => {
              // The source may no longer exist. Resolve its spelling using the
              // pre-operation snapshot, including children of planned directory moves.
              return { ...move, oldPath: preparedSourcePath(move.oldPath, requested, planned) };
            });
            for (const { entry, filePath, original } of affected) {
              const descriptor = entry.descriptor;
              if (this.documents.get(descriptor.owner) !== entry) continue;
              const target = movedPath(original, confirmed);
              if (target !== original) {
                try {
                  const current = descriptor.getPath();
                  if (
                    current &&
                    (path.resolve(current) === filePath || canonicalPath(current) === original)
                  )
                    await descriptor.setPath(target);
                } catch (error) {
                  failures.push(error);
                }
              }
            }
          } finally {
            failures.push(...(await releaseBegun()));
          }
          if (failures.length)
            throw new AggregateError(failures, "Unable to update moved documents");
        })();
        void completion.then(
          () => {
            this.#moves.delete(record);
            settled.resolve();
          },
          (error) => {
            this.#moves.delete(record);
            settled.reject(error);
          },
        );
        return completion;
      },
    });
    const record = {
      paths,
      token,
      spellings,
      disposalError: null,
      retire(error) {
        this.disposalError = error;
        ready.reject(error);
        settled.reject(error);
      },
    };
    this.#moves.add(record);
    void prepare().then(ready.resolve, async (error) => {
      const releaseFailures = await releaseBegun();
      const failure = releaseFailures.length
        ? new AggregateError([error, ...releaseFailures], "Unable to prepare moved documents", {
            cause: error,
          })
        : error;
      this.#moves.delete(record);
      ready.reject(failure);
      settled.reject(failure);
    });
    return token;
  }

  dispose() {
    this.documents.clear();
    if (this.#moves.size === 0) return;
    const error = Object.assign(new Error("File document registry was disposed"), {
      code: "ABORT_ERR",
    });
    for (const move of this.#moves) move.retire(error);
    this.#moves.clear();
  }
};
