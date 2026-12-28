"use strict";

const { CompositeDisposable } = require("@lumine-code/event-kit");
const TextBuffer = require("../../buffer/text-buffer");
const pasteIntoDraft = require("./indentation/paste");
const { affectedRows, scanDraft } = require("./indentation/scan");
const { collectPublication, reportInsertions } = require("./indentation/publication");

const { inputFor, aborted } = require("../input/input-lifecycle");

function applies(mode, data, options) {
  return (
    options.autoIndent &&
    typeof mode.scanPreparedIndentation === "function" &&
    [data.text, ...(data.metadata?.selections?.map((s) => s.text) ?? [])].some(
      (text) =>
        typeof text === "string" &&
        (text.length > 65536 || (text.includes("\n") && /\S/.test(text))),
    )
  );
}
function moveSelectionRange(range, map) {
  if (map.maps) {
    for (const child of map.maps) range = moveSelectionRange(range, child);
    return range;
  }
  if (map.transfers) {
    for (const { start, end, target } of map.transfers) {
      const span = new TextBuffer.Range(start, end);
      if (span.containsRange(range) && range.start.compare(end) < 0) {
        const at = TextBuffer.Point.fromObject(target);
        return new TextBuffer.Range(
          at.traverse(range.start.traversalFrom(start)),
          at.traverse(range.end.traversalFrom(start)),
        );
      }
    }
  }
  const start = map.mapPoint(range.start, true);
  return new TextBuffer.Range(start, range.isEmpty() ? start : map.mapPoint(range.end, false));
}

// Capture the state that authorizes publication once, before the first wait.
// The live editor can change independently while the private draft is prepared.
function beginPreparation(editor, options, queue) {
  const lifecycle = inputFor(editor);
  const controller = lifecycle.beginPreparation();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const buffer = editor.getBuffer(),
    mode = buffer.getLanguageMode();
  const source = buffer.getTextSnapshot();
  const tabLength = editor.getTabLength(),
    softTabs = editor.getSoftTabs();
  const lineEnding = buffer.getPreferredLineEnding();
  let epoch = mode.getSyntaxRequestEpoch?.();
  const selections = editor.getSelections().map((selection) => ({
    selection,
    range: selection.getBufferRange(),
    reversed: selection.isReversed(),
  }));
  const current = editor.captureTextMutationGuard(options, null);
  const currentSelections = editor.cacheSelectionCheck(() =>
    editor.matchesSelectionState(selections),
  );
  const isCurrent = () =>
    current() &&
    !signal.aborted &&
    options.isCurrent?.() !== false &&
    buffer.getLanguageMode() === mode &&
    mode.getSyntaxRequestEpoch?.() === epoch &&
    editor.getTabLength() === tabLength &&
    editor.getSoftTabs() === softTabs &&
    buffer.getPreferredLineEnding() === lineEnding &&
    currentSelections();
  const check = () => {
    if (!isCurrent()) throw aborted();
  };
  let publishing = false;
  const setPublishing = (value) => {
    publishing = value;
    lifecycle.publishing = value;
  };
  const cancel = () => {
    if (!publishing) {
      queue.cancelled = true;
      controller.abort(aborted());
    }
  };
  const subscriptions = new CompositeDisposable(
    buffer.onDidApplyChanges(cancel),
    buffer.onDidChangeLanguageMode(cancel),
    buffer.onDidChangePath(cancel),
    buffer.onDidDestroy(cancel),
    editor.onDidDestroy(cancel),
    editor.onDidChangeSelectionBufferRange(cancel),
    editor.onDidChangeSelectionPreview(cancel),
    editor.onDidChangeReadOnly(cancel),
  );
  return {
    controller,
    textInput: lifecycle.textInput,
    // A setting changed before this command may still be reaching the worker.
    // Capture its resulting epoch before starting a syntax request. Keep the
    // original text, target and mode guards throughout this cancellable wait.
    waitForConfiguration:
      mode.syntaxConfigurationPending &&
      (async () => {
        await mode.whenSyntaxConfigured(signal);
        epoch = mode.getSyntaxRequestEpoch?.();
        check();
      }),
    signal,
    buffer,
    mode,
    source,
    tabLength,
    softTabs,
    selections,
    isCurrent,
    check,
    setPublishing,
    cancel,
    subscriptions,
  };
}

function beginDraft(editor, staged, draft, data, { selections, subscriptions, cancel }) {
  staged.emitWillPublishTextInsertion = (event) =>
    editor.emitWillPublishTextInsertion(event, staged);
  if (data.move || data.mutation) {
    const folds = editor.displayLayer.foldsMarkerLayer;
    subscriptions.add(folds.onDidUpdate(cancel));
    // Install the complete layout before the draft receives selections.
    // Rebuilding the spatial index once per fold blocks the next input.
    if (folds.getMarkerCount())
      staged.displayLayer.replaceFoldRanges(
        folds.getMarkers().map((marker) => marker.getRange()),
        () => !staged.isDestroyed(),
      );
  }
  staged.selectionSet.deferDraftMerges();
  const owners = new Map();
  const setStagedSelections = (ranges, options) => {
    staged.setSelectedBufferRanges(ranges, options);
    owners.clear();
    staged.getSelections().forEach((selection, i) => {
      selection.setBufferRange(ranges[i], {
        ...options,
        reversed: selections[i].reversed,
      });
      owners.set(selection, selections[i].selection);
    });
  };
  const initialRanges = selections.map(({ range }) => range);
  setStagedSelections(initialRanges, { preserveFolds: true });
  const checkpoint = draft.createCheckpoint();
  const records = [],
    appliedChanges = [];
  subscriptions.add(draft.onDidApplyChanges((batch) => appliedChanges.push(...batch.changes)));
  const pasteOperations = data.move || data.mutation ? null : require("./snapshots");
  return {
    draft,
    checkpoint,
    records,
    appliedChanges,
    initialRanges,
    owners,
    setStagedSelections,
    pasteOperations,
  };
}

function stageMutation(editor, staged, mutation, request, plan) {
  const { controller, mode } = request;
  const { draft, checkpoint, records } = plan;
  staged.autoIndent = editor.shouldAutoIndent();
  staged.emitWillInsertTextEvent = (text) => {
    const accepted = editor.emitWillInsertTextEvent(text);
    if (!accepted) controller.abort(aborted());
    return accepted;
  };
  plan.mutation = require("./prepared-mutation")(
    staged,
    mutation,
    records,
    mode,
    request.waitForConfiguration ? null : request.textInput?.repeatedNewline,
  );
  if (plan.mutation.result === false && !draft.getChangesSinceCheckpoint(checkpoint).length)
    return false;
  return true;
}

function stageMovement(
  staged,
  command,
  options,
  { draft, checkpoint, setStagedSelections, initialRanges },
) {
  staged[command](options);
  const movement = draft.historyProvider.getChangesSinceCheckpoint(checkpoint).coordinateMap;
  if (movement)
    setStagedSelections(
      initialRanges.map((range) => moveSelectionRange(range, movement)),
      {
        preserveFolds: true,
        autoscroll: false,
      },
    );
  return (
    draft.getChangesSinceCheckpoint(checkpoint).length > 0 ||
    !staged.hasSelectedBufferRanges(initialRanges)
  );
}

async function prepare(editor, data, options, queue) {
  const request = beginPreparation(editor, options, queue);
  const {
    controller,
    buffer,
    mode,
    source,
    signal,
    tabLength,
    softTabs,
    check,
    isCurrent,
    setPublishing,
    subscriptions,
  } = request;
  let staged, draft;
  try {
    check();
    draft = new TextBuffer({
      text: source,
      preferredLineEnding: buffer.getPreferredLineEnding(),
      maxUndoEntries: Infinity,
    });
    staged = editor.createIndentationDraft(draft, tabLength, softTabs);
    const plan = beginDraft(editor, staged, draft, data, request);
    if (data.mutation) {
      if (!stageMutation(editor, staged, data.mutation, request, plan)) return false;
    } else if (data.move) {
      if (!stageMovement(staged, data.move, options, plan)) return false;
    } else {
      await pasteIntoDraft(staged, data, options, request, plan);
      check();
    }

    const ranges = affectedRows(staged, data, plan);
    // The prospective text can exceed the limit before a committed edit would
    // suspend the live parser. Keep staged indentation without opening a fork.
    if (ranges.length && mode.allowsSyntaxForSnapshot?.(draft.getTextSnapshot()) !== false) {
      if (request.waitForConfiguration) await request.waitForConfiguration();
      await scanDraft(staged, ranges, data, options, request, plan);
    }

    check();
    const { changes, coordinateMap, finalSource, events, restoreSelections } = collectPublication(
      editor,
      staged,
      data,
      request,
      plan,
    );
    let failure, committedRevision;
    try {
      check();
      await require("../../buffer/edits/prepared-input-publication")({
        buffer,
        changes,
        appliedChanges: plan.appliedChanges,
        coordinateMap,
        finalSource,
        check,
        finalize() {
          restoreSelections();
          committedRevision = buffer.getTextRevision();
          if (data.mutation && events.length === 1 && events[0].text === "\n")
            request.textInput?.didPublishNewline?.();
        },
        groupingInterval: options.groupUndo ? editor.getUndoGroupingInterval() : 0,
        withPublication(callback) {
          setPublishing(true);
          try {
            return options.withCommit ? options.withCommit(callback) : callback();
          } finally {
            setPublishing(false);
          }
        },
      });
      if (options.undo === "skip" && buffer.getTextRevision() === committedRevision)
        buffer.groupLastChanges();
    } catch (error) {
      if (!error.committed) throw error;
      failure = error;
    }
    return reportInsertions(editor, options, plan.mutation, events, failure);
  } catch (error) {
    queue.cancelled = true;
    if (error.code === "ERR_SYNTAX_QUERY_BUDGET" && !signal.aborted && isCurrent())
      throw Object.assign(
        new Error("Unable to prepare final indentation within the syntax budget", { cause: error }),
        { code: error.code },
      );
    if (!error.committed && (error.name === "AbortError" || error.code === "ERR_STALE_EDIT"))
      return false;
    throw error;
  } finally {
    subscriptions.dispose();
    inputFor(editor).finishPreparation(controller);
    try {
      staged?.destroy();
    } finally {
      if (draft && !draft.isDestroyed()) draft.destroy();
    }
  }
}

function enqueue(editor, data, options) {
  const lifecycle = inputFor(editor);
  lifecycle.notifyInput();
  data = {
    ...data,
    metadata: data.metadata && {
      ...data.metadata,
      selections: data.metadata.selections?.map((entry) => ({ ...entry })),
    },
  };
  options = { ...options };
  return lifecycle.enqueuePreparation((queue) => prepare(editor, data, options, queue));
}

module.exports = {
  applies,
  paste: (editor, data, options) => enqueue(editor, data, options),
  moveLines: (editor, move, options) => enqueue(editor, { move }, options),
  mutate: (editor, mutation, options) => enqueue(editor, { mutation }, options),
};
