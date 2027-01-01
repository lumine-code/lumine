const { textDecorationsEqual, ZERO_WIDTH_NBSP_CHARACTER } = require("../component-helpers");

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "\r": "&#13;" };
const escapeHTML = (text) => text.replace(/[&<>"\r]/g, (character) => HTML_ESCAPES[character]);
const CURSOR_ANCHOR_STYLE = { display: "inline-block", width: "0px", height: "0px" };
const scopeMarkup = new Map();
const elementOwners = new WeakMap();
const { buildPlan, visit, rewrap, decorationProperty } = require("./line-content-plan");

function isAsciiGraphic(code) {
  return code > 32 && code < 127;
}

// Positive tags give the lengths of text runs. A join across whitespace
// or a non-ASCII character can never qualify in readShapingBoundaries.
// Check the runs before walking the DOM or asking Blink for token colors.
function hasShapingCandidate({ lineText, tags }, decorations) {
  if (decorations) {
    for (const { column } of decorations) {
      if (
        isAsciiGraphic(lineText.charCodeAt(column - 1)) &&
        isAsciiGraphic(lineText.charCodeAt(column))
      )
        return true;
    }
  }
  let column = 0;
  for (const tag of tags) {
    if (tag <= 0) continue;
    column += tag;
    if (column >= lineText.length) break;
    if (
      isAsciiGraphic(lineText.charCodeAt(column - 1)) &&
      isAsciiGraphic(lineText.charCodeAt(column))
    )
      return true;
  }
  return false;
}

function foregroundColor(element, colors) {
  let color = colors.get(element);
  if (color === undefined) {
    const style = element.ownerDocument.defaultView.getComputedStyle(element);
    color = style.webkitTextFillColor || style.color;
    colors.set(element, color);
  }
  return color;
}

function matchesShapingBoundary({ left, right, marker }, boundary) {
  return left === boundary.left && right === boundary.right && right.previousSibling === marker;
}

function scopeOpeningTag(className) {
  let html = scopeMarkup.get(className);
  if (html === undefined) {
    html = `<span class="${escapeHTML(className)}">`;
    // Class strings are immutable, unlike scope IDs across grammar changes.
    // Bound this shared cache so retired grammars cannot accumulate markup.
    if (scopeMarkup.size === 256) scopeMarkup.delete(scopeMarkup.keys().next().value);
    scopeMarkup.set(className, html);
  }
  return html;
}

module.exports = class LineComponent {
  constructor(props) {
    const { nodePool, screenRow, screenLine, lineComponentsByScreenLineId, offScreen } = props;
    this.props = props;
    this.element = nodePool.getElement("DIV", this.buildClassName(), null);
    elementOwners.set(this.element, this);
    this.element.dataset.editorLine = "";
    this.element.dataset.screenRow = screenRow;
    this.cachedTextNodes = null;
    this.updateHorizontalPosition(props);

    if (offScreen) {
      this.element.style.position = "absolute";
      this.element.style.visibility = "hidden";
      this.element.dataset.offScreen = true;
    }

    this.appendContents();
    this.queueShapingUpdate();
    lineComponentsByScreenLineId.set(screenLine.id, this);
  }

  update(newProps) {
    this.updateHorizontalPosition(newProps);
    if (this.props.lineDecoration !== newProps.lineDecoration) {
      this.props.lineDecoration = newProps.lineDecoration;
      this.updateLineClass();
    }

    if (this.props.screenRow !== newProps.screenRow) {
      this.props.screenRow = newProps.screenRow;
      this.element.dataset.screenRow = newProps.screenRow;
      // Row-specific CSS can change spacing as well as token colors.
      this.invalidateTextGeometry();
      this.queueShapingUpdate();
    }

    if (!textDecorationsEqual(this.props.textDecorations, newProps.textDecorations)) {
      this.props.textDecorations = newProps.textDecorations;
      if (!this.reconcileContents(this.props)) {
        // Clear placeholders and fold markers as well as the scope span.
        this.element.replaceChildren();
        this.appendContents();
      }
      this.queueShapingUpdate();
      // The rebuild can change rendered glyph widths (bold ranges, injected
      // ::before content), so this line's cached horizontal pixel positions
      // are stale; evict them so cursors and highlights re-measure.
      this.invalidateTextGeometry();
    }
  }

  invalidateTextGeometry() {
    const { horizontalPixelPositionsByScreenLineId, screenLine, geometryUpdates } = this.props;
    horizontalPixelPositionsByScreenLineId?.delete(screenLine.id);
    geometryUpdates?.add(this);
  }

  queueShapingUpdate() {
    const { shapingUpdates, screenLine, textDecorations } = this.props;
    // Decorations can split a single token. A retargeted line must also
    // remove obsolete markers even when it no longer has any candidates.
    if (
      shapingUpdates &&
      (this.shapingBoundaries || hasShapingCandidate(screenLine, textDecorations))
    ) {
      shapingUpdates.add(this);
    }
  }

  readShapingBoundaries(colors) {
    const boundaries = [];
    const walker = this.element.ownerDocument.createTreeWalker(this.element, NodeFilter.SHOW_TEXT);
    let left = null;
    for (let right; (right = walker.nextNode());) {
      if (!right.length) continue;
      if (
        left &&
        left.parentElement !== right.parentElement &&
        // Keep programming ligatures from spanning styles without splitting
        // grapheme clusters or joining scripts such as Arabic.
        isAsciiGraphic(left.data.charCodeAt(left.length - 1)) &&
        isAsciiGraphic(right.data.charCodeAt(0)) &&
        foregroundColor(left.parentElement, colors) !== foregroundColor(right.parentElement, colors)
      ) {
        boundaries.push({ left, right });
      }
      left = right;
    }
    return boundaries;
  }

  applyShapingBoundaries(boundaries) {
    const previous = this.shapingBoundaries;
    if (!previous && boundaries.length === 0) return;
    if (
      previous?.length === boundaries.length &&
      previous.every((boundary, index) => matchesShapingBoundary(boundary, boundaries[index]))
    )
      return;

    const remaining = previous && new Map(previous.map((boundary) => [boundary.right, boundary]));
    const replacements = new Map();
    for (const boundary of boundaries) {
      const { left, right } = boundary;
      const current = remaining?.get(right);
      if (current && matchesShapingBoundary(current, boundary)) {
        boundary.marker = current.marker;
        remaining.delete(right);
        continue;
      }
      const marker = this.element.ownerDocument.createElement("span");
      marker.setAttribute("aria-hidden", "true");
      // A numeric zero leaves the baseline unchanged and breaks shaping at
      // this inline box's edges (CSS Text, Shaping Across Element Boundaries).
      marker.style.verticalAlign = "0px";
      right.before(marker);
      boundary.marker = marker;
      replacements.set(left, null);
      replacements.set(right, null);
    }
    for (const { left, right, marker } of remaining?.values() ?? []) {
      marker.remove();
      // Reusing a row can remove either former neighbor with its old scope.
      if (this.element.contains(left)) replacements.set(left, null);
      if (this.element.contains(right)) replacements.set(right, null);
    }

    // Blink can reuse one half of a shaped glyph across a new inline boundary.
    // Replacing both text nodes asks it to shape the join again before measuring.
    for (const node of replacements.keys()) {
      const replacement = node.cloneNode();
      node.replaceWith(replacement);
      replacements.set(node, replacement);
    }
    if (this.cachedTextNodes) {
      for (let i = 0; i < this.cachedTextNodes.length; i++) {
        const node = this.cachedTextNodes[i];
        this.cachedTextNodes[i] = replacements.get(node) ?? node;
      }
    }
    for (const boundary of boundaries) {
      boundary.left = replacements.get(boundary.left) ?? boundary.left;
      boundary.right = replacements.get(boundary.right) ?? boundary.right;
    }
    this.shapingBoundaries = boundaries.length ? boundaries : null;
    this.invalidateTextGeometry();
  }

  updateHorizontalPosition(props) {
    if (props.renderOriginLeft !== undefined) this.props.renderOriginLeft = props.renderOriginLeft;
    if (props.baseCharacterWidth !== undefined)
      this.props.baseCharacterWidth = props.baseCharacterWidth;
    const offset =
      (this.props.screenLine.startPixelColumn || 0) * (this.props.baseCharacterWidth || 0) -
      (this.props.renderOriginLeft || 0);
    // A short line far left of the viewport remains invisible without sending
    // an unrepresentable negative coordinate into Blink's layout engine.
    this.element.style.textIndent = Math.max(-1000000, offset) + "px";
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.props.shapingUpdates?.delete(this);
    this.props.geometryUpdates?.delete(this);
    const {
      nodePool,
      lineComponentsByScreenLineId,
      horizontalPixelPositionsByScreenLineId,
      screenLine,
    } = this.props;

    if (lineComponentsByScreenLineId.get(screenLine.id) === this) {
      lineComponentsByScreenLineId.delete(screenLine.id);
      // Evict this line's cached horizontal pixel positions. The cache is keyed
      // by screen-line id, which changes on every edit, so without eviction it
      // grows unbounded for the life of the editor. Scoping it to currently
      // rendered lines keeps it bounded by the viewport; a line scrolled back
      // into view is re-measured cheaply on its next update.
      if (horizontalPixelPositionsByScreenLineId) {
        horizontalPixelPositionsByScreenLineId.delete(screenLine.id);
      }
    }

    // A stale component must never detach or release a shell that has already
    // been acquired by another line during reconciliation.
    if (!this.ownsElement()) return;
    elementOwners.delete(this.element);
    // A package can bind listeners to a pointed line. Never pass those
    // interactions to a different token or row through the node pool.
    const pointed =
      this.element.isConnected && this.element.matches(":hover, :active, :focus-within");
    this.element.remove();
    if (pointed) return;
    // HTML-built descendants were never borrowed from the pool. Retain only
    // the line shell, rather than accumulating unused token nodes there.
    if (this.unpooledContents) this.element.replaceChildren();
    else for (const { marker } of this.shapingBoundaries ?? []) marker.remove();
    nodePool.release(this.element);
  }

  ownsElement() {
    return elementOwners.get(this.element) === this;
  }

  appendContents() {
    this.contentPlan = null;
    this.shapingBoundaries = null;
    this.cursorAnchors?.clear();
    const { screenLine } = this.props;
    this.unpooledContents = screenLine.tags.length >= 8 && !screenLine.lineText.includes("\0");
    if (this.unpooledContents) return this.appendPlannedContents();
    this.appendPooledContents();
  }

  get textNodes() {
    // Painting HTML needs no JavaScript references to each text node. Most
    // rows scrolled through never participate in cursor or range measurement.
    if (this.cachedTextNodes == null) this.collectTextNodes();
    return this.cachedTextNodes;
  }

  set textNodes(nodes) {
    this.cachedTextNodes = nodes;
  }

  collectTextNodes() {
    const nodes = (this.cachedTextNodes ??= []);
    nodes.length = 0;
    const walker = this.element.ownerDocument.createTreeWalker(this.element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node);
  }

  canPlanDecorations(decorations) {
    if (!decorations) return true;
    let previous = -1;
    for (const { column, style, className, cursorAnchor } of decorations) {
      // Only a single custom property has a tracked DOM representation.
      // Duplicate boundaries can create empty text nodes that HTML drops.
      // HTML also replaces NUL in attributes, unlike a direct className write.
      if (
        (style && (!className || !decorationProperty(style))) ||
        cursorAnchor ||
        (className && String(className).includes("\0")) ||
        !Number.isSafeInteger(column) ||
        column < 0 ||
        column <= previous
      )
        return false;
      previous = column;
    }
    return true;
  }

  appendPlannedContents() {
    const { textDecorations } = this.props;
    const plan = this.canPlanDecorations(textDecorations) && buildPlan(this.props);
    if (!plan) {
      this.unpooledContents = false;
      return this.appendPooledContents();
    }
    this.contentPlan = plan;
    if (textDecorations?.some((part) => part.style)) {
      // Keep style values out of the HTML source. Inlay hints can still
      // reuse this plan when semantic highlighting arrives later.
      this.element.replaceChildren();
      visit(this.element, plan, true);
    } else {
      this.element.innerHTML = plan
        .map((part) =>
          part.kind === "open"
            ? part.className === null
              ? "<span>"
              : scopeOpeningTag(part.className)
            : part.kind === "close"
              ? "</span>"
              : escapeHTML(part.value),
        )
        .join("");
    }
    // Once exposed, keep the same array current through decoration rebuilds.
    if (this.cachedTextNodes != null) this.collectTextNodes();
  }

  hasOwnedShell() {
    return (
      this.ownsElement() &&
      this.element.className === this.buildClassName() &&
      this.element.hasAttribute("data-editor-line") &&
      [...this.element.attributes].every(({ name }) =>
        ["class", "style", "data-screen-row", "data-editor-line"].includes(name),
      ) &&
      (this.element.style.length === 0 ||
        (this.element.style.length === 1 && this.element.style.item(0) === "text-indent"))
    );
  }

  matchesSavedContents(props = this.props, nodes = null) {
    if (!this.hasOwnedShell() || this.element.dataset.screenRow !== String(this.props.screenRow))
      return false;
    const plan = this.contentPlan ?? buildPlan(props);
    if (!plan) return false;
    // The node pool clears className on a reused outer span. Fresh spans
    // and parsed HTML omit the attribute altogether.
    if (!this.contentPlan && this.element.firstChild?.getAttribute?.("class") === "")
      plan[0].className = "";
    const markers =
      this.shapingBoundaries && new Set(this.shapingBoundaries.map(({ marker }) => marker));
    return visit(this.element, plan, false, nodes, markers);
  }

  // An edit at the end of one wrapped line also replaces the screen-line
  // IDs of its unchanged prefix. Keep simple pooled rows in their tile
  // only when the new scopes match the actual DOM and measured text nodes.
  canKeepWrappedRow(screenLine, screenRow, textDecorations) {
    return (
      !this.unpooledContents &&
      screenRow === this.props.screenRow &&
      screenLine.softWrapIndent >= 0 &&
      this.props.screenLine.softWrapIndent === screenLine.softWrapIndent &&
      !this.props.textDecorations?.length &&
      !textDecorations?.length &&
      this.props.screenLine.lineText === screenLine.lineText
    );
  }

  // A scroll can recycle the same single text run in a different row.
  // Keep the tag sequence, including empty scopes and the blank placeholder.
  // Retarget still checks the live DOM and the identity of the measured node.
  canMoveTextRun(screenLine, screenRow, textDecorations) {
    const previous = this.props.screenLine;
    return (
      !this.unpooledContents &&
      screenRow !== this.props.screenRow &&
      !this.cursorLinePinned &&
      !this.props.textDecorations?.length &&
      !textDecorations?.length &&
      this.cachedTextNodes?.length === 1 &&
      screenLine.tags.length < 8 &&
      previous.tags.length === screenLine.tags.length &&
      !screenLine.lineText.endsWith(this.props.displayLayer.foldCharacter) &&
      screenLine.tags.every(
        (tag, i) => tag === previous.tags[i] || (tag > 0 && previous.tags[i] > 0),
      )
    );
  }

  reconcileContents(props) {
    if (
      !this.unpooledContents ||
      !this.contentPlan ||
      this.element.contains(this.element.ownerDocument.activeElement) ||
      props.screenLine.tags.length < 8 ||
      props.screenLine.lineText.includes("\0") ||
      !this.canPlanDecorations(props.textDecorations) ||
      !this.hasOwnedShell()
    )
      return false;
    const plan = buildPlan(props);
    if (!plan) return false;
    const sameShape =
      plan.length === this.contentPlan.length &&
      plan.every(
        (part, index) =>
          part.kind === this.contentPlan[index].kind &&
          part.className === this.contentPlan[index].className &&
          !part.property &&
          !this.contentPlan[index].property,
      );
    const markers =
      this.shapingBoundaries && new Set(this.shapingBoundaries.map(({ marker }) => marker));
    if (this.element.matches(":hover, :active")) {
      // Editing a wrapped line can republish an untouched fragment under
      // the mouse. Keep the pointed nodes only if their targets, scopes
      // and text boundaries stay identical. Never recycle a pressed target.
      const previous = this.props;
      if (
        props === previous ||
        this.element.matches(":active") ||
        !sameShape ||
        props.displayLayer !== previous.displayLayer ||
        props.screenRow !== previous.screenRow ||
        props.screenLine.startScreenColumn !== previous.screenLine.startScreenColumn ||
        props.screenLine.softWrapIndent !== previous.screenLine.softWrapIndent ||
        props.screenLine.lineText !== previous.screenLine.lineText ||
        props.lineDecoration !== previous.lineDecoration ||
        !textDecorationsEqual(previous.textDecorations, props.textDecorations) ||
        plan.some((part, i) => part.kind === "text" && part.value !== this.contentPlan[i].value)
      )
        return false;
    }

    const nodes = sameShape || this.cachedTextNodes != null ? [] : null;
    const wrappers = !sameShape && props.screenLine === this.props.screenLine ? new Set() : null;
    const mayRewrap =
      props.screenLine !== this.props.screenLine &&
      this.contentPlan.length !== plan.length &&
      props.screenLine.lineText === this.props.screenLine.lineText;
    const retained = sameShape || mayRewrap ? nodes : null;
    if (!visit(this.element, this.contentPlan, false, retained, markers, wrappers)) return false;
    if (sameShape) {
      let index = 0;
      for (const part of plan)
        if (part.kind === "text") {
          const node = nodes[index++];
          if (node.data !== part.value) node.data = part.value;
        }
    } else if (!mayRewrap || !rewrap(this.element, this.contentPlan, plan)) {
      if (retained) retained.length = 0;
      // Leave owned markers in retained scopes. The next shaping pass keeps
      // valid joins and removes those that no longer have these neighbors.
      visit(this.element, plan, true, nodes, markers, wrappers);
    }
    this.contentPlan = plan;
    if (nodes) {
      if (this.cachedTextNodes == null) this.cachedTextNodes = nodes;
      else {
        this.cachedTextNodes.length = 0;
        for (const node of nodes) this.cachedTextNodes.push(node);
      }
    }
    return true;
  }

  retarget(newProps) {
    const props = { ...this.props, ...newProps };
    if (!this.unpooledContents) {
      const moving = this.canMoveTextRun(props.screenLine, props.screenRow, props.textDecorations);
      if (
        (!moving &&
          !this.canKeepWrappedRow(props.screenLine, props.screenRow, props.textDecorations)) ||
        this.props.displayLayer !== props.displayLayer ||
        this.element.matches(":hover, :active")
      )
        return false;
      const nodes = [];
      if (
        !this.matchesSavedContents(moving ? this.props : props, nodes) ||
        nodes.length !== this.cachedTextNodes.length ||
        nodes.some((node, i) => node !== this.cachedTextNodes[i])
      )
        return false;
      if (moving) {
        const text = props.screenLine.lineText || " ";
        if (nodes[0].data !== text) nodes[0].data = text;
      }
    } else if (!this.reconcileContents(props)) return false;
    const previous = this.props.screenLine;
    if (this.props.lineComponentsByScreenLineId.get(previous.id) === this)
      this.props.lineComponentsByScreenLineId.delete(previous.id);
    this.props.horizontalPixelPositionsByScreenLineId?.delete(previous.id);
    this.props = props;
    const className = this.buildClassName();
    if (this.element.className !== className) this.element.className = className;
    if (this.element.dataset.screenRow !== String(props.screenRow))
      this.element.dataset.screenRow = props.screenRow;
    this.updateHorizontalPosition(props);
    props.lineComponentsByScreenLineId.set(props.screenLine.id, this);
    this.queueShapingUpdate();
    return true;
  }

  appendPooledContents() {
    const { displayLayer, nodePool, screenLine, textDecorations } = this.props;

    (this.cachedTextNodes ??= []).length = 0;

    const { lineText, tags } = screenLine;
    let openScopeNode = nodePool.getElement("SPAN", null, null);
    this.element.appendChild(openScopeNode);

    let decorationIndex = 0;
    let column = 0;
    let activeClassName = null;
    let activeStyle = null;
    let anchorAtStart = false;
    let nextDecoration = textDecorations ? textDecorations[decorationIndex] : null;
    if (nextDecoration && nextDecoration.column === 0) {
      column = nextDecoration.column;
      activeClassName = nextDecoration.className;
      activeStyle = nextDecoration.style;
      anchorAtStart = nextDecoration.cursorAnchor === "start";
      nextDecoration = textDecorations[++decorationIndex];
    }

    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i];
      if (tag !== 0) {
        if (displayLayer.isCloseTag(tag)) {
          openScopeNode = openScopeNode.parentElement;
        } else if (displayLayer.isOpenTag(tag)) {
          const newScopeNode = nodePool.getElement("SPAN", displayLayer.classNameForTag(tag), null);
          openScopeNode.appendChild(newScopeNode);
          openScopeNode = newScopeNode;
        } else {
          const nextTokenColumn = column + tag;
          while (nextDecoration && nextDecoration.column <= nextTokenColumn) {
            const text = lineText.substring(column, nextDecoration.column);
            this.appendTextNode(
              openScopeNode,
              text,
              activeClassName,
              activeStyle,
              anchorAtStart ? column : undefined,
              nextDecoration.cursorAnchor === "end" ? nextDecoration.column : undefined,
            );
            column = nextDecoration.column;
            activeClassName = nextDecoration.className;
            activeStyle = nextDecoration.style;
            anchorAtStart = nextDecoration.cursorAnchor === "start";
            nextDecoration = textDecorations[++decorationIndex];
          }

          if (column < nextTokenColumn) {
            const text = lineText.substring(column, nextTokenColumn);
            this.appendTextNode(
              openScopeNode,
              text,
              activeClassName,
              activeStyle,
              anchorAtStart ? column : undefined,
            );
            anchorAtStart = false;
            column = nextTokenColumn;
          }
        }
      }
    }

    if (column === 0) {
      const textNode = nodePool.getTextNode(" ");
      this.element.appendChild(textNode);
      this.textNodes.push(textNode);
    }

    if (lineText.endsWith(displayLayer.foldCharacter)) {
      // Insert a zero-width non-breaking whitespace, so that LinesYardstick can
      // take the fold-marker::after pseudo-element into account during
      // measurements when such marker is the last character on the line.
      const textNode = nodePool.getTextNode(ZERO_WIDTH_NBSP_CHARACTER);
      this.element.appendChild(textNode);
      this.textNodes.push(textNode);
    }
  }

  appendTextNode(openScopeNode, text, activeClassName, activeStyle, startAnchor, endAnchor) {
    const { nodePool } = this.props;

    if (startAnchor !== undefined) this.appendCursorAnchor(openScopeNode, startAnchor);
    if (activeClassName || activeStyle) {
      const decorationNode = nodePool.getElement("SPAN", activeClassName, activeStyle);
      openScopeNode.appendChild(decorationNode);
      openScopeNode = decorationNode;
    }

    const textNode = nodePool.getTextNode(text);
    openScopeNode.appendChild(textNode);
    this.textNodes.push(textNode);
    if (endAnchor !== undefined) this.appendCursorAnchor(openScopeNode, endAnchor);
  }

  appendCursorAnchor(parent, column) {
    // Empty spans participate in layout without joining the real text nodes.
    // A start anchor precedes ::before; an end anchor sits inside ::after's span.
    const anchor = this.props.nodePool.getElement("SPAN", null, CURSOR_ANCHOR_STYLE);
    parent.appendChild(anchor);
    (this.cursorAnchors ??= new Map()).set(column, anchor);
  }

  setCursorLinePinned(pinned) {
    if (!this.ownsElement()) return;
    this.cursorLinePinned = pinned;
    return this.updateLineClass();
  }

  updateLineClass() {
    const className = this.buildClassName();
    if (this.element.className === className) return false;
    this.element.className = className;
    // Theme rules for the cursor line can change spacing, fonts and ligatures.
    this.invalidateTextGeometry();
    this.queueShapingUpdate();
    return true;
  }

  buildClassName() {
    const { lineDecoration } = this.props;
    let className = "line";
    if (lineDecoration != null) className = className + " " + lineDecoration;
    if (this.cursorLinePinned) return className.replace(/ cursor-line(?= |$)/g, "");
    return className;
  }
};
