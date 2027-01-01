const classTokens = require("../../../ui/class-tokens");

module.exports = class HighlightsComponent {
  constructor(props) {
    this.props = {};
    this.element = document.createElement("div");
    this.element.className = "highlights";
    this.element.style.contain = "strict";
    this.element.style.position = "absolute";
    this.element.style.overflow = "hidden";
    this.element.style.userSelect = "none";
    this.highlightComponentsByKey = new Map();
    this.update(props);
  }

  destroy() {
    this.groups?.forEach(({ element }) => element.remove());
    this.groups?.clear();
    this.highlightComponentsByKey.forEach((highlightComponent) => {
      highlightComponent.destroy();
    });
    this.highlightComponentsByKey.clear();
  }

  cancelFlashes() {
    for (const component of this.highlightComponentsByKey.values()) component.cancelFlashes();
  }

  update(newProps) {
    if (this.shouldUpdate(newProps)) {
      const sameGroups = this.groups?.size && this.matchGroups(newProps);
      this.props = newProps;
      const { height, width, lineHeight, highlightDecorations } = this.props;

      this.element.style.height = height + "px";
      this.element.style.width = width + "px";

      const visibleHighlightDecorations = new Set();
      let paths;
      if (highlightDecorations) {
        for (let i = 0; i < highlightDecorations.length; i++) {
          const highlightDecoration = highlightDecorations[i];
          const { screenRange, className } = highlightDecoration;
          if (
            highlightDecoration.groupHighlights &&
            className &&
            !highlightDecoration.flashRequested &&
            screenRange.start.row === screenRange.end.row
          ) {
            // Rectangles come from the same DOM ranges as regular highlights,
            // including separate runs of bidirectional text. Paint the union
            // of each class once, behind interactive selections.
            if (sameGroups) continue;
            paths ??= new Map();
            let path = paths.get(className) ?? "";
            const top = highlightDecoration.startPixelTop - (newProps.renderOriginTop || 0);
            for (const { left, width } of highlightDecoration.startRects) {
              if (width > 0) path += `M${left} ${top}h${width}v${lineHeight}h${-width}Z`;
            }
            paths.set(className, path);
            continue;
          }
          const renderOriginTop = newProps.renderOriginTop || 0;
          let highlightComponent = this.highlightComponentsByKey.get(highlightDecoration.key);
          const previous = highlightComponent?.props;
          if (
            previous &&
            !highlightDecoration.groupHighlights &&
            previous.lineHeight === lineHeight &&
            previous.renderOriginTop === renderOriginTop &&
            sameHighlight(previous, highlightDecoration)
          ) {
            visibleHighlightDecorations.add(highlightDecoration.key);
            continue;
          }
          const highlightProps = Object.assign(
            { lineHeight, renderOriginTop },
            highlightDecoration,
          );

          if (highlightComponent) {
            highlightComponent.update(highlightProps);
          } else {
            highlightComponent = new HighlightComponent(highlightProps);
            this.element.appendChild(highlightComponent.element);
            this.highlightComponentsByKey.set(highlightDecoration.key, highlightComponent);
          }

          highlightDecorations[i].flashRequested = false;
          visibleHighlightDecorations.add(highlightDecoration.key);
        }
      }

      if (!sameGroups && (paths || this.groups?.size)) this.updateGroups(paths);
      this.highlightComponentsByKey.forEach((highlightComponent, key) => {
        if (!visibleHighlightDecorations.has(key)) {
          highlightComponent.destroy();
          this.highlightComponentsByKey.delete(key);
        }
      });
    } else if (newProps.hasInitialMeasurements) {
      // Geometry can survive a remount. Keep references to this pass,
      // so an unchanged mark cannot pin an old line or its DOM.
      this.props = newProps;
    }
  }

  // A moving selection often shares a list with thousands of static
  // matches. Check these before constructing the same path string again.
  matchGroups(next) {
    const previous = this.props;
    const before = previous.highlightDecorations;
    const after = next.highlightDecorations;
    if (
      !before ||
      !after ||
      before.length !== after.length ||
      previous.lineHeight !== next.lineHeight ||
      previous.renderOriginTop !== next.renderOriginTop
    )
      return false;
    for (let i = 0; i < after.length; i++) {
      if (!before[i].groupHighlights && !after[i].groupHighlights) continue;
      if (this.highlightComponentsByKey.has(after[i].key) || !sameHighlight(before[i], after[i]))
        return false;
    }
    return true;
  }

  updateGroups(paths) {
    const groups = (this.groups ??= new Map());
    for (const [name, group] of groups) {
      if (!paths?.has(name)) {
        group.element.remove();
        groups.delete(name);
      }
    }
    if (!paths) return;
    const doc = this.element.ownerDocument;
    for (const [name, d] of paths) {
      let group = groups.get(name);
      if (!group) {
        const element = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
        element.setAttribute("class", "highlight " + name);
        element.setAttribute("aria-hidden", "true");
        element.style.cssText =
          "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:-2";
        const path = doc.createElementNS(element.namespaceURI, "path");
        path.setAttribute("class", "region " + name);
        path.setAttribute("shape-rendering", "crispEdges");
        element.appendChild(path);
        this.element.appendChild(element);
        groups.set(name, (group = { element, path }));
      }
      if (group.d !== d) {
        group.path.setAttribute("d", d);
        group.d = d;
      }
    }
  }

  shouldUpdate(newProps) {
    const oldProps = this.props;

    if (!newProps.hasInitialMeasurements) return false;

    if (oldProps.width !== newProps.width) return true;
    if (oldProps.height !== newProps.height) return true;
    if (oldProps.lineHeight !== newProps.lineHeight) return true;
    if (oldProps.renderOriginTop !== newProps.renderOriginTop) return true;
    if (!oldProps.highlightDecorations && newProps.highlightDecorations) return true;
    if (oldProps.highlightDecorations && !newProps.highlightDecorations) return true;
    if (oldProps.highlightDecorations && newProps.highlightDecorations) {
      if (oldProps.highlightDecorations.length !== newProps.highlightDecorations.length)
        return true;

      for (let i = 0, length = oldProps.highlightDecorations.length; i < length; i++) {
        const oldHighlight = oldProps.highlightDecorations[i];
        const newHighlight = newProps.highlightDecorations[i];
        if (!sameHighlight(oldHighlight, newHighlight)) return true;
        if (newHighlight.groupHighlights && this.highlightComponentsByKey.has(newHighlight.key))
          return true;
      }
    }
  }
};

// Fresh DOM rectangles can describe the same horizontal runs. Compare
// the values used by both the regions and their grouped SVG path.
function sameHighlight(previous, next) {
  return (
    previous.key === next.key &&
    previous.className === next.className &&
    previous.groupHighlights === next.groupHighlights &&
    !next.flashRequested &&
    previous.startPixelTop === next.startPixelTop &&
    previous.endPixelTop === next.endPixelTop &&
    previous.screenRange.isEqual(next.screenRange) &&
    sameHorizontalRects(previous.startRects, next.startRects) &&
    sameHorizontalRects(previous.endRects, next.endRects)
  );
}

class HighlightComponent {
  constructor(props) {
    this.props = props;
    this.element = document.createElement("div");
    this.lastClassName = null;
    this.renderRegions();
    if (this.props.flashRequested) this.performFlash();
  }

  destroy() {
    this.cancelFlashes();
    this.element.remove();
  }

  update(newProps) {
    const previous = this.props;
    const rangeChanged = !previous.screenRange.isEqual(newProps.screenRange);
    if (rangeChanged) this.cancelFlashes();

    this.props = newProps;
    // Every selection frame measures fresh client rects for all visible
    // highlights. Keep unchanged regions attached while the selection moves.
    if (
      rangeChanged ||
      previous.className !== newProps.className ||
      previous.lineHeight !== newProps.lineHeight ||
      previous.renderOriginTop !== newProps.renderOriginTop ||
      previous.startPixelTop !== newProps.startPixelTop ||
      previous.endPixelTop !== newProps.endPixelTop ||
      !sameHorizontalRects(previous.startRects, newProps.startRects) ||
      !sameHorizontalRects(previous.endRects, newProps.endRects)
    )
      this.renderRegions();
    if (newProps.flashRequested) this.performFlash();
  }

  performFlash() {
    const { flashClass, flashDuration } = this.props;
    for (const token of new Set(classTokens(flashClass))) this.flashToken(token, flashDuration);
  }

  flashToken(flashClass, flashDuration) {
    if (!this.flashStatesByClassName) this.flashStatesByClassName = new Map();

    const restart = this.element.classList.contains(flashClass);
    this.cancelFlash(flashClass);

    const state = {
      window: this.element.ownerDocument.defaultView,
      animationFrame: null,
      timeout: null,
    };
    this.flashStatesByClassName.set(flashClass, state);
    const start = () => {
      if (this.flashStatesByClassName.get(flashClass) !== state) return;
      state.animationFrame = null;
      this.element.classList.add(flashClass);
      state.timeout = state.window.setTimeout(() => {
        if (this.flashStatesByClassName.get(flashClass) !== state) return;
        this.flashStatesByClassName.delete(flashClass);
        this.element.classList.remove(flashClass);
      }, flashDuration);
    };

    // Leave one frame without the class when restarting the same flash so its
    // CSS animation starts again. Keep the request so a range change can cancel
    // it before that frame arrives.
    if (restart) {
      state.animationFrame = state.window.requestAnimationFrame(start);
    } else {
      start();
    }
  }

  cancelFlash(className) {
    const state = this.flashStatesByClassName?.get(className);
    if (state) {
      if (state.animationFrame != null) state.window.cancelAnimationFrame(state.animationFrame);
      if (state.timeout != null) state.window.clearTimeout(state.timeout);
      this.flashStatesByClassName.delete(className);
    }
    this.element.classList.remove(className);
  }

  cancelFlashes() {
    if (!this.flashStatesByClassName) return;
    for (const className of Array.from(this.flashStatesByClassName.keys())) {
      this.cancelFlash(className);
    }
  }

  // Only write a changed class name so in-progress flashes survive geometry updates.
  renderRegions() {
    const { className, screenRange, lineHeight, startRects, endRects } = this.props;
    const startPixelTop = this.props.startPixelTop - (this.props.renderOriginTop || 0);
    const endPixelTop = this.props.endPixelTop - (this.props.renderOriginTop || 0);
    const regionClassName = "region " + className;

    const rootClassName = "highlight " + className;
    if (rootClassName !== this.lastClassName) {
      this.element.className = rootClassName;
      this.lastClassName = rootClassName;
    }

    let count = 0;
    const region = (top, left, width, height) => {
      // Reuse the region as its endpoint moves. A full-width run uses
      // right instead of width, so clear the old constraint in both directions.
      let child = this.element.children[count++];
      if (!child) {
        child = this.element.ownerDocument.createElement("div");
        child.style.position = "absolute";
        child.style.boxSizing = "border-box";
        this.element.appendChild(child);
      }
      if (child.className !== regionClassName) child.className = regionClassName;
      const style = child.style;
      style.top = top + "px";
      style.left = left + "px";
      style.height = Math.max(0, height) + "px";
      style.width = width == null ? "" : Math.max(0, width) + "px";
      style.right = width == null ? "0px" : "";
    };
    if (screenRange.start.row === screenRange.end.row) {
      // One row can contain several bidirectional runs.
      for (const r of startRects) region(startPixelTop, r.left, r.width, lineHeight);
    } else {
      let rightmost;
      for (const r of startRects) if (!rightmost || r.right > rightmost.right) rightmost = r;
      for (const r of startRects)
        region(startPixelTop, r.left, r === rightmost ? null : r.width, lineHeight);
      if (screenRange.end.row - screenRange.start.row > 1)
        region(startPixelTop + lineHeight, 0, null, endPixelTop - startPixelTop - lineHeight * 2);
      if (endRects) {
        let leftmost;
        for (const r of endRects) if (!leftmost || r.left < leftmost.left) leftmost = r;
        for (const r of endRects) {
          const first = r === leftmost;
          region(
            endPixelTop - lineHeight,
            first ? 0 : r.left,
            first ? r.left + r.width : r.width,
            lineHeight,
          );
        }
      }
    }
    while (this.element.childElementCount > count) this.element.lastElementChild.remove();
  }
}

function sameHorizontalRects(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].left !== b[i].left || a[i].width !== b[i].width || a[i].right !== b[i].right)
      return false;
  }
  return true;
}
