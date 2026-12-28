const { mergeRanges } = require("./auto-indent");

// Run the synchronous editing algorithm on a private editor. Record indentation
// requests in moving coordinates; resolve them only after every cursor has edited.
module.exports = function stageMutation(editor, callback, records, mode, repeatedNewline) {
  const requests = [];
  const request = (row, options = {}, edited = false) => {
    const buffer = editor.getBuffer();
    if (
      !edited &&
      options.preserveLeadingWhitespace &&
      options.skipBlankLines === false &&
      row > 0 &&
      buffer.lineLengthForRow(row - 1) === 0
    ) {
      const source = buffer.getTextSnapshot();
      // Inserting a blank row before the document's first content has no
      // preceding syntax or indentation to inherit. Keep the existing line
      // intact, including its prefix, without preparing another syntax tree.
      if (require("../../text/text-source-blank-prefix")(source, source.lineStart(row))) return;
    }
    // Keep the exact prefix on an empty row or on a repeated Enter just
    // before the text moved by the previous key. A partial space prefix
    // contributes no whole level to the resolver's whitespace adjustment.
    if (
      !edited &&
      options.preserveLeadingWhitespace &&
      options.skipBlankLines === false &&
      row > 0 &&
      buffer.isRowBlank(row - 1) &&
      (buffer.lineLengthForRow(row) === 0 ||
        (repeatedNewline?.row === row - 1 &&
          repeatedNewline.column === buffer.lineLengthForRow(row - 1) &&
          buffer.lineLengthForRow(row) <= 4096 &&
          editor.indentationForBufferRow(row) < 1))
    ) {
      const source = buffer.getTextSnapshot(),
        start = source.lineStart(row - 1);
      const prefix = source.subtext(start, start + buffer.lineLengthForRow(row - 1));
      if (prefix.length) buffer.insert([row, 0], prefix, { normalizeLineEndings: false });
      return;
    }
    if (
      !edited &&
      options.preserveLeadingWhitespace &&
      options.skipBlankLines === false &&
      row > 0 &&
      mode.canIndentNewlineWithoutSyntax?.() &&
      editor.getCursorCount() === 1 &&
      buffer.lineLengthForRow(row - 1) <= 4096 &&
      buffer.lineLengthForRow(row) <= 4096
    ) {
      // With no indentation query in any possible layer, the resolver only
      // subtracts the existing prefix from the preceding row's indentation.
      // Do that on the private editor without waiting for a speculative parse
      // of the entire document. Keep long-prefix work on the cooperative path.
      const level = editor.indentationForBufferRow(row - 1) - editor.indentationForBufferRow(row);
      editor.setIndentationForBufferRow(row, Math.max(0, level), options);
      return;
    }
    const captureBaseline =
      options.skipBlankLines === false && row > 0 && buffer.isRowBlank(row - 1);
    requests.push({
      marker: editor.markBufferPosition([row, 0], { invalidate: "never" }),
      options: {
        preserveLeadingWhitespace: options.preserveLeadingWhitespace,
        skipBlankLines: options.skipBlankLines,
        isReindenting: options.isReindenting,
        comparisonRowIndent: captureBaseline ? editor.indentationForBufferRow(row - 1) : undefined,
        comparisonRowIndentCaptured: captureBaseline,
      },
      edited,
    });
  };
  const insertions = editor.onDidInsertText(({ text, range }) => {
    records.push({ marker: editor.markBufferRange(range, { invalidate: "never" }), text });
  });
  let result;
  try {
    result = editor.withDraftIndentationRequests(request, callback);
  } finally {
    insertions.dispose();
  }
  if (result?.then) {
    Promise.resolve(result).catch(() => {});
    throw new TypeError("Prepared editing callbacks must be synchronous");
  }
  const resultMarker =
    result instanceof require("../../text/range")
      ? editor.markBufferRange(result, { invalidate: "never" })
      : null;
  const rowOptions = new Map();
  for (const { marker, options, edited } of requests) {
    const row = marker.getHeadBufferPosition().row;
    if (edited && mode.mayIndentEditedRow?.(editor.getBuffer().getTextSnapshot(), row) === false)
      continue;
    const previous = rowOptions.get(row);
    if (!previous || !edited) rowOptions.set(row, { ...options, edited });
  }
  return {
    ranges: mergeRanges([...rowOptions.keys()].sort((a, b) => a - b).map((row) => [row, row])),
    rowOptions,
    get result() {
      return resultMarker ? resultMarker.getBufferRange() : result;
    },
  };
};
