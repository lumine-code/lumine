"use strict";

const Range = require("../../../text/range");
const { paintTile } = require("../../painting/paint-policy");
const { serialize } = require("../../analysis/context");
const { aborted, waitFor, beginQuery } = require("./request");
const { forkSession } = require("./sessions");
const { preparedIndent, streamIndent } = require("./indentation");
const { pointQueries, runBuiltin, analyze } = require("./analysis");
const { SNAPSHOT_PACKET_UNITS, isOpeningPaint } = require("../protocol");

// A view can deliver a provisional tile before its grammar transaction
// settles. Other reads wait for the same revision to finish parsing.
async function settle(host, session, operation, data, { mode, signal: combined, current, emit }) {
  let transaction;
  try {
    const first =
      operation === "view" &&
      data.allowPreview &&
      Array.isArray(data.ranges?.[0]) &&
      mode.publicationPending
        ? paintTile(session.buffer, ...data.ranges[0])
        : null;
    let settlement;
    if (operation === "settle") {
      combined.throwIfAborted();
      settlement = mode.atGrammarSettlement(combined);
    } else if (operation !== "view") {
      settlement = mode.atGrammarSettlement();
    } else if (first) {
      settlement = host.waitForViewSyntax(session, new Range(first.start, first.end), combined);
    }
    if (first) {
      // Give the exact small-edit path its ordinary fast turn before
      // spending anything on a private, explicitly provisional preview.
      let timer;
      const fast = await Promise.race([
        settlement.then((value) => ({ value })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), 4);
        }),
      ]).finally(() => clearTimeout(timer));
      current();
      if (!fast) {
        void settlement.then(
          (value) => {
            if (
              value?.parseError &&
              host.sessions.get(session.id) === session &&
              session.mode === mode
            )
              host.failSession(session, value.parseError);
          },
          (error) => {
            if (host.sessions.get(session.id) === session && session.mode === mode)
              host.failSession(session, error);
          },
        );
        const preview = await host.previewView(session, data.ranges[0], emit, current, combined);
        if (preview) return { preview };
      } else transaction = fast.value;
    }
    transaction ??= settlement ? await waitFor(settlement, combined) : {};
    host.previews.release(session);
  } catch (error) {
    host.failSession(session, error);
    throw error;
  }
  return { transaction };
}

async function runQuery(host, session, operation, data, options) {
  const request = beginQuery(host, session, operation, data, options);
  const { revision, generation, mode, current, signal: combined, emit } = request;
  try {
    if (!session.initialized) {
      if (
        !isOpeningPaint(operation, data) ||
        session.buffer.getLength() < SNAPSHOT_PACKET_UNITS ||
        session.parent ||
        session.rootRanges
      )
        throw new Error("Syntax document is not initialized");
      try {
        await host.previewView(session, data.ranges[0], emit, current, combined);
      } catch (error) {
        host.failSession(session, error);
        throw error;
      }
      current();
      return { revision, generation, value: { syntaxReady: false }, syntaxReady: false };
    }
    if (operation === "points") {
      const value = await pointQueries(host, session, data, request);
      current();
      return { revision, generation, value, syntaxReady: !mode.publicationPending };
    }
    if (operation === "fork") return forkSession(host, session, data, request);

    const { transaction, preview } = await settle(host, session, operation, data, request);
    current();
    if (preview) return { revision, generation, value: preview, syntaxReady: false };
    const syntaxReady = !(transaction.parseError || mode.lastTransactionParseError);
    if (!syntaxReady) {
      host.failSession(session, transaction.parseError ?? mode.lastTransactionParseError);
      throw aborted("Syntax analysis is unavailable");
    }
    let value;
    if (operation === "prepared-indent" || operation === "input-indent")
      value = await preparedIndent(host, session, data, request);
    else if (operation === "settle") {
      mode.ensureQueriesForLayersSync("indentsQuery");
      const error = transaction.parseError ?? mode.lastTransactionParseError;
      value = {
        ...host.metadata(session),
        range: transaction.range,
        parseError: error ? { name: error.name, message: error.message } : null,
      };
    } else if (operation === "view")
      value = await host.view(
        session,
        data.ranges,
        data.stream ? emit : null,
        current,
        data.follow,
        data.presentation,
        combined,
        data.optional,
      );
    else if (operation === "builtin") value = await runBuiltin(host, data, request);
    else if (operation === "indent") value = await streamIndent(data, request);
    else if (operation === "analyze") value = await analyze(data, request);
    else throw new Error("Unknown syntax operation: " + operation);
    current();
    return {
      revision,
      generation,
      value: serialize(value),
      syntaxReady: syntaxReady && (operation !== "view" || !mode.publicationPending),
    };
  } finally {
    request.dispose();
  }
}

module.exports = runQuery;
