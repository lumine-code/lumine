const { PieceTree } = require("./model/text-model");
const pause = () => new Promise((resolve) => setImmediate(resolve));

function rowBounds(source, row) {
  const start = source.lineStart(row);
  let end = row + 1 < source.lineCount ? source.lineStart(row + 1) - 1 : source.length;
  if (row + 1 < source.lineCount && source.charCodeAt(end - 1) === 13) end--;
  return { start, end };
}

function inspectRows(source, tabLength, check) {
  const line = source.lineReader();
  const read = source.reader(4096);
  return function inspect(row) {
    const { start, end } = rowBounds(source, row);
    const prefix = end - start <= 4096 ? line(row) : source.slice(start, start + 4096);
    let length = 0,
      columns = 0,
      firstTab = null;
    const addIndent = (text) => {
      let index = 0;
      for (; index < text.length; index++) {
        if (text[index] === " ") columns++;
        else if (text[index] === "\t") {
          firstTab ??= length + index;
          columns += tabLength - (columns % tabLength);
        } else break;
      }
      length += index;
      return index === text.length;
    };
    let indentPending = addIndent(prefix);
    const found = prefix.search(/\S/);
    const result = (contentStart) => ({
      start,
      end,
      indentLength: length,
      indentColumns: columns,
      firstTab,
      indentLevel: columns / tabLength,
      contentStart,
      blank: contentStart === end,
    });
    if (found >= 0 || prefix.length === end - start) return result(found < 0 ? end : start + found);
    // Small editing transactions must finish synchronously. Prepared edits
    // supply a guard and can yield while scanning an unusually long prefix.
    let offset = start + prefix.length;
    function scan() {
      const deadline = check && performance.now() + 4;
      while (offset < end) {
        check?.();
        const text = read(offset).slice(0, end - offset);
        if (indentPending) indentPending = addIndent(text);
        const found = text.search(/\S/);
        if (found >= 0) return result(offset + found);
        offset += text.length;
        if (check && performance.now() >= deadline) return pause().then(scan);
      }
      return result(end);
    }
    return scan();
  };
}

function repeatText(text, count) {
  if (text.length * count <= 32768) return text.repeat(count);
  let output = new PieceTree(),
    part = new PieceTree(text);
  while (count) {
    if (count % 2) output = output.replace(output.length, output.length, part);
    count = Math.floor(count / 2);
    if (count) part = part.replace(part.length, part.length, part);
  }
  return output;
}

function indentSource(policy, level) {
  if (policy.getSoftTabs()) return repeatText(" ", Math.floor(level * policy.getTabLength()));
  const tabs = repeatText("\t", Math.floor(level));
  const spaces = " ".repeat(Math.round((level - Math.floor(level)) * policy.getTabLength()));
  return typeof tabs === "string" ? tabs + spaces : tabs.replace(tabs.length, tabs.length, spaces);
}

module.exports = { rowBounds, inspectRows, repeatText, indentSource };
