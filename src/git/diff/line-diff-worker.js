const { simpleLineDiff } = require("./line-diff");

function toText(source) {
  if (!ArrayBuffer.isView(source)) return String(source);
  return Buffer.from(source.buffer, source.byteOffset, source.byteLength).toString("utf8");
}

// Either side of a free-form comparison can be unsaved. Give Git only
// per-comparison line IDs, preserving equality, indentation and blank lines.
function encodeLines(left, right) {
  const ids = new Map();
  let rows = 0;
  function encode(text) {
    const result = [];
    for (let start = 0; start < text.length;) {
      if (++rows > 262144) return null;
      const end = text.indexOf("\n", start);
      const line = text.slice(start, end === -1 ? text.length : end);
      let encoded = ids.get(line);
      if (encoded === undefined) {
        const indent = /^[ \t]*/.exec(line)[0];
        if (indent.length === line.length) encoded = line;
        else {
          encoded = indent + ids.size;
          ids.set(line, encoded);
        }
      }
      result.push(encoded);
      if (end === -1) break;
      result.push("\n");
      start = end + 1;
    }
    return result.join("");
  }
  const before = encode(left);
  if (before == null) return null;
  const after = encode(right);
  return after == null ? null : { before, after };
}

function compute({ oldSource, newSource, options }) {
  const left = toText(oldSource);
  const right = toText(newSource);
  const simple = simpleLineDiff(left, right, options);
  return simple === false && options.encodeLines ? encodeLines(left, right) : simple;
}

if (require.main === module) {
  const { parentPort } = require("node:worker_threads");
  parentPort.on("message", (message) => parentPort.postMessage(compute(message)));
  parentPort.postMessage("ready");
}

exports.connect = (scope) => {
  scope.onmessage = ({ data }) => scope.postMessage(compute(data));
  scope.postMessage("ready");
};
