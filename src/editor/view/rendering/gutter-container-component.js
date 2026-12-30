const NodePool = require("./node-pool");
const {
  arraysEqual,
  ceilToPhysicalPixelBoundary,
  roundToPhysicalPixelBoundary,
  NBSP_CHARACTER,
  UPDATE_MODE_SCROLL_TILES,
} = require("../component-helpers");

module.exports = class GutterContainerComponent {
  constructor(props) {
    this.props = props;
    this.refs = {};
    this.gutterComponentsByGutter = new Map();
    this.lastTransform = null;

    this.element = document.createElement("div");
    this.element.className = "gutter-container";
    const style = this.element.style;
    style.position = "relative";
    style.zIndex = 1;
    style.backgroundColor = "inherit";
    this.refs.gutterContainer = this.element;

    this.innerElement = document.createElement("div");
    // No `will-change: transform`; see the note in
    // TextEditorComponent::updateContentElement. A compositing layer here would
    // cost the line numbers their subpixel antialiasing. Themes that set
    // `-webkit-font-smoothing: antialiased` on `.line-number` opt out of it
    // anyway, but that should be the theme's call, not the component's.
    this.innerElement.style.display = "flex";
    this.element.appendChild(this.innerElement);

    this.updateGutters();
  }

  update(props) {
    if (this.deferredNumbers || this.shouldUpdate(props)) {
      this.deferredNumbers = false;
      this.props = props;
      this.updateGutters();
    }
  }

  shouldUpdate(props) {
    return (
      !props.measuredContent ||
      props.renderOriginTop !== this.props.renderOriginTop ||
      props.lineNumberGutterWidth !== this.props.lineNumberGutterWidth ||
      props.activeBufferRow !== this.props.activeBufferRow
    );
  }

  // Reconciles one gutter component per rendered gutter, keyed by the gutter
  // model object, preserving the DOM order of guttersToRender. Hidden
  // line-number gutters unmount entirely; hidden custom gutters stay mounted
  // with display: none.
  updateGutters() {
    const { hasInitialMeasurements, scrollHeight, guttersToRender, decorationsToRender } =
      this.props;

    if (hasInitialMeasurements) this.updateScrollTop(this.props.scrollTop);

    const seenGutters = new Set();
    let previousElement = null;
    for (let i = 0; i < guttersToRender.length; i++) {
      const gutter = guttersToRender[i];
      let gutterComponent = this.gutterComponentsByGutter.get(gutter);

      if (gutter.type === "line-number") {
        if (!gutter.isVisible()) {
          if (gutterComponent) this.unmountGutter(gutter, gutterComponent);
          continue;
        }

        const gutterProps = this.buildLineNumberGutterProps(gutter);
        if (gutterComponent) {
          // A moving selection changes the active number before the
          // editor measures its caret and highlights. Leave the stable
          // gutter alone until the final write of this same update.
          if (this.deferLineNumbers(gutterComponent.props, gutterProps)) {
            this.deferredNumbers = true;
          } else gutterComponent.update(gutterProps);
        } else {
          gutterComponent = new LineNumberGutterComponent(gutterProps);
          this.gutterComponentsByGutter.set(gutter, gutterComponent);
          if (gutter.name === "line-number") this.refs.lineNumberGutter = gutterComponent;
        }
      } else {
        const gutterProps = {
          element: gutter.getElement(),
          name: gutter.name,
          visible: gutter.isVisible(),
          height: scrollHeight,
          decorations: decorationsToRender.customGutter.get(gutter.name)?.map((decoration) => ({
            ...decoration,
            top: decoration.top - (this.props.renderOriginTop || 0),
          })),
        };
        if (gutterComponent) {
          gutterComponent.update(gutterProps);
        } else {
          gutterComponent = new CustomGutterComponent(gutterProps);
          this.gutterComponentsByGutter.set(gutter, gutterComponent);
        }
      }

      seenGutters.add(gutter);
      const element = gutterComponent.element;
      if (previousElement == null) {
        if (this.innerElement.firstChild !== element) {
          this.innerElement.insertBefore(element, this.innerElement.firstChild);
        }
      } else if (element.previousSibling !== previousElement) {
        this.innerElement.insertBefore(element, previousElement.nextSibling);
      }
      previousElement = element;
    }

    this.gutterComponentsByGutter.forEach((gutterComponent, gutter) => {
      if (!seenGutters.has(gutter)) this.unmountGutter(gutter, gutterComponent);
    });
  }

  deferLineNumbers(previous, next) {
    const owner = this.props.rootComponent;
    return (
      !this.props.measuredContent &&
      owner.extendSelectionOnScroll &&
      !owner.remeasureGutterDimensions &&
      !owner.updatedSynchronously &&
      next.name === "line-number" &&
      !next.labelFn &&
      !previous.labelFn &&
      previous.maxDigits === next.maxDigits &&
      previous.width === next.width &&
      previous.showLineNumbers === next.showLineNumbers &&
      previous.lineHeight === next.lineHeight &&
      previous.startRow === next.startRow &&
      previous.endRow === next.endRow &&
      !next.blockDecorations?.size &&
      !previous.blockDecorations?.size
    );
  }

  // Moves the already-rendered gutter tiles without reconciling their rows or
  // decorations. TextEditorComponent calls this only while its mounted tile
  // window still covers the viewport.
  updateScrollTop(scrollTop) {
    this.props.scrollTop = scrollTop;
    const transform = `translateY(${(this.props.renderOriginTop || 0) - roundToPhysicalPixelBoundary(scrollTop, this.element.ownerDocument.defaultView.devicePixelRatio)}px)`;
    if (transform !== this.lastTransform) {
      this.innerElement.style.transform = transform;
      this.lastTransform = transform;
    }
  }

  unmountGutter(gutter, gutterComponent) {
    if (gutterComponent.destroy) {
      gutterComponent.destroy();
    } else {
      gutterComponent.element.remove();
    }
    if (this.refs.lineNumberGutter === gutterComponent) {
      delete this.refs.lineNumberGutter;
    }
    this.gutterComponentsByGutter.delete(gutter);
  }

  buildLineNumberGutterProps(gutter) {
    const {
      rootComponent,
      showLineNumbers,
      hasInitialMeasurements,
      lineNumbersToRender,
      renderedStartRow,
      renderedEndRow,
      rowsPerTile,
      decorationsToRender,
      didMeasureVisibleBlockDecoration,
      scrollHeight,
      lineNumberGutterWidth,
      lineHeight,
      activeBufferRow,
      updateMode,
    } = this.props;

    const oneTrueLineNumberGutter = gutter.name === "line-number";
    const width = oneTrueLineNumberGutter ? lineNumberGutterWidth : undefined;

    if (hasInitialMeasurements) {
      const { maxDigits, keys, bufferRows, screenRows, softWrappedFlags, foldableFlags } =
        lineNumbersToRender;
      return {
        element: gutter.getElement(),
        name: gutter.name,
        className: gutter.className,
        labelFn: gutter.labelFn,
        onMouseDown: gutter.onMouseDown,
        onMouseMove: gutter.onMouseMove,
        rootComponent: rootComponent,
        startRow: renderedStartRow,
        endRow: renderedEndRow,
        rowsPerTile: rowsPerTile,
        maxDigits: maxDigits,
        keys: keys,
        bufferRows: bufferRows,
        screenRows: screenRows,
        softWrappedFlags: softWrappedFlags,
        foldableFlags: foldableFlags,
        decorations: decorationsToRender.lineNumbers.get(gutter.name) || [],
        blockDecorations: decorationsToRender.blocks,
        didMeasureVisibleBlockDecoration: didMeasureVisibleBlockDecoration,
        height: scrollHeight,
        width,
        lineHeight: lineHeight,
        showLineNumbers,
        activeBufferRow: oneTrueLineNumberGutter ? activeBufferRow : null,
        showFoldControls: oneTrueLineNumberGutter,
        updateMode,
      };
    } else {
      return {
        element: gutter.getElement(),
        name: gutter.name,
        className: gutter.className,
        onMouseDown: gutter.onMouseDown,
        onMouseMove: gutter.onMouseMove,
        maxDigits: lineNumbersToRender.maxDigits,
        showLineNumbers,
        activeBufferRow: oneTrueLineNumberGutter ? activeBufferRow : null,
        showFoldControls: oneTrueLineNumberGutter,
        updateMode,
      };
    }
  }
};

class LineNumberGutterComponent {
  // Adopts the gutter model's element (`props.element`) and renders a hidden
  // measurement placeholder followed by one absolutely-positioned tile per
  // rendered tile, each holding pooled LineNumberComponents keyed by row key.
  constructor(props) {
    this.props = props;
    this.element = this.props.element;
    this.nodePool = new NodePool();
    this.didMouseDown = this.didMouseDown.bind(this);
    this.didMouseMove = this.didMouseMove.bind(this);
    this.tilesById = new Map();
    this.lastClassName = null;
    this.lastHeight = null;
    this.lastPlaceholderText = undefined;
    this.placeholderTextNode = null;

    this.element.setAttribute("gutter-name", props.name);
    this.element.style.position = "relative";
    this.element.addEventListener("mousedown", this.didMouseDown);
    this.element.addEventListener("mousemove", this.didMouseMove);

    this.placeholderElement = document.createElement("div");
    this.placeholderElement.className = "line-number dummy";
    this.placeholderElement.style.visibility = "hidden";
    this.placeholderIconElement = null;
    if (props.showFoldControls) {
      this.placeholderIconElement = document.createElement("div");
      this.placeholderIconElement.className = "icon-right";
      this.placeholderElement.appendChild(this.placeholderIconElement);
    }
    this.element.appendChild(this.placeholderElement);

    this.updateGutter();
  }

  update(newProps) {
    if (this.shouldUpdate(newProps)) {
      this.props = newProps;
      this.updateGutter();
    }
  }

  destroy() {
    // The adopted element belongs to the Gutter model and is re-adopted by a
    // fresh component when the gutter is hidden and shown again; remove the
    // children and listeners this component installed so re-adoption starts
    // clean, but leave any foreign nodes packages may have added.
    this.element.removeEventListener("mousedown", this.didMouseDown);
    this.element.removeEventListener("mousemove", this.didMouseMove);
    this.placeholderElement.remove();
    this.tilesById.forEach((tile) => {
      tile.element.remove();
    });
    this.tilesById.clear();
    this.element.remove();
  }

  updateGutter() {
    const { height, className, maxDigits, showLineNumbers } = this.props;

    let rootClassName = "gutter line-numbers";
    if (className) {
      rootClassName += " " + className;
    }
    if (rootClassName !== this.lastClassName) {
      this.element.className = rootClassName;
      this.lastClassName = rootClassName;
    }

    const heightPx =
      ceilToPhysicalPixelBoundary(height, this.element.ownerDocument.defaultView.devicePixelRatio) +
      "px";
    if (heightPx !== this.lastHeight) {
      this.element.style.height = heightPx;
      this.lastHeight = heightPx;
    }

    const placeholderText = showLineNumbers ? "0".repeat(maxDigits) : null;
    if (placeholderText !== this.lastPlaceholderText) {
      if (this.placeholderTextNode) {
        this.placeholderTextNode.remove();
        this.placeholderTextNode = null;
      }
      if (placeholderText != null) {
        this.placeholderTextNode = document.createTextNode(placeholderText);
        this.placeholderElement.insertBefore(this.placeholderTextNode, this.placeholderIconElement);
      }
      this.lastPlaceholderText = placeholderText;
    }

    this.updateTiles();
  }

  updateTiles() {
    const { rootComponent, bufferRows, endRow, rowsPerTile, width } = this.props;
    // Keep positioning the tiles even when their rows are unchanged. Labels
    // supplied by packages and margins around blocks can change independently
    // of the line number arrays. A scroll-only pass can skip those inputs too.
    const previous = this.reusableNumbers;
    this.reusableNumbers = null;
    const reusable =
      bufferRows &&
      this.props.updateMode !== UPDATE_MODE_SCROLL_TILES &&
      this.props.name === "line-number" &&
      !this.props.labelFn &&
      !this.props.didMeasureVisibleBlockDecoration &&
      !this.props.blockDecorations.size &&
      rootComponent.lineTopIndex?.isEmpty();

    // Drop retired tiles before checking sibling order. Otherwise losing the
    // first tile on a shorter reveal moves every surviving number through
    // insertBefore, invalidating their styles and detaching focused controls.
    const retained = new Set();
    if (bufferRows) {
      for (const row of rootComponent.renderedTileStartRows)
        retained.add(rootComponent.idsByTileStartRow.get(row));
    }
    for (const [id, tile] of this.tilesById) {
      if (retained.has(id)) continue;
      tile.element.remove();
      for (const number of tile.lineNumbersByKey.values()) number.destroy();
      this.tilesById.delete(id);
    }

    let previousElement = this.placeholderElement;
    if (bufferRows) {
      for (let i = 0; i < rootComponent.renderedTileStartRows.length; i++) {
        const tileStartRow = rootComponent.renderedTileStartRows[i];
        const tileEndRow = Math.min(endRow, tileStartRow + rowsPerTile);
        const tileId = rootComponent.idsByTileStartRow.get(tileStartRow);

        let tile = this.tilesById.get(tileId);
        if (!tile) {
          const tileElement = document.createElement("div");
          const style = tileElement.style;
          // The gutter owns containment for the complete set of tiles. Per-
          // tile layout or paint containment independently snaps fractional
          // boundaries and double-blends translucent line-number decorations
          // in the shared physical pixel. See LinesTileComponent.
          style.contain = "style";
          style.position = "absolute";
          tile = {
            element: tileElement,
            lineNumbersByKey: new Map(),
            height: null,
            width: null,
            top: null,
            startRow: null,
            endRow: null,
          };
          this.tilesById.set(tileId, tile);
        }

        const tileTop =
          rootComponent.pixelPositionBeforeBlocksForRow(tileStartRow) -
          (rootComponent.renderOriginTop || 0);
        const tileBottom =
          rootComponent.pixelPositionBeforeBlocksForRow(tileEndRow) -
          (rootComponent.renderOriginTop || 0);
        const tileHeight = tileBottom - tileTop;
        const tileWidth = width != null && width > 0 ? width + "px" : "";
        if (tile.height !== tileHeight) {
          tile.element.style.height = tileHeight + "px";
          tile.height = tileHeight;
        }
        if (tile.width !== tileWidth) {
          tile.element.style.width = tileWidth;
          tile.width = tileWidth;
        }
        if (tile.top !== tileTop) {
          // Layout `top`, not `transform`: a fractional translateY gives the
          // tile its own pixel-snapping space, painting a hairline seam
          // between adjacent tiles (see LinesTileComponent, which uses
          // `margin-top` because its tiles are static-position anchored).
          tile.element.style.top = tileTop + "px";
          tile.top = tileTop;
        }

        if (
          tile.startRow !== tileStartRow ||
          tile.endRow !== tileEndRow ||
          (this.props.updateMode !== UPDATE_MODE_SCROLL_TILES &&
            !(reusable && previous && this.matchesTileRows(tile, previous)))
        ) {
          this.updateTileLineNumbers(tile, tileStartRow, tileEndRow);
        }
        tile.startRow = tileStartRow;
        tile.endRow = tileEndRow;

        if (tile.element.previousSibling !== previousElement) {
          this.element.insertBefore(tile.element, previousElement.nextSibling);
        }
        previousElement = tile.element;
      }
    }
    if (reusable) this.reusableNumbers = this.props;
  }

  matchesTileRows(tile, previous) {
    const next = this.props;
    if (
      previous.width !== next.width ||
      previous.maxDigits !== next.maxDigits ||
      previous.showLineNumbers !== next.showLineNumbers ||
      previous.lineHeight !== next.lineHeight ||
      tile.lineNumbersByKey.size !== tile.endRow - tile.startRow
    )
      return false;
    let node = tile.element.lastChild;
    for (let row = tile.endRow - 1; row >= tile.startRow; row--) {
      const i = row - previous.startRow;
      const j = row - next.startRow;
      const bufferRow = next.bufferRows[j];
      if (
        previous.keys[i] !== next.keys[j] ||
        previous.bufferRows[i] !== bufferRow ||
        previous.screenRows[i] !== next.screenRows[j] ||
        previous.softWrappedFlags[i] !== next.softWrappedFlags[j] ||
        previous.foldableFlags[i] !== next.foldableFlags[j] ||
        previous.decorations[i] !== next.decorations[j] ||
        (previous.activeBufferRow === bufferRow) !== (next.activeBufferRow === bufferRow) ||
        !node ||
        tile.lineNumbersByKey.get(next.keys[j])?.element !== node
      )
        return false;
      node = node.previousSibling;
    }
    return true;
  }

  updateTileLineNumbers(tile, tileStartRow, tileEndRow) {
    const {
      rootComponent,
      showLineNumbers,
      width,
      startRow,
      maxDigits,
      keys,
      bufferRows,
      screenRows,
      softWrappedFlags,
      foldableFlags,
      decorations,
      showFoldControls,
    } = this.props;

    const rowCount = tileEndRow - tileStartRow;
    const rowPropsByIndex = new Array(rowCount);
    const newKeys = new Set();
    let hasRetainedRows = false;
    for (let row = tileStartRow; row < tileEndRow; row++) {
      const indexInTile = row - tileStartRow;
      const j = row - startRow;
      const key = keys[j];
      if (tile.lineNumbersByKey.has(key)) hasRetainedRows = true;
      const softWrapped = softWrappedFlags[j];
      const foldable = foldableFlags[j];
      const bufferRow = bufferRows[j];
      const screenRow = screenRows[j];

      let className = "line-number";
      // Expose the primary cursor's buffer row without prescribing its look.
      // A wrapped line keeps its numbered row active while the caret moves
      // through its continuations; custom gutters own their own row states.
      if (bufferRow === this.props.activeBufferRow) className += " active-line-number";
      if (showFoldControls && foldable) className = className + " foldable";

      const decorationsForRow = decorations[row - startRow];
      if (decorationsForRow) className = className + " " + decorationsForRow;

      let number = null;
      if (showLineNumbers) {
        if (this.props.labelFn == null) {
          number = softWrapped ? "•" : bufferRow + 1;
          number = NBSP_CHARACTER.repeat(maxDigits - number.length) + number;
        } else {
          number = this.props.labelFn({
            bufferRow,
            screenRow,
            foldable,
            softWrapped,
            maxDigits,
          });
        }
      }

      // We need to adjust the line number position to account for block
      // decorations preceding the current row and following the preceding
      // row. Note that we ignore the latter when the line number starts at
      // the beginning of the tile, because the tile will already be
      // positioned to take into account block decorations added after the
      // last row of the previous tile.
      let marginTop = rootComponent.heightForBlockDecorationsBeforeRow(row);
      if (indexInTile > 0) marginTop += rootComponent.heightForBlockDecorationsAfterRow(row - 1);

      rowPropsByIndex[indexInTile] = {
        key,
        className,
        width,
        bufferRow,
        screenRow,
        number,
        marginTop,
        nodePool: this.nodePool,
        showFoldControls,
      };
      newKeys.add(key);
    }

    // A distant scroll replaces every numbered row in a tile. Batch the live
    // child mutations, preserving the ordinary path for retained rows, focus
    // and package-owned children outside the numbered rows.
    let replaceRows =
      tile.lineNumbersByKey.size > 0 &&
      !hasRetainedRows &&
      !tile.element.contains(tile.element.ownerDocument.activeElement) &&
      tile.element.childNodes.length === tile.lineNumbersByKey.size;
    if (replaceRows) {
      for (const row of tile.lineNumbersByKey.values()) {
        if (row.element.parentNode !== tile.element) {
          replaceRows = false;
          break;
        }
      }
    }
    // Stable row slots need only new labels and attributes on a distant
    // scroll. Keep the existing icon/text nodes and their resolved styles.
    // Foreign children and focused content retain the ordinary keyed path.
    if (replaceRows && tile.lineNumbersByKey.size === rowCount) {
      const rows = [...tile.lineNumbersByKey.values()].sort(
        (a, b) => a.props.screenRow - b.props.screenRow,
      );
      if (rows.every((row) => row.hasOwnedContents())) {
        tile.lineNumbersByKey.clear();
        for (let i = 0; i < rows.length; i++) {
          rows[i].update(rowPropsByIndex[i]);
          tile.lineNumbersByKey.set(rowPropsByIndex[i].key, rows[i]);
        }
        return;
      }
    }
    let target = tile.element;
    if (replaceRows) {
      tile.element.replaceChildren();
      target = tile.element.ownerDocument.createDocumentFragment();
    }
    tile.lineNumbersByKey.forEach((lineNumberComponent, key) => {
      if (!newKeys.has(key)) {
        lineNumberComponent.destroy();
        tile.lineNumbersByKey.delete(key);
      }
    });

    // Walk backwards so each element can be positioned before its successor
    // with a single insertBefore when it is new or out of order.
    let nextElement = null;
    for (let i = rowCount - 1; i >= 0; i--) {
      const rowProps = rowPropsByIndex[i];
      let lineNumberComponent = tile.lineNumbersByKey.get(rowProps.key);
      if (lineNumberComponent) {
        lineNumberComponent.update(rowProps);
      } else {
        lineNumberComponent = new LineNumberComponent(rowProps);
        tile.lineNumbersByKey.set(rowProps.key, lineNumberComponent);
      }
      const element = lineNumberComponent.element;
      if (element.parentNode !== target || element.nextSibling !== nextElement) {
        target.insertBefore(element, nextElement);
      }
      nextElement = element;
    }
    if (replaceRows) tile.element.appendChild(target);
  }

  shouldUpdate(newProps) {
    const oldProps = this.props;

    if (newProps.updateMode !== UPDATE_MODE_SCROLL_TILES) return true;
    if (oldProps.showLineNumbers !== newProps.showLineNumbers) return true;
    if (oldProps.activeBufferRow !== newProps.activeBufferRow) return true;
    if (oldProps.height !== newProps.height) return true;
    if (oldProps.width !== newProps.width) return true;
    if (oldProps.lineHeight !== newProps.lineHeight) return true;
    if (oldProps.startRow !== newProps.startRow) return true;
    if (oldProps.endRow !== newProps.endRow) return true;
    if (oldProps.rowsPerTile !== newProps.rowsPerTile) return true;
    if (oldProps.maxDigits !== newProps.maxDigits) return true;
    if (oldProps.labelFn !== newProps.labelFn) return true;
    if (oldProps.className !== newProps.className) return true;
    if (newProps.didMeasureVisibleBlockDecoration) return true;
    if (!arraysEqual(oldProps.keys, newProps.keys)) return true;
    if (!arraysEqual(oldProps.bufferRows, newProps.bufferRows)) return true;
    if (!arraysEqual(oldProps.foldableFlags, newProps.foldableFlags)) return true;
    if (!arraysEqual(oldProps.decorations, newProps.decorations)) return true;

    let oldTileStartRow = oldProps.startRow;
    let newTileStartRow = newProps.startRow;
    while (oldTileStartRow < oldProps.endRow || newTileStartRow < newProps.endRow) {
      let oldTileBlockDecorations = oldProps.blockDecorations.get(oldTileStartRow);
      let newTileBlockDecorations = newProps.blockDecorations.get(newTileStartRow);

      if (oldTileBlockDecorations && newTileBlockDecorations) {
        if (oldTileBlockDecorations.size !== newTileBlockDecorations.size) return true;

        let blockDecorationsChanged = false;

        oldTileBlockDecorations.forEach((oldDecorations, screenLineId) => {
          if (!blockDecorationsChanged) {
            const newDecorations = newTileBlockDecorations.get(screenLineId);
            blockDecorationsChanged =
              newDecorations == null || !arraysEqual(oldDecorations, newDecorations);
          }
        });
        if (blockDecorationsChanged) return true;

        newTileBlockDecorations.forEach((newDecorations, screenLineId) => {
          if (!blockDecorationsChanged) {
            const oldDecorations = oldTileBlockDecorations.get(screenLineId);
            blockDecorationsChanged = oldDecorations == null;
          }
        });
        if (blockDecorationsChanged) return true;
      } else if (oldTileBlockDecorations) {
        return true;
      } else if (newTileBlockDecorations) {
        return true;
      }

      oldTileStartRow += oldProps.rowsPerTile;
      newTileStartRow += newProps.rowsPerTile;
    }

    return false;
  }

  didMouseDown(event) {
    if (this.props.onMouseDown == null) {
      this.props.rootComponent.didMouseDownOnLineNumberGutter(event);
    } else {
      const row = this.rowForMouseEvent(event);
      if (row == null) return;
      this.props.onMouseDown({
        bufferRow: row.bufferRow,
        screenRow: row.screenRow,
        domEvent: event,
      });
    }
  }

  didMouseMove(event) {
    if (this.props.onMouseMove != null) {
      const row = this.rowForMouseEvent(event);
      if (row == null) return;
      this.props.onMouseMove({
        bufferRow: row.bufferRow,
        screenRow: row.screenRow,
        domEvent: event,
      });
    }
  }

  rowForMouseEvent(event) {
    const lineNumber = event.target?.closest?.(".line-number[data-buffer-row][data-screen-row]");
    if (lineNumber == null || !this.element.contains(lineNumber)) return null;

    const bufferRow = parseInt(lineNumber.dataset.bufferRow, 10);
    const screenRow = parseInt(lineNumber.dataset.screenRow, 10);
    if (!Number.isInteger(bufferRow) || !Number.isInteger(screenRow)) return null;

    return { bufferRow, screenRow };
  }
}

class LineNumberComponent {
  constructor(props) {
    const {
      className,
      width,
      marginTop,
      bufferRow,
      screenRow,
      number,
      nodePool,
      showFoldControls,
    } = props;
    this.props = props;
    const style = {};
    if (width != null && width > 0) style.width = width + "px";
    if (marginTop != null && marginTop > 0) style.marginTop = marginTop + "px";
    this.element = nodePool.getElement("DIV", className, style);
    this.element.dataset.bufferRow = bufferRow;
    this.element.dataset.screenRow = screenRow;
    if (number != null) this.element.appendChild(nodePool.getTextNode(number));
    if (showFoldControls) {
      this.element.appendChild(nodePool.getElement("DIV", "icon-right", null));
    }
  }

  destroy() {
    this.element.remove();
    this.props.nodePool.release(this.element);
  }

  hasOwnedContents() {
    const { number, showFoldControls } = this.props;
    const nodes = this.element.childNodes;
    if (nodes.length !== Number(number != null) + Number(showFoldControls)) return false;
    if (number != null && nodes[0].nodeType !== 3) return false;
    const icon = showFoldControls && nodes[nodes.length - 1];
    return !icon || (icon.nodeType === 1 && icon.className === "icon-right" && !icon.firstChild);
  }

  update(props) {
    const { nodePool, className, width, marginTop, bufferRow, screenRow, number } = props;

    if (this.props.bufferRow !== bufferRow) this.element.dataset.bufferRow = bufferRow;
    if (this.props.screenRow !== screenRow) this.element.dataset.screenRow = screenRow;
    if (this.props.className !== className) this.element.className = className;
    if (this.props.width !== width) {
      if (width != null && width > 0) {
        this.element.style.width = width + "px";
      } else {
        this.element.style.width = "";
      }
    }
    if (this.props.marginTop !== marginTop) {
      if (marginTop != null && marginTop > 0) {
        this.element.style.marginTop = marginTop + "px";
      } else {
        this.element.style.marginTop = "";
      }
    }

    if (this.props.number !== number) {
      if (this.props.number != null && number != null) {
        this.element.firstChild.data = number;
      } else if (this.props.number != null) {
        const numberNode = this.element.firstChild;
        numberNode.remove();
        nodePool.release(numberNode);
      } else if (number != null) {
        this.element.insertBefore(nodePool.getTextNode(number), this.element.firstChild);
      }
    }

    if (this.props.showFoldControls !== props.showFoldControls) {
      if (props.showFoldControls)
        this.element.appendChild(nodePool.getElement("DIV", "icon-right", null));
      else {
        const icon = this.element.querySelector(":scope > .icon-right");
        if (icon) {
          icon.remove();
          nodePool.release(icon);
        }
      }
    }

    this.props = props;
  }
}

class CustomGutterComponent {
  // Adopts the gutter model's element (`props.element`); the element outlives
  // this component, so destroy only detaches it from the container.
  constructor(props) {
    this.props = props;
    this.element = this.props.element;
    this.decorationComponents = [];
    this.lastClassName = null;
    this.lastVisible = null;
    this.lastHeight = null;

    this.element.setAttribute("gutter-name", props.name);
    this.decorationsElement = document.createElement("div");
    this.decorationsElement.className = "custom-decorations";
    this.element.appendChild(this.decorationsElement);

    this.updateGutter();
  }

  update(props) {
    this.props = props;
    this.updateGutter();
  }

  destroy() {
    this.element.remove();
  }

  updateGutter() {
    let className = "gutter";
    if (this.props.className) {
      className += " " + this.props.className;
    }
    if (className !== this.lastClassName) {
      this.element.className = className;
      this.lastClassName = className;
    }

    const visible = this.props.visible;
    if (visible !== this.lastVisible) {
      this.element.style.display = visible ? "" : "none";
      this.lastVisible = visible;
    }

    const height = this.props.height;
    if (height !== this.lastHeight) {
      this.decorationsElement.style.height = height + "px";
      this.lastHeight = height;
    }

    this.updateDecorations();
  }

  // Syncs decoration components positionally, matching the unkeyed child
  // reconciliation the previous virtual-DOM diff performed.
  updateDecorations() {
    const decorations = this.props.decorations || [];

    while (this.decorationComponents.length > decorations.length) {
      this.decorationComponents.pop().element.remove();
    }

    for (let i = 0; i < decorations.length; i++) {
      const { className, element, top, height } = decorations[i];
      const decorationProps = { className, element, top, height };
      if (i < this.decorationComponents.length) {
        this.decorationComponents[i].update(decorationProps);
      } else {
        const component = new CustomGutterDecorationComponent(decorationProps);
        this.decorationsElement.appendChild(component.element);
        this.decorationComponents.push(component);
      }
    }
  }
}

class CustomGutterDecorationComponent {
  constructor(props) {
    this.props = props;
    this.element = document.createElement("div");
    const { top, height, className, element } = this.props;

    this.element.style.position = "absolute";
    this.element.style.top = top + "px";
    this.element.style.height = height + "px";
    if (className != null) this.element.className = className;
    if (element != null) {
      this.element.appendChild(element);
      element.style.height = height + "px";
    }
  }

  update(newProps) {
    const oldProps = this.props;
    this.props = newProps;

    if (newProps.top !== oldProps.top) this.element.style.top = newProps.top + "px";
    if (newProps.height !== oldProps.height) {
      this.element.style.height = newProps.height + "px";
      if (newProps.element) newProps.element.style.height = newProps.height + "px";
    }
    if (newProps.className !== oldProps.className)
      this.element.className = newProps.className || "";
    if (newProps.element !== oldProps.element) {
      if (this.element.firstChild) this.element.firstChild.remove();
      if (newProps.element != null) {
        this.element.appendChild(newProps.element);
        newProps.element.style.height = newProps.height + "px";
      }
    }
  }
}
