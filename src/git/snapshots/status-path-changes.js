function submoduleStatusEqual(left, right) {
  return (
    left === right ||
    (left?.isSubmodule === right?.isSubmodule &&
      left?.commitChanged === right?.commitChanged &&
      left?.modified === right?.modified &&
      left?.hasUntrackedChanges === right?.hasUntrackedChanges)
  );
}

function fileStatusEqual(left, right) {
  return (
    left === right ||
    (left.path === right.path &&
      left.originalPath === right.originalPath &&
      left.kind === right.kind &&
      left.indexStatus === right.indexStatus &&
      left.worktreeStatus === right.worktreeStatus &&
      left.headBlobOid === right.headBlobOid &&
      left.indexBlobOid === right.indexBlobOid &&
      left.staged === right.staged &&
      left.unstaged === right.unstaged &&
      left.conflicted === right.conflicted &&
      left.untracked === right.untracked &&
      left.ignored === right.ignored &&
      left.similarity === right.similarity &&
      submoduleStatusEqual(left.submodule, right.submodule))
  );
}

const COLLECTIONS = [
  ["files", "statusEntriesByPath", fileStatusEqual],
  ["directories", "directoryStatusAggregates", Object.is],
  ["ignoredFiles", "ignoredFileKeys"],
  ["ignoredDirectories", "ignoredDirKeys"],
];

module.exports = async function statusPathChanges(
  previous,
  next,
  { generation, reset, headChanged, pathKey, checkpoint },
) {
  const change = { generation, reset, headChanged };
  for (const [name, property, equal] of COLLECTIONS) {
    const keys = [];
    change[name] = keys;
    if (reset) {
      Object.freeze(keys);
      continue;
    }

    const before = previous[property];
    const after = next[property];
    // Only files can occur twice, e.g. a rename's old path and a new file
    // with the same spelling. Append incrementally to avoid copying a large
    // Set into an array in a single turn just before publication.
    const seen = name === "files" ? new Set() : null;
    const append = (key) => {
      if (seen?.has(key)) return;
      seen?.add(key);
      keys.push(key);
    };
    const add = (key, value) => {
      if (seen && value.ignored) return;
      append(key);
      if (seen && value.originalPath) append(pathKey(value.originalPath));
    };
    let removed = before.size;
    for (const [key, value] of after.entries()) {
      const previousValue = equal ? before.get(key) : before.has(key) ? key : undefined;
      if (previousValue === undefined) add(key, value);
      else {
        removed--;
        if (equal && !equal(previousValue, value)) {
          if (seen) add(key, previousValue);
          add(key, value);
        }
      }
      const pendingYield = checkpoint();
      if (pendingYield && !(await pendingYield)) return null;
    }
    // A changed status normally leaves the set of parent directories intact.
    // Revisit old keys only until all removals have been accounted for.
    if (removed) {
      for (const [key, value] of before.entries()) {
        if (!after.has(key)) {
          add(key, value);
          if (--removed === 0) break;
        }
        const pendingYield = checkpoint();
        if (pendingYield && !(await pendingYield)) return null;
      }
    }
    Object.freeze(keys);
  }
  return Object.freeze(change);
};
