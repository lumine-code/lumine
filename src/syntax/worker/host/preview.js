const TextBuffer = require("../../../buffer/text-buffer");
const TreeSitterLanguageMode = require("../../tree-sitter/language-mode");
const runtime = require("../../tree-sitter/runtime");
const waitWithSignal = require("../../../base/wait-with-signal");

const { PREVIEW_DOCUMENT_UNITS: MAX_UNITS } = require("../protocol");
const LOOKAHEAD_ROWS = 16;

function selectPreviewWindow(
  source,
  { startRow, endRow },
  { maxUnits = MAX_UNITS, prefix = false } = {},
) {
  if (
    !Number.isSafeInteger(startRow) ||
    !Number.isSafeInteger(endRow) ||
    startRow < 0 ||
    endRow < startRow
  )
    throw new RangeError("Invalid syntax preview rows");
  if (!Number.isSafeInteger(maxUnits) || maxUnits < 2 || maxUnits > MAX_UNITS)
    throw new RangeError("Invalid syntax preview size");
  // Never start in the middle of an unknown comment, string or injection.
  // An opening view can use a prefix ending at a complete line boundary.
  let end = source.length;
  if (end > maxUnits) {
    if (!prefix) return null;
    const last = source.positionAt(maxUnits).row;
    if (last <= startRow) return null;
    endRow = Math.min(endRow, last - 1);
    end = source.lineStart(Math.min(last, endRow + 1 + LOOKAHEAD_ROWS));
  }
  startRow = Math.min(startRow, source.lineCount - 1);
  endRow = Math.min(endRow, source.lineCount - 1);
  const requestedEndIndex =
    endRow + 1 < source.lineCount ? source.lineStart(endRow + 1) : source.length;
  return {
    text: source.slice(0, end),
    startRow: 0,
    startColumn: 0,
    sourceStartIndex: 0,
    sourceEndIndex: end,
    requestedStart: { row: startRow, column: 0 },
    requestedEnd: source.positionAt(requestedEndIndex),
    requestedEndIndex,
    quality: "provisional",
    limited: end < source.length,
  };
}

function requiresRecovery(error) {
  for (let cause = error, depth = 0; cause && depth < 16; cause = cause.cause, depth++)
    if (
      cause instanceof WebAssembly.RuntimeError ||
      cause.failure?.fatal ||
      cause.failure?.recycle ||
      cause.code === "memory-pressure" ||
      cause.failure?.code === "memory-pressure"
    )
      return true;
  return false;
}

// A truncated block comment or template may be recovered as ordinary code.
// Do not paint through a recovery in or before the viewport. An absent
// closing brace in the lookahead beyond it need not suppress useful paint.
function recoveredInView(mode, endIndex) {
  for (const layer of mode.getAllLanguageLayers()) {
    const root = layer?.tree?.rootNode;
    if (!root?.hasError) continue;
    const pending = [root];
    while (pending.length) {
      const node = pending.pop();
      if (node.isError || node.isMissing) return true;
      for (const child of node.children) {
        if (child.startIndex >= endIndex) break;
        if (child.hasError) pending.push(child);
      }
    }
  }
  return false;
}

// A preview shares immutable grammar assets, but cannot report errors or install
// the normal mode's broken-query fallback into another document's grammar.
function quietGrammars(registry, onError) {
  const facades = new WeakMap();
  const grammar = (original) => {
    if (!original) return original;
    let facade = facades.get(original);
    if (facade) return facade;
    const methods = new Map();
    facade = new Proxy(original, {
      get(target, name) {
        if (name === "reportQueryError" || name === "setQueryForTest") return onError;
        const value = Reflect.get(target, name, target);
        if (typeof value !== "function") return value;
        if (methods.get(name)?.value !== value)
          methods.set(name, { value, bound: value.bind(target) });
        return methods.get(name).bound;
      },
    });
    facades.set(original, facade);
    return facade;
  };
  const facade = new Proxy(registry, {
    get(target, name) {
      if (name === "treeSitterGrammarForLanguageString")
        return (...args) => grammar(target.treeSitterGrammarForLanguageString(...args));
      const value = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { registry: facade, grammar };
}

class SyntaxPreview {
  constructor({
    grammars,
    config,
    timeoutMs = 100,
    createMode = (options) => new TreeSitterLanguageMode(options),
    createBuffer = (text) => new TextBuffer({ text }),
    syntaxRuntime = runtime,
  }) {
    if (!grammars) throw new TypeError("Syntax previews require a grammar registry");
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
      throw new RangeError("Invalid syntax preview timeout");
    this.grammars = grammars;
    this.config = config;
    this.timeoutMs = timeoutMs;
    this.createMode = createMode;
    this.createBuffer = createBuffer;
    this.runtime = syntaxRuntime;
    this.entries = new Map();
    this.closed = false;
  }

  async get(session, range, { signal, context, prefix = false } = {}) {
    if (session.closed || session.mode?.publicationPending === false) this.release(session);
    if (
      this.closed ||
      signal?.aborted ||
      session.closed ||
      session.mode?.publicationPending === false
    )
      return null;
    const large = session.buffer.getLength() > MAX_UNITS;
    if (large && !prefix) return null;
    // Root-range policies describe real document ownership. A policy cannot be
    // applied unchanged to local coordinates in an arbitrary source fragment.
    if (this.grammars.rootLanguageRangesByBuffer?.has(session.buffer)) {
      this.release(session);
      return null;
    }
    // Appends extend the mirror of one immutable revision. Until initialize,
    // these cannot alter the complete lines already selected for the preview.
    const revision =
      session.initialized === false && large ? null : session.buffer.getTextRevision();
    const key = `${session.revision}:${session.generation}:${revision}:${range.startRow}:${range.endRow}`;
    let entry = this.entries.get(session.id);
    if (entry && (entry.key !== key || entry.sourceMode !== session.mode)) {
      this.release(session);
      entry = null;
    }
    if (!entry) {
      entry = {
        key,
        session,
        revision,
        sourceMode: session.mode,
        generation: session.generation,
        sourceRevision: session.revision,
        controller: new AbortController(),
        subscriptions: [],
        disposed: false,
        waiters: 0,
        queryFailed: false,
      };
      this.entries.set(session.id, entry);
      const invalidate = () => this.disposeEntry(entry);
      entry.subscriptions.push(session.buffer.onDidDestroy(invalidate));
      if (revision !== null) entry.subscriptions.push(session.buffer.onDidApplyChanges(invalidate));
      if (session.buffer.onDidChangeLanguageMode)
        entry.subscriptions.push(session.buffer.onDidChangeLanguageMode(invalidate));
      // A cold prefix can also pay for loading WASM and compiling queries.
      // Neither its deadline nor its preparation blocks the real parser.
      entry.timer = setTimeout(invalidate, large ? 3 * this.timeoutMs : this.timeoutMs);
      entry.promise = this.prepare(entry, range, context, prefix).finally(() =>
        clearTimeout(entry.timer),
      );
      // The cache owns preparation even when a requesting viewport is cancelled.
      entry.promise.catch(() => {});
    }
    entry.waiters++;
    try {
      return await waitWithSignal(entry.promise, signal, () => null);
    } finally {
      entry.waiters--;
      if (signal?.aborted && entry.waiters === 0) this.disposeEntry(entry);
    }
  }

  current(entry) {
    return (
      !entry.disposed &&
      !entry.session.closed &&
      entry.session.revision === entry.sourceRevision &&
      entry.session.generation === entry.generation &&
      entry.session.mode === entry.sourceMode &&
      entry.session.mode?.publicationPending !== false &&
      (entry.revision === null
        ? !entry.session.initialized
        : entry.session.buffer.getTextRevision() === entry.revision)
    );
  }

  async prepare(entry, range, context, prefix) {
    try {
      const session = entry.session;
      const window = selectPreviewWindow(session.buffer.getTextSnapshot(), range, { prefix });
      if (!window) {
        this.disposeEntry(entry);
        return null;
      }
      const quiet = quietGrammars(this.grammars, () => {
        entry.queryFailed = true;
      });
      const grammar = session.mode?.grammar ?? this.grammars.grammarForScopeName(session.scopeName);
      if (!grammar || !this.current(entry)) {
        this.disposeEntry(entry);
        return null;
      }
      const buffer = (entry.buffer = this.createBuffer(window.text));
      buffer.getPath = () => session.buffer.getPath();
      this.runtime.registerBuffer(buffer, () => ({
        ...(typeof context === "function" ? context() : context),
        session: session.id,
        revision: entry.sourceRevision,
        scopeName: grammar.scopeName,
        bufferLength: session.buffer.getLength(),
        operation: "preview",
      }));
      const mode = (entry.mode = this.createMode({
        buffer,
        grammar: quiet.grammar(grammar),
        grammars: quiet.registry,
        config: this.config,
        parsePriority: -10,
        queryBudget: { presentationWindowLength: MAX_UNITS },
        reportFailure: () => {
          entry.queryFailed = true;
        },
        syncTimeoutMicros: 1000,
        maxIdleParsersPerLanguage: 0,
      }));
      // No display layer belongs to this private buffer. Its only presentation
      // request is the bounded caller window; exact session analyses never use it.
      mode.requestHighlighting(entry, [], false);
      buffer.setLanguageMode(mode);
      const readiness = Promise.resolve(mode.ready).then(() => mode.atGrammarSettlement());
      const transaction = await waitWithSignal(readiness, entry.controller.signal, () => null);
      const parseError = transaction?.parseError ?? mode.lastTransactionParseError;
      const recoveryError = [transaction?.parseError, mode.lastTransactionParseError].find(
        requiresRecovery,
      );
      // A preview failure is optional only while the shared runtime remains
      // usable. Cooperative memory pressure needs the same recovery signal as
      // a hard WASM trap, even when settlement returns an error as data.
      if (recoveryError) throw recoveryError;
      if (parseError && this.runtime.failure) throw parseError;
      if (
        !transaction ||
        parseError ||
        entry.queryFailed ||
        !this.current(entry) ||
        (window.limited && recoveredInView(mode, window.requestedEndIndex))
      ) {
        this.disposeEntry(entry);
        return null;
      }
      const { text: _text, ...coordinates } = window;
      return { ...coordinates, mode, buffer, dispose: () => this.disposeEntry(entry) };
    } catch (error) {
      this.disposeEntry(entry);
      if (this.runtime.failure || requiresRecovery(error)) throw error;
      return null;
    }
  }

  disposeEntry(entry) {
    if (entry.disposed) return;
    entry.disposed = true;
    clearTimeout(entry.timer);
    entry.controller.abort();
    for (const subscription of entry.subscriptions) subscription.dispose();
    entry.subscriptions.length = 0;
    if (entry.mode && entry.buffer?.getLanguageMode() !== entry.mode) entry.mode.destroy();
    entry.buffer?.destroy();
    if (this.entries.get(entry.session.id) === entry) this.entries.delete(entry.session.id);
  }

  release(session) {
    const entry = this.entries.get(typeof session === "object" ? session.id : session);
    if (entry) this.disposeEntry(entry);
  }

  dispose() {
    this.closed = true;
    for (const entry of this.entries.values()) this.disposeEntry(entry);
  }
}

module.exports = SyntaxPreview;
module.exports.selectPreviewWindow = selectPreviewWindow;
