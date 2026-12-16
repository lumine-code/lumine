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
    // Destruction must also finish a render whose grammar never settles.
    const settled = await Promise.race([
      editor.whenGrammarSettled({ signal: controller.signal }),
      new Promise((resolve) => {
        if (controller.signal.aborted) resolve(false);
        else controller.signal.addEventListener("abort", () => resolve(false), { once: true });
      }),
    ]);
    if (!settled || controller.signal.aborted) return null;
    return copyLines(editor);
  } catch {
    return null;
  } finally {
    controller.abort();
    subscription.dispose();
    signal?.removeEventListener("abort", cancel);
  }
}

// Detached fragments have no rendered editor DOM. Read the display model directly.
function copyLines(editor) {
  editor.update({ unwrappedLineLengthLimit: Infinity });
  editor.displayLayer.clearSpatialIndex();
  const replacement = document.createDocumentFragment();
  for (let row = 0; row < editor.getScreenLineCount(); row++) {
    const line = document.createElement("div");
    line.className = "line";
    const openScopes = [];
    const scopeElements = [line];

    for (const token of editor.tokensForScreenRow(row)) {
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
  return replacement;
}

module.exports = { highlightText, renderEditorLines };
