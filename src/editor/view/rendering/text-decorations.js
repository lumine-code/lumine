const { objectsEqual } = require("../component-helpers");

function collectTextDecoration(state, decoration, screenRange, marker) {
  if (screenRange.isEmpty()) return;

  const { cursorAnchor } = decoration;
  if (cursorAnchor === "start" || cursorAnchor === "end") {
    const { row, column } = screenRange[cursorAnchor];
    const anchorsByRow = state.cursorAnchors;
    let anchors = anchorsByRow.get(row);
    if (!anchors) anchorsByRow.set(row, (anchors = new Map()));
    // An anchor inside the preceding span comes before generated content
    // attached to either side of the boundary.
    if (cursorAnchor === "end" || !anchors.has(column)) anchors.set(column, cursorAnchor);
  }

  let decorationsForMarker = state.byMarker.get(marker);
  if (!decorationsForMarker) {
    decorationsForMarker = [];
    state.byMarker.set(marker, decorationsForMarker);
    // Keep the endpoints together until we know whether ranges overlap.
    const { start, end } = screenRange;
    state.boundaries.push({ start, end, marker, decorations: decorationsForMarker });
  }
  decorationsForMarker.push(decoration);
}

// Semantic tokens and inlay hints arrive in separate runs. Sort whole
// ranges, keeping the original order for the general sweep on overlap.
function disjointTokens(ranges) {
  const sorted = ranges.toSorted((a, b) => a.start.compare(b.start));
  for (let i = 0; i < sorted.length; i++) {
    const { start, end, decorations } = sorted[i];
    if (
      decorations.length !== 1 ||
      start.row !== end.row ||
      (i && sorted[i - 1].end.compare(start) > 0)
    )
      return;
  }
  return sorted;
}

// A keystroke invalidates screen positions, even on unchanged rows. Compare
// the freshly projected runs in order. Allocate a replacement row only from
// its first difference and leave the arrays held by mounted tiles untouched.
function renderTokenRows(text, previous, tokens, startRow, endRow) {
  let before, next, count;
  const append = (column, className, style) => {
    if (!column && !className && !style) return;
    if (!next) {
      const old = before?.[count];
      if (
        old &&
        old.column === column &&
        old.className === className &&
        !old.cursorAnchor &&
        objectsEqual(old.style, style)
      ) {
        count++;
        return;
      }
      next = count ? before.slice(0, count) : [];
    }
    next.push({ column, className, style });
  };
  for (let i = 0; i < tokens.length;) {
    const row = tokens[i].start.row;
    const index = row - startRow;
    before = previous[index];
    next = null;
    count = 0;
    do {
      const { start, end, decorations } = tokens[i++];
      const decoration = decorations[0];
      const className = decoration.class || undefined;
      const style = decoration.style ? Object.assign({}, decoration.style) : undefined;
      if (row < startRow || row >= endRow) continue;
      append(start.column, className, style);
      if (i === tokens.length || !end.isEqual(tokens[i].start)) append(end.column);
    } while (i < tokens.length && tokens[i].start.row === row);
    if (next) text[index] = next;
    else if (count) text[index] = count === before.length ? before : before.slice(0, count);
  }
}

function renderTextDecorations(view, target, previous) {
  const { boundaries: ranges, byMarker } = target ?? view.textDecorationState;
  if (!ranges.length) return;
  const renderedStartRow = target?.startRow ?? view.getRenderedStartRow();
  const renderedEndRow = target?.endRow ?? view.getRenderedEndRow();
  const tokens = disjointTokens(ranges);
  if (tokens) {
    if (
      !target &&
      previous?.length &&
      tokens.length >= 32 &&
      !view.textDecorationState.cursorAnchors.size &&
      !view.renderedScreenLines.some((line) => line.startScreenColumn != null)
    )
      return renderTokenRows(
        view.decorationsToRender.text,
        previous,
        tokens,
        renderedStartRow,
        renderedEndRow,
      );
    for (let i = 0; i < tokens.length; i++) {
      const { start, end, decorations } = tokens[i];
      const decoration = decorations[0];
      const className = decoration.class || undefined;
      const style = decoration.style ? Object.assign({}, decoration.style) : undefined;
      if (start.row < renderedStartRow || start.row >= renderedEndRow) continue;
      addTextDecorationStart(view, start.row, start.column, className, style, target);
      // Touching tokens share a single boundary, including any caret anchor.
      if (i + 1 === tokens.length || !end.isEqual(tokens[i + 1].start))
        addTextDecorationStart(view, end.row, end.column, undefined, undefined, target);
    }
    return;
  }

  const boundaries = [];
  for (const { start, end, marker } of ranges) {
    boundaries.push({ position: start, starting: [marker] });
    boundaries.push({ position: end, ending: [marker] });
  }
  // Sort all boundaries in ascending order of position
  boundaries.sort((a, b) => a.position.compare(b.position));

  // Compact shared boundaries in place. Adjacent spans can share every
  // boundary, so removing each duplicate would keep moving the entire tail.
  let count = 0;
  for (const boundary of boundaries) {
    const previous = boundaries[count - 1];
    if (previous && previous.position.isEqual(boundary.position)) {
      if (boundary.starting) (previous.starting ??= []).push(...boundary.starting);
      if (boundary.ending) (previous.ending ??= []).push(...boundary.ending);
    } else {
      boundaries[count++] = boundary;
    }
  }
  boundaries.length = count;

  const containingMarkers = [];

  // Iterate over boundaries to build up text decorations.
  for (let i = 0; i < boundaries.length; i++) {
    const boundary = boundaries[i];

    // If multiple markers start here, sort them by order of nesting (markers ending later come first)
    if (boundary.starting && boundary.starting.length > 1) {
      boundary.starting.sort((a, b) => a.compare(b));
    }

    // If multiple markers start here, sort them by order of nesting (markers starting earlier come first)
    if (boundary.ending && boundary.ending.length > 1) {
      boundary.ending.sort((a, b) => b.compare(a));
    }

    // Remove markers ending here from containing markers array
    if (boundary.ending) {
      for (let j = boundary.ending.length - 1; j >= 0; j--) {
        containingMarkers.splice(containingMarkers.lastIndexOf(boundary.ending[j]), 1);
      }
    }
    // Add markers starting here to containing markers array
    if (boundary.starting) containingMarkers.push(...boundary.starting);

    // Determine desired className and style based on containing markers
    let className, style;
    for (let j = 0; j < containingMarkers.length; j++) {
      const marker = containingMarkers[j];
      const decorations = byMarker.get(marker);
      for (let k = 0; k < decorations.length; k++) {
        const decoration = decorations[k];
        if (decoration.class) {
          if (className) {
            className += " " + decoration.class;
          } else {
            className = decoration.class;
          }
        }
        if (decoration.style) {
          if (style) {
            Object.assign(style, decoration.style);
          } else {
            style = Object.assign({}, decoration.style);
          }
        }
      }
    }

    // Add decoration start with className/style for current position's column,
    // and also for the start of every row up until the next decoration boundary
    if (boundary.position.row >= renderedStartRow && boundary.position.row < renderedEndRow) {
      addTextDecorationStart(
        view,
        boundary.position.row,
        boundary.position.column,
        className,
        style,
        target,
      );
    }
    // Undecorated rows start in the default style already. An empty reset
    // on every row between two markers would rebuild all their token nodes
    // whenever either marker crosses the mounted edge during a scroll.
    const nextBoundary = boundaries[i + 1];
    if (nextBoundary && (className || style)) {
      let row = Math.max(boundary.position.row + 1, renderedStartRow);
      const endRow = Math.min(nextBoundary.position.row, renderedEndRow);
      for (; row < endRow; row++) {
        addTextDecorationStart(view, row, 0, className, style, target);
      }

      if (
        row < renderedEndRow &&
        row === nextBoundary.position.row &&
        nextBoundary.position.column !== 0
      ) {
        addTextDecorationStart(view, row, 0, className, style, target);
      }
    }
  }
}

function addTextDecorationStart(view, row, column, className, style, target) {
  const renderedStartRow = target?.startRow ?? view.getRenderedStartRow();
  const text = target?.text ?? view.decorationsToRender.text;
  const index = row - renderedStartRow;
  const decorationStarts = text[index];
  const { cursorAnchors } = target ?? view.textDecorationState;
  let cursorAnchor = cursorAnchors.get(row)?.get(column);
  const line = view.renderedScreenLineForRow(row);
  if (line?.startScreenColumn != null) {
    column -= line.startScreenColumn;
    if (column > line.lineText.length) return;
    if (column < 0 || (column === 0 && cursorAnchor === "end")) cursorAnchor = undefined;
    column = Math.max(0, column);
    if (decorationStarts?.at(-1)?.column === column) decorationStarts.pop();
  }
  // A range ending at column zero, including a clipped horizontal window,
  // needs no reset. Keep explicit caret anchors and mid-line style changes.
  if (column === 0 && !className && !style && !cursorAnchor) {
    if (decorationStarts) text[index] = undefined;
    return;
  }
  const start = { column, className, style };
  if (cursorAnchor) start.cursorAnchor = cursorAnchor;
  (text[index] ??= []).push(start);
}

module.exports = { collectTextDecoration, renderTextDecorations };
