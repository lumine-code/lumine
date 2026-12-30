const { createHash, randomUUID } = require("crypto");
const fs = require("fs/promises");
const getSubstitution = require("../../text/text-substitution");

const plans = new WeakMap();

function captureLayout(regex) {
  // The empty alternative exposes the group layout without running the query.
  const empty = new RegExp(`|(?:${regex.source})`, regex.flags.replace(/[gy]/g, "")).exec("");
  const count = empty.length - 1;
  if (!count) return null;

  let names;
  if (empty.groups) {
    // Ripgrep's interpolation syntax accepts only ASCII names. Use numbered
    // captures even for named references, including Unicode identifiers.
    names = Object.create(null);
    const keys = Object.keys(empty.groups);
    let nameIndex = 0;
    let number = 0;
    let classDepth = 0;
    for (let i = 0; i < regex.source.length; i++) {
      const character = regex.source[i];
      if (character === "\\") i++;
      else if (character === "[" && (!classDepth || regex.unicodeSets)) classDepth++;
      else if (character === "]" && classDepth) classDepth--;
      else if (character === "(" && !classDepth) {
        if (regex.source[i + 1] !== "?") number++;
        else if (regex.source[i + 2] === "<" && !/[=!]/.test(regex.source[i + 3])) {
          names[keys[nameIndex++]] = ++number;
        }
      }
    }
  }

  // Its first character never repeats in the marker, so a captured fragment
  // cannot overlap a real separator. Any embedded marker changes the arity.
  const separator = `\x1f${randomUUID()}`;
  const template = Array.from({ length: count }, (_, i) => `\${${i + 1}}`).join(separator);
  return { names, count, separator, template };
}

function captureValues(layout, replacement) {
  if (!layout) return undefined;
  const values = replacement?.text?.split(layout.separator);
  if (values?.length !== layout.count) {
    throw Object.assign(new Error("Project search could not decode the captured groups."), {
      code: "ERR_PROJECT_REPLACE_CAPTURES",
    });
  }
  return values;
}

function namedCaptures(names, captures, named = Object.create(null)) {
  for (const name in names) named[name] = captures[names[name] - 1];
  return named;
}

// A scan can publish previews before file verification finishes. Consult
// the current plan each time, including after a failed or cancelled read.
function previewUniformReplacement(replacementText) {
  const plan = plans.get(this);
  if (!plan) return;
  if (!plan.matches) return "";
  if (!replacementText.includes("$")) return replacementText;
}

function previewReplacement(index, replacementText) {
  const plan = plans.get(this);
  if (!plan?.matches) return "";
  // Prefix and suffix tokens can expand to the full file. Omit that inline
  // replacement and keep the original match visible.
  for (const [, token] of replacementText.matchAll(/\$([$'`])/g)) {
    if (token !== "$") return "";
  }
  const [, , captures = []] = plan.matches[index];
  const { matchText } = this.matches[index];
  const named = plan.names && namedCaptures(plan.names, captures);
  return getSubstitution(matchText, matchText, 0, captures, named, replacementText);
}

function fileChanged(filePath) {
  return Object.assign(
    new Error(`File changed since project search. Search again to replace in ${filePath}.`),
    {
      code: "ERR_PROJECT_REPLACE_STALE",
    },
  );
}

function stamp(stat, { withDigest = false } = {}) {
  // Windows may advance the metadata timestamp after a file is opened.
  // Only the handoff between two SHA-256 reads can tolerate that drift.
  // During either read and before publication, check the full stamp.
  const ctime = withDigest && process.platform === "win32" ? "" : stat.ctimeNs;
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${ctime}:${stat.mode}`;
}

function bomLength(bytes) {
  return bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
}

// Ripgrep reports offsets in UTF-8 bytes after a BOM, plus the exact matched
// input blocks. Compare those blocks while hashing the full on-disk revision.
// Only the digest and replacement positions survive the scan.
async function fingerprint(filePath, blocks, searchedSize, signal, didCaptureRevision) {
  const realPath = await fs.realpath(filePath);
  const file = await fs.open(realPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const initial = await file.stat({ bigint: true });
    if (!initial.isFile()) throw fileChanged(filePath);
    signal?.throwIfAborted();
    didCaptureRevision?.();
    const hash = createHash("sha256");
    let offset = 0;
    let index = 0;
    let bom;
    let prefix;
    // Read a small file once, without allocating a stream per result. A short
    // read is legal, so restart at byte zero through the streaming path.
    let chunks;
    if (initial.size > 0n && initial.size <= 64n * 1024n) {
      const bytes = Buffer.allocUnsafe(Number(initial.size));
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      signal?.throwIfAborted();
      if (bytesRead === bytes.length) chunks = [bytes];
    }
    chunks ??= file.createReadStream({ autoClose: false, signal, start: 0 });
    for await (const raw of chunks) {
      hash.update(raw);
      let bytes = raw;
      if (bom === undefined) {
        // A short read can split the BOM. Hash each byte once, but wait
        // for the whole prefix before comparing ripgrep's byte offsets.
        if (prefix) bytes = Buffer.concat([prefix, raw]);
        if (bytes.length < 3 && BigInt(bytes.length) < initial.size) {
          prefix = bytes;
          continue;
        }
        if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
          throw Object.assign(new Error(`Project replacement requires UTF-8 text: ${filePath}`), {
            code: "ERR_PROJECT_REPLACE_ENCODING",
          });
        }
        bom = bomLength(bytes);
        bytes = bytes.subarray(bom);
      }
      const end = offset + bytes.length;
      while (index < blocks.length && blocks[index].offset < end) {
        const block = blocks[index];
        const from = Math.max(offset, block.offset);
        const to = Math.min(end, block.offset + block.bytes.length);
        if (
          !bytes
            .subarray(from - offset, to - offset)
            .equals(block.bytes.subarray(from - block.offset, to - block.offset))
        ) {
          throw fileChanged(filePath);
        }
        if (to < block.offset + block.bytes.length) break;
        index++;
      }
      offset = end;
    }
    const revision = stamp(initial);
    if (
      index !== blocks.length ||
      offset !== searchedSize ||
      revision !== stamp(await fs.stat(realPath, { bigint: true })) ||
      realPath !== (await fs.realpath(filePath))
    ) {
      throw fileChanged(filePath);
    }
    return { realPath, revision: stamp(initial, { withDigest: true }), digest: hash.digest("hex") };
  } finally {
    await file.close();
  }
}

module.exports = {
  plans,
  captureLayout,
  captureValues,
  namedCaptures,
  previewReplacement,
  previewUniformReplacement,
  fileChanged,
  stamp,
  bomLength,
  fingerprint,
};
