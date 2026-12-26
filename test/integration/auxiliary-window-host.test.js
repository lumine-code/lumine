const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const path = require("node:path");
const temp = require("@lumine-code/fs-temp").track();
const { conditionPromise } = require("../../spec/helpers/async-spec-helpers");

describe("Auxiliary editor windows", () => {
  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
  });

  it("creates an empty additional window from the application menu command", async (t) => {
    const workspace = lumine.workspace;
    const paths = lumine.project.getPaths();
    const openIndependentWindow = t.mock.method(lumine.application, "openWindow", () => {});
    attachToDOM(workspace.getElement());
    lumine.commands.dispatch(workspace.getElement(), "window:new-detached-window");
    await conditionPromise(() => workspace.getWindows().length === 2);
    const extra = workspace.getWindows().find((window) => !window.isMain());
    assert.deepEqual(extra.getEditorContainer().getPaneItems(), []);
    assert.equal(extra.getElement().getModel(), workspace);
    assert.equal(extra.getDOMWindow().lumine, lumine);
    assert.deepEqual(lumine.project.getPaths(), paths);
    assert.ok(!(openIndependentWindow.mock.callCount() > 0));
    lumine.commands.dispatch(extra.getElement(), "window:new-detached-window");
    await conditionPromise(() => workspace.getWindows().length === 3);
    assert.ok(!(openIndependentWindow.mock.callCount() > 0));
  });

  it("keeps an auxiliary window open when an approved document changes during the next save prompt", async (t) => {
    lumine.config.set("core.promptOnCloseDirtyBuffer", true);
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const pane = extra.getEditorContainer().getActivePane();
    const directory = temp.mkdirSync("lumine-auxiliary-save-");
    const firstPath = path.join(directory, "first.txt");
    const secondPath = path.join(directory, "second.txt");
    fs.writeFileSync(firstPath, "first original");
    fs.writeFileSync(secondPath, "second original");
    const first = await workspace.open(firstPath, { pane });
    const second = await workspace.open(secondPath, { pane });
    first.shouldPromptToSave.mock.restore();
    first.setText("first edit");
    second.setText("second edit");

    const confirm = t.mock.method(extra, "confirm", async ({ message }) => {
      if (message.includes("second.txt")) {
        assert.equal(fs.readFileSync(firstPath, "utf8"), "first edit");
        first.setText("newer first edit");
      }
      return 0;
    });

    assert.equal(await workspace.closeEditorWindow(extra), false);
    assert.equal(confirm.mock.callCount(), 2);
    assert.ok(workspace.getWindows().includes(extra));
    if (extra.isDestroyed()) return;
    assert.equal(first.getText(), "newer first edit");
    assert.equal(first.getFileState(), "modified");
    assert.equal(fs.readFileSync(secondPath, "utf8"), "second edit");

    assert.equal(await workspace.closeEditorWindow(extra), true);
    assert.equal(fs.readFileSync(firstPath, "utf8"), "newer first edit");
  });

  it("reports a failed new-window request without an unhandled rejection", async (t) => {
    attachToDOM(lumine.workspace.getElement());
    t.mock.method(
      lumine.workspace,
      "openEditorWindow",
      ((value) => () => {
        return Promise.reject(value);
      })(new Error("Native host unavailable")),
    );
    const error = t.mock.method(lumine.notifications, "addError", () => {});
    lumine.commands.dispatch(lumine.workspace.getElement(), "window:new-detached-window");
    await conditionPromise(() => error.mock.callCount() === 1);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        error.mock.calls,
        [
          "Unable to open a detached window.",
          {
            detail: "Native host unavailable",
            dismissable: true,
          },
        ],
      ),
    );
  });

  for (const hasFocus of [false, true]) {
    it(`initializes its own ${hasFocus ? "focused" : "blurred"} state instead of copying the main window's`, async (t) => {
      const open = window.open.bind(window);
      const sourceClasses = `${document.body.className.replace(/\bis-blurred\b/g, "")} auxiliary-source${hasFocus ? " is-blurred" : ""}`;
      t.mock.getter(
        document.body,
        "className",
        ((value) => () => {
          return value;
        })(sourceClasses),
      );
      t.mock.method(window, "open", (...args) => {
        const domWindow = open(...args);
        t.mock.method(
          domWindow.document,
          "hasFocus",
          ((value) => () => {
            return value;
          })(hasFocus),
        );
        return domWindow;
      });

      const extra = await lumine.workspace.openEditorWindow({ show: false });
      const domWindow = extra.getDOMWindow();
      const body = extra.getDocument().body;
      assert.equal(body.classList.contains("is-blurred"), !hasFocus);
      assert.equal(body.classList.contains("auxiliary-source"), true);

      extra.getDocument().hasFocus.mock.mockImplementation(() => true);
      domWindow.dispatchEvent(new domWindow.Event("focus"));
      assert.equal(body.classList.contains("is-blurred"), false);
      // A parent Window blur from entering an iframe retains document focus.
      domWindow.dispatchEvent(new domWindow.Event("blur"));
      assert.equal(body.classList.contains("is-blurred"), false);
      extra.getDocument().hasFocus.mock.mockImplementation(() => false);
      domWindow.dispatchEvent(new domWindow.Event("blur"));
      assert.equal(body.classList.contains("is-blurred"), true);
    });
  }

  it("tracks focus inside an embedded document without changing the active pane on window blur", async (t) => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const document = extra.getDocument();
    const domWindow = extra.getDOMWindow();
    const pane = extra.getEditorContainer().getActivePane();
    t.mock.method(document, "hasFocus", () => true);
    const frame = document.createElement("iframe");
    pane.activateItem({ element: frame, getTitle: () => "Embedded input" }, { activatePane: true });
    const input = frame.contentDocument.createElement("input");
    frame.contentDocument.body.append(input);
    input.focus();
    domWindow.dispatchEvent(new domWindow.Event("blur"));
    assert.equal(document.activeElement, frame);
    assert.equal(document.body.classList.contains("is-blurred"), false);
    assert.equal(pane.getElement().classList.contains("is-focused"), true);

    document.hasFocus.mock.mockImplementation(() => false);
    domWindow.dispatchEvent(new domWindow.Event("blur"));
    assert.equal(document.body.classList.contains("is-blurred"), true);
    assert.equal(pane.getElement().classList.contains("is-focused"), false);
    assert.equal(pane.getElement().classList.contains("active"), true);
  });

  it("restores a document layout into its existing native presentation", async (t) => {
    const workspace = lumine.workspace;
    const editor = await workspace.open();
    editor.setText("restore this document in the same native window");
    const extra = await workspace.detachPane(workspace.paneForItem(editor));
    const domWindow = extra.getDOMWindow();
    const persistentId = extra.persistentId;
    const state = lumine.serialize({ isUnloading: true });
    const saved = state.workspace.paneContainers.center.windows[0];
    assert.equal(saved.id, persistentId);
    assert.equal(saved.bounds, undefined);
    assert.equal(saved.maximized, undefined);
    assert.equal(saved.fullScreen, undefined);
    assert.equal(state.windowDimensions, undefined);
    assert.equal(state.fullScreen, undefined);
    const open = t.mock.method(workspace, "openEditorWindow");

    await lumine.deserialize(state);

    assert.ok(!(open.mock.callCount() > 0));
    assert.equal(extra.isDestroyed(), false);
    assert.equal(extra.getDOMWindow(), domWindow);
    assert.equal(extra.persistentId, persistentId);
    assert.equal(
      extra.getEditorContainer().getActivePaneItem().getText(),
      "restore this document in the same native window",
    );
    assert.ok(workspace.getWindows().includes(extra));
  });

  it("uses standards-mode geometry for icon-only lines and inline controls", async () => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const mainDocument = workspace.getMainWindow().getDocument();
    const extraDocument = extra.getDocument();
    assert.equal(extraDocument.compatMode, "CSS1Compat");
    assert.equal(extraDocument.compatMode, mainDocument.compatMode);
    assert.equal(extraDocument.doctype.name, "html");
    assert.equal(extraDocument.body.tabIndex, -1);
    const samples = [];
    for (const document of [mainDocument, extraDocument]) {
      const sample = document.createElement("div");
      sample.style.cssText =
        "position:absolute;top:100px;left:20px;width:80px;font:16px/32px Arial;";
      const icon = document.createElement("span");
      icon.style.cssText =
        "display:inline-block;width:14px;height:14px;vertical-align:text-bottom;";
      const control = document.createElement("button");
      control.textContent = "Control";
      const iconLine = document.createElement("div");
      iconLine.append(icon);
      const controlLine = document.createElement("div");
      controlLine.append(control);
      sample.append(iconLine, controlLine);
      document.body.append(sample);
      samples.push({ sample, icon, control });
    }
    try {
      const geometry = ({ sample, icon, control }) => {
        const root = sample.getBoundingClientRect();
        const relative = (element) => {
          const bounds = element.getBoundingClientRect();
          return [bounds.x - root.x, bounds.y - root.y, bounds.width, bounds.height];
        };
        return [root.height, relative(icon), relative(control)];
      };
      assert.deepEqual(geometry(samples[1]), geometry(samples[0]));
    } finally {
      for (const { sample } of samples) sample.remove();
    }
  });

  it("shares generated rules with existing and future windows and releases them on close", async () => {
    const workspace = lumine.workspace;
    const first = await workspace.openEditorWindow({ show: false });
    const styles = lumine.styles.addDynamicStyleSheet("window-spec");
    const selector = 'style[data-dynamic-style="window-spec"]';
    const value = (doc) =>
      doc.defaultView.getComputedStyle(doc.body).getPropertyValue("--window-spec");
    try {
      styles.insertRule("body { --window-spec: first; }");
      const second = await workspace.openEditorWindow({ show: false });
      const docs = [document, first.getDocument(), second.getDocument()];
      assert.deepEqual(docs.map(value), ["first", "first", "first"]);
      styles.insertRule("body { --window-spec: second; }");
      assert.deepEqual(docs.map(value), ["second", "second", "second"]);
      await workspace.closeEditorWindow(first);
      styles.clear();
      assert.equal(value(document), "");
      assert.equal(value(second.getDocument()), "");
      styles.insertRule("body { --window-spec: current; }");
      assert.equal(value(second.getDocument()), "current");
    } finally {
      styles.dispose();
    }
    assert.equal(document.querySelector(selector), null);
    assert.equal(
      workspace.getWindows().every((win) => !win.getDocument().querySelector(selector)),
      true,
    );
  });

  it("aligns matching status-bar icons and text across presentation documents", async () => {
    const workspace = lumine.workspace;
    attachToDOM(workspace.getElement());
    const service = (
      await lumine.packages.activatePackage("status-bar")
    ).mainModule.provideStatusBar();
    const extra = await workspace.openEditorWindow({ show: false });
    const samples = [];
    const tiles = [];
    try {
      for (const window of [workspace.getMainWindow(), extra]) {
        const document = window.getDocument();
        const bar = service.forWindow(window);
        const icon = document.createElement("status-bar-tile");
        icon.className = "icon icon-light-bulb is-icon-only";
        const text = document.createElement("status-bar-tile");
        text.textContent = "Status";
        tiles.push(bar.addRightTile({ item: icon }), bar.addRightTile({ item: text }));
        samples.push({ document, bar, icon, text });
      }
      for (const { icon } of samples) icon.getBoundingClientRect();
      await Promise.all(samples.map(({ document }) => document.fonts.ready));
      const geometry = ({ bar, icon, text }) => {
        const root = bar.element.getBoundingClientRect();
        return [icon, text].map((item) => {
          const bounds = item.getBoundingClientRect();
          return [bounds.top - root.top, bounds.height];
        });
      };
      assert.deepEqual(geometry(samples[1]), geometry(samples[0]));
    } finally {
      for (const tile of tiles) tile.destroy();
    }
  });

  it("presents live panes and reattaches a split layout without duplicating models", async () => {
    const workspace = lumine.workspace;
    const editor = await workspace.open();
    editor.setText("unsaved shared document");
    const pane = workspace.paneForItem(editor);
    const element = editor.getElement();
    const window = await workspace.detachPane(pane);
    assert.equal(window.isMain(), false);
    assert.equal(pane.getContainer(), window.getEditorContainer());
    assert.equal(element.ownerDocument, window.getDocument());
    assert.equal(window.getDocument().defaultView.opener, globalThis.window);
    assert.deepEqual(workspace.getTextEditors(), [editor]);
    const second = pane.splitDown({ activate: false });
    const copy = editor.copy();
    second.activateItem(copy, { activatePane: true });
    copy.setText("edited in additional window");
    assert.equal(editor.getText(), "edited in additional window");
    copy.undo();
    assert.equal(editor.getText(), "unsaved shared document");
    await workspace.attachWindow(window);
    assert.deepEqual(workspace.getWindows(), [workspace.getMainWindow()]);
    assert.deepEqual(workspace.getMainWindow().getEditorContainer().getPanes(), [pane, second]);
    assert.equal(editor.getElement(), element);
    assert.equal(copy.getBuffer(), editor.getBuffer());
    assert.equal(element.ownerDocument, document);
    if (require("../../src/get-window-load-settings")().offscreen) {
      assert.equal(await lumine.window.isVisible(), false);
    }
  });

  it("honors logo clicks while the visible detached pane is finishing its window operation", async (t) => {
    const workspace = lumine.workspace;
    attachToDOM(workspace.getElement());
    await lumine.packages.activatePackage("title-bar");
    const editor = await workspace.open();
    editor.setText("Attach from the first click");
    const pane = workspace.paneForItem(editor);
    const element = editor.getElement();
    let releaseFocus, visible;
    const focusGate = new Promise((resolve) => (releaseFocus = resolve));
    const visibleWindow = new Promise((resolve) => (visible = resolve));
    const open = workspace.openEditorWindow.bind(workspace);
    t.mock.method(workspace, "openEditorWindow", async (...args) => {
      const extra = await open(...args);
      const focus = extra.focus.bind(extra);
      t.mock.method(extra, "focus", async () => {
        visible(extra);
        await focusGate;
        return focus();
      });
      return extra;
    });
    const detach = workspace.detachPane(pane);
    try {
      const extra = await visibleWindow;
      assert.equal(workspace.windowOperations.has(workspace.getMainWindow()), true);
      assert.equal(pane.getContainer(), extra.getEditorContainer());
      const attach = t.mock.method(workspace, "attachWindow");
      const release = t.mock.method(workspace, "releaseEditorWindow");
      const logo = extra.getElement().querySelector(".app-icon");
      const bounds = logo.getBoundingClientRect();
      const target = extra
        .getDocument()
        .elementFromPoint((bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2);
      target.click();
      target.click();
      const requests = attach.mock.calls.map(({ result }) => result.catch((error) => error));
      assert.equal(requests.length, 2);
      assert.equal(pane.getContainer(), extra.getEditorContainer());
      releaseFocus();
      await detach;
      assert.deepEqual(await Promise.all(requests), [
        workspace.getMainWindow(),
        workspace.getMainWindow(),
      ]);
      assert.deepEqual(
        release.mock.calls.map((call) => call.arguments),
        [[extra]],
      );
      assert.ok(workspace.getMainWindow().getEditorContainer().getPanes().includes(pane));
      assert.equal(editor.getElement(), element);
      assert.equal(element.ownerDocument, document);
      assert.equal(editor.getText(), "Attach from the first click");
    } finally {
      releaseFocus();
      await detach;
    }
  });

  it("keeps an attach request after an earlier main-window operation fails", async () => {
    const workspace = lumine.workspace;
    attachToDOM(workspace.getElement());
    const editor = await workspace.open();
    editor.setText("Keep the queued document");
    const extra = await workspace.detachItem(editor);
    let finish;
    const gate = new Promise((resolve) => (finish = resolve));
    const error = new Error("Earlier operation failed");
    const preceding = workspace
      .runWindowOperation([workspace.getMainWindow()], async () => {
        await gate;
        throw error;
      })
      .catch((error) => error);
    const attach = workspace.attachWindow(extra);
    finish();
    assert.equal(await preceding, error);
    assert.equal(await attach, workspace.getMainWindow());
    assert.ok(workspace.getMainWindow().getEditorContainer().getPaneItems().includes(editor));
    assert.equal(editor.getText(), "Keep the queued document");
  });

  it("restores unsaved models and the split layout after an unexpected native close", async () => {
    const workspace = lumine.workspace;
    const editor = await workspace.open();
    editor.setText("recover unsaved content");
    const pane = workspace.paneForItem(editor);
    const root = editor.getElement();
    const extra = await workspace.detachPane(pane);
    const sibling = pane.splitRight({ items: [editor.copy()] });
    const copy = sibling.getActiveItem();
    copy.setCursorBufferPosition([0, 0]);
    copy.insertText("still shared ");
    await extra.windowService.close();
    await conditionPromise(() => extra.isDestroyed());
    assert.deepEqual(workspace.getWindows(), [workspace.getMainWindow()]);
    assert.deepEqual(workspace.getMainWindow().getEditorContainer().getPanes(), [pane, sibling]);
    assert.equal(editor.getElement(), root);
    assert.equal(root.ownerDocument, document);
    assert.equal(copy.getBuffer(), editor.getBuffer());
    assert.equal(editor.getText(), "still shared recover unsaved content");
    copy.undo();
    assert.equal(editor.getText(), "recover unsaved content");
  });

  for (const cleanup of ["discard", "reset", "discard after focus rejects"]) {
    it(`drains recovery before ${cleanup} even after its lost source window has been released`, async (t) => {
      const workspace = lumine.workspace;
      const editor = await workspace.open();
      const extra = await workspace.detachItem(editor);
      const main = workspace.getMainWindow();
      let enterFocus, releaseFocus;
      const entered = new Promise((resolve) => (enterFocus = resolve));
      const gate = new Promise((resolve, reject) => {
        releaseFocus =
          cleanup === "discard after focus rejects"
            ? () => reject(new Error("The native focus request failed"))
            : resolve;
      });
      t.mock.method(main, "focus", () => {
        enterFocus();
        return gate;
      });
      await extra.windowService.close();
      await entered;
      const recovery = workspace.windowOperations.get(main);
      let settled = false;
      const discard = (
        cleanup === "reset" ? lumine.reset() : workspace.discardEditorWindows()
      ).then(() => (settled = true));
      try {
        await flushMicrotasks();
        assert.equal(extra.isDestroyed(), true);
        assert.deepEqual(workspace.getWindows(), [main]);
        assert.equal(workspace.windowOperations.has(main), true);
        assert.equal(settled, false);
        await assert.rejects(
          workspace.runWindowOperation([main], () => {}),
          (error) =>
            error instanceof Error &&
            error.message === "The workspace windows are preparing to unload.",
        );
        await assert.rejects(
          workspace.openEditorWindow(),
          (error) =>
            error instanceof Error &&
            error.message === "The workspace windows are preparing to unload.",
        );
      } finally {
        releaseFocus();
        await recovery.catch(() => {});
        await discard;
      }
      assert.ok(workspace.windowOperations.size === 0);
      assert.equal(workspace.windowLifecycleChanging, false);
      assert.equal(workspace.getMainWindow().getDocument(), document);
    });
  }

  it("keeps documents accessible when a lost host prevents a presentation checkpoint", async (t) => {
    const workspace = lumine.workspace;
    const editor = await workspace.open();
    editor.setText("authoritative unsaved content");
    const extra = await workspace.detachItem(editor);
    const warning = t.mock.method(lumine.notifications, "addWarning");
    editor.prepareWindowChange = () => {
      throw new Error("the old frame is unavailable");
    };
    await extra.windowService.close();
    await conditionPromise(() => extra.isDestroyed());
    await workspace.whenWindowOperationsIdle({ prepareToUnload: false });
    assert.ok(workspace.getMainWindow().getEditorContainer().getPaneItems().includes(editor));
    assert.equal(editor.getText(), "authoritative unsaved content");
    assert.equal(editor.getElement().ownerDocument, document);
    assert.ok(
      warning.mock.calls.at(-1).arguments[1].detail.includes("the old frame is unavailable"),
    );
    delete editor.prepareWindowChange;
  });

  it("retires late native presentation updates while refusing a dialog on a closed host", async () => {
    const workspace = lumine.workspace;
    const editor = await workspace.open();
    const extra = await workspace.detachItem(editor);
    const service = extra.windowService;
    await service.close();
    await conditionPromise(() => extra.isDestroyed());
    await assert.doesNotReject(service.invoke("setTitle", "late title"));
    await assert.doesNotReject(service.invoke("setRepresentedFilename", "late path"));
    await assert.rejects(
      service.invoke("showSaveDialog", {}),
      (error) => error instanceof Error && /has closed/.test(error.message),
    );
    assert.equal((await service.getState()).visible, false);
  });

  it("captures local save and close targets even when another window is globally active", async (t) => {
    const workspace = lumine.workspace;
    const main = await workspace.open();
    const extra = await workspace.openEditorWindow({ show: false });
    const other = workspace.buildTextEditor();
    extra.getEditorContainer().getActivePane().activateItem(other, { activatePane: true });
    const save = t.mock.method(main, "save", async () => {});
    const otherSave = t.mock.method(other, "save", async () => {});
    t.mock.method(main, "getURI", () => "main-document");
    t.mock.method(other, "getURI", () => "other-document");
    lumine.commands.dispatch(workspace.getMainWindow().getElement(), "core:save");
    assert.equal(save.mock.callCount(), 1);
    assert.ok(!(otherSave.mock.callCount() > 0));
    lumine.commands.dispatch(workspace.getMainWindow().getElement(), "core:close");
    await conditionPromise(() => main.isDestroyed());
    assert.equal(other.isDestroyed(), false);
    assert.equal(workspace.getCenter().getActivePaneItem(), other);
  });

  it("restores several physical layouts with one shared unsaved buffer and separate view state", async () => {
    const workspace = lumine.workspace;
    const editor = await workspace.open();
    editor.setText("one\ntwo\nthree");
    editor.setCursorBufferPosition([1, 1]);
    const extra = await workspace.openEditorWindow({ show: false });
    const copy = editor.copy();
    copy.setCursorBufferPosition([2, 2]);
    extra.getEditorContainer().getActivePane().activateItem(copy, { activatePane: true });
    const state = lumine.serialize({ isUnloading: true });
    assert.equal(
      ((item) => item.size ?? item.length ?? Object.keys(item).length)(state.project.buffers),
      1,
    );
    assert.equal(
      ((item) => item.size ?? item.length ?? Object.keys(item).length)(
        state.workspace.paneContainers.center.windows,
      ),
      1,
    );
    const id = extra.persistentId;
    await lumine.deserialize(state);
    const windows = workspace.getWindows();
    assert.equal(((item) => item.size ?? item.length ?? Object.keys(item).length)(windows), 2);
    const mainEditor = workspace.getMainWindow().getEditorContainer().getActivePaneItem();
    const extraWindow = windows.find((window) => !window.isMain());
    const extraEditor = extraWindow.getEditorContainer().getActivePaneItem();
    assert.equal(extraWindow.persistentId, id);
    assert.equal(extraEditor.getBuffer(), mainEditor.getBuffer());
    assert.equal(extraEditor.getText(), "one\ntwo\nthree");
    assert.deepEqual(mainEditor.getCursorBufferPosition().toArray(), [1, 1]);
    assert.deepEqual(extraEditor.getCursorBufferPosition().toArray(), [2, 2]);
    assert.equal(extraEditor.getElement().ownerDocument, extraWindow.getDocument());
    assert.equal(workspace.getActiveTextEditor(), extraEditor);
  });

  it("dispatches a keyboard command once through its own document root", async () => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const received = [];
    const binding = lumine.keymaps.add("detached-test", {
      "lumine-workspace": { f16: "detached:test-command" },
    });
    const command = lumine.commands.add("lumine-workspace", "detached:test-command", (event) =>
      received.push(event.context),
    );
    try {
      const domWindow = extra.getDOMWindow();
      const event = new domWindow.KeyboardEvent("keydown", {
        key: "F16",
        code: "F16",
        bubbles: true,
        cancelable: true,
      });
      extra.getDocument().body.dispatchEvent(event);
      assert.equal(((item) => item.size ?? item.length ?? Object.keys(item).length)(received), 1);
      assert.equal(received[0].window, extra);
      assert.equal(event.defaultPrevented, true);
    } finally {
      command.dispose();
      binding.dispose();
    }
  });

  it("detaches one exact tab and preserves the other tabs' order", async () => {
    const workspace = lumine.workspace;
    const first = await workspace.open();
    const second = await workspace.open(undefined, { forceNew: true });
    const third = await workspace.open(undefined, { forceNew: true });
    const pane = workspace.paneForItem(first);
    const element = second.getElement();
    const attached = [];
    second.didAttachToWindow = ({ document }) => attached.push(document);
    const extra = await workspace.detachItem(second);
    assert.deepEqual(pane.getItems(), [first, third]);
    assert.deepEqual(extra.getEditorContainer().getPaneItems(), [second]);
    assert.equal(second.getElement(), element);
    assert.equal(element.ownerDocument, extra.getDocument());
    assert.deepEqual(attached, [extra.getDocument()]);
    await workspace.movePaneItem(second, { targetPane: pane, index: 1 });
    assert.deepEqual(pane.getItems(), [first, second, third]);
    assert.deepEqual(attached, [extra.getDocument(), document]);
  });

  it("keeps a detached tab in its new window until native focus finishes", async (t) => {
    const workspace = lumine.workspace;
    attachToDOM(workspace.getElement());
    const editor = await workspace.open();
    editor.setText("Keep this exact document during detachment");
    const sibling = await workspace.open(undefined, { forceNew: true });
    const element = editor.getElement();
    const main = workspace.getMainWindow();
    const open = workspace.openEditorWindow.bind(workspace);
    let releaseFocus, showWindow;
    const focusGate = new Promise((resolve) => (releaseFocus = resolve));
    const visibleWindow = new Promise((resolve) => (showWindow = resolve));
    t.mock.method(workspace, "openEditorWindow", async (...args) => {
      const extra = await open(...args);
      const focus = extra.focus.bind(extra);
      t.mock.method(extra, "focus", async () => {
        showWindow(extra);
        await focusGate;
        return focus();
      });
      return extra;
    });

    const detach = workspace.detachItem(editor);
    let attach;
    try {
      const extra = await Promise.race([visibleWindow, detach]);
      const container = extra.getEditorContainer();
      const confirmClose = t.mock.method(
        container,
        "confirmClose",
        ((value) => () => {
          return Promise.resolve(value);
        })(false),
      );
      assert.equal(await extra.close(), false);
      assert.ok(!(confirmClose.mock.callCount() > 0));

      attach = workspace.attachWindow(extra);
      await flushMicrotasks();
      assert.deepEqual(container.getPaneItems(), [editor]);
      assert.deepEqual(main.getEditorContainer().getPaneItems(), [sibling]);
      assert.equal(element.ownerDocument, extra.getDocument());

      releaseFocus();
      assert.equal(await detach, extra);
      assert.equal(await attach, main);
      assert.deepEqual(workspace.getWindows(), [main]);
      assert.deepEqual(workspace.getPaneItems(), [sibling, editor]);
      assert.equal(editor.getElement(), element);
      assert.equal(element.ownerDocument, document);
      assert.equal(editor.getText(), "Keep this exact document during detachment");
    } finally {
      releaseFocus();
      await Promise.allSettled([detach, attach]);
    }
  });

  it("restores the exact tab and its view after a destination presentation failure", async () => {
    const workspace = lumine.workspace;
    const editor = await workspace.open();
    const pane = workspace.paneForItem(editor);
    const extra = await workspace.openEditorWindow({ show: false });
    editor.prepareWindowChange = () => ({ scroll: 23 });
    editor.didChangeWindow = ({ state, rollback }) => {
      assert.deepEqual(state, { scroll: 23 });
      if (!rollback) throw new Error("unable to mount");
    };
    await assert.rejects(
      workspace.movePaneItem(editor, { targetPane: extra.getEditorContainer().getActivePane() }),
      (error) => error instanceof Error && error.message === "unable to mount",
    );
    assert.equal(editor.isDestroyed(), false);
    assert.deepEqual(pane.getItems(), [editor]);
    assert.equal(editor.getElement().ownerDocument, document);
    assert.deepEqual(extra.getEditorContainer().getPaneItems(), []);
  });

  it("waits for a dragged tab's presentation preparation before inserting and releasing its session", async () => {
    const workspace = lumine.workspace;
    const editor = await workspace.open();
    editor.setText("Retain the exact dragged document");
    const remaining = await workspace.open(undefined, { forceNew: true });
    const sourcePane = workspace.paneForItem(editor);
    sourcePane.activateItem(editor, { activatePane: true });
    const element = editor.getElement();
    const extra = await workspace.openEditorWindow({ show: false });
    const targetPane = extra.getEditorContainer().getActivePane();
    const first = workspace.buildTextEditor();
    const last = workspace.buildTextEditor();
    targetPane.addItem(first, { index: 0 });
    targetPane.addItem(last, { index: 1 });
    targetPane.activateItem(last);
    const scope = lumine.paneItemTransfers.createScope();
    const descriptor = scope.createTransfer(sourcePane, editor);
    const record = lumine.workspaceDrops.getSession(descriptor.token);
    let enterPrepare, releasePrepare;
    const entered = new Promise((resolve) => (enterPrepare = resolve));
    const gate = new Promise((resolve) => (releasePrepare = resolve));
    editor.prepareWindowChange = () => {
      enterPrepare();
      return gate;
    };
    let settled = false;
    const operation = scope.performDrop(
      { pane: targetPane, surface: "tab-bar", index: 1, resolvePane: () => targetPane },
      scope.prepareDrop(descriptor, targetPane),
    );
    const completion = operation.then(
      (result) => {
        settled = true;
        return { result };
      },
      (error) => {
        settled = true;
        return { error };
      },
    );
    try {
      await entered;
      assert.equal(settled, false);
      assert.equal(workspace.paneForItem(editor), sourcePane);
      assert.deepEqual(sourcePane.getItems(), [editor, remaining]);
      assert.deepEqual(targetPane.getItems(), [first, last]);
      assert.equal(element.ownerDocument, document);
      assert.equal(lumine.workspaceDrops.getSession(descriptor.token), record);
      assert.equal(workspace.windowOperations.has(workspace.getMainWindow()), true);
      assert.equal(workspace.windowOperations.has(extra), true);
      releasePrepare();
      assert.deepEqual(await completion, { result: { pane: targetPane, item: editor } });
      assert.deepEqual(sourcePane.getItems(), [remaining]);
      assert.deepEqual(targetPane.getItems(), [first, editor, last]);
      assert.equal(targetPane.getActiveItem(), editor);
      assert.equal(workspace.getActivePane(), targetPane);
      assert.equal(editor.getElement(), element);
      assert.equal(element.ownerDocument, extra.getDocument());
      assert.equal(editor.getText(), "Retain the exact dragged document");
      assert.equal(lumine.workspaceDrops.getSession(descriptor.token), undefined);
      assert.ok(workspace.windowOperations.size === 0);
    } finally {
      releasePrepare();
      await completion;
      await workspace.whenWindowOperationsIdle({ prepareToUnload: false });
      delete editor.prepareWindowChange;
      scope.dispose();
    }
  });

  it("rejects a dragged tab's failed presentation and settles its session after restoring the source", async (t) => {
    const workspace = lumine.workspace;
    const editor = await workspace.open();
    editor.setText("Keep the source after a failed drop");
    const sourcePane = workspace.paneForItem(editor);
    const element = editor.getElement();
    const extra = await workspace.openEditorWindow({ show: false });
    const targetPane = extra.getEditorContainer().getActivePane();
    const targetEditor = workspace.buildTextEditor();
    targetPane.activateItem(targetEditor);
    const scope = lumine.paneItemTransfers.createScope();
    const descriptor = scope.createTransfer(sourcePane, editor);
    const record = lumine.workspaceDrops.getSession(descriptor.token);
    const failure = new Error("The dragged view could not attach");
    editor.prepareWindowChange = () => ({ scroll: 23 });
    editor.didChangeWindow = t.mock.fn(({ rollback }) => {
      if (!rollback) throw failure;
    });
    try {
      await assert.rejects(
        scope.performDrop(
          { pane: targetPane, surface: "tab-bar", index: 0, resolvePane: () => targetPane },
          scope.prepareDrop(descriptor, targetPane),
        ),
        (
          (expected) => (error) =>
            isDeepStrictEqual(error, expected)
        )(failure),
      );
      assert.equal(await record.completion, false);
      assert.equal(editor.isDestroyed(), false);
      assert.equal(workspace.paneForItem(editor), sourcePane);
      assert.deepEqual(sourcePane.getItems(), [editor]);
      assert.equal(sourcePane.getActiveItem(), editor);
      assert.deepEqual(targetPane.getItems(), [targetEditor]);
      assert.equal(targetPane.getActiveItem(), targetEditor);
      assert.equal(editor.getElement(), element);
      assert.equal(element.ownerDocument, document);
      assert.equal(editor.getText(), "Keep the source after a failed drop");
      assert.equal(editor.didChangeWindow.mock.callCount(), 2);
      assert.partialDeepStrictEqual(editor.didChangeWindow.mock.calls.at(-1).arguments[0], {
        rollback: true,
        state: { scroll: 23 },
      });
      assert.equal(lumine.workspaceDrops.getSession(descriptor.token), undefined);
      assert.equal(scope.sessions.has(descriptor.token), false);
      assert.ok(workspace.windowOperations.size === 0);
    } finally {
      delete editor.prepareWindowChange;
      delete editor.didChangeWindow;
      scope.dispose();
    }
  });

  it("asks once for a document when every one of its views is closing", async (t) => {
    lumine.config.set("core.promptOnCloseDirtyBuffer", true);
    const workspace = lumine.workspace;
    const editor = await workspace.open();
    editor.setText("unsaved document");
    editor.shouldPromptToSave.mock.restore();
    const extra = await workspace.openEditorWindow({ show: false });
    extra.getEditorContainer().getActivePane().activateItem(editor.copy());
    const mainConfirm = t.mock.method(
      workspace.getMainWindow(),
      "confirm",
      ((value) => () => {
        return Promise.resolve(value);
      })(2),
    );
    const extraConfirm = t.mock.method(
      extra,
      "confirm",
      ((value) => () => {
        return Promise.resolve(value);
      })(2),
    );
    assert.notEqual(editor.getFileState(), "unmodified");
    assert.equal(
      editor.shouldPromptToSave({
        lastView: true,
        windowCloseRequested: true,
        projectHasPaths: false,
      }),
      true,
    );
    assert.equal(
      workspace.paneForItem(editor).getContainer().getWindow(),
      workspace.getMainWindow(),
    );
    assert.equal(
      await workspace.confirmClose({ windowCloseRequested: true, projectHasPaths: false }),
      true,
    );
    assert.equal(mainConfirm.mock.callCount(), 1);
    assert.ok(!(extraConfirm.mock.callCount() > 0));
  });

  it("closes an additional view silently while its dirty document stays open elsewhere", async (t) => {
    lumine.config.set("core.promptOnCloseDirtyBuffer", true);
    const workspace = lumine.workspace;
    const editor = await workspace.open();
    editor.setText("keep these edits");
    editor.shouldPromptToSave.mock.restore();
    const extra = await workspace.openEditorWindow({ show: false });
    const copy = editor.copy();
    extra.getEditorContainer().getActivePane().activateItem(copy);
    const confirm = t.mock.method(
      extra,
      "confirm",
      ((value) => () => {
        return Promise.resolve(value);
      })(1),
    );
    assert.equal(await extra.close(), true);
    assert.ok(!(confirm.mock.callCount() > 0));
    assert.equal(copy.isDestroyed(), true);
    assert.equal(editor.getText(), "keep these edits");
    assert.equal(editor.isDestroyed(), false);
  });

  for (const backgroundWarning of [false, true]) {
    it(`restores unavailable native windows' unsaved tabs into main before deserializing views${backgroundWarning ? " while another service notifies" : ""}`, async (t) => {
      const workspace = lumine.workspace;
      const editor = await workspace.open();
      editor.setText("preserve a failed host's document");
      const extra = await workspace.detachPane(workspace.paneForItem(editor));
      const state = lumine.serialize({ isUnloading: true });
      await workspace.discardEditorWindows();
      const notifications = workspace.notificationManager;
      const windowNotifications = { addWarning: t.mock.fn() };
      const globalWarning = t.mock.method(lumine.notifications, "addWarning", () => {});
      const publishBackgroundWarning = t.mock.fn(() =>
        lumine.notifications.addWarning("Background service changed", {
          detail: "independent of window restoration",
        }),
      );
      t.mock.method(workspace, "openEditorWindow", async () => {
        if (backgroundWarning) publishBackgroundWarning();
        throw new Error("native host unavailable");
      });
      // Observe the window owner's dependency, so a project watcher or another
      // service cannot alter the recovery-warning count while deserialize awaits I/O.
      workspace.notificationManager = windowNotifications;
      try {
        await lumine.deserialize(state);
        assert.equal(extra.isDestroyed(), true);
        assert.deepEqual(workspace.getWindows(), [workspace.getMainWindow()]);
        assert.equal(
          ((item) => item.size ?? item.length ?? Object.keys(item).length)(
            workspace.getTextEditors(),
          ),
          1,
        );
        assert.equal(
          workspace.getActiveTextEditor().getText(),
          "preserve a failed host's document",
        );
        assert.equal(windowNotifications.addWarning.mock.callCount(), 1);
        assert.ok(
          ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
            windowNotifications.addWarning.mock.calls,
            [
              "An editor window could not be restored. Its tabs were restored in the main window.",
              { detail: "native host unavailable" },
            ],
          ),
        );
        if (backgroundWarning) {
          assert.equal(publishBackgroundWarning.mock.callCount(), 1);
          assert.ok(
            ((calls, expected) =>
              calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
              globalWarning.mock.calls,
              [
                "Background service changed",
                {
                  detail: "independent of window restoration",
                },
              ],
            ),
          );
        } else {
          assert.ok(!(publishBackgroundWarning.mock.callCount() > 0));
        }
      } finally {
        workspace.notificationManager = notifications;
      }
    });
  }

  it("holds the source layout while an asynchronous presentation is prepared", async () => {
    const workspace = lumine.workspace;
    const editor = await workspace.open();
    const pane = workspace.paneForItem(editor);
    let complete;
    editor.prepareWindowChange = () =>
      new Promise((resolve) => {
        complete = resolve;
      });
    const transfer = workspace.detachPane(pane);
    await conditionPromise(() => complete);
    assert.throws(
      () => pane.splitRight(),
      (error) => error instanceof Error && /completing a pane operation/.test(error.message),
    );
    assert.throws(
      () => pane.destroy(),
      (error) => error instanceof Error && /completing a pane operation/.test(error.message),
    );
    assert.equal(editor.isDestroyed(), false);
    complete();
    const extra = await transfer;
    assert.equal(workspace.paneForItem(editor).getContainer(), extra.getEditorContainer());
  });

  it("hosts modal input and independent breadcrumb trails in the requested windows", async () => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const main = workspace.getMainWindow();
    const mainHost = workspace.addInputDialog({ prompt: "Main" }, { window: main });
    const extraHost = workspace.addInputDialog({ prompt: "Extra" }, { window: extra });
    try {
      await mainHost.show({ query: "main query" });
      await extraHost.show({ query: "extra query" });
      assert.equal(mainHost.getPanel().getElement().ownerDocument, document);
      assert.equal(extraHost.getPanel().getElement().ownerDocument, extra.getDocument());
      assert.equal(
        extraHost.getModel().getQueryEditor().getElement().ownerDocument,
        extra.getDocument(),
      );
      assert.equal(mainHost.isVisible(), true);
      assert.equal(extraHost.isVisible(), true);
      assert.equal(mainHost.getModel().getQuery(), "main query");
      assert.equal(extraHost.getModel().getQuery(), "extra query");
      assert.notEqual(extra.getModalFlow(), main.getModalFlow());
    } finally {
      await mainHost.destroy();
      await extraHost.destroy();
    }
  });

  it("shows and cancels tooltips in their anchor's physical document", async () => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const button = extra.getDocument().createElement("button");
    button.textContent = "Tooltip anchor";
    extra.getElement().append(button);
    const registration = lumine.tooltips.add(button, { title: "Local tooltip", delay: 0 });
    try {
      const tooltip = lumine.tooltips.findTooltips(button)[0];
      tooltip.show();
      assert.equal(tooltip.getTooltipElement().ownerDocument, extra.getDocument());
      assert.equal(extra.getDocument().body.querySelector(".tooltip"), tooltip.getTooltipElement());
      const domWindow = extra.getDOMWindow();
      extra.getDocument().body.dispatchEvent(new domWindow.MouseEvent("click", { bubbles: true }));
      assert.equal(tooltip.getTooltipElement().classList.contains("in"), false);
    } finally {
      registration.dispose();
    }
  });
  it("uses an independent setting for closing an empty detached window", async (t) => {
    const workspace = lumine.workspace;
    const main = workspace.getMainWindow();
    const extra = await workspace.openEditorWindow({ show: false });
    const mainClose = t.mock.method(
      main,
      "close",
      ((value) => () => {
        return Promise.resolve(value);
      })(true),
    );
    const extraClose = t.mock.method(
      extra,
      "close",
      ((value) => () => {
        return Promise.resolve(value);
      })(true),
    );
    lumine.config.set("core.closeEmptyWindows", true);
    lumine.config.set("core.closeEmptyDetachedWindows", false);
    lumine.commands.dispatch(extra.getElement(), "core:close");
    assert.ok(!(extraClose.mock.callCount() > 0));
    lumine.commands.dispatch(main.getElement(), "core:close");
    assert.equal(mainClose.mock.callCount(), 1);
    lumine.config.set("core.closeEmptyWindows", false);
    lumine.config.set("core.closeEmptyDetachedWindows", true);
    lumine.commands.dispatch(extra.getElement(), "core:close");
    assert.equal(extraClose.mock.callCount(), 1);
    lumine.commands.dispatch(main.getElement(), "core:close");
    assert.equal(mainClose.mock.callCount(), 1);
  });

  it("toggles developer tools on the dispatch window", async (t) => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    assert.equal(extra.getDOMWindow().lumine, lumine);
    assert.equal(extra.getDOMWindow().editorWindow, extra);
    assert.equal(extra.getDOMWindow().require, window.require);
    assert.equal(extra.getDOMWindow().process, window.process);
    const toggle = t.mock.method(extra.windowService, "toggleDevTools", async () => {});
    const mainToggle = t.mock.method(lumine.window, "toggleDevTools", async () => {});
    lumine.commands.dispatch(extra.getElement(), "window:toggle-dev-tools");
    assert.equal(toggle.mock.callCount(), 1);
    assert.ok(!(mainToggle.mock.callCount() > 0));
  });
  it("binds late presentation participants once and removes their transfer participation", async (t) => {
    const workspace = lumine.workspace;
    attachToDOM(workspace.getElement());
    const root = document.createElement("div");
    const item = {
      canCopy: () => false,
      getTitle: () => "Component owner",
      getElement: () => root,
    };
    await workspace.open(item);
    const component = document.createElement("div");
    root.append(component);
    const bound = [];
    const changed = [];
    const disposed = t.mock.fn();
    const registration = lumine.views.addWindowParticipant(component, {
      didAttachToWindow: (context) => bound.push(context.window),
      prepareWindowChange: () => ({ value: "checkpoint", dispose: disposed }),
      didChangeWindow: (context) => changed.push(context),
    });
    assert.deepEqual(bound, [workspace.getMainWindow()]);
    const extra = await workspace.detachPane(workspace.paneForItem(item));
    assert.deepEqual(bound, [workspace.getMainWindow(), extra]);
    assert.equal(((item) => item.size ?? item.length ?? Object.keys(item).length)(changed), 1);
    assert.equal(changed[0].state.value, "checkpoint");
    assert.equal(component.ownerDocument, extra.getDocument());
    assert.equal(disposed.mock.callCount(), 1);
    registration.dispose();
    await workspace.attachWindow(extra);
    assert.equal(((item) => item.size ?? item.length ?? Object.keys(item).length)(changed), 1);
    assert.equal(disposed.mock.callCount(), 1);
  });
  it("keeps dock commands on the global editing item while bar and root commands remain local", async (t) => {
    const workspace = lumine.workspace;
    attachToDOM(workspace.getElement());
    const mainEditor = await workspace.open();
    const extra = await workspace.openEditorWindow({ show: false });
    const extraEditor = workspace.buildTextEditor();
    extra.getEditorContainer().getActivePane().activateItem(extraEditor, { activatePane: true });
    const root = document.createElement("div");
    const panel = {
      element: root,
      getTitle: () => "Global navigation",
      getAllowedLocations: () => ["left"],
    };
    const dockPane = workspace.getLeftDock().getPanes()[0];
    dockPane.activateItem(panel, { activatePane: true });
    const context = workspace.resolveCommandContext(root);
    assert.equal(context.window, workspace.getMainWindow());
    assert.equal(context.pane, dockPane);
    assert.equal(context.documentPane, extra.getEditorContainer().getActivePane());
    assert.equal(context.fileEditor, extraEditor);
    assert.equal(
      workspace.resolveCommandContext(workspace.getMainWindow().getElement()).fileEditor,
      mainEditor,
    );
    t.mock.method(extraEditor, "getURI", () => "extra-document");
    const saved = t.mock.method(extraEditor, "save", async () => {});
    const mainSave = t.mock.method(mainEditor, "save", async () => {});
    lumine.commands.dispatch(root, "core:save");
    assert.equal(saved.mock.callCount(), 1);
    assert.ok(!(mainSave.mock.callCount() > 0));
  });
  it("rebinds text editor observers and releases the cursor timer from its original window", async (t) => {
    const workspace = lumine.workspace;
    attachToDOM(workspace.getElement());
    const editor = await workspace.open();
    const component = editor.getElement().getComponent();
    component.startCursorBlinking();
    const originalHandle = component.cursorBlinkIntervalHandle;
    const originalWindow = component.cursorBlinkWindow;
    const cancel = t.mock.method(originalWindow, "clearInterval");
    const extra = await workspace.detachPane(workspace.paneForItem(editor));
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        cancel.mock.calls,
        [originalHandle],
      ),
    );
    assert.equal(component.blockDecorationWindow, extra.getDOMWindow());
    assert.equal(component.resizeObserver instanceof extra.getDOMWindow().ResizeObserver, true);
    component.startCursorBlinking();
    assert.equal(component.cursorBlinkWindow, extra.getDOMWindow());
    component.stopCursorBlinking();
    await workspace.attachWindow(extra);
    assert.equal(component.blockDecorationWindow, window);
  });

  it("defers outside-dialog clicks on the dialog's own window frame", async (t) => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const host = lumine.workspace.addInputDialog({ prompt: "Local frame" }, { window: extra });
    await host.show();
    const frames = [];
    t.mock.method(extra.getDOMWindow(), "requestAnimationFrame", (callback) =>
      frames.push(callback),
    );
    const mainFrame = t.mock.method(window, "requestAnimationFrame");
    const cancel = t.mock.method(host, "cancel");
    host.didPointerDown({ target: extra.getDocument().body });
    assert.equal(frames.length, 1);
    assert.ok(!(mainFrame.mock.callCount() > 0));
    frames[0]();
    assert.deepEqual(
      cancel.mock.calls.map((call) => call.arguments),
      [["click-outside"]],
    );
    await host.destroy();
  });

  it("opens a tree file in main after its empty pane takes focus following tab-menu detachment", async (t) => {
    const workspace = lumine.workspace;
    attachToDOM(workspace.getElement());
    await lumine.packages.activatePackage("tabs");
    const treePackage = await lumine.packages.activatePackage("tree-view");
    lumine.project.setPaths([require("node:path").resolve(__dirname, "../../spec")]);
    const editor = await workspace.open(__filename);
    const pane = workspace.paneForItem(editor);
    const tab = pane.getElement().querySelector(".tab.active");
    const popup = lumine.contextMenu.show(tab, lumine.contextMenu.templateForElement(tab));
    const menuItem = popup.rootList.items.find((item) => item.template.command === "pane:detach");
    assert.notEqual(menuItem, undefined);
    const detach = t.mock.method(workspace, "detachPane");
    menuItem.activate();
    await conditionPromise(() => detach.mock.callCount() === 1);
    const extra = await detach.mock.calls.at(-1).result;
    const main = workspace.getMainWindow().getEditorContainer();
    assert.deepEqual(main.getPaneItems(), []);
    assert.equal(workspace.getCenter().getActivePane().getContainer(), extra.getEditorContainer());
    if (process.env.CI) {
      // A click in the main window first transfers native focus. DOM focus
      // alone leaves the detached window's asynchronous focus request pending.
      await workspace.getMainWindow().focus();
      await require("../../src/focus-test-window")();
    }
    const emptyPane = main.getActivePane();
    emptyPane.getElement().focus();
    assert.equal(workspace.getCenter().getActivePane(), emptyPane);
    const target = require("node:path").join(__dirname, "../../spec", "fixtures", "sample.js");
    const tree = treePackage.mainModule.getTreeViewInstance();
    await tree.revealPath(target, { show: true, focus: false });
    const entry = tree.entryForPath(target);
    assert.equal(tree.treeEntryForElement(entry).kind, "file");
    await tree.fileViewEntryClicked({ target: entry, detail: 1 });
    assert.ok(
      main
        .getPaneItems()
        .map((item) => item.getPath())
        .includes(target),
    );
    assert.deepEqual(extra.getEditorContainer().getPaneItems(), [editor]);
  });
});
