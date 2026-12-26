/* global emit */ // injected by Lumine's task runner
const { isUtf8 } = require("buffer");
const { hash, randomUUID } = require("crypto");
const { constants, promises: fs } = require("fs");
const path = require("path");
const { setTimeout: delay } = require("timers/promises");
const { fileChanged, stamp, bomLength, namedCaptures } = require("./project-search-replacements");
const getSubstitution = require("../../text/text-substitution");

function replaceMatches(raw, bom, contents, matches, names, replacementText, changes) {
  const bytes = raw.subarray(bom);
  const parts = [contents.slice(0, bom ? 1 : 0)];
  const named = names && Object.create(null);
  let byteOffset = 0;
  let textOffset = bom ? 1 : 0;
  let changed = false;
  for (const [start, end, captures] of matches) {
    const gap = bytes.toString("utf8", byteOffset, start);
    const match = bytes.toString("utf8", start, end);
    textOffset += gap.length;
    if (names) namedCaptures(names, captures, named);
    const newText = getSubstitution(
      match,
      contents,
      textOffset,
      captures ?? [],
      named,
      replacementText,
    );
    parts.push(gap, newText);
    if (newText !== match) {
      changed = true;
      changes?.push({ start: textOffset, end: textOffset + match.length, newText });
    }
    textOffset += match.length;
    byteOffset = end;
  }
  parts.push(contents.slice(textOffset));
  return { replacements: matches.length, updated: changed ? parts.join("") : contents };
}

function replaceWithRegex(contents, { source, flags }, replacementText, changes) {
  let replacements = 0;
  const updated = contents.replace(new RegExp(source, flags), (match, ...args) => {
    const named = typeof args.at(-1) === "object" ? args.pop() : undefined;
    args.pop(); // source text
    const start = args.pop();
    const newText = getSubstitution(match, contents, start, args, named, replacementText);
    replacements++;
    if (newText !== match) changes?.push({ start, end: start + match.length, newText });
    return newText;
  });
  return { replacements, updated };
}

async function checkRevision(filePath, realPath, revision) {
  if (
    realPath !== (await fs.realpath(filePath)) ||
    revision !== stamp(await fs.stat(realPath, { bigint: true }))
  ) {
    throw fileChanged(filePath);
  }
}

async function publish(filePath, realPath, initial, updated) {
  await fs.access(realPath, constants.W_OK);
  const temporary = path.join(path.dirname(realPath), `.lumine-replace-${randomUUID()}.tmp`);
  const mode = Number(initial.mode & 0o777n);
  const file = await fs.open(temporary, "wx", mode);
  try {
    try {
      await file.writeFile(updated);
      if (process.platform !== "win32") await file.chmod(mode);
      await file.sync();
    } finally {
      await file.close();
    }

    const revision = stamp(initial);
    for (let retry = 0; ; retry++) {
      await checkRevision(filePath, realPath, revision);
      try {
        await fs.rename(temporary, realPath);
        return;
      } catch (error) {
        if (
          process.platform !== "win32" ||
          retry >= 4 ||
          !["EACCES", "EBUSY", "EPERM"].includes(error.code)
        ) {
          throw error;
        }
        await delay(50 * (retry + 1));
      }
    }
  } catch (error) {
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
}

async function replaceInFile(job, replacementText, open) {
  const { filePath, snapshot, matches, names, regex, error } = job;
  if (error) throw error;
  const realPath = await fs.realpath(filePath);
  if (snapshot && realPath !== snapshot.realPath) throw fileChanged(filePath);
  const file = await fs.open(realPath, constants.O_RDONLY | constants.O_NONBLOCK);
  let raw, initial;
  try {
    initial = await file.stat({ bigint: true });
    if (!initial.isFile())
      throw new Error(`Project replacement requires a regular file: ${filePath}`);
    if (snapshot && stamp(initial, { withDigest: true }) !== snapshot.revision)
      throw fileChanged(filePath);
    raw = await file.readFile();
  } finally {
    await file.close();
  }

  if (snapshot && hash("sha256", raw) !== snapshot.digest) throw fileChanged(filePath);
  if (!isUtf8(raw)) {
    throw Object.assign(new Error(`Project replacement requires UTF-8 text: ${filePath}`), {
      code: "ERR_PROJECT_REPLACE_ENCODING",
    });
  }
  const oldText = raw.toString();
  const changes = open ? [] : undefined;
  const { replacements, updated } = snapshot
    ? replaceMatches(raw, bomLength(raw), oldText, matches, names, replacementText, changes)
    : replaceWithRegex(oldText, regex, replacementText, changes);
  if (!replacements) return;
  if (updated !== oldText) await publish(filePath, realPath, initial, updated);
  else await checkRevision(filePath, realPath, stamp(initial));

  const result = { filePath, replacements };
  if (open) result.fileChanges = { oldText, newText: updated, changes };
  emit("replace:path-replaced", result);
}

module.exports = function (jobs, replacementText, openPaths) {
  const callback = this.async();
  const openPathSet = new Set(openPaths);
  (async () => {
    for (const job of jobs) {
      try {
        await replaceInFile(job, replacementText, openPathSet.has(job.filePath));
      } catch (error) {
        emit("replace:file-error", {
          code: error.code,
          path: job.filePath,
          message: error.message,
        });
      }
    }
    callback();
  })();
};
