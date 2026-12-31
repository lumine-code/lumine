const fs = require("node:fs");
const path = require("node:path");
const resourceRoot = require("../../platform/resource-root");
const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const bindModifiedWheel = require("./modified-wheel");
const DOMWheelScroll = require("./dom-wheel-scroll");
const {
  DOMScrollbarManager,
  ScrollbarActivity,
  scrollbarSize,
  scrollbarRuntimeSource,
  scrollbarPresentation,
} = require("./overlay-scrollbar");

/**
 * @public
 * @status public
 *
 * Shared scrollbar presentation and local geometry for document and package views.
 * Access this namespace through `lumine.scrollbars`.
 */
module.exports = class ScrollbarManager {
  constructor(environment) {
    this.environment = environment;
    this.documents = new Map();
    this.observations = new Set();
    this.navigationBindings = new Map();
    this.pageScrollersByPort = new WeakMap();
    this.nextNavigationId = 0;
  }

  initialize() {
    this.clear();
    this.subscriptions = new CompositeDisposable();
    this.subscriptions.add(
      this.environment.workspace.observeWindows((window) => {
        const document = window.getDocument();
        if (!document?.body) return;
        this.forDocument(document);
        this.subscriptions?.add(window.onDidDestroy(() => this.releaseDocument(document)));
      }),
      this.environment.themes.onDidChangeVariables(() => this.refresh()),
    );
    if (this.environment.document?.body) this.forDocument(this.environment.document);
  }

  forDocument(document) {
    if (!document.defaultView) return null;
    let manager = this.documents.get(document);
    if (!manager || manager.destroyed) {
      manager = new DOMScrollbarManager({
        document,
        bindWheel: (port) => this.createPageScroller(port, { wheel: true }),
        interruptNavigation: (port) => this.interrupt(port),
        ownsNativeWheel: (port) => DOMWheelScroll.forPort(port)?.native,
        bindPanel: (controller) => {
          const port = controller.element;
          const binding = bindModifiedWheel(
            port,
            (event, blocking = true) => {
              if (
                !event.isTrusted ||
                event.defaultPrevented ||
                event.ctrlKey ||
                event.metaKey ||
                controller.wheelBinding ||
                DOMWheelScroll.forPort(port) ||
                !controller.geometry ||
                !DOMWheelScroll.canHandleWheel(controller.geometry, event) ||
                event.target.closest("lumine-text-editor,.lumine-scrollport") !== port
              )
                return;
              // A wheel handler installed by the view gets first refusal. Only
              // replace the browser default while another scroller is latched.
              if (!binding.claim() && blocking && event.cancelable)
                controller.scrollWheelChain(event);
            },
            { panel: true },
          );
          return binding;
        },
        scheduleRead: (callback) =>
          this.environment.views.readDocument(() => {
            for (const observation of this.observations) observation.rebind?.();
            callback();
          }),
        scheduleWrite: (callback) => this.environment.views.updateDocument(callback),
      });
      this.documents.set(document, manager);
    }
    return manager;
  }

  /**
   * @public
   * @status public
   *
   * Attach shared scrollbar chrome without wrapping or reparenting the scrollport.
   * A list with the data-scroll-wheel attribute uses the Core wheel settings.
   * Lists that bind navigation directly can supply the wheel option instead.
   * @param {HTMLElement} element - Existing DOM scrollport.
   * @param {Object} [options] - kind (document, panel or inline), layout (overlay or gutter), policy (auto, always or hover), edge (left or right), focusOwner, zIndex and horizontal/vertical axis overrides. Kind selects semantic defaults: persistent document overlays with a separator, transient panel overlays, or reserved always-visible inline gutters. Location supplies the default kind; explicit options or data-scrollbar-kind can select a utility panel even in the center.
   * @returns {Object|null} A controller with refresh(), routeWheel(event) and dispose(), or null for an inert document. Call routeWheel from a sibling control's wheel listener to use this scrollport's handlers and overscroll policy. Reacquire the controller when changing documents.
   * @category DOM Surfaces
   */
  attach(element, options = {}) {
    return this.forDocument(element.ownerDocument)?.attach(element, options) ?? null;
  }

  /**
   * @public
   * @status public
   *
   * Reveal transient overlay chrome after a handled navigation action, even at a boundary.
   * Hover and dragging retain visibility; activity expires 700 ms after the last navigation action. Wheel, position updates and automatic scrolling do not extend or cancel it.
   * @param {HTMLElement} element - Editor element or the actual DOM scrollport, already attached.
   * @returns {Boolean} Whether transient chrome accepted the activity. Persistent surfaces are unchanged.
   * @category DOM Surfaces
   */
  reveal(element) {
    if (element.matches("lumine-text-editor"))
      return element.getComponent?.()?.revealScrollbars() ?? false;
    return this.documents.get(element.ownerDocument)?.reveal(element) ?? false;
  }

  /**
   * @public
   * @status experimental
   *
   * Interrupt managed wheel and keyboard movement on one DOM scrollport.
   * Call immediately before writing its new position, including on a
   * data-scroll-wheel surface without an explicit navigation handle.
   * @param {HTMLElement} viewport - The scrolling element itself.
   * @returns {void}
   * @category DOM Surfaces
   */
  interrupt(viewport) {
    const owners = this.pageScrollersByPort.get(viewport);
    if (owners) for (const owner of owners) owner.interrupt();
  }

  /**
   * @public
   * @status public
   *
   * Apply shared scrollbar activity to an explicit group of handled navigation commands.
   * Register the returned map with commands.add; its scope, availability and disposal stay with that registration.
   * @param {HTMLElement|Function} element - Actual scrollport or a resolver returning that element or null. A resolver runs after the handler's synchronous return, with the same receiver and arguments, so it can select the current port after a view update.
   * @param {Object} commands - Navigation command names mapped to handlers or command descriptors. Include boundary operations even when they do not move the viewport; omit commands that abort or delegate their key binding.
   * @returns {Object} Wrapped command map preserving descriptor metadata and each handler's exact return value, including its original Promise. A thrown handler does not reveal chrome; asynchronous completion does not postpone the activity deadline.
   * @category DOM Surfaces
   */
  navigationCommands(element, commands) {
    const scrollbars = this;
    return Object.fromEntries(
      Object.entries(commands).map(([name, listener]) => {
        const handler = typeof listener === "function" ? listener : listener?.didDispatch;
        if (typeof handler !== "function")
          throw new TypeError(`Navigation command '${name}' requires a handler.`);
        const wrapped = function (...args) {
          const result = handler.apply(this, args);
          const scrollport = typeof element === "function" ? element.apply(this, args) : element;
          if (scrollport) scrollbars.reveal(scrollport);
          return result;
        };
        return [
          name,
          typeof listener === "function"
            ? Object.assign(wrapped, listener)
            : { ...listener, didDispatch: wrapped },
        ];
      }),
    );
  }

  /**
   * @public
   * @status public
   *
   * Bind shared viewport navigation to a read-only DOM scrollport.
   * Owns scoped arrow, page, document-edge, Space and normal and precise scroll step bindings. Controls, editable content and nested scrollports keep their own handlers.
   * @param {HTMLElement} element - Focusable HTML scrollport or the focus owner of a custom list.
   * @param {Object} [options] - Keyboard navigation options.
   * @param {Boolean} [options.stepsOnly] - Bind only Alt+Page Up/Down and their precise Shift variants.
   * @param {HTMLElement} [options.viewport] - Child scrollport when focus stays on the containing view.
   * @param {Function} [options.onStart] - Cancel view-specific automatic scrolling before a scroll step.
   * @param {Boolean|Object} [options.wheel] - Opt into Core wheel settings and frame scheduling on this scrollport.
   * @param {HTMLElement} [options.wheel.target] - An additional sibling header, or a common event boundary that handles wheel input for the viewport.
   * @param {Function} [options.wheel.getLineHeight] - Return the line step in CSS pixels.
   * @param {Function} [options.wheel.getVerticalScale] - Return the physical-to-logical height ratio of a compressed scrollport.
   * @param {Function} [options.onScroll] - Receive actual top and left offsets after an owned wheel frame or scroll step, before paint.
   * @returns {Disposable} Navigation binding. Its active flag tracks wheel gestures and scroll steps. Its finished promise resolves when the current movement ends or is interrupted. Call interrupt() before other view navigation and dispose() at teardown.
   * @category DOM Surfaces
   */
  bindNavigation(element, options = {}) {
    if (this.navigationBindings.has(element))
      throw new Error("Scrollbar navigation is already bound to this scrollport.");
    this.attach(options.viewport ?? element);
    const { bindNavigation, createKeymap } = require("./scrollbar-navigation");
    this.navigationKeymap ??= createKeymap(this.environment.keymaps);
    const binding = bindNavigation(this, element, ++this.nextNavigationId, options);
    this.navigationBindings.set(element, binding);
    return binding;
  }

  /**
   * @public
   * @status experimental
   *
   * Create a scroll step controller for a view with its own commands and keymaps.
   * Wheel and scroll step preferences come from the Core settings.
   * Call scroll(event, direction, { precise }) from a command with direction -1 or 1.
   * Use scrollTo(options) for native reveals so a step can supersede them before their first frame.
   * Call interrupt() before other navigation and dispose() when the view is destroyed.
   * @param {HTMLElement} element - Keyboard focus owner or its containing view.
   * @param {Object} [options] - View-specific scrolling hooks.
   * @param {HTMLElement} [options.viewport] - Native scrollport, defaulting to the focus owner.
   * @param {Function} [options.getHeight] - Return the visible height in pixels.
   * @param {Function} [options.onStart] - Prepare the view for a new movement.
   * @param {Boolean|Object} [options.wheel] - Enable the same wheel options as bindNavigation.
   * @param {Function} [options.onScroll] - Update the view after each scroll with its top and left offsets.
   * @returns {Object} Controller with scroll(), interrupt() and dispose(). Its active flag tracks scroll steps and its finished promise resolves when the current movement ends or is interrupted.
   * @category DOM Surfaces
   */
  createPageScroller(element, options) {
    const DOMPageScroll = require("./dom-page-scroll");
    const scroller = new DOMPageScroll(this, element, options);
    // The focus owner and the viewport can differ. A single port can also
    // have a declarative wheel binding and a separate keyboard controller.
    const port = scroller.viewport;
    let owners = this.pageScrollersByPort.get(port);
    if (!owners) this.pageScrollersByPort.set(port, (owners = new Set()));
    owners.add(scroller);
    scroller.listeners.signal.addEventListener("abort", () => {
      owners.delete(scroller);
      if (!owners.size) this.pageScrollersByPort.delete(port);
    });
    return scroller;
  }

  /**
   * @public
   * @status experimental
   *
   * Observe wheel input on a native scrollport with custom modifier gestures.
   * Ordinary input stays passive. Rebind when the element moves to another window.
   * @param {HTMLElement} element - Native scrollport.
   * @param {Function} listener - Receives the wheel event and a boolean indicating whether this listener can cancel it.
   * @returns {Disposable} Removes the listener and releases its window subscription.
   * @category DOM Surfaces
   */
  bindWheelInput(element, listener) {
    const binding = bindModifiedWheel(element, (event, blocking = true) =>
      listener(event, blocking && event.cancelable),
    );
    return new Disposable(() => binding.dispose());
  }

  // Canvas grids use a compressed physical scrollbar for very large datasets.
  // Keep the conversion and the frame handoff identical in every host.
  bindGrid(grid) {
    const port = grid.scrollElement;
    let top = port.scrollTop,
      left = port.scrollLeft;
    const scroller = this.createPageScroller(grid.element, {
      viewport: port,
      wheel: {
        target: grid.element,
        getLineHeight: () => grid.rowHeight || 24,
        getVerticalScale: () => grid.physicalScrollTop(1),
      },
      onScroll: (y, x) => {
        if (top === y && left === x) return;
        top = y;
        left = x;
        if (grid.paintScrollFrame) grid.paintScrollFrame();
        else grid.draw();
      },
    });
    const moved = () => {
      top = port.scrollTop;
      left = port.scrollLeft;
    };
    port.addEventListener("scroll", moved, { passive: true });
    return new CompositeDisposable(
      scroller,
      new Disposable(() => port.removeEventListener("scroll", moved)),
    );
  }

  /**
   * @public
   * @status public
   *
   * Create the shared activity timer for renderer-owned scrollbar chrome.
   * @param {HTMLElement} element - Surface whose document owns the timer.
   * @param {Function} onChange - Receives the active Boolean when recent navigation starts or expires; combine it with hover and dragging in the renderer. Report handled navigation rather than raw scroll notifications.
   * @returns {Object|null} Controller with active, reveal(), clear() and dispose(), or null for an inert document. Dispose when the surface is removed or moves to another document.
   * @category DOM Surfaces
   */
  createActivity(element, onChange) {
    const window = element.ownerDocument.defaultView;
    return window ? new ScrollbarActivity({ window, onChange }) : null;
  }

  /**
   * @public
   * @status public
   *
   * Read track thickness and viewport/document extents in CSS pixels.
   * Thickness stays stable when a thumb is hidden or content fits the viewport.
   * @param {HTMLElement} element - Editor element or native DOM scrollport.
   * @returns {Object} layout (overlay or gutter); CSS-pixel verticalSize and horizontalSize track thicknesses, scrollEndInset (extra bottom extent for an overflowing horizontal overlay), viewportWidth and viewportHeight excluding reserved gutters, verticalTrackSize and horizontalTrackSize lengths (vertical spans the full height including any horizontal gutter, horizontal excludes the vertical rail), scrollWidth and scrollHeight, canScrollVertically and canScrollHorizontally. Editor snapshots also include rowGeometryVersion for marker projection invalidation.
   * @category Geometry
   */
  getGeometry(element) {
    const component = element.matches("lumine-text-editor") ? element.getComponent?.() : null;
    if (component)
      return {
        layout: component.getScrollbarLayout(),
        verticalSize: component.getVerticalScrollbarWidth(),
        horizontalSize: component.getHorizontalScrollbarHeight(),
        scrollEndInset: component.getScrollEndInset(),
        viewportWidth: component.getScrollContainerClientWidth(),
        viewportHeight: component.getScrollContainerClientHeight(),
        verticalTrackSize: Math.max(0, component.getScrollContainerHeight()),
        horizontalTrackSize: Math.max(
          0,
          component.getScrollContainerWidth() - component.getHorizontalScrollbarTrackInset(),
        ),
        scrollWidth: component.getScrollWidth(),
        scrollHeight: component.getScrollHeight(),
        canScrollVertically: component.canScrollVertically(),
        canScrollHorizontally: component.canScrollHorizontally(),
        rowGeometryVersion: component.getRowGeometryVersion(),
      };
    const controller = this.documents.get(element.ownerDocument)?.controllers.get(element);
    if (controller?.publicGeometry) return controller.publicGeometry;
    const size = scrollbarSize(element);
    const { layout, kind } = scrollbarPresentation(element);
    const style =
      layout === "gutter" ? element.ownerDocument.defaultView?.getComputedStyle(element) : null;
    return {
      layout,
      verticalSize: size,
      horizontalSize: size,
      scrollEndInset: 0,
      viewportWidth: element.clientWidth,
      viewportHeight: element.clientHeight,
      verticalTrackSize:
        layout === "gutter"
          ? Math.max(
              0,
              element.offsetHeight -
                (parseFloat(style?.borderTopWidth) || 0) -
                (parseFloat(style?.borderBottomWidth) || 0),
            )
          : element.clientHeight,
      horizontalTrackSize: Math.max(
        0,
        element.clientWidth -
          (layout === "overlay" &&
          (kind === "document" || element.scrollHeight > element.clientHeight)
            ? size
            : 0),
      ),
      scrollWidth: element.scrollWidth,
      scrollHeight: element.scrollHeight,
      canScrollVertically: element.scrollHeight > element.clientHeight,
      canScrollHorizontally: element.scrollWidth > element.clientWidth,
    };
  }

  /**
   * @public
   * @status public
   *
   * Obtain the local vertical track for a noninteractive marker canvas.
   * A DOM scrollport is attached to the shared manager if needed.
   * @param {HTMLElement} element - Editor element or native DOM scrollport.
   * @returns {HTMLElement|null} Track owned by this scroll surface.
   * @category Geometry
   */
  getVerticalTrack(element) {
    if (element.matches("lumine-text-editor"))
      return element.getComponent?.()?.refs.verticalScrollbar?.element ?? null;
    const manager = this.forDocument(element.ownerDocument);
    if (!manager) return null;
    return (manager.controllers.get(element) || manager.attach(element)).vertical.element;
  }

  /**
   * @public
   * @status public
   *
   * Observe geometry changes, independently of thumb movement.
   * @param {HTMLElement} element - Editor element or native DOM scrollport.
   * @param {Function} callback - Receives an immediate getGeometry(element) snapshot, then changed layout or geometry; scroll position alone does not trigger it.
   * @returns {Disposable} Removes exactly this observation.
   * @category Geometry
   */
  observe(element, callback) {
    let disposed = false;
    let scheduled;
    let previous;
    const publish = () => {
      scheduled = null;
      if (disposed) return;
      const geometry = this.getGeometry(element);
      const signature = JSON.stringify(geometry, [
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
        "rowGeometryVersion",
      ]);
      if (signature !== previous) {
        previous = signature;
        callback(geometry);
      }
    };
    const schedule = () => {
      if (!scheduled && !disposed) scheduled = this.environment.views.readDocument(publish);
    };
    const subscriptions = new CompositeDisposable();
    let window = null;
    let resizeObserver = null;
    let controller = null;
    let controllerSubscription = null;
    const model = element.matches("lumine-text-editor") ? element.getModel?.() : null;
    if (model) {
      for (const name of ["onDidChange", "onDidChangeSoftWrapped", "onDidUpdateDecorations"])
        if (typeof model[name] === "function") subscriptions.add(model[name](schedule));
      for (const name of ["onDidChangeScrollGeometry", "onDidAttach"])
        if (typeof element[name] === "function") subscriptions.add(element[name](schedule));
    }
    subscriptions.add(this.environment.themes.onDidChangeVariables(schedule));
    const observation = new Disposable(() => {
      disposed = true;
      scheduled?.dispose();
      resizeObserver?.disconnect();
      controllerSubscription?.dispose();
      controllerSubscription = controller = null;
      subscriptions.dispose();
      this.observations.delete(observation);
    });
    observation.rebind = (notify = true) => {
      if (disposed) return;
      let changed = false;
      const nextWindow = element.ownerDocument.defaultView;
      if (window !== nextWindow) {
        resizeObserver?.disconnect();
        resizeObserver = null;
        window = nextWindow;
        if (window) {
          resizeObserver = new window.ResizeObserver(schedule);
          resizeObserver.observe(element);
        }
        changed = true;
      }
      if (!model) {
        let nextController = this.documents.get(element.ownerDocument)?.controllers.get(element);
        if (nextController?.destroyed) nextController = null;
        if (!nextController && window && element.isConnected) nextController = this.attach(element);
        nextController ??= null;
        if (controller !== nextController) {
          controllerSubscription?.dispose();
          controllerSubscription = null;
          controller = nextController;
          if (controller) {
            const current = controller;
            current.callbacks.add(schedule);
            controllerSubscription = new Disposable(() => current.callbacks.delete(schedule));
          }
          changed = true;
        }
      }
      if (changed) {
        previous = null;
        if (notify) schedule();
      }
    };
    observation.element = element;
    this.observations.add(observation);
    observation.rebind(false);
    publish();
    return observation;
  }

  /**
   * @public
   * @status public
   *
   * Get the same DOM scrollbar runtime and styles for a trusted isolated frame.
   * @returns {String} Standalone browser script; contains no Node integration.
   * @category Isolated Documents
   */
  getFrameSource() {
    const css = fs.readFileSync(
      path.join(resourceRoot, "static", "core-ui", "scrollbars.css"),
      "utf8",
    );
    return `window.LumineScrollbars = ${scrollbarRuntimeSource()};\n{const style=document.createElement('style');style.dataset.scrollbarChrome='';style.textContent=${JSON.stringify(css)};document.head.appendChild(style);}`;
  }

  refresh() {
    for (const [document, manager] of this.documents) {
      manager.roots.add(document.body);
      manager.refresh();
    }
  }
  releaseDocument(document) {
    for (const [element, binding] of this.navigationBindings)
      if (element.ownerDocument === document) binding.dispose();
    for (const observation of [...this.observations])
      if (observation.element.ownerDocument === document) observation.dispose();
    this.documents.get(document)?.dispose();
    this.documents.delete(document);
  }
  clear() {
    this.subscriptions?.dispose();
    for (const binding of this.navigationBindings.values()) binding.dispose();
    for (const observation of [...this.observations]) observation.dispose();
    for (const manager of this.documents.values()) manager.dispose();
    this.documents.clear();
  }
  destroy() {
    this.clear();
  }
};
