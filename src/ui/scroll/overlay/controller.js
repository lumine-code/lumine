"use strict";

// Also serialized into isolated documents. All dependencies enter through the factory.
module.exports = function createController({
  clamp,
  ScrollbarActivity,
  OverlayScrollbar,
  scrollbarSize,
  scrollbarPresentation,
}) {
  const owners = new WeakMap();
  let nextAnchorId = 0;

  class DOMScrollbarController {
    static initialState(element) {
      return {
        scrollTop: element.scrollTop,
        scrollLeft: element.scrollLeft,
        layout: scrollbarPresentation(element).layout,
      };
    }

    constructor(manager, element, options = {}, initial) {
      // Capture the initial native offsets before chrome changes styles. This
      // distinguishes a real first movement from a delayed duplicate event,
      // including a scrollport restored to a nonzero offset before attaching.
      this.scrollTop = initial?.scrollTop ?? element.scrollTop;
      this.scrollLeft = initial?.scrollLeft ?? element.scrollLeft;
      this.positionVersion = 0;
      this.layoutVersion = 0;
      this.navigationVersion = 0;
      owners.get(element)?.destroy();
      owners.set(element, this);
      this.manager = manager;
      this.element = element;
      this.options = options;
      this.anchorName = `--lumine-scrollport-${++nextAnchorId}`;
      this.callbacks = new Set();
      this.endStyles = new Map(
        ["padding-bottom", "scroll-padding-bottom"].map((property) => [
          property,
          {
            authored: {
              value: element.style.getPropertyValue(property),
              priority: element.style.getPropertyPriority(property),
            },
            chromeValues: new Set(),
          },
        ]),
      );
      this.layer = element.ownerDocument.createElement("div");
      this.layer.className = "lumine-scrollbar-overlay";
      this.layer.dataset.scrollbarChrome = "";
      this.layer.setAttribute("aria-hidden", "true");
      this.wheel = (event) => this.routeWheel(event);
      this.syncWheelBinding();
      this.panelBinding = manager.bindPanel?.(this);
      this.previousScrollbarWidth = element.style.scrollbarWidth;
      element.classList.add("lumine-scrollport");
      element.style.scrollbarWidth = "none";
      this.layout = initial?.layout ?? scrollbarPresentation(element, options).layout;
      element.classList.toggle("lumine-scrollport-gutter", this.layout === "gutter");
      const create = (orientation) =>
        new OverlayScrollbar({
          document: element.ownerDocument,
          orientation,
          stretchTrack: true,
          onScroll: (position) => {
            // The rail is outside its port. A stationary thumb press cannot
            // be detected by the port's pointer listener or offset readback.
            if (manager.interruptNavigation) manager.interruptNavigation(element);
            else this.wheelBinding?.interrupt();
            // A scrollbar gesture owns its position immediately, including a
            // thumb claim that cancels an authored smooth-scroll animation.
            if (orientation === "vertical")
              element.scrollTo({ top: position, behavior: "instant" });
            else
              element.scrollTo({
                left: this.rtl
                  ? position - Math.max(0, this.geometry.scrollWidth - this.geometry.viewportWidth)
                  : position,
                behavior: "instant",
              });
          },
          onDragChange: () => {
            this.syncVisibility();
            if (this.offscreen) this.manager.suspendScrollRouting(this);
          },
        });
      this.vertical = create("vertical");
      this.horizontal = create("horizontal");
      // Blink includes the whole overlay in its blocking wheel region
      // even when the transparent parent has pointer-events: none.
      this.vertical.element.addEventListener("wheel", this.wheel, { passive: false });
      this.horizontal.element.addEventListener("wheel", this.wheel, { passive: false });
      this.layer.append(this.vertical.element, this.horizontal.element);
      this.observer = new element.ownerDocument.defaultView.ResizeObserver((entries) => {
        let stylesChanged = false;
        for (const entry of entries) {
          if (entry.target !== element) continue;
          const box = entry.borderBoxSize[0];
          const size = `${box.inlineSize}:${box.blockSize}`;
          stylesChanged ||= size !== this.borderBoxSize;
          this.borderBoxSize = size;
        }
        if (stylesChanged) manager.resizePort(this);
        else manager.invalidate(this);
      });
      this.observer.observe(element, { box: "border-box" });
      this.observeChildren(element.children);
      this.refresh();
    }

    // Virtual lists replace a few children at a time. Disconnecting would
    // trigger a fresh size delivery for every retained row and the port.
    observeChildren(added, removed) {
      if (removed)
        for (const child of removed)
          if (child.nodeType === 1 && child.parentElement !== this.element)
            this.observer.unobserve(child);
      for (const child of added)
        if (
          child.nodeType === 1 &&
          child.parentElement === this.element &&
          !child.classList.contains("lumine-scrollbar-overlay")
        )
          this.observer.observe(child);
    }

    hasPendingPaddingChange() {
      // Check the live declaration before removing known chrome values from
      // mutation records. Removing an authored padding can otherwise compare
      // equal to the old declaration with its baseline stripped, even though
      // scrollHeight changed without any change to the box or its children.
      const style = this.element.style;
      for (const [property, state] of this.endStyles) {
        if (
          style.getPropertyValue(property) !== (state.managed || state.authored.value) ||
          style.getPropertyPriority(property) !==
            (state.managed ? "important" : state.authored.priority)
        )
          return true;
      }
      return false;
    }

    captureAuthoredPadding() {
      const style = this.element.style;
      for (const [property, state] of this.endStyles) {
        if (!state.managed) continue;
        if (
          style.getPropertyValue(property) === state.managed &&
          style.getPropertyPriority(property) === "important"
        )
          continue;
        state.authored = {
          value: style.getPropertyValue(property),
          priority: style.getPropertyPriority(property),
        };
        state.managed = null;
        state.requested = null;
      }
    }

    restorePadding() {
      this.captureAuthoredPadding();
      let changed = false;
      for (const [property, state] of this.endStyles) {
        if (!state.managed) continue;
        const { value, priority } = state.authored;
        if (value) this.element.style.setProperty(property, value, priority);
        else this.element.style.removeProperty(property);
        state.managed = null;
        state.requested = null;
        changed = true;
      }
      return changed;
    }

    prepareRead() {
      this.captureAuthoredPadding();
      // Re-evaluate authored CSS only after style, theme or border-box changes.
      // Restore all affected ports before the manager's shared read phase;
      // ordinary content mutations and scrolling never need this baseline probe.
      if (this.paddingStyleDirty) {
        // A renderer can reconcile a mounted element from fresh markup.
        // Restore our classes before measuring the reserved gutter.
        this.element.classList.toggle("lumine-scrollport", true);
        this.element.classList.toggle("lumine-scrollport-gutter", this.layout === "gutter");
        this.paddingProbe = this.restorePadding();
      }
      this.paddingStyleDirty = false;
    }

    finishRead(snapshot) {
      if (!this.paddingProbe || !snapshot) return;
      this.paddingProbe = false;
      if (this.paddingScrollPosition?.expected === null)
        this.paddingScrollPosition.expected = snapshot.scrollTop;
      // End every baseline probe before yielding to queued writers. A stale
      // snapshot must never leave the scrollport without its managed reserve.
      snapshot.endPaddingChanged = this.updateEndPadding(snapshot);
    }

    restorePaddingScrollPosition() {
      const position = this.paddingScrollPosition;
      if (!position || position.expected === null || this.element.scrollTop !== position.expected)
        return;
      // Reapply the native offset in the same cycle as the reserve. The browser
      // clamps against the actual extent, including percentage-height content.
      this.element.scrollTo({
        top: position.atEnd ? this.element.scrollHeight : position.top,
        behavior: "instant",
      });
      position.expected = this.element.scrollTop;
    }

    preservePaddingScrollPosition() {
      if (this.paddingStyleDirty && this.endStyles.get("padding-bottom").managed) {
        const top = this.element.scrollTop;
        const maximum = this.element.scrollHeight - this.element.clientHeight;
        this.paddingScrollPosition = {
          top,
          expected: null,
          atEnd: maximum > 0 && top >= maximum - 1,
        };
      }
    }

    updateEndPadding(snapshot) {
      if (!snapshot.scrollEndInset) return this.restorePadding();
      let changed = false;
      for (const [property, state] of this.endStyles) {
        const requested = `calc(${state.base} + ${snapshot.scrollEndInset}px)`;
        if (state.requested === requested) continue;
        const maximum = snapshot.scrollHeight - snapshot.viewportHeight;
        if (!this.paddingScrollPosition && maximum > 0 && snapshot.scrollTop >= maximum - 1)
          this.paddingScrollPosition = {
            top: snapshot.scrollTop,
            expected: snapshot.scrollTop,
            atEnd: true,
          };
        this.element.style.setProperty(property, requested, "important");
        const value = this.element.style.getPropertyValue(property);
        state.chromeValues.add(`${value}:important`);
        if (state.chromeValues.size > 8)
          state.chromeValues.delete(state.chromeValues.values().next().value);
        state.managed = value;
        state.requested = requested;
        changed = true;
      }
      return changed;
    }

    read() {
      const element = this.element;
      if (
        !element.isConnected ||
        element.ownerDocument !== this.manager.document ||
        !element.ownerDocument.defaultView
      )
        return null;
      const window = element.ownerDocument.defaultView;
      this.captureAuthoredPadding();
      const style = window.getComputedStyle(element);
      this.readAuthoredPadding(style);
      const styles = new Map([[element, style]]);
      const styleFor = (node) => {
        if (!styles.has(node)) styles.set(node, window.getComputedStyle(node));
        return styles.get(node);
      };
      this.rtl = style.direction === "rtl";
      const size = scrollbarSize(element);
      const width = element.clientWidth;
      const height = element.clientHeight;
      const scrollWidth = element.scrollWidth;
      const scrollHeight = element.scrollHeight;
      const presentation = scrollbarPresentation(element, this.options);
      const gutter = presentation.layout === "gutter";
      const borders = {
        left: parseFloat(style.borderLeftWidth) || 0,
        right: parseFloat(style.borderRightWidth) || 0,
        top: parseFloat(style.borderTopWidth) || 0,
        bottom: parseFloat(style.borderBottomWidth) || 0,
      };
      const verticalGutter = gutter
        ? Math.max(0, element.offsetWidth - width - borders.left - borders.right)
        : 0;
      const horizontalGutter = gutter
        ? Math.max(0, element.offsetHeight - height - borders.top - borders.bottom)
        : 0;
      const leftGutter = gutter ? Math.max(0, element.clientLeft - borders.left) : 0;
      const edge = gutter
        ? leftGutter
          ? "left"
          : "right"
        : this.options.edge || (this.rtl ? "left" : "right");
      const layerWidth = width + verticalGutter;
      const layerHeight = height + horizontalGutter;
      const configuredZIndex = this.options.zIndex ?? Number(element.dataset.scrollbarZIndex);
      const x =
        this.options.horizontal !== false &&
        (/auto|scroll/.test(style.overflowX) || this.options.horizontal === true);
      const y =
        this.options.vertical !== false &&
        (/auto|scroll/.test(style.overflowY) || this.options.vertical === true);
      const canScrollHorizontally = x && scrollWidth > width + 0.5;
      const canScrollVertically = y && scrollHeight > height + 0.5;
      const documentTrack = !gutter && presentation.kind === "document";
      const verticalSlot = canScrollVertically || documentTrack;
      const rect = element.getBoundingClientRect();
      // Mount in the existing containing block: never wrap/reparent authored
      // content or change which ancestor positions a package's own overlays.
      let parent = element.offsetParent;
      let anchorToPort =
        parent &&
        style.position !== "fixed" &&
        style.anchorScope !== "all" &&
        (style.anchorName === "none" || style.anchorName === this.anchorName) &&
        [style.transform, style.translate, style.rotate, style.scale].every(
          (transform) => transform === "none",
        );
      if (!parent) {
        for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
          if (styleFor(ancestor).position !== "static") {
            parent = ancestor;
            break;
          }
        }
      }
      parent ||= element.ownerDocument.body;
      const followSibling = style.position === "fixed" && element.parentElement === parent;
      const parentRect = parent.getBoundingClientRect();
      let clipTop = 0,
        clipRight = 0,
        clipBottom = 0,
        clipLeft = 0;
      for (
        let ancestor = element.parentElement;
        ancestor && ancestor !== parent;
        ancestor = ancestor.parentElement
      ) {
        const ancestorStyle = styleFor(ancestor);
        if (ancestorStyle.anchorScope === "all") anchorToPort = false;
        if (
          !/(auto|scroll|hidden|clip)/.test(`${ancestorStyle.overflowX} ${ancestorStyle.overflowY}`)
        )
          continue;
        // A sibling overlay cannot inherit clipping from these ancestors.
        anchorToPort = false;
        const bounds = ancestor.getBoundingClientRect();
        const top = rect.top + element.clientTop;
        const left = rect.left + element.clientLeft - leftGutter;
        if (/(auto|scroll|hidden|clip)/.test(ancestorStyle.overflowY)) {
          clipTop = Math.max(clipTop, bounds.top + ancestor.clientTop - top);
          clipBottom = Math.max(
            clipBottom,
            top + layerHeight - bounds.top - ancestor.clientTop - ancestor.clientHeight,
          );
        }
        if (/(auto|scroll|hidden|clip)/.test(ancestorStyle.overflowX)) {
          clipLeft = Math.max(clipLeft, bounds.left + ancestor.clientLeft - left);
          clipRight = Math.max(
            clipRight,
            left + layerWidth - bounds.left - ancestor.clientLeft - ancestor.clientWidth,
          );
        }
      }
      const persistent = presentation.policy === "always";
      const nativeScrollLeft = element.scrollLeft;
      const scrollLeft = this.rtl
        ? Math.max(0, scrollWidth - width) + nativeScrollLeft
        : nativeScrollLeft;
      const wheelChain = [];
      const scrollAncestors = [];
      for (let node = element; node; node = node.parentElement) {
        if (node !== element) scrollAncestors.push(node);
        if (typeof node.scrollBy !== "function") continue;
        const nodeStyle = styleFor(node);
        let overflowX = nodeStyle.overflowX;
        let overflowY = nodeStyle.overflowY;
        const viewport = node === element.ownerDocument.scrollingElement;
        if (
          viewport &&
          node === element.ownerDocument.documentElement &&
          element.ownerDocument.body
        ) {
          const bodyStyle = styleFor(element.ownerDocument.body);
          if (overflowX === "visible") overflowX = bodyStyle.overflowX;
          if (overflowY === "visible") overflowY = bodyStyle.overflowY;
        }
        const horizontal =
          /auto|scroll/.test(overflowX) ||
          (viewport && overflowX !== "hidden" && overflowX !== "clip") ||
          (node === element && this.options.horizontal === true);
        const vertical =
          /auto|scroll/.test(overflowY) ||
          (viewport && overflowY !== "hidden" && overflowY !== "clip") ||
          (node === element && this.options.vertical === true);
        if (horizontal || vertical) wheelChain.push({ element: node, horizontal, vertical });
      }
      const nested = wheelChain.some(
        ({ element: ancestor }) =>
          ancestor !== element && ancestor !== element.ownerDocument.scrollingElement,
      );
      // A static inline port and its horizontal gutter share the same scrolling
      // and clipping box here. Chromium moves them together even on a jump.
      // Keep observing size and content, but avoid hiding, measuring and
      // remounting every table's rail as the document passes over it.
      const sharedClip =
        gutter &&
        canScrollHorizontally &&
        !canScrollVertically &&
        anchorToPort &&
        style.position === "static" &&
        parent === element.parentElement &&
        wheelChain[1]?.element === parent &&
        /\b(?:paint|strict|content)\b/.test(styleFor(parent).contain);
      this.manager.updateScrollRouting(
        this,
        scrollAncestors,
        !sharedClip && (documentTrack || canScrollHorizontally || canScrollVertically),
        nested,
      );
      return {
        owner: presentation.focusOwner,
        scrollAncestors,
        parent,
        layout: presentation.layout,
        documentTrack,
        layerWidth,
        layerHeight,
        sharedClip,
        anchorBorders: anchorToPort ? borders : null,
        followSibling,
        stacking: Number.isFinite(configuredZIndex)
          ? String(Math.trunc(configuredZIndex))
          : followSibling
            ? style.zIndex
            : "10",
        left:
          rect.left +
          element.clientLeft -
          leftGutter -
          parentRect.left -
          parent.clientLeft +
          parent.scrollLeft,
        top: rect.top + element.clientTop - parentRect.top - parent.clientTop + parent.scrollTop,
        clip: `inset(${Math.max(0, clipTop)}px ${Math.max(0, clipRight)}px ${Math.max(0, clipBottom)}px ${Math.max(0, clipLeft)}px)`,
        // A popup can hide its whole subtree while measuring, then reveal it
        // through a CSS state change without resizing. Let its layer inherit
        // that visibility when both share the same hidden containing block.
        visible:
          rect.width > 0 &&
          rect.height > 0 &&
          (style.visibility !== "hidden" || (gutter && styleFor(parent).visibility === "hidden")),
        persistent,
        edge,
        verticalSize: size,
        horizontalSize: size,
        scrollEndInset: !gutter && canScrollHorizontally ? size : 0,
        viewportWidth: width,
        viewportHeight: height,
        // The vertical rail owns the intersection in every layout, including
        // the space reserved by the native horizontal gutter.
        verticalTrackSize: layerHeight,
        horizontalTrackSize: Math.max(0, width - (!gutter && verticalSlot ? size : 0)),
        horizontalInset: gutter ? leftGutter : edge === "left" && verticalSlot ? size : 0,
        scrollWidth,
        scrollHeight,
        canScrollHorizontally,
        canScrollVertically,
        scrollTop: element.scrollTop,
        scrollLeft,
        positionVersion: this.positionVersion,
        layoutVersion: this.layoutVersion,
        navigationVersion: this.navigationVersion,
        wheelChain,
        wheelContainX: x && style.overscrollBehaviorX !== "auto",
        wheelContainY: y && style.overscrollBehaviorY !== "auto",
        wheelLineHeight: parseFloat(style.lineHeight) || 16,
        // Match native defaults: macOS preserves the delivered axes; other
        // platforms use Shift+Y for horizontal scrolling.
        wheelShiftHorizontal: !/Mac/i.test(window.navigator.platform),
      };
    }

    readAuthoredPadding(style) {
      for (const [property, state] of this.endStyles)
        if (!state.managed) {
          state.authored = {
            value: this.element.style.getPropertyValue(property),
            priority: this.element.style.getPropertyPriority(property),
          };
          const base = style.getPropertyValue(property).trim();
          state.base = base && base !== "auto" ? base : "0px";
        }
    }

    positionLayer(snapshot) {
      const position = {
        positionAnchor: "",
        left: `${snapshot.left}px`,
        top: `${snapshot.top}px`,
        width: `${snapshot.layerWidth}px`,
        height: `${snapshot.layerHeight}px`,
        clipPath: snapshot.clip,
        display:
          snapshot.visible && (!this.offscreen || this.vertical.drag || this.horizontal.drag)
            ? ""
            : "none",
        zIndex: snapshot.stacking,
      };
      if (snapshot.anchorBorders) {
        if (this.element.dataset.lumineScrollportAnchor !== this.anchorName)
          this.element.dataset.lumineScrollportAnchor = this.anchorName;
        const { left, right, top, bottom } = snapshot.anchorBorders;
        const borderWidth = left + right;
        const borderHeight = top + bottom;
        // Follow the live padding box; retain the measured bounds as a fallback
        // if authored styling or reparenting makes the anchor unavailable.
        position.positionAnchor = this.anchorName;
        position.left = `calc(anchor(left, ${snapshot.left - left}px) + ${left}px)`;
        position.width = `calc(anchor-size(width, ${snapshot.layerWidth + borderWidth}px) - ${borderWidth}px)`;
        if (snapshot.sharedClip) {
          // A full-size transparent layer can make the whole table a blocking
          // wheel region. Limit its bounds to the reserved horizontal strip.
          const edge = snapshot.top + snapshot.layerHeight + bottom;
          position.top = `calc(anchor(bottom, ${edge}px) - ${bottom + snapshot.horizontalSize}px)`;
          position.height = `${snapshot.horizontalSize}px`;
        } else {
          position.top = `calc(anchor(top, ${snapshot.top - top}px) + ${top}px)`;
          position.height = `calc(anchor-size(height, ${snapshot.layerHeight + borderHeight}px) - ${borderHeight}px)`;
        }
      } else this.clearAnchor();
      const style = this.layer.style;
      for (const [key, value] of Object.entries(position))
        if (style[key] !== value) style[key] = value;
    }

    clearAnchor() {
      if (this.element.dataset.lumineScrollportAnchor === this.anchorName)
        delete this.element.dataset.lumineScrollportAnchor;
    }

    suspendIfInactive() {
      if (this.destroyed) return true;
      if (!this.manager.inactiveHost(this.element)) {
        this.suspended = false;
        return false;
      }
      if (this.suspended) return true;
      this.suspended = true;
      this.layoutVersion++;
      this.manager.removeRouting(this);
      this.watchingIntersection = false;
      this.offscreen = false;
      if (this.manager.hoverPort === this.element) this.manager.releaseScrollHover();
      this.manager.interruptNavigation?.(this.element);
      this.vertical.endDrag();
      this.horizontal.endDrag();
      this.stopFollowing();
      this.activity?.dispose();
      this.activity = null;
      this.pendingActivityDeadline = null;
      this.layer.style.display = "none";
      return true;
    }

    write(snapshot) {
      if (this.destroyed || !snapshot) return;
      // A pane transfer may move the scrollport after the read phase. Never
      // install its old overlay or input routes into the new document.
      if (
        !this.element.isConnected ||
        this.element.ownerDocument !== this.manager.document ||
        !this.manager.document.defaultView
      ) {
        this.destroy();
        return;
      }
      if (this.suspendIfInactive()) return;
      if ((snapshot.scrollAncestors[0] ?? null) !== this.element.parentElement) {
        this.manager.invalidate(this, true);
        return;
      }
      if (this.hasPendingPaddingChange()) {
        // Adopt an authored write without exposing a frame that lost its end
        // reserve. Only this style race needs a synchronous baseline measure.
        this.captureAuthoredPadding();
        this.readAuthoredPadding(this.manager.window.getComputedStyle(this.element));
        const current = {
          ...snapshot,
          scrollTop: this.element.scrollTop,
          scrollHeight: this.element.scrollHeight,
          viewportHeight: this.element.clientHeight,
        };
        if (
          this.paddingScrollPosition?.atEnd &&
          current.scrollTop >= current.scrollHeight - current.viewportHeight - 1
        )
          this.paddingScrollPosition.expected = current.scrollTop;
        this.updateEndPadding(current);
        this.restorePaddingScrollPosition();
        this.manager.invalidate(this, true);
        return;
      }
      if (snapshot.layoutVersion !== this.layoutVersion) return;
      if (this.paddingScrollPosition?.expected === null)
        this.paddingScrollPosition.expected = snapshot.scrollTop;
      if (this.layout !== snapshot.layout) {
        this.layout = snapshot.layout;
        this.element.classList.toggle("lumine-scrollport-gutter", this.layout === "gutter");
        this.manager.invalidate(this);
        return;
      }
      if (snapshot.endPaddingChanged || this.updateEndPadding(snapshot)) {
        if (!snapshot.endPaddingChanged) this.restorePaddingScrollPosition();
        // Padding changes the native extent (and may resize percentage-height
        // content). Publish only the next measured geometry, never an estimate.
        this.manager.invalidate(this);
        return;
      }
      if (snapshot.positionVersion !== this.positionVersion) {
        // Input may arrive between the shared read and write phases. Project
        // the latest captured native offsets without another layout read.
        snapshot.scrollTop = this.scrollTop;
        snapshot.scrollLeft = this.rtl
          ? Math.max(0, snapshot.scrollWidth - snapshot.viewportWidth) + this.scrollLeft
          : this.scrollLeft;
      }
      if (this.paddingScrollPosition) {
        const { top, expected, atEnd } = this.paddingScrollPosition;
        this.paddingScrollPosition = null;
        // A temporary baseline probe may clamp a native offset at the bottom.
        // Restore it after remeasurement, unless input moved away meanwhile.
        snapshot.scrollTop = this.element.scrollTop;
        if (snapshot.scrollTop === expected) {
          const maximum = Math.max(0, snapshot.scrollHeight - snapshot.viewportHeight);
          snapshot.scrollTop = atEnd ? maximum : clamp(top, 0, maximum);
          if (snapshot.scrollTop !== expected)
            this.element.scrollTo({ top: snapshot.scrollTop, behavior: "instant" });
        }
      }
      const old = this.geometry;
      this.geometry = snapshot;
      // Let embedded views contain wheel input only on axes with a real
      // scroll range. A short result must leave the parent usable.
      if (
        old?.canScrollHorizontally !== snapshot.canScrollHorizontally ||
        old?.canScrollVertically !== snapshot.canScrollVertically
      ) {
        const axes = snapshot.canScrollHorizontally
          ? snapshot.canScrollVertically
            ? "x y"
            : "x"
          : snapshot.canScrollVertically
            ? "y"
            : "";
        if (axes) this.element.dataset.lumineScrollable = axes;
        else delete this.element.dataset.lumineScrollable;
      }
      this.panelBinding?.setPassThrough(
        !snapshot.canScrollHorizontally &&
          !snapshot.canScrollVertically &&
          !snapshot.wheelContainX &&
          !snapshot.wheelContainY,
      );
      // An empty gutter contributes no controls. Keep the controller observing
      // size changes without inserting a hidden sibling after authored content.
      if (
        snapshot.layout === "gutter" &&
        !snapshot.canScrollVertically &&
        !snapshot.canScrollHorizontally
      ) {
        this.layer.remove();
      } else if (snapshot.followSibling) {
        if (this.element.nextSibling !== this.layer)
          snapshot.parent.insertBefore(this.layer, this.element.nextSibling);
      } else if (
        this.layer.parentElement !== snapshot.parent ||
        (snapshot.anchorBorders &&
          this.layer.compareDocumentPosition(this.element) &
            this.manager.window.Node.DOCUMENT_POSITION_FOLLOWING)
      )
        snapshot.parent.appendChild(this.layer);
      this.owner = snapshot.owner;
      this.manager.updateRouting(this, snapshot);
      this.positionLayer(snapshot);
      this.layer.classList.toggle("is-persistent", snapshot.persistent);
      this.layer.classList.toggle("is-document", snapshot.documentTrack);
      this.layer.classList.toggle("is-gutter", snapshot.layout === "gutter");
      this.layer.classList.toggle("shares-scroll-clip", snapshot.sharedClip);
      this.layer.classList.toggle("is-left", snapshot.edge === "left");
      this.vertical.update({
        extent: snapshot.scrollHeight,
        viewport: snapshot.viewportHeight,
        trackSize: snapshot.verticalTrackSize,
        position: snapshot.scrollTop,
        thickness: snapshot.verticalSize,
        canScroll: snapshot.canScrollVertically,
      });
      this.horizontal.update({
        extent: snapshot.scrollWidth,
        viewport: snapshot.viewportWidth,
        trackSize: snapshot.horizontalTrackSize,
        position: snapshot.scrollLeft,
        thickness: snapshot.horizontalSize,
        canScroll: snapshot.canScrollHorizontally,
      });
      if (this.vertical.motion) this.vertical.followPort(this.element);
      if (this.horizontal.motion) this.horizontal.followPort(this.element, this.rtl);
      this.horizontal.element.style.left = `${snapshot.horizontalInset}px`;
      this.horizontal.element.style.right = `${Math.max(0, snapshot.layerWidth - snapshot.horizontalInset - snapshot.horizontalTrackSize)}px`;
      const transient =
        !snapshot.persistent &&
        snapshot.layout === "overlay" &&
        snapshot.visible &&
        (snapshot.canScrollVertically || snapshot.canScrollHorizontally);
      // A command can show the port after this hidden snapshot was read. Keep
      // its newer deadline before retiring the stale visible activity object;
      // an ordinary hide still disposes activity without reviving it later.
      if (
        !snapshot.visible &&
        snapshot.navigationVersion !== this.navigationVersion &&
        this.activity?.active
      )
        this.pendingActivityDeadline = this.activity.deadline;
      if (transient && !this.activity)
        this.activity = new ScrollbarActivity({
          window: this.manager.window,
          onChange: () => this.syncVisibility(),
        });
      else if (!transient && this.activity) {
        this.activity.dispose();
        this.activity = null;
      }
      if (snapshot.persistent || snapshot.layout !== "overlay") this.pendingActivityDeadline = null;
      else if (this.pendingActivityDeadline != null) {
        const remaining = this.pendingActivityDeadline - this.manager.window.performance.now();
        if (remaining > 0 && this.activity) this.activity.reveal(remaining);
        if (remaining <= 0 || this.activity) this.pendingActivityDeadline = null;
      }
      this.syncVisibility();
      const keys = [
        "layout",
        "verticalSize",
        "horizontalSize",
        "scrollEndInset",
        "viewportWidth",
        "viewportHeight",
        "verticalTrackSize",
        "horizontalTrackSize",
        "scrollWidth",
        "scrollHeight",
        "canScrollVertically",
        "canScrollHorizontally",
      ];
      this.publicGeometry = Object.fromEntries(keys.map((key) => [key, snapshot[key]]));
      if (!old || keys.some((key) => old[key] !== snapshot[key]))
        for (const callback of this.callbacks) callback(this.publicGeometry);
    }

    followScroll(vertical, horizontal) {
      if (vertical) this.vertical.followPort(this.element);
      if (horizontal) this.horizontal.followPort(this.element, this.rtl);
    }

    stopFollowing() {
      this.vertical.follow(null);
      this.horizontal.follow(null);
    }

    syncPosition(top = this.element.scrollTop, left = this.element.scrollLeft) {
      const moved = top !== this.scrollTop || left !== this.scrollLeft;
      this.scrollTop = top;
      this.scrollLeft = left;
      if (moved) {
        this.positionVersion++;
        this.manager.holdScrollHover(this.element);
      }
      if (this.geometry) {
        this.vertical.updatePosition(top);
        this.horizontal.updatePosition(
          this.rtl ? this.geometry.scrollWidth - this.geometry.viewportWidth + left : left,
        );
      }
    }

    // Declarative list views come and go with their DOM. The document owner
    // supplies the binding so the isolated output runtime stays independent.
    syncWheelBinding() {
      if (!this.manager.bindWheel) return;
      if (this.element.hasAttribute("data-scroll-wheel")) {
        this.wheelBinding ??= this.manager.bindWheel(this.element);
      } else if (this.wheelBinding) {
        this.wheelBinding.dispose();
        this.wheelBinding = null;
      }
    }

    routeWheel(event) {
      const element = this.element;
      const document = element.ownerDocument;
      const window = document.defaultView;
      if (
        this.destroyed ||
        !this.geometry ||
        event.defaultPrevented ||
        !element.isConnected ||
        document !== this.manager.document ||
        !window
      )
        return;
      // The chrome is a sibling of its scrollport. Forward its wheel through
      // the authored content path before emulating the uncancelled native
      // default; owned and ancestor bubble handlers see it exactly once.
      // Common ancestor capture observers have already seen the portal event;
      // cancellation there prevents replay, while uncancelled observers can
      // also see the forwarded event (whose isTrusted is false).
      event.stopPropagation();
      const forwarded = new window.WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        deltaZ: event.deltaZ,
        deltaMode: event.deltaMode,
        clientX: event.clientX,
        clientY: event.clientY,
        screenX: event.screenX,
        screenY: event.screenY,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        metaKey: event.metaKey,
        buttons: event.buttons,
      });
      Object.defineProperty(forwarded, "timeStamp", { value: event.timeStamp });
      if ("momentum" in event)
        Object.defineProperty(forwarded, "momentum", { value: event.momentum });
      if (!element.dispatchEvent(forwarded)) {
        event.preventDefault();
        return;
      }
      if (this.destroyed || !element.isConnected || element.ownerDocument !== document) return;
      // Pinch/zoom remains the browser's default when no authored handler
      // claims it; it is not a request to change a scroll offset.
      if (event.ctrlKey) return;
      this.scrollWheelChain(event);
    }

    scrollWheelChain(event) {
      let x = event.deltaX;
      let y = event.deltaY;
      if (event.deltaMode === 1) {
        x *= this.geometry.wheelLineHeight;
        y *= this.geometry.wheelLineHeight;
      } else if (event.deltaMode === 2) {
        x *= this.geometry.viewportWidth;
        y *= this.geometry.viewportHeight;
      }
      if (event.shiftKey && !x && this.geometry.wheelShiftHorizontal) {
        x = y;
        y = 0;
      }
      let pendingX = x !== 0;
      let pendingY = y !== 0;
      let claimed = false;
      for (const node of this.geometry.wheelChain) {
        const left = pendingX && node.horizontal ? x : 0;
        const top = pendingY && node.vertical ? y : 0;
        if (left || top) {
          const beforeLeft = node.element.scrollLeft;
          const beforeTop = node.element.scrollTop;
          node.element.scrollBy({ left, top, behavior: "instant" });
          if (node.element.scrollLeft !== beforeLeft) {
            pendingX = false;
            claimed = true;
          }
          if (node.element.scrollTop !== beforeTop) {
            pendingY = false;
            claimed = true;
          }
        }
        // A port can change its policy when overflow appears, independently
        // of a resize. Read the live rule only at an exhausted boundary.
        if (!pendingX && !pendingY) break;
        if (!(pendingX && node.horizontal) && !(pendingY && node.vertical)) continue;
        const style = node.element.ownerDocument.defaultView.getComputedStyle(node.element);
        if (pendingX && node.horizontal && style.overscrollBehaviorX !== "auto") {
          pendingX = false;
          claimed = true;
        }
        if (pendingY && node.vertical && style.overscrollBehaviorY !== "auto") {
          pendingY = false;
          claimed = true;
        }
        if (!pendingX && !pendingY) break;
      }
      if (claimed) event.preventDefault();
    }

    syncVisibility() {
      if (!this.owner || this.destroyed) return;
      const visible =
        this.owner.matches(":hover") ||
        this.layer.matches(":hover") ||
        !!this.activity?.active ||
        !!this.vertical.drag ||
        !!this.horizontal.drag;
      this.layer.classList.toggle("is-revealed", visible);
    }

    reveal() {
      if (this.destroyed) return false;
      this.wheelBinding?.interrupt();
      this.navigationVersion++;
      if (!this.activity) {
        // A handled expand/navigation can introduce overflow on the next
        // layout pass. Remember its deadline without measuring or a timer.
        if (!this.geometry || (!this.geometry.persistent && this.geometry.layout === "overlay"))
          this.pendingActivityDeadline = this.manager.window.performance.now() + 700;
        return false;
      }
      this.activity.reveal();
      return true;
    }

    refresh() {
      this.manager.invalidate(this);
    }
    dispose() {
      this.destroy();
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.activity?.dispose();
      this.activity = null;
      this.manager.removeRouting(this);
      if (this.manager.hoverPort === this.element) this.manager.releaseScrollHover();
      this.observer.disconnect();
      this.vertical.element.removeEventListener("wheel", this.wheel);
      this.horizontal.element.removeEventListener("wheel", this.wheel);
      this.panelBinding?.dispose();
      this.wheelBinding?.dispose();
      this.wheelBinding = null;
      this.vertical.destroy();
      this.horizontal.destroy();
      this.layer.remove();
      this.manager.retiredEndStyles.set(this.element, this.endStyles);
      this.restorePadding();
      this.clearAnchor();
      delete this.element.dataset.lumineScrollable;
      this.element.classList.remove("lumine-scrollport");
      this.element.classList.remove("lumine-scrollport-gutter");
      if (this.element.style.scrollbarWidth === "none")
        this.element.style.scrollbarWidth = this.previousScrollbarWidth;
      if (owners.get(this.element) === this) owners.delete(this.element);
      this.callbacks.clear();
      this.manager.controllers.delete(this.element);
      this.manager.dirty.delete(this);
      this.manager.window.queueMicrotask(() => {
        if (this.manager.retiredEndStyles.get(this.element) === this.endStyles)
          this.manager.retiredEndStyles.delete(this.element);
      });
    }
  }

  return DOMScrollbarController;
};
