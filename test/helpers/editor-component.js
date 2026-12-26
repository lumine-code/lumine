const { beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const TextEditorComponent = require("../../src/editor/view/text-editor-component");
const TextEditor = require("../../src/editor/text-editor");
const ViewRegistry = require("../../src/ui/view-registry");
const TextBuffer = require("../../src/buffer/text-buffer");
const fs = require("node:fs");
const path = require("node:path");

const alternativeScheduler = new ViewRegistry({
  document: {
    defaultView: {
      document: { visibilityState: "visible" },
      requestAnimationFrame: (callback) => setTimeout(callback, 0),
      cancelAnimationFrame: (timeout) => clearTimeout(timeout),
    },
  },
});
const SAMPLE_TEXT = fs.readFileSync(path.join(__dirname, "../../spec/fixtures/sample.js"), "utf8");
const SCROLLBAR_SIZE = 10;

// Compare CSS pixel measurements at the same tolerance as the geometry
// contract. Subpixel tests can opt into a strict (exclusive) bound.
function assertPixels(actual, expected, { tolerance = 1, strict = false } = {}) {
  const difference = Math.abs(actual - expected);
  if (strict ? difference < tolerance : difference <= tolerance) return;
  const bound = strict ? "<" : "≤";
  assert.fail(
    `Expected ${expected}px, got ${actual}px (difference ${difference}px, required ${bound} ${tolerance}px)`,
  );
}

function assertCssPixels(value, expected) {
  assert.ok(value.indexOf("px") >= 1, `Expected a CSS length in pixels, got ${value}`);
  assertPixels(parseFloat(value), expected);
}

function widthForColumns(component, columns) {
  return (
    component.getGutterContainerWidth() +
    columns * component.measurements.baseCharacterWidth +
    SCROLLBAR_SIZE +
    "px"
  );
}

// Keep frame requests independent of window occlusion, including on macOS.
function useEditorComponents(onCreate) {
  let previousScheduler;
  const editors = new Set();
  const trackEditor = (editor) => editors.add(editor);
  const style = document.createElement("style");
  style.textContent = "lumine-text-editor { --scrollbar-size-editor: " + SCROLLBAR_SIZE + "px; }";
  beforeEach(() => {
    previousScheduler = TextEditorComponent.getScheduler();
    TextEditorComponent.setScheduler(alternativeScheduler);
    globalThis.attachToDOM(style);
  });
  afterEach(() => {
    try {
      for (const editor of editors) editor.destroy();
    } finally {
      editors.clear();
      alternativeScheduler.clearDocumentRequests();
      TextEditorComponent.setScheduler(previousScheduler);
    }
  });

  function buildEditor(params = {}) {
    const text = params.text ?? SAMPLE_TEXT;
    const buffer = new TextBuffer({ text });
    const editorParams = { buffer, readOnly: params.readOnly };

    for (const paramName of [
      "mini",
      "autoHeight",
      "autoWidth",
      "lineNumberGutterVisible",
      "showLineNumbers",
      "placeholderText",
      "softWrapped",
      "softWrapMinColumn",
      "softWrapMaxColumn",
      "unwrappedLineLengthLimit",
      "wheelScrollMultiplier",
      "smoothScrolling",
      "wheelScrollDuration",
      "commandScrollDuration",
      "altWheelScrollMultiplier",
      "commandScrollDistance",
    ]) {
      if (params[paramName] != null) editorParams[paramName] = params[paramName];
    }
    if (params.height != null) editorParams.autoHeight = false;
    lumine.grammars.autoAssignLanguageMode(buffer);
    const editor = new TextEditor(editorParams);
    trackEditor(editor);
    onCreate?.(editor);
    return editor;
  }

  function buildComponent(params = {}) {
    const editor = params.editor || buildEditor(params);
    const component = new TextEditorComponent({
      model: editor,
      rowsPerTile: params.rowsPerTile,
      cursorBlinkPeriod: params.cursorBlinkPeriod,
      cursorBlinkResumeDelay: params.cursorBlinkResumeDelay,
      updatedSynchronously: params.updatedSynchronously || false,
      platform: params.platform,
      chromeVersion: params.chromeVersion,
    });
    const { element } = component;
    if (params.scrollbarLayout) element.dataset.scrollbarLayout = params.scrollbarLayout;
    if (!editor.getAutoHeight()) {
      element.style.height = params.height ? params.height + "px" : "600px";
    }
    if (!editor.getAutoWidth()) {
      element.style.width = params.width ? params.width + "px" : "800px";
    }
    if (params.attach !== false) globalThis.attachToDOM(element);
    return { component, element, editor };
  }
  return { buildEditor, buildComponent, trackEditor };
}
function getEditorWidthInBaseCharacters(component) {
  return Math.round(component.getContentViewportWidth() / component.getBaseCharacterWidth());
}

// Drive the resize directly instead of waiting on ResizeObserver delivery:
// an occluded CI host window can stop rendering, so the observer never fires
// and the awaited update never lands - and a size the caller happens to set
// to its current value never fires it at all. didResize measures the new
// size and performs the update synchronously; when the size is unchanged it
// is a no-op, which needs no update either way.
function setEditorHeightInLines(component, heightInLines) {
  component.element.style.height = component.getLineHeight() * heightInLines + "px";
  component.didResize();
}

function setEditorWidthInCharacters(component, widthInCharacters) {
  component.element.style.width = widthForColumns(component, widthInCharacters);
  component.didResize();
}

function verifyCursorPosition(component, cursorNode, row, column) {
  const rect = cursorNode.getBoundingClientRect();
  assertPixels(Math.round(rect.top), clientTopForLine(component, row));
  assert.equal(Math.round(rect.left), Math.round(clientLeftForCharacter(component, row, column)));
}

function clientTopForLine(component, row) {
  return lineNodeForScreenRow(component, row).getBoundingClientRect().top;
}

function clientRectAroundRange(component, row, startColumn, endColumn, index = 0) {
  const textNodes = textNodesForScreenRow(component, row);
  let textNodeStartColumn = 0;
  const range = document.createRange();
  let didSetStart = false;
  let didSetEnd = false;
  for (const textNode of textNodes) {
    const textNodeEndColumn = textNodeStartColumn + textNode.textContent.length;
    if (startColumn < textNodeEndColumn && !didSetStart) {
      range.setStart(textNode, startColumn - textNodeStartColumn);
      didSetStart = true;
    }
    if (endColumn <= textNodeEndColumn && !didSetEnd) {
      range.setEnd(textNode, endColumn - textNodeStartColumn);
      didSetEnd = true;
    }

    if (didSetStart && didSetEnd) {
      let rects = range.getClientRects();
      return rects[index];
    }
    textNodeStartColumn = textNodeEndColumn;
  }
  throw new Error(`Invalid screen range: (${row}, ${startColumn}) — (${row}, ${endColumn})`);
}

// Given a row and column, attempts to extract a `ClientRect` for a single
// character.
function clientRectAroundCharacter(component, row, column, index = 0) {
  return clientRectAroundRange(component, row, column, column + 1, index);
}

function clientLeftForCharacter(component, row, column) {
  const textNodes = textNodesForScreenRow(component, row);
  let textNodeStartColumn = 0;
  for (const textNode of textNodes) {
    const textNodeEndColumn = textNodeStartColumn + textNode.textContent.length;
    if (column < textNodeEndColumn) {
      const range = document.createRange();
      range.setStart(textNode, column - textNodeStartColumn);
      range.setEnd(textNode, column - textNodeStartColumn);
      return range.getBoundingClientRect().left;
    }
    textNodeStartColumn = textNodeEndColumn;
  }

  const lastTextNode = textNodes[textNodes.length - 1];
  const range = document.createRange();
  range.setStart(lastTextNode, 0);
  range.setEnd(lastTextNode, lastTextNode.textContent.length);
  return range.getBoundingClientRect().right;
}

function lineNumberNodeForScreenRow(component, row) {
  const gutterElement = component.refs.gutterContainer.refs.lineNumberGutter.element;
  const tileStartRow = component.tileStartRowForRow(row);
  const tileIndex = component.renderedTileStartRows.indexOf(tileStartRow);
  return gutterElement.children[tileIndex + 1].children[row - tileStartRow];
}

function lineNodeForScreenRow(component, row) {
  const renderedScreenLine = component.renderedScreenLineForRow(row);
  return component.lineComponentsByScreenLineId.get(renderedScreenLine.id).element;
}

function textNodesForScreenRow(component, row) {
  const screenLine = component.renderedScreenLineForRow(row);
  return component.lineComponentsByScreenLineId.get(screenLine.id).textNodes;
}

function setScrollTop(component, scrollTop) {
  component.setScrollTop(scrollTop);
  component.scheduleUpdate();
  return component.getNextUpdatePromise();
}

function setScrollLeft(component, scrollLeft) {
  component.setScrollLeft(scrollLeft);
  component.scheduleUpdate();
  return component.getNextUpdatePromise();
}

function queryOnScreenLineElements(element) {
  return Array.from(element.querySelectorAll(".line:not(.dummy):not([data-off-screen])"));
}

module.exports = {
  assertPixels,
  assertCssPixels,
  widthForColumns,
  useEditorComponents,
  SAMPLE_TEXT,
  SCROLLBAR_SIZE,
  getEditorWidthInBaseCharacters,
  setEditorHeightInLines,
  setEditorWidthInCharacters,
  verifyCursorPosition,
  clientTopForLine,
  clientRectAroundRange,
  clientRectAroundCharacter,
  clientLeftForCharacter,
  lineNumberNodeForScreenRow,
  lineNodeForScreenRow,
  textNodesForScreenRow,
  setScrollTop,
  setScrollLeft,
  queryOnScreenLineElements,
};
