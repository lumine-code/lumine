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
    state.boundaries.push({
      position: screenRange.start,
      starting: [marker],
    });
    state.boundaries.push({
      position: screenRange.end,
      ending: [marker],
    });
  }
  decorationsForMarker.push(decoration);
}

function renderTextDecorations(view, target) {
  const { boundaries, byMarker } = target ?? view.textDecorationState;
  // Sort all boundaries in ascending order of position
  boundaries.sort((a, b) => a.position.compare(b.position));

  // Combine adjacent boundaries with the same position
  for (let i = 0; i < boundaries.length;) {
    const boundary = boundaries[i];
    const nextBoundary = boundaries[i + 1];
    if (nextBoundary && nextBoundary.position.isEqual(boundary.position)) {
      if (nextBoundary.starting) {
        if (boundary.starting) {
          boundary.starting.push(...nextBoundary.starting);
        } else {
          boundary.starting = nextBoundary.starting;
        }
      }

      if (nextBoundary.ending) {
        if (boundary.ending) {
          boundary.ending.push(...nextBoundary.ending);
        } else {
          boundary.ending = nextBoundary.ending;
        }
      }

      boundaries.splice(i + 1, 1);
    } else {
      i++;
    }
  }

  const renderedStartRow = target?.startRow ?? view.getRenderedStartRow();
  const renderedEndRow = target?.endRow ?? view.getRenderedEndRow();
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
    const nextBoundary = boundaries[i + 1];
    if (nextBoundary) {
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
  let decorationStarts = text[row - renderedStartRow];
  if (!decorationStarts) {
    decorationStarts = [];
    text[row - renderedStartRow] = decorationStarts;
  }
  const { cursorAnchors } = target ?? view.textDecorationState;
  let cursorAnchor = cursorAnchors.get(row)?.get(column);
  const line = view.renderedScreenLineForRow(row);
  if (line?.startScreenColumn != null) {
    column -= line.startScreenColumn;
    if (column > line.lineText.length) return;
    if (column < 0 || (column === 0 && cursorAnchor === "end")) cursorAnchor = undefined;
    column = Math.max(0, column);
    if (decorationStarts.at(-1)?.column === column) decorationStarts.pop();
  }
  const start = { column, className, style };
  if (cursorAnchor) start.cursorAnchor = cursorAnchor;
  decorationStarts.push(start);
}

module.exports = { collectTextDecoration, renderTextDecorations };
