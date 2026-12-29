const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const KeymapManager = require("../../../src/commands/keymaps/keymap-manager");
const WindowEventHandler = require("../../../src/app/renderer/window-event-handler");
const trackPaneFocus = require("../../../src/workspace/panes/pane-focus");
const { Emitter } = require("@lumine-code/event-kit");

describe("WindowEventHandler", () => {
  let windowEventHandler;

  beforeEach((t) => {
    lumine.uninstallWindowEventHandler();
    t.mock.method(lumine.window, "hide", () => {});
    // Initialization must reconcile stale visual state with the document's
    // current focus rather than waiting for another focus event.
    document.body.classList.add("is-blurred");
    t.mock.method(document, "hasFocus", () => true);
    windowEventHandler = new WindowEventHandler({
      lumineEnvironment: lumine,
      applicationDelegate: lumine.applicationDelegate,
    });
    windowEventHandler.initialize(window, document);
  });

  afterEach(() => {
    windowEventHandler.unsubscribe();
    lumine.installWindowEventHandler();
  });

  it("keeps secondary documents outside the native renderer keyboard bridge", () => {
    const rendererBridge = lumine.keymaps.frameKeyboardBridge;
    const secondaryHandler = new WindowEventHandler({
      lumineEnvironment: lumine,
      applicationDelegate: lumine.applicationDelegate,
    });
    try {
      secondaryHandler.initialize(window, document.implementation.createHTMLDocument());
      assert.equal(secondaryHandler.frameKeyboardBridge, undefined);
      assert.equal(lumine.keymaps.frameKeyboardBridge, rendererBridge);
    } finally {
      secondaryHandler.unsubscribe();
    }
    assert.equal(lumine.keymaps.frameKeyboardBridge, rendererBridge);
  });

  it("marks an unhandled drag as unavailable", (t) => {
    const event = {
      dataTransfer: { dropEffect: "move" },
      preventDefault: t.mock.fn(),
      stopPropagation: t.mock.fn(),
    };

    windowEventHandler.handleDragover(event);

    assert.notEqual(event.preventDefault.mock.callCount(), 0);
    assert.notEqual(event.stopPropagation.mock.callCount(), 0);
    assert.equal(event.dataTransfer.dropEffect, "none");
  });

  describe("native caption mouse input", () => {
    const { ipcRenderer } = require("electron");
    const notify = (windowId, position) =>
      ipcRenderer.emit("did-mouse-down-in-window", {}, { windowId, position });
    const presentation = (id, domWindow) => ({
      getId: () => id,
      getDOMWindow: () => domWindow,
      isDestroyed: () => false,
    });
    const auxiliaryDOMWindow = ({ target = null, devicePixelRatio = 1 } = {}) => {
      const domWindow = new EventTarget();
      domWindow.Event = class extends Event {};
      domWindow.devicePixelRatio = devicePixelRatio;
      domWindow.document = {
        elementFromPoint: mock.fn(() => target),
      };
      domWindow.getComputedStyle = (element) => window.getComputedStyle(element);
      return domWindow;
    };

    afterEach(() => {
      // Environment cleanup needs the real presentation registry before
      // Node restores this spec's spies.
      lumine.workspace.getWindows.mock.restore();
    });

    it("routes main-window caption input without dispatching or cancelling DOM mouse input", (t) => {
      const auxiliary = auxiliaryDOMWindow();
      const windows = [presentation(17, window), presentation(-18, auxiliary)];
      t.mock.method(lumine.workspace, "getWindows", () => windows);
      const caption = t.mock.fn();
      const mouseDown = t.mock.fn();
      const auxiliaryCaption = t.mock.fn();
      window.addEventListener("lumine:native-caption-mousedown", caption);
      window.addEventListener("mousedown", mouseDown);
      auxiliary.addEventListener("lumine:native-caption-mousedown", auxiliaryCaption);
      try {
        notify(17);

        assert.equal(caption.mock.callCount(), 1);
        const event = caption.mock.calls.at(-1).arguments[0];
        assert.equal(event.target, window);
        assert.equal(event.bubbles, false);
        assert.equal(event.cancelable, false);
        assert.equal(event.defaultPrevented, false);
        assert.equal(mouseDown.mock.callCount(), 0);
        assert.equal(auxiliaryCaption.mock.callCount(), 0);
      } finally {
        window.removeEventListener("lumine:native-caption-mousedown", caption);
        window.removeEventListener("mousedown", mouseDown);
      }
    });

    it("routes auxiliary caption input only to the matching presentation using its Event constructor", (t) => {
      const auxiliary = auxiliaryDOMWindow();
      const windows = [presentation(17, window), presentation(-18, auxiliary)];
      t.mock.method(lumine.workspace, "getWindows", () => windows);
      const mainCaption = t.mock.fn();
      const caption = t.mock.fn();
      window.addEventListener("lumine:native-caption-mousedown", mainCaption);
      auxiliary.addEventListener("lumine:native-caption-mousedown", caption);
      try {
        notify(-18);

        assert.equal(caption.mock.callCount(), 1);
        assert.equal(caption.mock.calls.at(-1).arguments[0] instanceof auxiliary.Event, true);
        assert.equal(caption.mock.calls.at(-1).arguments[0].target, auxiliary);
        assert.equal(mainCaption.mock.callCount(), 0);
      } finally {
        window.removeEventListener("lumine:native-caption-mousedown", mainCaption);
      }
    });

    for (const devicePixelRatio of [1, 1.25, 2.5]) {
      it(`hit-tests physical mouse coordinates in CSS pixels at effective scale ${devicePixelRatio}`, (t) => {
        const titleBar = document.createElement("div");
        titleBar.style.setProperty("app-region", "drag");
        const title = titleBar.appendChild(document.createElement("span"));
        document.body.appendChild(titleBar);
        const auxiliary = auxiliaryDOMWindow({ target: title, devicePixelRatio });
        const windows = [presentation(-18, auxiliary)];
        t.mock.method(lumine.workspace, "getWindows", () => windows);
        const caption = t.mock.fn();
        auxiliary.addEventListener("lumine:native-caption-mousedown", caption);
        try {
          // The effective ratio includes both monitor DPI and page zoom.
          notify(-18, { x: 240 * devicePixelRatio, y: 32 * devicePixelRatio });

          globalThis.assertCalledWith(auxiliary.document.elementFromPoint, 240, 32);
          assert.equal(caption.mock.callCount(), 1);
          assert.equal(caption.mock.calls.at(-1).arguments[0] instanceof auxiliary.Event, true);
        } finally {
          titleBar.remove();
        }
      });
    }

    it("excludes a no-drag ancestor even when a nested element declares drag", (t) => {
      const titleBar = document.createElement("div");
      titleBar.style.setProperty("app-region", "drag");
      const controls = titleBar.appendChild(document.createElement("div"));
      controls.style.setProperty("app-region", "no-drag");
      const button = controls.appendChild(document.createElement("button"));
      button.style.setProperty("app-region", "drag");
      const icon = button.appendChild(document.createElement("span"));
      document.body.appendChild(titleBar);
      const auxiliary = auxiliaryDOMWindow({ target: icon });
      const windows = [presentation(-18, auxiliary)];
      t.mock.method(lumine.workspace, "getWindows", () => windows);
      const caption = t.mock.fn();
      auxiliary.addEventListener("lumine:native-caption-mousedown", caption);
      try {
        notify(-18, { x: 240, y: 32 });

        globalThis.assertCalledWith(auxiliary.document.elementFromPoint, 240, 32);
        assert.equal(caption.mock.callCount(), 0);
      } finally {
        titleBar.remove();
      }
    });

    it("ignores client clicks outside an element or in ordinary editor content", (t) => {
      const editor = document.createElement("div");
      editor.classList.add("editor");
      const text = editor.appendChild(document.createElement("span"));
      document.body.appendChild(editor);
      const auxiliary = auxiliaryDOMWindow();
      const windows = [presentation(-18, auxiliary)];
      t.mock.method(lumine.workspace, "getWindows", () => windows);
      const caption = t.mock.fn();
      auxiliary.addEventListener("lumine:native-caption-mousedown", caption);
      try {
        notify(-18, { x: 240, y: 80 });
        auxiliary.document.elementFromPoint.mock.mockImplementation(() => text);
        notify(-18, { x: 240, y: 80 });

        assert.equal(caption.mock.callCount(), 0);
      } finally {
        editor.remove();
      }
    });

    it("uses only the matching window's document and scale for client clicks", (t) => {
      const titleBar = document.createElement("div");
      titleBar.style.setProperty("app-region", "drag");
      document.body.appendChild(titleBar);
      const first = auxiliaryDOMWindow({ target: titleBar, devicePixelRatio: 1 });
      const second = auxiliaryDOMWindow({ target: titleBar, devicePixelRatio: 2 });
      const windows = [presentation(-18, first), presentation(-19, second)];
      t.mock.method(lumine.workspace, "getWindows", () => windows);
      const firstCaption = t.mock.fn();
      const secondCaption = t.mock.fn();
      first.addEventListener("lumine:native-caption-mousedown", firstCaption);
      second.addEventListener("lumine:native-caption-mousedown", secondCaption);
      try {
        notify(-19, { x: 480, y: 64 });

        assert.equal(first.document.elementFromPoint.mock.callCount(), 0);
        assert.equal(firstCaption.mock.callCount(), 0);
        globalThis.assertCalledWith(second.document.elementFromPoint, 240, 32);
        assert.equal(secondCaption.mock.callCount(), 1);
      } finally {
        titleBar.remove();
      }
    });

    it("ignores unknown, destroyed and closed presentations", (t) => {
      const destroyed = auxiliaryDOMWindow();
      const closed = auxiliaryDOMWindow();
      closed.closed = true;
      const windows = [
        { ...presentation(-18, destroyed), isDestroyed: () => true },
        presentation(-19, closed),
        presentation(-20, null),
      ];
      t.mock.method(lumine.workspace, "getWindows", () => windows);
      const caption = t.mock.fn();
      destroyed.addEventListener("lumine:native-caption-mousedown", caption);
      closed.addEventListener("lumine:native-caption-mousedown", caption);

      for (const id of [-18, -19, -20, 999]) assert.doesNotThrow(() => notify(id));

      assert.equal(caption.mock.callCount(), 0);
    });

    it("unsubscribes from native caption input when disposed", (t) => {
      const auxiliary = auxiliaryDOMWindow();
      const windows = [presentation(-18, auxiliary)];
      t.mock.method(lumine.workspace, "getWindows", () => windows);
      const caption = t.mock.fn();
      auxiliary.addEventListener("lumine:native-caption-mousedown", caption);

      windowEventHandler.unsubscribe();
      notify(-18);

      assert.equal(caption.mock.callCount(), 0);
    });
  });

  describe("when the window is loaded", () => {
    it("doesn't have .is-blurred on the body tag", () => {
      assert.doesNotMatch(document.body.className, new RegExp("is-blurred"));
    });
  });

  describe("when the window is blurred", () => {
    beforeEach(() => {
      document.hasFocus.mock.mockImplementation(() => false);
      window.dispatchEvent(new CustomEvent("blur"));
    });

    afterEach(() => {
      return document.body.classList.remove("is-blurred");
    });

    it("adds the .is-blurred class on the body", () => {
      return assert.match(document.body.className, new RegExp("is-blurred"));
    });

    describe("when the window is focused again", () => {
      it("removes the .is-blurred class from the body", () => {
        document.hasFocus.mock.mockImplementation(() => true);
        window.dispatchEvent(new CustomEvent("focus"));
        assert.doesNotMatch(document.body.className, new RegExp("is-blurred"));
      });
    });
  });

  it("retains the foreground state when an embedded document blurs its parent Window", () => {
    const nativeHasFocus = Document.prototype.hasFocus.bind(document);
    const wasFocused = nativeHasFocus();
    const previousFocus = document.activeElement;
    globalThis.attachToDOM(lumine.workspace.getElement());
    const pane = lumine.workspace.getMainWindow().getEditorContainer().getActivePane();
    const frame = document.createElement("iframe");
    const item = { element: frame, getTitle: () => "Embedded input" };
    try {
      pane.activateItem(item, { activatePane: true });
      const input = frame.contentDocument.createElement("input");
      frame.contentDocument.body.append(input);
      input.focus();
      assert.equal(document.activeElement, frame);
      assert.equal(frame.contentDocument.activeElement, input);

      window.dispatchEvent(new CustomEvent("blur"));

      assert.equal(document.body.classList.contains("is-blurred"), false);
      assert.equal(pane.getElement().classList.contains("is-focused"), true);
    } finally {
      // Removing the still-focused iframe can strand Blink's focused frame on
      // its detached document. Return focus to this document before disposal;
      // focusing the pane itself would redirect it straight back to the iframe.
      const target = previousFocus?.isConnected ? previousFocus : document.body;
      target.focus();
      if (document.activeElement === frame) document.body.focus();
      pane.removeItem(item);
      assert.equal(frame.isConnected, false);
      if (wasFocused) assert.equal(nativeHasFocus(), true);
    }
  });

  it("keeps a presentation blurred when a focus event arrives without document focus", () => {
    document.hasFocus.mock.mockImplementation(() => false);

    window.dispatchEvent(new CustomEvent("focus"));

    assert.equal(document.body.classList.contains("is-blurred"), true);
  });

  it("retains focus and blur behavior for custom documents without hasFocus", () => {
    const body = document.createElement("body");
    const context = { document: { body } };

    WindowEventHandler.prototype.handleWindowBlur.call(context);
    assert.equal(body.classList.contains("is-blurred"), true);
    WindowEventHandler.prototype.handleWindowFocus.call(context);
    assert.equal(body.classList.contains("is-blurred"), false);
  });

  describe("window:close event", () => {
    it("closes the window", (t) => {
      t.mock.method(lumine.window, "close", () => {});
      window.dispatchEvent(new CustomEvent("window:close"));
      assert.notEqual(lumine.window.close.mock.callCount(), 0);
    });
  });

  describe("window reload lifecycle", () => {
    const { ipcRenderer } = require("electron");

    beforeEach((t) => {
      t.mock.method(lumine.window, "isSpecMode", () => false);
      t.mock.method(lumine, "unloadEditorWindow", () => {});
      t.mock.method(lumine, "destroy", () => {});
    });

    it("keeps a focused window visible when the main process commits a reload", () => {
      ipcRenderer.emit("will-reload-window", {});

      windowEventHandler.handleWindowBeforeunload();

      assert.equal(lumine.window.hide.mock.callCount(), 0);
      assert.notEqual(lumine.unloadEditorWindow.mock.callCount(), 0);
      assert.notEqual(lumine.destroy.mock.callCount(), 0);
      assert.equal(windowEventHandler.reloadRequested, false);
    });

    it("still hides a focused window when it closes", () => {
      windowEventHandler.handleWindowBeforeunload();

      assert.notEqual(lumine.window.hide.mock.callCount(), 0);
    });

    it("does not mark a requested reload before the main process accepts it", async (t) => {
      const reloadResult = Promise.resolve();
      t.mock.method(lumine.window, "reload", () => reloadResult);

      window.dispatchEvent(new CustomEvent("window:reload"));
      await Promise.resolve();

      assert.notEqual(lumine.window.reload.mock.callCount(), 0);
      assert.equal(windowEventHandler.reloadRequested, false);
      windowEventHandler.handleWindowBeforeunload();
      assert.notEqual(lumine.window.hide.mock.callCount(), 0);
    });

    it("stops observing reloads when disposed", () => {
      windowEventHandler.unsubscribe();

      ipcRenderer.emit("will-reload-window", {});

      assert.equal(windowEventHandler.reloadRequested, false);
    });
  });

  describe("when a link is clicked", () => {
    it("opens the http, https, and mailto links in an external application", (t) => {
      const openResult = Promise.resolve();
      t.mock.method(lumine.shell, "openExternal", () => openResult);

      const link = document.createElement("a");
      const linkChild = document.createElement("span");
      link.appendChild(linkChild);
      link.href = "http://github.com";
      globalThis.attachToDOM(link);
      const fakeEvent = {
        target: linkChild,
        currentTarget: link,
        preventDefault: () => {},
      };

      windowEventHandler.handleLinkClick(fakeEvent);
      assert.notEqual(lumine.shell.openExternal.mock.callCount(), 0);
      assert.equal(lumine.shell.openExternal.mock.calls[0].arguments[0], "http://github.com");
      lumine.shell.openExternal.mock.resetCalls();

      link.href = "https://github.com";
      windowEventHandler.handleLinkClick(fakeEvent);
      assert.notEqual(lumine.shell.openExternal.mock.callCount(), 0);
      assert.equal(lumine.shell.openExternal.mock.calls[0].arguments[0], "https://github.com");
      lumine.shell.openExternal.mock.resetCalls();

      link.href = "mailto:issues@example.com";
      windowEventHandler.handleLinkClick(fakeEvent);
      globalThis.assertCalledWith(lumine.shell.openExternal, "mailto:issues@example.com");
      lumine.shell.openExternal.mock.resetCalls();

      link.href = "";
      windowEventHandler.handleLinkClick(fakeEvent);
      assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
      lumine.shell.openExternal.mock.resetCalls();

      link.href = "#scroll-me";
      windowEventHandler.handleLinkClick(fakeEvent);
      assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
    });

    it("warns when the operating system cannot open an external link", async (t) => {
      const error = new Error("No browser is available");
      const openResult = Promise.reject(error);
      t.mock.method(lumine.shell, "openExternal", () => openResult);
      t.mock.method(lumine.notifications, "addWarning", () => {});
      const link = document.createElement("a");
      link.href = "https://example.com";

      windowEventHandler.handleLinkClick({ currentTarget: link, preventDefault() {} });
      await Promise.resolve();

      globalThis.assertCalledWith(lumine.notifications.addWarning, "Unable to open external link", {
        detail: error.message,
        persistent: true,
      });
    });

    it('opens the "lumine://" links with URL handler', (t) => {
      const uriHandler = windowEventHandler.lumineEnvironment.uriHandlers;
      assert.notEqual(uriHandler, undefined);
      t.mock.method(uriHandler, "handleURI", () => {});

      const link = document.createElement("a");
      const linkChild = document.createElement("span");
      link.appendChild(linkChild);
      link.href = "lumine://github.com";
      globalThis.attachToDOM(link);
      const fakeEvent = {
        target: linkChild,
        currentTarget: link,
        preventDefault: () => {},
      };

      windowEventHandler.handleLinkClick(fakeEvent);
      assert.notEqual(uriHandler.handleURI.mock.callCount(), 0);
      assert.equal(uriHandler.handleURI.mock.calls[0].arguments[0], "lumine://github.com");
    });
  });

  describe("when a form is submitted", () => {
    it("prevents the default so that the window's URL isn't changed", () => {
      const form = document.createElement("form");
      globalThis.attachToDOM(form);

      let defaultPrevented = false;
      const event = new CustomEvent("submit", { bubbles: true });
      event.preventDefault = () => {
        defaultPrevented = true;
      };
      form.dispatchEvent(event);
      assert.equal(defaultPrevented, true);
    });
  });

  describe("core:focus-next and core:focus-previous", () => {
    it("keeps document order within each tab index and bypasses inactive controls", (t) => {
      const owner = document.createElement("section");
      owner.innerHTML = `
        <button id="native"></button>
        <button id="positive" tabindex="1"></button>
        <div data-pane-layout-inactive><button id="retained" tabindex="1"></button></div>
        <div inert><input tabindex="1"></div>
        <fieldset disabled><input tabindex="1"></fieldset>
        <button tabindex="1" style="visibility:hidden"></button>
        <button id="tie" tabindex="1"></button>
        <a id="link" href="#section"></a>
        <input tabindex="-1">
        <button id="zero" tabindex="0"></button>`;
      globalThis.attachToDOM(owner);
      const control = (id) => owner.querySelector("#" + id);
      const view = t.mock.method(control("retained"), "checkVisibility");
      const next = (id, command = "next") => {
        owner.dispatchEvent(new CustomEvent("core:focus-" + command, { bubbles: true }));
        assert.ok(document.activeElement === control(id), "focus " + command + " to " + id);
      };
      control("positive").focus();
      next("tie");
      next("native");
      next("link");
      next("zero");
      next("link", "previous");
      next("native", "previous");
      next("tie", "previous");
      next("positive", "previous");
      assert.equal(view.mock.callCount(), 0);
      control("retained").parentNode.removeAttribute("data-pane-layout-inactive");
      next("retained");
    });

    it("leaves ordinary Tab keys native and still routes a panel's own keymap", (t) => {
      const owner = document.createElement("section");
      owner.className = "tab-test-surface";
      owner.innerHTML = '<div class="native-key-bindings"><button>One</button><input></div>';
      globalThis.attachToDOM(owner);
      const target = owner.querySelector("button");
      const bindings = lumine.keymaps.add(
        "tab-test-base",
        lumine.keymaps.readKeymap(
          require("node:path").join(lumine.application.getResourcePath(), "keymaps", "base.json"),
        ),
      );
      t.after(() => bindings.dispose());
      const tab = (shiftKey) => {
        const event = KeymapManager.buildKeydownEvent("Tab", { target, shiftKey });
        target.dispatchEvent(event);
        return event.defaultPrevented;
      };
      target.focus();
      assert.equal(tab(false), false);
      assert.equal(tab(true), false);
      const moved = t.mock.fn();
      const registration = lumine.commands.add(owner, "test:panel-focus", moved);
      const panel = lumine.keymaps.add("tab-test-panel", {
        ".tab-test-surface": { tab: "test:panel-focus" },
      });
      t.after(() => {
        registration.dispose();
        panel.dispose();
      });
      assert.equal(tab(false), true);
      assert.equal(moved.mock.callCount(), 1);
    });

    describe("when there is no currently focused element", () => {
      it("focuses the element with the lowest/highest tabindex", () => {
        const wrapperDiv = document.createElement("div");
        wrapperDiv.innerHTML = `
          <div>
            <button tabindex="2"></button>
            <input tabindex="1">
          </div>
        `.trim();
        const elements = wrapperDiv.firstChild;
        globalThis.attachToDOM(elements);

        elements.dispatchEvent(new CustomEvent("core:focus-next", { bubbles: true }));
        assert.equal(document.activeElement.tabIndex, 1);

        document.body.focus();
        elements.dispatchEvent(new CustomEvent("core:focus-previous", { bubbles: true }));
        assert.equal(document.activeElement.tabIndex, 2);
      });
    });

    describe("when a tabindex is set on the currently focused element", () => {
      it("focuses the element with the next highest/lowest tabindex, skipping disabled elements", () => {
        const wrapperDiv = document.createElement("div");
        wrapperDiv.innerHTML = `
          <div>
            <input tabindex="1">
            <button tabindex="2"></button>
            <button tabindex="5"></button>
            <input tabindex="-1">
            <input tabindex="3">
            <button tabindex="7"></button>
            <input tabindex="9" disabled>
          </div>
        `.trim();
        const elements = wrapperDiv.firstChild;
        globalThis.attachToDOM(elements);

        elements.querySelector('[tabindex="1"]').focus();

        elements.dispatchEvent(new CustomEvent("core:focus-next", { bubbles: true }));
        assert.equal(document.activeElement.tabIndex, 2);

        elements.dispatchEvent(new CustomEvent("core:focus-next", { bubbles: true }));
        assert.equal(document.activeElement.tabIndex, 3);

        elements.dispatchEvent(new CustomEvent("core:focus-next", { bubbles: true }));
        assert.equal(document.activeElement.tabIndex, 5);

        elements.dispatchEvent(new CustomEvent("core:focus-next", { bubbles: true }));
        assert.equal(document.activeElement.tabIndex, 7);

        elements.dispatchEvent(new CustomEvent("core:focus-next", { bubbles: true }));
        assert.equal(document.activeElement.tabIndex, 1);

        elements.dispatchEvent(new CustomEvent("core:focus-previous", { bubbles: true }));
        assert.equal(document.activeElement.tabIndex, 7);

        elements.dispatchEvent(new CustomEvent("core:focus-previous", { bubbles: true }));
        assert.equal(document.activeElement.tabIndex, 5);

        elements.dispatchEvent(new CustomEvent("core:focus-previous", { bubbles: true }));
        assert.equal(document.activeElement.tabIndex, 3);

        elements.dispatchEvent(new CustomEvent("core:focus-previous", { bubbles: true }));
        assert.equal(document.activeElement.tabIndex, 2);

        elements.dispatchEvent(new CustomEvent("core:focus-previous", { bubbles: true }));
        assert.equal(document.activeElement.tabIndex, 1);

        elements.dispatchEvent(new CustomEvent("core:focus-previous", { bubbles: true }));
        assert.equal(document.activeElement.tabIndex, 7);
      });
    });
  });

  describe("when keydown events occur on the document", () => {
    it("dispatches the event via the KeymapManager and CommandRegistry", () => {
      const dispatchedCommands = [];
      lumine.commands.onWillDispatch((command) => dispatchedCommands.push(command));
      lumine.commands.add("*", { "foo-command": () => {} });
      lumine.keymaps.add("source-name", { "*": { x: "foo-command" } });

      const event = KeymapManager.buildKeydownEvent("x", {
        target: document.createElement("div"),
      });
      document.dispatchEvent(event);

      assert.equal(dispatchedCommands.length, 1);
      assert.equal(dispatchedCommands[0].type, "foo-command");
    });
  });

  describe("native key bindings", () => {
    it("correctly dispatches them to active elements with the '.native-key-bindings' class", (t) => {
      t.mock.method(lumine.applicationDelegate, "performWebContentsAction", () => {});

      const nativeKeyBindingsInput = document.createElement("input");
      nativeKeyBindingsInput.classList.add("native-key-bindings");
      globalThis.attachToDOM(nativeKeyBindingsInput);
      nativeKeyBindingsInput.focus();

      lumine.dispatchApplicationMenuCommand("core:copy");
      lumine.dispatchApplicationMenuCommand("core:paste");

      globalThis.assertCalledWith(lumine.applicationDelegate.performWebContentsAction, "copy");
      globalThis.assertCalledWith(lumine.applicationDelegate.performWebContentsAction, "paste");

      lumine.applicationDelegate.performWebContentsAction.mock.resetCalls();

      const normalInput = document.createElement("input");
      globalThis.attachToDOM(normalInput);
      normalInput.focus();

      lumine.dispatchApplicationMenuCommand("core:copy");
      lumine.dispatchApplicationMenuCommand("core:paste");

      assert.equal(lumine.applicationDelegate.performWebContentsAction.mock.callCount(), 0);
    });
  });
});

describe("Pane document focus tracking", () => {
  let registrations;

  beforeEach(() => {
    registrations = [];
  });

  afterEach(() => {
    for (const registration of registrations) registration.dispose();
  });

  let testMocks;
  beforeEach((t) => {
    testMocks = t.mock;
  });

  const presentation = () => {
    const document = window.document.implementation.createHTMLDocument();
    const domWindow = new EventTarget();
    domWindow.MutationObserver = window.MutationObserver;
    const emitter = new Emitter();
    const nativeFocusSource = {
      onDidFocus: (callback) => emitter.on("focus", callback),
      onDidBlur: (callback) => emitter.on("blur", callback),
    };
    let activeElement = document.body;
    testMocks.method(document, "hasFocus", () => true);
    testMocks.getter(document, "activeElement", () => activeElement);
    return {
      document,
      domWindow,
      emitter,
      setActive(element) {
        activeElement = element;
      },
      track() {
        const registration = trackPaneFocus(domWindow, document, nativeFocusSource);
        registrations.push(registration);
        return registration;
      },
    };
  };

  it("marks the pane ancestors of a focused iframe and follows document focus changes", () => {
    const host = presentation();
    const outer = host.document.createElement("lumine-pane");
    const inner = host.document.createElement("lumine-pane");
    const frame = host.document.createElement("iframe");
    inner.append(frame);
    outer.append(inner);
    host.document.body.append(outer);
    host.setActive(frame);
    host.track();
    assert.equal(outer.classList.contains("is-focused"), true);
    assert.equal(inner.classList.contains("is-focused"), true);

    host.document.hasFocus.mock.mockImplementation(() => false);
    host.domWindow.dispatchEvent(new Event("blur"));
    assert.equal(outer.classList.contains("is-focused"), false);
    assert.equal(inner.classList.contains("is-focused"), false);

    host.document.hasFocus.mock.mockImplementation(() => true);
    host.domWindow.dispatchEvent(new Event("focus"));
    host.domWindow.dispatchEvent(new Event("blur"));
    assert.equal(outer.classList.contains("is-focused"), true);
    assert.equal(inner.classList.contains("is-focused"), true);
  });

  it("follows focus between panes and clears focus after leaving the pane", async () => {
    const host = presentation();
    const panes = [0, 1].map(() => host.document.createElement("lumine-pane"));
    const inputs = panes.map((pane) => {
      const input = host.document.createElement("input");
      pane.append(input);
      host.document.body.append(pane);
      return input;
    });
    host.setActive(inputs[0]);
    host.track();
    host.setActive(inputs[1]);
    inputs[1].dispatchEvent(new Event("focusin", { bubbles: true }));
    assert.equal(panes[0].classList.contains("is-focused"), false);
    assert.equal(panes[1].classList.contains("is-focused"), true);

    inputs[1].dispatchEvent(new Event("focusout", { bubbles: true }));
    host.setActive(host.document.body);
    await flushMicrotasks();
    assert.equal(panes[1].classList.contains("is-focused"), false);
  });

  it("reconciles native window focus when an iframe produces no further DOM blur", async () => {
    const host = presentation();
    const pane = host.document.createElement("lumine-pane");
    const frame = host.document.createElement("iframe");
    pane.append(frame);
    host.document.body.append(pane);
    host.setActive(frame);
    const registration = host.track();
    host.domWindow.dispatchEvent(new Event("blur"));
    assert.equal(pane.classList.contains("is-focused"), true);

    host.document.hasFocus.mock.mockImplementation(() => false);
    host.emitter.emit("blur");
    assert.equal(host.document.body.classList.contains("is-blurred"), true);
    assert.equal(pane.classList.contains("is-focused"), false);

    host.document.hasFocus.mock.mockImplementation(() => true);
    host.emitter.emit("focus");
    assert.equal(host.document.body.classList.contains("is-blurred"), false);
    assert.equal(pane.classList.contains("is-focused"), true);

    registration.dispose();
    host.document.hasFocus.mock.mockImplementation(() => false);
    host.emitter.emit("blur");
    await flushMicrotasks();
    assert.equal(host.document.body.classList.contains("is-blurred"), false);
    assert.equal(pane.classList.contains("is-focused"), false);
  });

  it("updates the focused ancestors after a connected move without another focus event", async () => {
    const host = presentation();
    const first = host.document.createElement("lumine-pane");
    const second = host.document.createElement("lumine-pane");
    const input = host.document.createElement("input");
    first.append(input);
    host.document.body.append(first, second);
    host.setActive(input);
    host.track();
    assert.equal(first.classList.contains("is-focused"), true);

    second.append(input);
    await flushMicrotasks();

    assert.equal(first.classList.contains("is-focused"), false);
    assert.equal(second.classList.contains("is-focused"), true);
  });

  it("preserves a transferred pane's new owner and releases listeners on disposal", async () => {
    const source = presentation();
    const target = presentation();
    const pane = source.document.createElement("lumine-pane");
    const input = source.document.createElement("input");
    pane.append(input);
    source.document.body.append(pane);
    source.setActive(input);
    const previous = source.track();
    assert.equal(pane.classList.contains("is-focused"), true);

    target.document.body.append(pane);
    target.setActive(input);
    const current = target.track();
    previous.dispose();
    await flushMicrotasks();
    assert.equal(pane.classList.contains("is-focused"), true);

    current.dispose();
    input.dispatchEvent(new Event("focusin", { bubbles: true }));
    target.domWindow.dispatchEvent(new Event("focus"));
    pane.append(target.document.createElement("span"));
    await flushMicrotasks();
    assert.equal(pane.classList.contains("is-focused"), false);
  });
});
