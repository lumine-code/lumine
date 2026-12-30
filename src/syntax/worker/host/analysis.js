"use strict";

const path = require("node:path");
const Point = require("../../../text/point");
const Range = require("../../../text/range");
const { points: analyzePoints } = require("../../analysis/operations");
const { contextFor, serialize } = require("../../analysis/context");
const { waitFor } = require("./request");
const MAX_SCOPED_POINTS = 256;
const FOLD_BUILTINS = new Set([
  "getFoldRangeForRow",
  "getFoldableRanges",
  "getFoldableRangesAtIndentLevel",
  "getFoldableRangeContainingPoint",
  "isFoldableAtRow",
]);

async function pointQueries(host, session, { kind, positions, inline }, { signal, emit, current }) {
  if (
    (kind !== "scopes" && kind !== "comments") ||
    !(positions instanceof Float64Array) ||
    positions.length % 2 !== 0 ||
    positions.some(Number.isNaN) ||
    (inline ? kind !== "scopes" || positions.length !== 2 : !emit)
  )
    throw new TypeError("Invalid batched syntax point query");

  const { mode } = session;
  let ranges = null;
  if (!mode.hasExternalInjectionContent && positions.length <= MAX_SCOPED_POINTS * 2) {
    ranges = mode.publicationPending ? mode.pointQueryRanges(kind, positions) : [];
  }
  try {
    const settlement = ranges
      ? mode.waitForHighlightRanges(ranges, signal)
      : mode.atGrammarSettlement();
    const { parseError } = await waitFor(settlement, signal);
    const error = parseError ?? mode.lastTransactionParseError;
    if (error) throw error;
  } catch (error) {
    host.failSession(session, error);
    throw error;
  }

  const input = host.waitForInput(current, signal);
  if (input) await input;
  current();
  const exact = { allowPending: true };
  if (inline) {
    const point = new Point(positions[0], positions[1]);
    return { scopes: mode.scopeDescriptorForPosition(point, exact).getScopesArray() };
  }
  return analyzePoints(
    {
      Point,
      scopeDescriptorForBufferPosition: (point) => mode.scopeDescriptorForPosition(point, exact),
      scopeNamesForBufferPositions: (points) => mode.scopeNamesForPositions(points, exact),
      getCommentStringsForBufferPosition: (point) => mode.commentStringsForPosition(point, exact),
    },
    { kind, positions },
    {
      signal,
      yieldTurn: () => host.yieldForInput(current, signal),
      emit: async (packet, transfer) => {
        await emit(serialize(packet), transfer);
        current();
      },
    },
  );
}

function builtin(mode, method, args) {
  args = [...args];
  if (["scopes", "syntaxScopes", "commentStringsForPosition", "token"].includes(method))
    args[0] = Point.fromObject(args[0]);
  if (method === "getRangeForSyntaxNodeContainingRange") args[0] = Range.fromObject(args[0]);
  if (method === "bufferRangeForScopeAtPosition") args[1] = Point.fromObject(args[1]);
  const allowed = new Set([
    "suggestedIndentForBufferRow",
    "suggestedIndentForBufferRows",
    "suggestedIndentForBufferRowsAtRows",
    "suggestedIndentForPastedRanges",
    "suggestedIndentForEditedBufferRow",
    "getRangeForSyntaxNodeContainingRange",
    "commentStringsForPosition",
    "isRowCommented",
    "validateGrammarQueries",
    "bufferRangeForScopeAtPosition",
  ]);
  if (method === "scopes") return mode.scopeDescriptorForPosition(args[0]).scopes;
  if (method === "syntaxScopes") return mode.syntaxTreeScopeDescriptorForPosition(args[0]).scopes;
  if (method === "token") {
    const token = mode.tokenForPosition(args[0]);
    return { value: token.value, scopes: token.scopes };
  }
  if (method === "comments")
    return new Map(args[0].map((row) => [row, mode.commentStringsForPosition(new Point(row, 0))]));
  if (method === "syntaxSelections")
    return args[0].map((range) =>
      mode.getRangeForSyntaxNodeContainingRange(Range.fromObject(range)),
    );
  if (!allowed.has(method)) throw new Error(`Unknown syntax operation: ${method}`);
  return mode[method](...args);
}

async function foldBuiltin(mode, method, [argument], options) {
  switch (method) {
    case "getFoldRangeForRow":
      return mode.getWorkerFoldRangeForRow(argument, options);
    case "getFoldableRanges":
      return mode.getWorkerFoldableRanges(options);
    case "getFoldableRangesAtIndentLevel":
      return mode.getWorkerFoldableRangesAtIndentLevel(argument, options);
    case "getFoldableRangeContainingPoint":
      return mode.getWorkerFoldableRangeContainingPoint(Point.fromObject(argument), options);
    case "isFoldableAtRow":
      return Boolean(await mode.getWorkerFoldRangeForRow(argument, options));
  }
}

async function runBuiltin(host, data, { mode, signal: combined, current, emit }) {
  let value;
  if (FOLD_BUILTINS.has(data.method)) {
    const input = host.waitForInput(current, combined);
    if (input) await input;
    value = await foldBuiltin(mode, data.method, data.args, {
      signal: combined,
      yieldTurn: () => host.yieldForInput(current, combined),
    });
  } else value = await builtin(mode, data.method, data.args);
  if (data.stream && (Array.isArray(value) || value instanceof Map)) {
    const kind = value instanceof Map ? "map" : "array";
    const count = value.size ?? value.length;
    let packet = [];
    for (const entry of value) {
      packet.push(serialize(entry));
      if (packet.length === 256) {
        current();
        await emit({ kind, values: packet });
        current();
        packet = [];
      }
    }
    if (packet.length) {
      current();
      await emit({ kind, values: packet });
    }
    value = { stream: kind, count };
  }
  return value;
}

function analyze(data, { mode, revision, signal: combined, emit, current }) {
  if (!path.isAbsolute(data.module))
    throw new Error("Syntax analysis requires an absolute module path");
  const processor = require(data.module)[data.method];
  if (typeof processor !== "function") throw new Error(`Unknown syntax analysis: ${data.method}`);
  return waitFor(
    processor(contextFor(mode, combined, revision), data.params, {
      signal: combined,
      emit: async (packet, transfer = []) => {
        current();
        const response = await emit(serialize(packet), transfer);
        current();
        return response;
      },
    }),
    combined,
  );
}

module.exports = { FOLD_BUILTINS, pointQueries, runBuiltin, analyze };
