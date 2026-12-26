const { PAINT_TILE_ROWS } = require("../syntax/worker/protocol");
const waitWithSignal = require("../base/wait-with-signal");

/**
 * @public
 * @status public
 *
 * Highlight literal text using the active syntax theme. Each line is a div
 * with class "line" containing text nodes and syntax spans.
 *
 * @memberof lumine.tools
 * @param {String} text - Source text, including any trailing newline.
 * @param {String} scopeName - Registered grammar scope, such as "source.diff".
 * @param {Object} [options]
 * @param {AbortSignal} [options.signal] - Cancel the pending render.
 * @returns {Promise<DocumentFragment|null>} Static lines, or null if highlighting is unavailable or cancelled.
 */
async function highlightText(text, scopeName, { signal } = {}) {
  if (signal?.aborted || !lumine.grammars.grammarForScopeName(scopeName)) return null;
  const editor = lumine.workspace.buildTextEditor({ readOnly: true, keyboardInputEnabled: false });
  try {
    editor.setText(text, { bypassReadOnly: true });
    if (!lumine.grammars.assignLanguageMode(editor, scopeName)) return null;
    editor.setVisible(true);
    return await renderEditorLines(editor, signal);
  } finally {
    if (!editor.isDestroyed()) editor.destroy();
  }
}

async function renderEditorLines(editor, signal) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const subscription = editor.onDidDestroy(cancel);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    if (signal?.aborted || editor.isDestroyed()) return null;
    editor.update({ unwrappedLineLengthLimit: Infinity });
    editor.displayLayer.clearSpatialIndex();
    const mode = editor.getBuffer().getLanguageMode();
    const count = editor.getScreenLineCount();
    const fragment = document.createDocumentFragment();
    // Inline grammar settlement flushes the requested rows. A worker paints
    // separately, so copy one batch at a time before its cache can evict it.
    const batchSize = mode.asynchronousSyntax ? PAINT_TILE_ROWS : count;
    for (let start = 0; start < count; start += batchSize) {
      const end = Math.min(start + batchSize, count);
      editor.displayLayer.prepareHighlightingForScreenRows(start, end, editor, {
        priority: 1,
        prefetch: false,
        maxColumns: Infinity,
      });
      if (start === 0) {
        const settled = editor.whenGrammarSettled({ signal: controller.signal });
        if (!(await waitWithSignal(settled, controller.signal))) return null;
      }
      if (mode.asynchronousSyntax) {
        await waitWithSignal(mode.refresh(), controller.signal);
        if (mode.getHighlightingStatus().state !== "ready") return null;
      }
      if (controller.signal.aborted || editor.getBuffer().getLanguageMode() !== mode) return null;
      copyLines(editor, fragment, start, end);
    }
    return fragment;
  } catch {
    return null;
  } finally {
    controller.abort();
    subscription.dispose();
    signal?.removeEventListener("abort", cancel);
  }
}

// Detached fragments have no rendered editor DOM. Read the display model directly.
function copyLines(editor, replacement, start, end) {
  for (let row = start; row < end; row++) {
    const line = document.createElement("div");
    line.className = "line";
    const openScopes = [];
    const scopeElements = [line];

    for (const token of editor.tokensForScreenRow(row, { highlightingOwner: editor })) {
      let sharedScopeCount = 0;
      while (
        sharedScopeCount < openScopes.length &&
        sharedScopeCount < token.scopes.length &&
        openScopes[sharedScopeCount] === token.scopes[sharedScopeCount]
      ) {
        sharedScopeCount++;
      }
      openScopes.length = sharedScopeCount;
      scopeElements.length = sharedScopeCount + 1;

      for (let index = sharedScopeCount; index < token.scopes.length; index++) {
        const span = document.createElement("span");
        span.className = token.scopes[index];
        scopeElements[scopeElements.length - 1].appendChild(span);
        openScopes.push(token.scopes[index]);
        scopeElements.push(span);
      }
      scopeElements[scopeElements.length - 1].appendChild(document.createTextNode(token.text));
    }
    replacement.appendChild(line);
  }
}

module.exports = { highlightText, renderEditorLines };
