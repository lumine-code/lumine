module.exports = class CursorsAndInputComponent {
  constructor(props) {
    this.props = props;
    this.refs = {};
    this.cursorNodes = [];
    this.cursorCaches = [];
    this.hiddenInputCache = {};
    this.lastClassName = this.getCursorsClassName();
    this.lastScrollWidth = props.scrollWidth;
    this.lastScrollHeight = props.scrollHeight;

    this.element = document.createElement("div");
    this.element.className = this.lastClassName;
    const style = this.element.style;
    style.position = "absolute";
    style.contain = "strict";
    style.zIndex = 1;
    style.width = props.scrollWidth + "px";
    style.height = props.scrollHeight + "px";
    style.pointerEvents = "none";
    style.userSelect = "none";
    this.refs.cursors = this.element;

    this.buildHiddenInput();
    this.updateCursors();
  }

  update(props) {
    if (props.measuredContent) {
      this.props = props;

      const { scrollWidth, scrollHeight } = props;
      this.updateCursorBlinkSync(props);
      if (scrollWidth !== this.lastScrollWidth) {
        this.element.style.width = scrollWidth + "px";
        this.lastScrollWidth = scrollWidth;
      }
      if (scrollHeight !== this.lastScrollHeight) {
        this.element.style.height = scrollHeight + "px";
        this.lastScrollHeight = scrollHeight;
      }

      this.updateHiddenInput();
      this.updateCursors();
    }
  }

  updateCursorBlinkSync({ cursorsBlinking, cursorsBlinkedOff }) {
    this.props.cursorsBlinking = cursorsBlinking;
    this.props.cursorsBlinkedOff = cursorsBlinkedOff;
    const className = this.getCursorsClassName();
    if (className === this.lastClassName) return;
    this.refs.cursors.className = className;
    this.lastClassName = className;
  }

  pinCursor({ gutterContainer, contentViewport }, line, y, height) {
    const doc = this.element.ownerDocument;
    const band = doc.createElement("div");
    if (line?.element.classList.contains("cursor-line")) {
      // Measure just the theme's cursor style in the same tile. The real row
      // may also have diff, diagnostic or other package decorations.
      band.className = "line cursor-line";
      line.element.parentElement.appendChild(band);
      const style = doc.defaultView.getComputedStyle(band);
      band.style.boxShadow = style.boxShadow;
      band.style.backgroundColor = style.backgroundColor;
    }
    band.className = "pinned-cursor-line";
    band.style.top = y + "px";
    band.style.height = height + "px";
    // Draw behind the text so even a fully opaque theme color leaves glyphs visible.
    contentViewport.prepend(band);
    // Only the gutter pseudo-element needs inherited dimensions. Publishing
    // them on the scrollport restyles every token on press and release.
    const gutter = gutterContainer?.element;
    if (gutter) {
      gutter.setAttribute("data-pinned-cursor", "");
      gutter.style.setProperty("--pinned-cursor-top", band.style.top);
      gutter.style.setProperty("--pinned-cursor-height", band.style.height);
    }
    this.pin = { y, band, gutter };
    this.movePinToLine(line);
  }

  movePinToLine(line) {
    if (!this.pin) return;
    if (this.pin.line !== line) {
      this.pin.line?.setCursorLinePinned(false);
      this.pin.line = line;
      line?.setCursorLinePinned(true);
    }
  }

  positionPin(renderedScrollTop) {
    if (!this.pin || !this.props.hiddenInputPosition) return;
    // Counter the snapped content transform on both the caret and the IME input.
    const offset = this.pin.y + renderedScrollTop - this.props.hiddenInputPosition.pixelTop;
    this.element.style.translate = `0 ${offset}px`;
  }

  releasePin() {
    if (!this.pin) return;
    const { band, gutter, line } = this.pin;
    const geometryChanged = line?.setCursorLinePinned(false);
    this.pin = null;
    this.element.style.translate = "";
    if (gutter) {
      gutter.removeAttribute("data-pinned-cursor");
      gutter.style.removeProperty("--pinned-cursor-top");
      gutter.style.removeProperty("--pinned-cursor-height");
    }
    band.remove();
    return geometryChanged;
  }

  getCursorsClassName() {
    if (!this.props.cursorsBlinking) return "cursors";
    return this.props.cursorsBlinkedOff ? "cursors is-blinking blink-off" : "cursors is-blinking";
  }

  updateCursors() {
    const { lineHeight, decorationsToRender, scrollWidth } = this.props;
    const cursors = decorationsToRender.cursors;
    const cursorHeight = lineHeight + "px";

    while (this.cursorNodes.length > cursors.length) {
      this.cursorNodes.pop().remove();
      this.cursorCaches.pop();
    }

    for (let i = 0; i < cursors.length; i++) {
      const {
        pixelLeft,
        pixelTop,
        pixelWidth,
        className: extraCursorClassName,
        style: extraCursorStyle,
      } = cursors[i];
      let cursorClassName = "cursor";
      if (extraCursorClassName) cursorClassName += " " + extraCursorClassName;

      const cursorStyle = {
        height: cursorHeight,
        width:
          Math.min(pixelWidth, scrollWidth - pixelLeft + (this.props.renderOriginLeft || 0)) + "px",
        transform: `translate(${pixelLeft - (this.props.renderOriginLeft || 0)}px, ${pixelTop - (this.props.renderOriginTop || 0)}px)`,
      };
      if (extraCursorStyle) Object.assign(cursorStyle, extraCursorStyle);

      let node = this.cursorNodes[i];
      let cache = this.cursorCaches[i];
      if (!node) {
        node = document.createElement("div");
        this.element.appendChild(node);
        this.cursorNodes.push(node);
        cache = {};
        this.cursorCaches.push(cache);
      }

      if (cache.className !== cursorClassName) {
        node.className = cursorClassName;
        cache.className = cursorClassName;
      }

      const oldStyle = cache.style;
      if (oldStyle) {
        for (const key in oldStyle) {
          if (!(key in cursorStyle)) node.style[key] = "";
        }
        for (const key in cursorStyle) {
          if (oldStyle[key] !== cursorStyle[key]) node.style[key] = cursorStyle[key];
        }
      } else {
        for (const key in cursorStyle) {
          node.style[key] = cursorStyle[key];
        }
      }
      cache.style = cursorStyle;
    }
  }

  buildHiddenInput() {
    const {
      didBlurHiddenInput,
      didFocusHiddenInput,
      didCopy,
      didCut,
      didPaste,
      didTextInput,
      didKeydown,
      didKeyup,
      didKeypress,
      didCompositionStart,
      didCompositionUpdate,
      didCompositionEnd,
    } = this.props;

    const input = document.createElement("input");
    input.className = "hidden-input";
    input.addEventListener("blur", didBlurHiddenInput);
    input.addEventListener("focus", didFocusHiddenInput);
    input.addEventListener("copy", didCopy);
    input.addEventListener("cut", didCut);
    input.addEventListener("paste", didPaste);
    input.addEventListener("textInput", didTextInput);
    input.addEventListener("keydown", didKeydown);
    input.addEventListener("keyup", didKeyup);
    input.addEventListener("keypress", didKeypress);
    input.addEventListener("compositionstart", didCompositionStart);
    input.addEventListener("compositionupdate", didCompositionUpdate);
    input.addEventListener("compositionend", didCompositionEnd);

    const style = input.style;
    style.position = "absolute";
    style.top = "0px";
    style.left = "0px";
    style.width = "1px";
    style.opacity = 0;
    style.padding = 0;
    style.border = 0;

    this.refs.hiddenInput = input;
    this.element.appendChild(input);
    this.updateHiddenInput();
  }

  updateHiddenInput() {
    const { lineHeight, hiddenInputPosition, tabIndex } = this.props;

    let top, left;
    if (hiddenInputPosition) {
      top = hiddenInputPosition.pixelTop - (this.props.renderOriginTop || 0);
      left = hiddenInputPosition.pixelLeft - (this.props.renderOriginLeft || 0);
    } else {
      top = 0;
      left = 0;
    }

    const input = this.refs.hiddenInput;
    const cache = this.hiddenInputCache;
    if (cache.lineHeight !== lineHeight) {
      input.style.height = lineHeight + "px";
      cache.lineHeight = lineHeight;
    }
    // The caret has already been measured. Move its IME anchor in the
    // same coordinate space without scheduling another layout for the input.
    if (cache.top !== top || cache.left !== left) {
      input.style.transform = `translate(${left}px, ${top}px)`;
      cache.top = top;
      cache.left = left;
    }
    if (cache.tabIndex !== tabIndex) {
      input.tabIndex = tabIndex;
      cache.tabIndex = tabIndex;
    }
  }
};
