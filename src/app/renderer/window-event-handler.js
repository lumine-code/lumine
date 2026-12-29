const { Disposable, CompositeDisposable } = require("@lumine-code/event-kit");
const listen = require("../../ui/delegated-listener");
const EmbeddedPaneKeyboardBridge = require("./embedded-pane-keyboard-bridge");
const trackPaneFocus = require("../../workspace/panes/pane-focus");

// Handles low-level events related to the `window`.
module.exports = class WindowEventHandler {
  constructor({ lumineEnvironment, applicationDelegate }) {
    this.handleDocumentKeyEvent = this.handleDocumentKeyEvent.bind(this);
    this.handleFocusNext = this.handleFocusNext.bind(this);
    this.handleFocusPrevious = this.handleFocusPrevious.bind(this);
    this.handleWindowBlur = this.handleWindowBlur.bind(this);
    this.handleEnterFullScreen = this.handleEnterFullScreen.bind(this);
    this.handleLeaveFullScreen = this.handleLeaveFullScreen.bind(this);
    this.handleWindowBeforeunload = this.handleWindowBeforeunload.bind(this);
    this.handleWindowToggleFullScreen = this.handleWindowToggleFullScreen.bind(this);
    this.handleWindowClose = this.handleWindowClose.bind(this);
    this.handleWindowReload = this.handleWindowReload.bind(this);
    this.handleWindowToggleDevTools = this.handleWindowToggleDevTools.bind(this);
    this.handleLinkClick = this.handleLinkClick.bind(this);
    this.handleDocumentContextmenu = this.handleDocumentContextmenu.bind(this);
    this.handleDrop = this.handleDrop.bind(this);
    this.handleDragover = this.handleDragover.bind(this);
    this.lumineEnvironment = lumineEnvironment;
    this.applicationDelegate = applicationDelegate;
    this.reloadRequested = false;
    this.subscriptions = new CompositeDisposable();

    this.handleNativeKeybindings();
  }

  initialize(window, document) {
    this.window = window;
    this.document = document;
    if (
      document === window.document &&
      document.body?.nodeType === 1 &&
      typeof window.MutationObserver === "function"
    ) {
      this.frameKeyboardBridge = new EmbeddedPaneKeyboardBridge({
        keymaps: this.lumineEnvironment.keymaps,
        workspace: this.lumineEnvironment.workspace,
        views: this.lumineEnvironment.views,
        window,
        document,
        enabled:
          this.applicationDelegate.getWindowLoadSettings?.()?.embeddedPaneKeyboardBroker === true,
      });
      this.lumineEnvironment.keymaps.frameKeyboardBridge = this.frameKeyboardBridge;
    }
    // Derive the initial visual state from the document instead of inheriting
    // a stale class when focus changed before this handler was installed. Some
    // embedders supply a minimal document-like object without `hasFocus`; keep
    // the historical behavior for those custom documents.
    if (typeof this.document.hasFocus === "function") {
      this.document.body.classList.toggle("is-blurred", !this.document.hasFocus());
    }
    this.subscriptions.add(
      trackPaneFocus(
        window,
        document,
        document === window.document ? this.lumineEnvironment.window : undefined,
      ),
    );
    this.subscriptions.add(
      this.lumineEnvironment.commands.add(this.window, {
        "window:toggle-full-screen": this.handleWindowToggleFullScreen,
        "window:close": this.handleWindowClose,
        "window:reload": this.handleWindowReload,
        "window:toggle-dev-tools": this.handleWindowToggleDevTools,
      }),
    );

    this.subscriptions.add(
      this.lumineEnvironment.commands.add(this.document, {
        "core:focus-next": {
          description: "Move focus to the next element that accepts it, not the next pane.",
          didDispatch: this.handleFocusNext,
        },
        "core:focus-previous": {
          description: "Move focus back to the previous element that accepts it.",
          didDispatch: this.handleFocusPrevious,
        },
      }),
    );

    this.addEventListener(this.window, "beforeunload", this.handleWindowBeforeunload);
    this.addEventListener(this.window, "focus", this.handleWindowFocus);
    this.addEventListener(this.window, "blur", this.handleWindowBlur);

    this.addEventListener(this.document, "keyup", this.handleDocumentKeyEvent);
    this.addEventListener(this.document, "keydown", this.handleDocumentKeyEvent);
    this.addEventListener(this.document, "drop", this.handleDrop);
    this.addEventListener(this.document, "dragover", this.handleDragover);
    this.addEventListener(this.document, "contextmenu", this.handleDocumentContextmenu);
    this.subscriptions.add(listen(this.document, "click", "a", this.handleLinkClick));
    this.subscriptions.add(listen(this.document, "submit", "form", this.handleFormSubmit));

    this.subscriptions.add(
      this.applicationDelegate.onDidEnterFullScreen(this.handleEnterFullScreen),
    );
    this.subscriptions.add(
      this.applicationDelegate.onDidLeaveFullScreen(this.handleLeaveFullScreen),
    );
    this.subscriptions.add(
      this.applicationDelegate.onWillReloadWindow(() => {
        this.reloadRequested = true;
      }),
    );
    this.subscriptions.add(
      this.applicationDelegate.onDidMouseDownInWindow(({ windowId, position }) => {
        const editorWindow = this.lumineEnvironment.workspace
          .getWindows()
          .find((candidate) => candidate.getId() === windowId && !candidate.isDestroyed());
        const domWindow = editorWindow?.getDOMWindow();
        if (!domWindow || domWindow.closed) return;
        if (position) {
          // WM_PARENTNOTIFY covers child-HWND clicks, including CSS drag
          // regions that bypass the top-level non-client message hooks. Its
          // client coordinates are native pixels; DOM hit testing uses CSS
          // pixels, including both display scaling and the page's zoom.
          let element = domWindow.document.elementFromPoint(
            position.x / domWindow.devicePixelRatio,
            position.y / domWindow.devicePixelRatio,
          );
          let draggable = false;
          while (element) {
            const style = domWindow.getComputedStyle(element);
            const region =
              style.getPropertyValue("app-region") || style.getPropertyValue("-webkit-app-region");
            if (region === "no-drag") return;
            if (region === "drag") draggable = true;
            element = element.parentElement;
          }
          if (!draggable) return;
        }
        // Notify the owning presentation without synthesizing DOM mouse input
        // or interfering with the operating system's native window handling.
        domWindow.dispatchEvent(new domWindow.Event("lumine:native-caption-mousedown"));
      }),
    );
  }

  // Wire commands that should be handled by Chromium for elements with the
  // `.native-key-bindings` class.
  handleNativeKeybindings() {
    const bindCommandToAction = (command, action) => {
      this.subscriptions.add(
        this.lumineEnvironment.commands.add(
          ".native-key-bindings",
          command,
          (event) => {
            const presentation = event.context?.window;
            return presentation && !presentation.isMain()
              ? presentation.windowService.invoke("performWebContentsAction", action)
              : this.applicationDelegate.performWebContentsAction(action);
          },
          false,
        ),
      );
    };

    bindCommandToAction("core:copy", "copy");
    bindCommandToAction("core:paste", "paste");
    bindCommandToAction("core:undo", "undo");
    bindCommandToAction("core:redo", "redo");
    bindCommandToAction("core:select-all", "selectAll");
    bindCommandToAction("core:cut", "cut");
  }

  unsubscribe() {
    this.frameKeyboardBridge?.dispose();
    if (this.lumineEnvironment.keymaps.frameKeyboardBridge === this.frameKeyboardBridge)
      this.lumineEnvironment.keymaps.frameKeyboardBridge = null;
    this.subscriptions.dispose();
  }

  on(target, eventName, handler) {
    target.on(eventName, handler);
    this.subscriptions.add(
      new Disposable(function () {
        target.removeListener(eventName, handler);
      }),
    );
  }

  addEventListener(target, eventName, handler) {
    target.addEventListener(eventName, handler);
    this.subscriptions.add(
      new Disposable(function () {
        target.removeEventListener(eventName, handler);
      }),
    );
  }

  handleDocumentKeyEvent(event) {
    this.lumineEnvironment.keymaps.handleKeyboardEvent(event);
    event.stopImmediatePropagation();
  }

  handleDrop(event) {
    event.preventDefault();
    event.stopPropagation();
  }

  handleDragover(event) {
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "none";
  }

  handleFocusNext() {
    this.moveFocus(1);
  }

  handleFocusPrevious() {
    this.moveFocus(-1);
  }

  // This fallback handles explicit commands. Native Tab navigation is left
  // to Chromium so a physical keypress never scans the whole workspace.
  moveFocus(direction) {
    const current = this.document.activeElement;
    const elements = this.document.querySelectorAll(
      "[tabindex],input,textarea,select,button,a[href],area[href],iframe,summary,[contenteditable]",
    );
    const stops = [];
    for (const element of elements) {
      if (
        element.tabIndex < 0 ||
        element.matches(":disabled, input[type=hidden]") ||
        element.closest("[hidden],[inert],[data-pane-layout-inactive]")
      )
        continue;
      // Positive indices come first, then native controls and tabindex=0.
      // Stable sorting preserves DOM order within each group.
      stops.push({ element, order: element.tabIndex || Number.MAX_SAFE_INTEGER });
    }
    stops.sort((a, b) => a.order - b.order);
    let at = stops.findIndex(({ element }) => element === current);
    if (at < 0 && direction < 0) at = 0;
    for (let i = 0; i < stops.length; i++) {
      at = (at + direction + stops.length) % stops.length;
      const { element } = stops[at];
      if (element === current) return;
      // Only check the next candidate. Reading every control's computed
      // style forces hidden panels and large settings lists into layout.
      if (!element.checkVisibility({ visibilityProperty: true })) continue;
      element.focus();
      if (this.document.activeElement !== current) return;
    }
  }

  handleWindowFocus() {
    const focused = typeof this.document.hasFocus === "function" ? this.document.hasFocus() : true;
    this.document.body.classList.toggle("is-blurred", !focused);
  }

  handleWindowBlur() {
    // Entering an embedded document also blurs its parent Window, while the
    // presentation itself retains focus.
    const focused = typeof this.document.hasFocus === "function" ? this.document.hasFocus() : false;
    this.document.body.classList.toggle("is-blurred", !focused);
  }

  handleEnterFullScreen() {
    this.document.body.classList.add("fullscreen");
  }

  handleLeaveFullScreen() {
    this.document.body.classList.remove("fullscreen");
  }

  handleWindowBeforeunload(_event) {
    if (
      !this.reloadRequested &&
      !this.lumineEnvironment.window.isSpecMode() &&
      // `BrowserWindow#isWebViewFocused()` no longer exists in modern Electron;
      // `document.hasFocus()` is the renderer-side equivalent of "is this
      // window's web view focused".
      this.document.hasFocus()
    ) {
      void this.lumineEnvironment.window.hide();
    }
    this.reloadRequested = false;
    this.lumineEnvironment.unloadEditorWindow();
    this.lumineEnvironment.destroy();
  }

  handleWindowToggleFullScreen() {
    void this.lumineEnvironment.window.toggleFullScreen();
  }

  handleWindowClose() {
    void this.lumineEnvironment.window.close();
  }

  handleWindowReload() {
    void this.lumineEnvironment.window.reload();
  }

  handleWindowToggleDevTools() {
    this.lumineEnvironment.window.toggleDevTools();
  }

  handleLinkClick(event) {
    event.preventDefault();
    const uri = event.currentTarget && event.currentTarget.getAttribute("href");
    if (uri && uri[0] !== "#") {
      if (/^(?:https?:\/\/|mailto:)/i.test(uri)) {
        void this.lumineEnvironment.shell.openExternal(uri).catch((error) => {
          this.lumineEnvironment.notifications.addWarning("Unable to open external link", {
            detail: error.message,
            persistent: true,
          });
        });
      } else if (uri.startsWith("lumine://")) {
        this.lumineEnvironment.uriHandlers.handleURI(uri);
      }
    }
  }

  handleFormSubmit(event) {
    // Prevent form submits from changing the current window's URL
    event.preventDefault();
  }

  handleDocumentContextmenu(event) {
    event.preventDefault();
    this.lumineEnvironment.contextMenu.showForEvent(event);
  }
};
