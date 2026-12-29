const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");

function isCloseTo(actual, expected, precision = 2) {
  if (actual === null || expected === null) throw new TypeError("Expected numbers");
  if (Math.abs(expected) === Infinity) return actual === expected;
  const scale = 10 ** (precision + 1);
  return Math.round(Math.abs(expected - actual) * scale) <= (10 ** -precision / 2) * scale;
}
const InputDialog = require("../../../src/ui/dialogs/input-dialog");
const SelectList = require("../../../src/ui/lists/select-list/select-list");
const { buildKeydownEvent } = require("../../../spec/keymap-spec-helpers/helpers");

describe("InputDialog", () => {
  let host, view;

  function createInputDialog(props = {}) {
    view = lumine.workspace.buildInputDialog(props);
    return view;
  }

  function createHostedInputDialog(props = {}, hostOptions = {}) {
    host = lumine.workspace.addInputDialog(props, hostOptions);
    view = host.getModel();
    return host;
  }

  function getActionPicker() {
    return lumine.workspace
      .getElement()
      .querySelector(".select-list-actions lumine-input-dialog")
      ?.getModel();
  }

  beforeEach(() => {
    attachToDOM(lumine.views.getView(lumine.workspace));
  });

  afterEach(async () => {
    if (host) {
      await host.destroy();
      host = null;
    }
    if (view && !view.isDestroyed()) {
      await view.destroy();
    }
    view = null;
  });

  it("keeps a tall prompt's scrollbar in the dialog gutter under modal theme rules", async () => {
    const contentElement = document.createElement("div");
    contentElement.style.minHeight = "300vh";
    createHostedInputDialog({ contentElement });
    const panel = host.getPanel().getElement();
    const theme = document.createElement("style");
    theme.textContent = "lumine-panel.modal > * { position: relative; }";
    document.head.append(theme);
    try {
      await host.show();
      const dialog = view.getElement();
      await waitForFrames(() => dialog.classList.contains("lumine-scrollport-gutter"), {
        frames: 30,
        description: "input dialog scrollbar",
      });
      assert.ok(dialog.scrollHeight > dialog.clientHeight);
      const selector = ":scope > [data-scrollbar-chrome] > .vertical.is-scrollable";
      await waitForFrames(() => panel.querySelector(selector)?.getClientRects().length, {
        frames: 30,
        description: "visible dialog track",
      });
      const track = panel.querySelector(selector);
      const bounds = dialog.getBoundingClientRect();
      const rail = track.getBoundingClientRect();
      assert.ok(isCloseTo(rail.top, bounds.top, 0));
      assert.ok(isCloseTo(rail.right, bounds.right, 0));
      assert.ok(isCloseTo(rail.height, bounds.height, 0));
      assert.equal(getComputedStyle(track).cursor, "default");
    } finally {
      theme.remove();
    }
  });

  describe("bounded selection prefills", () => {
    let editor;

    beforeEach((t) => {
      editor = lumine.workspace.buildTextEditor();
      t.mock.method(lumine.workspace, "getActiveTextEditor", mockResults.returns(editor));
      view = createInputDialog({});
      view.setQuery("previous query");
    });

    afterEach(() => editor.destroy());

    it("rejects multiline CRLF selections before reading their text", (t) => {
      editor.setText("first\r\nsecond");
      editor.selectAll();
      const read = t.mock.method(editor, "getSelectedText", () => {
        throw new Error("unexpected text read");
      });

      assert.equal(view.setQueryFromSelection(), false);
      assert.equal(read.mock.callCount(), 0);
      assert.equal(view.getQuery(), "previous query");
    });

    it("rejects oversized single-line selection metadata without materialization", (t) => {
      editor.setText("short");
      editor.selectAll();
      t.mock.method(editor.getBuffer(), "characterIndexForPosition", (point) =>
        point.column === 0 ? 0 : 512 * 1024 * 1024,
      );
      const read = t.mock.method(editor, "getSelectedText", () => {
        throw new Error("unexpected text read");
      });

      assert.equal(view.setQueryFromSelection(), false);
      assert.equal(read.mock.callCount(), 0);
      assert.equal(view.getQuery(), "previous query");
    });

    it("accepts the inclusive UTF-16 budget and preserves Unicode exactly", (t) => {
      const text = `${"x".repeat(4092)}😀e\u0301`;
      editor.setText(text);
      editor.selectAll();

      assert.equal(view.setQueryFromSelection(), true);
      assert.equal(view.getQuery(), text);
      assert.equal(view.getQueryEditor().getSelectedText(), text);

      editor.insertText(`${text}x`);
      editor.selectAll();
      const read = t.mock.method(editor, "getSelectedText", () => {
        throw new Error("unexpected text read");
      });
      assert.equal(view.setQueryFromSelection(), false);
      assert.equal(read.mock.callCount(), 0);
      assert.equal(view.getQuery(), text);
    });

    it("prefills from the last selection even when an earlier selection exceeds the budget", () => {
      const text = `${"x".repeat(4097)}\r\nZażółć😀`;
      editor.setText(text);
      editor.setSelectedBufferRanges([
        [
          [0, 0],
          [0, 4097],
        ],
        [
          [1, 0],
          [1, 8],
        ],
      ]);

      assert.equal(view.setQueryFromSelection(), true);
      assert.equal(view.getQuery(), "Zażółć😀");
    });

    it("keeps the query for an empty selection without reading text", (t) => {
      const read = t.mock.method(editor, "getSelectedText", () => {
        throw new Error("unexpected text read");
      });
      assert.equal(view.setQueryFromSelection(), false);
      assert.equal(read.mock.callCount(), 0);
      assert.equal(view.getQuery(), "previous query");
    });
  });

  describe("public model API", () => {
    it("lazily materializes a detached element and registers its query editor only while connected", async () => {
      const panelCount = lumine.workspace.getModalPanels().length;
      view = createInputDialog({});
      const queryEditor = view.getQueryEditor();

      assert.equal(view.component, null);
      assert.equal(view.element, undefined);
      assert.equal(lumine.textEditors.roleFor(queryEditor), null);
      assert.equal(lumine.workspace.getModalPanels().length, panelCount);

      const element = view.getElement();
      assert.equal(view.getElement(), element);
      assert.notEqual(view.component, null);
      assert.equal(element.isConnected, false);
      assert.equal(lumine.textEditors.roleFor(queryEditor), null);
      assert.equal(lumine.workspace.getModalPanels().length, panelCount);

      lumine.workspace.getElement().appendChild(element);
      assert.equal(lumine.textEditors.roleFor(queryEditor), "input");
      element.remove();
      assert.equal(lumine.textEditors.roleFor(queryEditor), null);

      assert.equal(view.isDestroyed(), false);

      await view.destroy();
      assert.equal(view.isDestroyed(), true);
      view = null;
    });

    it("does not expose modal lifecycle on the detached model", () => {
      view = createInputDialog({});

      for (const method of [
        "show",
        "hide",
        "toggle",
        "cancel",
        "isVisible",
        "getPanel",
        "getPanelItem",
        "showActions",
        "restoreQuery",
        "onDidChangeVisible",
        "onDidOpen",
        "onDidResume",
        "onDidHide",
        "onDidCancel",
        "getCrumb",
        "setCrumb",
      ]) {
        assert.equal(view[method], undefined, method);
      }
    });

    it("rejects modal options when building a detached model", () => {
      assert.throws(
        () => createInputDialog({ crumb: "Step" }),
        (error) =>
          error instanceof TypeError && /'crumb' is a modal host option/.test(error.message),
      );
      assert.throws(
        () => createInputDialog({ panelItem: document.createElement("section") }),
        (error) =>
          error instanceof TypeError && /'panelItem' is a modal host option/.test(error.message),
      );
      assert.throws(
        () => createInputDialog({ className: "dialog-spec" }),
        (error) =>
          error instanceof TypeError && /'className' is a modal host option/.test(error.message),
      );
    });

    it("lets a host borrow the complete model through a caller-owned interactive item", async (t) => {
      view = createInputDialog({});
      const item = document.createElement("section");
      const button = document.createElement("button");
      item.appendChild(view.getElement());
      item.appendChild(button);
      host = lumine.workspace.addInputDialog(view, { item });
      const cancel = t.mock.fn();
      host.onDidCancel(cancel);

      assert.equal(host.getModel(), view);
      assert.equal(host.getPanel().getItem(), item);
      assert.equal(host.getPanel().getElement().contains(view.getElement()), true);

      host.show();
      button.focus();
      await new Promise(requestAnimationFrame);
      assert.equal(cancel.mock.callCount(), 0);
      assert.equal(host.isVisible(), true);
    });

    it("publishes query changes through a Disposable event", () => {
      view = createInputDialog({});
      const changes = [];
      const subscription = view.onDidChangeQuery((change) => changes.push(change));

      view.getQueryEditor().setText("alpha");

      assert.equal(changes.length, 1);
      assert.equal(changes[0].query, "alpha");
      assert.equal(changes[0].dialog, view);
      subscription.dispose();
    });

    it("keeps host requests neutral while embedded", async () => {
      const panels = lumine.workspace.getModalPanels().slice();
      view = createInputDialog({
        commands: { "spec:stay": () => {} },
        actions: [{ command: "spec:stay", context: "dialog", disposition: "close" }],
      });
      view.setQuery("embedded");
      const element = view.getElement();

      await lumine.commands.dispatch(element, "core:cancel");
      await lumine.commands.dispatch(element, "select-list:actions");
      await lumine.commands.dispatch(element, "select-list:restore-query");
      await view.runAction("spec:stay");

      assert.equal(view.getQuery(), "embedded");
      assert.equal(view.isDestroyed(), false);
      assert.deepEqual(lumine.workspace.getModalPanels(), panels);
    });

    it("offers named getters and setters for presentation state", async () => {
      const header = document.createElement("div");
      const content = document.createElement("div");
      view = createInputDialog({});

      await view.setStatus({ type: "warning", message: "Careful" });
      await view.setInfoMessage("Info");
      await view.setLoadingState({ message: "Loading", badge: 2 });
      await view.setPlaceholderText("Search");
      await view.setHeaderElement(header);
      await view.setContentElement(content);

      assert.deepEqual(view.getStatus(), { type: "warning", message: "Careful" });
      assert.equal(view.getInfoMessage(), "Info");
      assert.deepEqual(view.getLoadingState(), { message: "Loading", badge: 2 });
      assert.equal(view.getPlaceholderText(), "Search");
      assert.equal(view.getHeaderElement(), header);
      assert.equal(view.getContentElement(), content);
    });
  });

  describe("rendering", () => {
    it("renders a query editor with the input-dialog root class", () => {
      view = createInputDialog({});
      const element = view.getElement();
      assert.equal(element.classList.contains("input-dialog"), true);
      assert.equal(element.classList.contains("dialog-form"), true);
      assert.equal(element.classList.contains("select-list"), false);
      assert.notEqual(view.getQueryEditor(), undefined);
      assert.equal(element.querySelector("ol"), null);
    });

    it("hosts a caller-owned content element and preserves it across updates", async () => {
      const content = document.createElement("div");
      content.className = "dialog-body";
      view = createInputDialog({ contentElement: content });
      assert.equal(view.getElement().contains(content), true);

      await view.update({ infoMessage: "changed" });
      assert.equal(view.getElement().contains(content), true);

      const replacement = document.createElement("div");
      await view.update({ contentElement: replacement });
      assert.equal(view.getElement().contains(content), false);
      assert.equal(view.getElement().contains(replacement), true);
    });

    it("shows one message at a time, loading over status over info", async () => {
      view = createInputDialog({});
      globalThis.attachToDOM(view.getElement());
      await view.update({
        status: { type: "error", message: "boom" },
        infoMessage: "fyi",
        loadingMessage: "wait",
      });
      assert.equal(view.getElement().querySelector(".loading-message").textContent, "wait");
      const line = view.getElement().querySelector(".message-line.loading");
      const animation = line
        .getAnimations()
        .find((item) => item.animationName === "lumine-loading-delay");
      animation.pause();
      animation.currentTime = 100;
      assert.equal(getComputedStyle(line).opacity, "0");
      assert.equal(
        getComputedStyle(line.querySelector(".loading-spinner-tiny")).animationName,
        "none",
      );
      assert.equal(view.getElement().querySelector(".status-message"), null);
      assert.equal(view.getElement().querySelector(".info-message"), null);

      await view.update({ loadingMessage: null });
      assert.equal(view.getElement().querySelector(".status-message").textContent, "boom");
      assert.equal(
        view.getElement().querySelector(".status-message").classList.contains("text-error"),
        true,
      );

      // Clearing the overlay uncovers the resting line the dialog never lost.
      await view.update({ status: null });
      assert.equal(view.getElement().querySelector(".info-message").textContent, "fyi");
    });

    it("clears a status on the next keystroke unless it is sticky", async () => {
      view = createInputDialog({});
      view.getElement();

      await view.update({ status: { type: "error", message: "Enter a value." } });
      view.getQueryEditor().setText("a");
      // The clear renders through the scheduler, so poll for the result
      // rather than awaiting the next update: the render may already have
      // flushed by the time we ask, and then there is no next update to wait
      // for.
      await conditionPromise(() => !view.getElement().querySelector(".status-message"));

      await view.update({ status: { message: "background", sticky: true } });
      view.getQueryEditor().setText("ab");
      // Nothing to poll for here — a sticky status is expected not to move —
      // so flush with an update of our own and then assert.
      await view.update({});
      assert.equal(view.getElement().querySelector(".status-message").textContent, "background");
    });

    it("preserves status and query-source work during typography changes, then responds to text edits", async (t) => {
      const load = t.mock.fn();
      createHostedInputDialog({ source: { mode: "query", debounceMs: 0, load } });
      await host.show({ query: "initial" });
      const status = { type: "info", message: "Query confirmed." };
      await view.setStatus(status);
      const changes = [];
      const subscription = view.onDidChangeQuery(({ query }) => changes.push(query));
      const editor = view.getQueryEditor();

      editor.setTabLength(editor.getTabLength() + 1);
      await view.update({});

      assert.equal(view.getQuery(), "initial");
      assert.deepEqual(view.getStatus(), status);
      assert.equal(
        view.getElement().querySelector(".status-message").textContent,
        "Query confirmed.",
      );
      assert.deepEqual(changes, []);
      assert.equal(load.mock.callCount(), 1);

      editor.setText("changed");
      assert.equal(view.getStatus(), null);
      assert.deepEqual(changes, ["changed"]);
      await conditionPromise(() => !view.isLoading(), "the edited query source to finish");

      assert.equal(load.mock.callCount(), 2);
      assert.equal(load.mock.calls.at(-1).arguments[0].query, "changed");
      assert.equal(view.getElement().querySelector(".status-message"), null);
      subscription.dispose();
    });

    it("renders a header element above the query editor", () => {
      const header = document.createElement("label");
      header.textContent = "Prompt";
      view = createInputDialog({ headerElement: header });
      const children = Array.from(view.getElement().children);
      const headerIndex = children.indexOf(header);
      const editorIndex = children.findIndex((child) =>
        child.contains(view.getQueryEditor().getElement()),
      );
      assert.equal(headerIndex, 0);
      assert.ok(headerIndex < editorIndex);
    });
  });

  describe("confirmation and query", () => {
    it("confirms with the raw query text", () => {
      const confirmed = [];
      view = createInputDialog({});
      view.onDidConfirm(({ query }) => confirmed.push(query));
      view.getQueryEditor().setText("hello world");
      view.confirm();
      assert.deepEqual(confirmed, ["hello world"]);
    });

    it("reports query changes through didChangeQuery", () => {
      const queries = [];
      view = createInputDialog({});
      view.onDidChangeQuery(({ query }) => queries.push(query));
      view.getQueryEditor().setText("abc");
      assert.deepEqual(queries, ["abc"]);
    });
  });

  describe("panel management", () => {
    it("keeps add lazy, then shows and hides a modal panel while focusing the query editor", () => {
      const panelCount = lumine.workspace.getModalPanels().length;
      createHostedInputDialog({});

      assert.equal(host.getModel(), view);
      assert.equal(host.getElement, undefined);
      assert.equal(host.panel, null);
      assert.equal(view.component, null);
      assert.equal(host.isVisible(), false);
      assert.equal(lumine.workspace.getModalPanels().length, panelCount);

      host.show();
      assert.equal(host.isVisible(), true);
      assert.ok(lumine.workspace.getModalPanels().includes(host.getPanel()));
      assert.equal(view.getElement().contains(document.activeElement), true);
      assert.equal(lumine.textEditors.roleFor(view.getQueryEditor()), "input");

      host.hide();
      assert.equal(host.isVisible(), false);
    });

    it("finishes cleanup when an onDidDestroy listener throws", async () => {
      view = createInputDialog({});
      const firstHost = lumine.workspace.addInputDialog(view);
      const panel = firstHost.getPanel();
      firstHost.onDidDestroy(() => {
        throw new Error("listener failed");
      });

      await assert.rejects(
        firstHost.destroy(),
        (error) => error instanceof Error && error.message === "listener failed",
      );
      assert.equal(firstHost.isDestroyed(), true);
      assert.equal(view.isDestroyed(), false);
      assert.ok(!lumine.workspace.getModalPanels().includes(panel));

      host = lumine.workspace.addInputDialog(view);
      assert.equal(host.getModel(), view);
    });

    it("cancels when focus moves outside the dialog", async (t) => {
      // Window focus is a separate guard in the implementation. Pin it here so
      // an open DevTools window cannot turn an in-dialog focus test into a
      // window-blur test.
      t.mock.method(document, "hasFocus", () => true);
      let cancelled = false;
      createHostedInputDialog({});
      host.onDidCancel(() => (cancelled = true));
      host.show();

      const outside = document.createElement("input");
      lumine.views.getView(lumine.workspace).appendChild(outside);
      host.pauseFocusTrap();
      outside.focus();
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      outside.remove();
      assert.equal(cancelled, true);
    });

    it("does not reopen a source after an onDidOpen cancellation", async () => {
      let signal;
      let finishLoad;
      const visibility = [];
      createHostedInputDialog({
        source: {
          mode: "snapshot",
          load({ signal: loadSignal }) {
            signal = loadSignal;
            return new Promise((resolve) => (finishLoad = resolve));
          },
        },
      });
      host.onDidChangeVisible(({ visible }) => visibility.push(visible));
      host.onDidOpen(() => host.cancel("open-handler"));

      void host.show();

      assert.equal(host.isVisible(), false);
      assert.equal(signal.aborted, true);
      assert.deepEqual(visibility, [true, false]);
      finishLoad();
    });

    it("does not emit stale visibility when a source loader cancels synchronously", () => {
      const visibility = [];
      createHostedInputDialog({
        source: {
          mode: "snapshot",
          load() {
            host.cancel("loader");
          },
        },
      });
      host.onDidChangeVisible(({ visible }) => visibility.push(visible));

      void host.show();

      assert.equal(host.isVisible(), false);
      assert.equal(view.isLoading(), false);
      assert.deepEqual(visibility, [true, false]);
    });

    it("reports coherent visibility when onDidHide reopens the dialog", () => {
      const visibility = [];
      let reopen = true;
      createHostedInputDialog({});
      host.onDidChangeVisible(({ visible }) => visibility.push(visible));
      host.onDidHide(() => {
        if (!reopen) return;
        reopen = false;
        host.show();
      });
      host.show();

      host.hide();

      assert.equal(host.isVisible(), true);
      assert.deepEqual(visibility, [true, false, true]);
    });

    it("does not cancel a session reopened from an external panel hide", (t) => {
      createHostedInputDialog({});
      const cancel = t.mock.fn();
      host.onDidCancel(cancel);
      host.onDidHide(() => {
        if (!host.isVisible()) host.show();
      });
      host.show();

      host.getPanel().hide();

      assert.equal(host.isVisible(), true);
      assert.equal(cancel.mock.callCount(), 0);
    });

    it("does not continue a stale open cycle after a nested hide and show", (t) => {
      const load = t.mock.fn();
      const visibility = [];
      let restart = true;
      let opens = 0;
      createHostedInputDialog({ source: { mode: "snapshot", load } });
      host.onDidOpen(() => opens++);
      host.onDidChangeVisible(({ visible }) => {
        visibility.push(visible);
        if (!visible || !restart) return;
        restart = false;
        host.hide();
        host.show();
      });

      host.show();

      assert.equal(host.isVisible(), true);
      assert.deepEqual(visibility, [true, false, true]);
      assert.equal(opens, 1);
      assert.equal(load.mock.callCount(), 1);
    });
  });

  describe("modal flow integration", () => {
    it("runs the show side effects when the panel is shown from outside", () => {
      let openCalls = 0;
      createHostedInputDialog({});
      host.onDidOpen(() => openCalls++);
      view.getQueryEditor().setText("stale");
      const panel = host.getPanel();

      panel.show();

      assert.equal(openCalls, 1);
      assert.equal(host.isVisible(), true);
      assert.equal(view.getElement().contains(document.activeElement), true);
      // Showing is showing, whoever did it: the dialog opens on an empty query.
      assert.equal(view.getQuery(), "");
    });

    it("captures the opener before an externally shown panel activates its focus trap", () => {
      createHostedInputDialog({});
      const panel = host.getPanel();
      const opener = document.createElement("button");
      lumine.workspace.getElement().appendChild(opener);
      opener.focus();

      panel.show();

      assert.equal(view.getActionContext().opener, opener);
      opener.remove();
    });

    it("captures and keeps the opener when shown through the host", () => {
      createHostedInputDialog({});
      const opener = document.createElement("button");
      lumine.workspace.getElement().appendChild(opener);
      opener.focus();

      host.show();
      assert.equal(view.getActionContext().opener, opener);
      host.show();
      assert.equal(view.getActionContext().opener, opener);

      opener.remove();
    });

    for (const close of ["hide", "cancel", "destroy", "panel destruction"]) {
      it(`releases the opener and deactivated focus trap on ${close}`, async () => {
        createHostedInputDialog();
        const opener = document.createElement("button");
        lumine.workspace.getElement().appendChild(opener);
        opener.focus();
        await host.show();
        const captured = host.getActionContext("command");
        const trap = host.focusPolicy.focusTrap;
        assert.ok(trap?.active);
        await host.show();
        host.focusPolicy.updateContainers();
        assert.ok(host.focusPolicy.focusTrap === trap);
        opener.remove();

        if (close === "panel destruction") host.getPanel().destroy();
        else await host[close]();

        assert.ok(captured.opener === opener);
        assert.ok(host.getOpenerElement() === null);
        assert.ok(host.pendingOpenerElement === null);
        assert.ok(host.focusPolicy.focusTrap === null);
        assert.equal(trap.active, false);
      });
    }

    it("does not capture an opener when show options are rejected", () => {
      createHostedInputDialog();
      const opener = document.createElement("button");
      lumine.workspace.getElement().appendChild(opener);
      opener.focus();
      assert.throws(() => host.show({ crumb: 5 }), /crumb option/);
      assert.ok(host.getOpenerElement() === null && host.pendingOpenerElement === null);
      assert.ok(host.focusPolicy.focusTrap === null);
    });

    it("keeps the opener of a session started by a hide listener", async () => {
      createHostedInputDialog();
      const first = document.createElement("button");
      const next = document.createElement("button");
      lumine.workspace.getElement().append(first, next);
      first.focus();
      await host.show();
      const hiding = host.onDidHide(() => {
        hiding.dispose();
        next.focus();
        host.show();
      });
      host.hide();
      assert.ok(host.getActionContext("command").opener === next);
      assert.ok(host.focusPolicy.focusTrap?.active);
      host.hide();
      assert.ok(host.getActionContext("command").opener === null);
    });

    it("keeps an in-flight command's captured opener after its host hides", async () => {
      const gate = Promise.withResolvers();
      let context;
      createHostedInputDialog({
        commands: {
          "spec:delayed": ({ detail }) => {
            context = detail;
            return gate.promise;
          },
        },
        actions: [{ command: "spec:delayed", context: "dialog", disposition: "stay" }],
      });
      const opener = document.createElement("button");
      lumine.workspace.getElement().appendChild(opener);
      opener.focus();
      await host.show();
      const pending = host.runAction("spec:delayed");
      try {
        await conditionPromise(() => context != null, "command dispatch");
        host.hide();
        assert.ok(host.getActionContext("command").opener === null);
        assert.ok(context.opener === opener);
      } finally {
        gate.resolve();
        await pending;
      }
    });

    it("selects a query seeded on show, so a keystroke still replaces it", () => {
      createHostedInputDialog({});

      host.show({ query: "kept" });

      assert.equal(view.getQueryEditor().getSelectedText(), "kept");
    });

    it("restores and selects the query remembered by the host", () => {
      createHostedInputDialog({});
      host.show({ query: "remembered" });
      host.hide();
      host.show();
      assert.equal(view.getQuery(), "");

      assert.equal(host.restoreQuery(), true);
      assert.equal(view.getQuery(), "remembered");
      assert.equal(view.getQueryEditor().getSelectedText(), "remembered");
    });

    it("keeps the declared crumb on the host and accepts a per-show crumb", () => {
      createHostedInputDialog({}, { crumb: "Branches" });
      assert.equal(host.getPanel().crumb, "Branches");

      host.show({ crumb: true });
      assert.deepEqual(lumine.workspace.getModalTrail(), ["Branches"]);
      host.hide();

      host.show({ crumb: "Refs" });
      assert.deepEqual(lumine.workspace.getModalTrail(), ["Refs"]);
    });

    it("enters a flow step without cancelling the dialog it covers", async () => {
      let cancelled = false;
      createHostedInputDialog({}, { crumb: "Root" });
      host.onDidCancel(() => (cancelled = true));
      const stepHost = lumine.workspace.addInputDialog({});
      try {
        host.show();

        stepHost.show({ crumb: "Step" });

        assert.equal(cancelled, false);
        assert.equal(host.isVisible(), false);
        assert.equal(stepHost.isVisible(), true);
        assert.deepEqual(lumine.workspace.getModalTrail(), ["Root", "Step"]);
      } finally {
        await stepHost.destroy();
      }
    });

    it("keeps the suspended opener until the step is popped or the flow ends", async () => {
      createHostedInputDialog({}, { crumb: "Root" });
      const step = lumine.workspace.addInputDialog({});
      const opener = document.createElement("button");
      lumine.workspace.getElement().appendChild(opener);
      try {
        opener.focus();
        await host.show();
        await step.show({ crumb: "Next" });
        assert.ok(host.getActionContext("command").opener === opener);
        assert.ok(host.focusPolicy.focusTrap === null);
        assert.ok(step.getActionContext("command").opener === opener);
        assert.equal(lumine.workspace.popModal(), true);
        assert.ok(step.getActionContext("command").opener === null);
        assert.ok(host.getActionContext("command").opener === opener);
        assert.ok(host.focusPolicy.focusTrap?.active);
        await step.show({ crumb: "Next" });
        step.cancel();
        assert.ok(step.getActionContext("command").opener === null);
        assert.ok(host.getActionContext("command").opener === null);
      } finally {
        await step.destroy();
      }
    });

    for (const close of ["hide", "cancel"]) {
      it(`keeps the original opener without refocusing it before ${close}`, async (t) => {
        createHostedInputDialog({}, { crumb: "Root" });
        const opener = document.createElement("button");
        lumine.workspace.getElement().appendChild(opener);
        const stepHost = lumine.workspace.addInputDialog({});
        try {
          opener.focus();
          const restore = t.mock.method(opener, "focus");
          await host.show();
          await stepHost.show({ crumb: "Step" });
          assert.ok(stepHost.getActionContext().opener === opener);
          assert.equal(restore.mock.callCount(), 0);
          stepHost[close]();
          assert.equal(restore.mock.callCount(), 1);
          assert.ok(document.activeElement === opener);
        } finally {
          await stepHost.destroy();
          opener.remove();
        }
      });
    }

    for (const change of ["removed", "disabled"]) {
      it(`returns focus to the active editor when the original control is ${change}`, async () => {
        const editor = await lumine.workspace.open();
        createHostedInputDialog({}, { crumb: "Root" });
        const opener = document.createElement("button");
        lumine.workspace.getElement().appendChild(opener);
        const stepHost = lumine.workspace.addInputDialog({});
        try {
          opener.focus();
          await host.show();
          await stepHost.show({ crumb: "Step" });
          if (change === "removed") opener.remove();
          else opener.disabled = true;
          stepHost.cancel();
          assert.ok(editor.getElement().contains(document.activeElement));
        } finally {
          await stepHost.destroy();
          opener.remove();
        }
      });
    }

    it("lets a breadcrumb navigate while the current dialog traps focus", async () => {
      let rootCancellations = 0;
      let stepCancellations = 0;
      createHostedInputDialog({}, { crumb: "Root" });
      host.onDidCancel(() => rootCancellations++);
      const stepHost = lumine.workspace.addInputDialog({});
      stepHost.onDidCancel(() => stepCancellations++);
      try {
        host.show();
        stepHost.show({ crumb: "Step" });
        const breadcrumbs = lumine.workspace.getElement().querySelector(".modal-breadcrumbs");
        const rootCrumb = breadcrumbs.querySelector(".modal-breadcrumb:not(.current)");
        const currentCrumb = breadcrumbs.querySelector(".modal-breadcrumb.current");

        const currentMouseDown = new MouseEvent("mousedown", {
          bubbles: true,
          button: 0,
          cancelable: true,
        });
        currentCrumb.dispatchEvent(currentMouseDown);
        currentCrumb.dispatchEvent(
          new MouseEvent("click", { bubbles: true, button: 0, cancelable: true }),
        );
        await new Promise(requestAnimationFrame);

        assert.equal(currentMouseDown.defaultPrevented, true);
        assert.equal(stepHost.isVisible(), true);
        assert.deepEqual(lumine.workspace.getModalTrail(), ["Root", "Step"]);
        assert.equal(rootCancellations, 0);
        assert.equal(stepCancellations, 0);

        rootCrumb.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, button: 0, cancelable: true }),
        );
        rootCrumb.dispatchEvent(
          new MouseEvent("click", { bubbles: true, button: 0, cancelable: true }),
        );
        await new Promise(requestAnimationFrame);

        assert.equal(host.isVisible(), true);
        assert.equal(stepHost.isVisible(), false);
        assert.deepEqual(lumine.workspace.getModalTrail(), ["Root"]);
        assert.equal(rootCancellations, 0);
        assert.equal(stepCancellations, 0);
      } finally {
        await stepHost.destroy();
      }
    });

    it("offers its declared actions through the shared action service", async () => {
      createHostedInputDialog(
        {
          commands: {
            "dialog-spec:clear": {
              description: "Clear the field and start over",
              didDispatch() {},
            },
          },
          actions: [
            {
              command: "dialog-spec:clear",
              context: "dialog",
              disposition: "stay",
            },
          ],
        },
        { crumb: "Dialog", className: "dialog-spec" },
      );
      host.show();
      await host.showActions();

      assert.deepEqual(
        view.getAvailableActions().map((action) => action.command),
        ["dialog-spec:clear"],
      );
      assert.notEqual(lumine.workspace.getElement().querySelector(".select-list-actions"), null);
      assert.deepEqual(lumine.workspace.getModalTrail(), ["Dialog", "Actions"]);
    });

    it("reports a resume rather than a second fresh open when flow navigates back", async () => {
      let openCalls = 0;
      let resumeCalls = 0;
      const visibility = [];
      createHostedInputDialog({}, { crumb: "Root" });
      host.onDidOpen(() => openCalls++);
      host.onDidResume(() => resumeCalls++);
      host.onDidChangeVisible(({ visible }) => visibility.push(visible));
      const stepHost = lumine.workspace.addInputDialog({});
      try {
        host.show();
        view.getQueryEditor().setText("query");
        stepHost.show({ crumb: "Step" });
        assert.equal(openCalls, 1);
        assert.equal(resumeCalls, 0);

        assert.equal(lumine.workspace.popModal(), true);

        assert.equal(openCalls, 1);
        assert.equal(resumeCalls, 1);
        assert.equal(host.isVisible(), true);
        assert.equal(view.getQueryEditor().getText(), "query");
        assert.equal(view.getQueryEditor().getSelectedText(), "query");
        assert.equal(view.getElement().contains(document.activeElement), true);
        assert.deepEqual(lumine.workspace.getModalTrail(), ["Root"]);
        assert.deepEqual(visibility, [true, false, true]);
      } finally {
        await stepHost.destroy();
      }
    });

    it("finalizes hidden parents when cancelling the top flow step", async () => {
      let sourceSignal;
      let finishLoad;
      const cancellations = [];
      createHostedInputDialog(
        {
          source: {
            mode: "snapshot",
            load({ signal }) {
              sourceSignal = signal;
              return new Promise((resolve) => (finishLoad = resolve));
            },
          },
        },
        { crumb: "Root" },
      );
      host.onDidCancel(({ reason }) => cancellations.push(reason));
      const stepHost = lumine.workspace.addInputDialog({});
      try {
        void host.show();
        await conditionPromise(() => sourceSignal != null);
        stepHost.show({ crumb: "Step" });

        stepHost.cancel("escape");

        assert.deepEqual(cancellations, ["modal-flow"]);
        assert.equal(sourceSignal.aborted, true);
        assert.deepEqual(lumine.workspace.getModalTrail(), []);
        finishLoad();
      } finally {
        await stepHost.destroy();
      }
    });

    it("finalizes a popped child without cancelling it", async () => {
      let sourceSignal;
      let finishLoad;
      let hides = 0;
      let cancellations = 0;
      createHostedInputDialog({}, { crumb: "Root" });
      const stepHost = lumine.workspace.addInputDialog({
        source: {
          mode: "snapshot",
          load({ signal }) {
            sourceSignal = signal;
            return new Promise((resolve) => (finishLoad = resolve));
          },
        },
      });
      stepHost.onDidHide(() => hides++);
      stepHost.onDidCancel(() => cancellations++);
      try {
        host.show();
        void stepHost.show({ crumb: "Step" });
        await conditionPromise(() => sourceSignal != null);

        lumine.workspace.popModal();

        assert.equal(hides, 1);
        assert.equal(cancellations, 0);
        assert.equal(sourceSignal.aborted, true);
        finishLoad();
      } finally {
        await stepHost.destroy();
      }
    });
  });

  describe("explicit actions", () => {
    it("uses a primary command as confirmation and applies its disposition", async () => {
      let context;
      createHostedInputDialog({
        commands: {
          "spec:accept-input": {
            description: "Accept the entered value.",
            didDispatch: (event) => (context = event.detail),
          },
        },
        actions: [
          {
            command: "spec:accept-input",
            context: "dialog",
            primary: true,
            disposition: "close",
          },
        ],
      });
      host.show({ query: "a value" });

      await view.confirm();

      assert.equal(context.query, "a value");
      assert.equal(context.dialog, view);
      assert.equal(host.isVisible(), false);
    });

    it("lets a closing action move focus outside before the modal is hidden", async () => {
      const destination = document.createElement("button");
      lumine.workspace.getElement().appendChild(destination);
      createHostedInputDialog({
        commands: {
          "spec:focus-destination": () => destination.focus(),
        },
        actions: [
          {
            command: "spec:focus-destination",
            context: "dialog",
            primary: true,
            disposition: "close",
          },
        ],
      });
      host.show();

      await view.confirm();

      assert.equal(host.isVisible(), false);
      assert.equal(document.activeElement, destination);
      destination.remove();
    });

    it("leaves a disabled primary action silent when no reason is supplied", async (t) => {
      const handler = t.mock.fn();
      view = createInputDialog({
        commands: { "spec:disabled-silent": handler },
        actions: [
          {
            command: "spec:disabled-silent",
            context: "dialog",
            disposition: "stay",
            primary: true,
            enabled: false,
          },
        ],
      });

      const result = await view.confirm();

      assert.equal(result.status, "disabled");
      assert.equal(handler.mock.callCount(), 0);
      assert.equal(view.getStatus(), null);
    });

    it("reports the reason when a primary action is disabled", async () => {
      view = createInputDialog({
        commands: { "spec:disabled": () => {} },
        actions: [
          {
            command: "spec:disabled",
            context: "dialog",
            disposition: "stay",
            primary: true,
            enabled: false,
            disabledReason: "Choose a value first.",
          },
        ],
      });

      const result = await view.confirm();

      assert.equal(result.status, "disabled");
      assert.deepEqual(view.getStatus(), { type: "warning", message: "Choose a value first." });
    });

    it("awaits an asynchronous confirmation descriptor", async (t) => {
      const confirm = t.mock.method(lumine.applicationDelegate, "confirm", mockResults.resolves(0));
      view = createInputDialog({
        commands: { "spec:confirmed": () => {} },
        actions: [
          {
            command: "spec:confirmed",
            context: "dialog",
            disposition: "stay",
            primary: true,
            confirm: async () => ({ message: "Async question", confirmText: "Proceed" }),
          },
        ],
      });

      const result = await view.confirm();

      assert.equal(result.status, "success");
      assert.equal(confirm.mock.calls.at(-1).arguments[0].message, "Async question");
      assert.deepEqual(confirm.mock.calls.at(-1).arguments[0].buttons, ["Proceed", "Cancel"]);
    });

    it("does not open a late confirmation after destruction", async (t) => {
      const confirm = t.mock.method(lumine.applicationDelegate, "confirm", mockResults.resolves(0));
      let finishDescriptor;
      view = createInputDialog({
        commands: { "spec:confirmed": () => {} },
        actions: [
          {
            command: "spec:confirmed",
            context: "dialog",
            disposition: "stay",
            confirm: () => new Promise((resolve) => (finishDescriptor = resolve)),
          },
        ],
      });
      const running = view.runAction("spec:confirmed");
      await conditionPromise(() => finishDescriptor != null);

      await view.destroy();
      view = null;
      finishDescriptor({ message: "Too late" });

      await assert.partialDeepStrictEqual(await running, { status: "aborted" });
      await Promise.resolve();
      assert.equal(confirm.mock.callCount(), 0);
    });

    it("contains action failures at the UI command boundary after reporting them", async () => {
      view = createInputDialog({
        commands: {
          "spec:fail": async () => {
            throw new Error("Action failed");
          },
        },
        actions: [
          {
            command: "spec:fail",
            context: "dialog",
            disposition: "stay",
            primary: true,
          },
        ],
      });

      await assert.doesNotReject(lumine.commands.dispatch(view.getElement(), "core:confirm"));
      assert.deepEqual(view.getStatus(), { type: "error", message: "Action failed" });
      await assert.rejects(
        view.runAction("spec:fail"),
        (error) => error instanceof Error && error.message === "Action failed",
      );
    });

    it("exposes pending state, shows progress, and deduplicates primary submission", async (t) => {
      // The spinner and the ellipsis run separate, opposite animations.
      // Freeze both at creation so an overdue frame cannot advance either
      // side of the handoff while the test waits for the pending action.
      const clock = lumine.styles.addStyleSheet(
        `.item-actions-indicator.is-pending.icon-ellipsis::before,
         .item-actions-indicator .action-pending-spinner { animation-play-state: paused !important; }`,
      );
      t.after(() => clock.dispose());

      let finish;
      const command = t.mock.fn(() => new Promise((resolve) => (finish = resolve)));
      createHostedInputDialog({
        commands: { "spec:slow": command },
        actions: [
          {
            command: "spec:slow",
            context: "dialog",
            disposition: "stay",
            primary: true,
          },
        ],
      });
      host.show();

      const first = view.confirm();
      await conditionPromise(() => view.isActionPending("spec:slow"));
      const second = view.confirm();
      await conditionPromise(() => view.getElement().querySelector(".action-pending-spinner"));

      assert.equal(command.mock.callCount(), 1);
      assert.equal(view.getAvailableActions()[0].pending, true);
      assert.equal(view.getElement().getAttribute("aria-busy"), "true");
      assert.notEqual(view.getElement().querySelector(".action-pending-spinner"), null);
      const indicator = view.getElement().querySelector(".item-actions-indicator");
      assert.ok(indicator.classList.contains("icon-ellipsis"));
      const spinner = indicator.querySelector(".action-pending-spinner");
      const handoff = indicator
        .getAnimations({ subtree: true })
        .filter((animation) => animation.animationName === "lumine-loading-delay");
      assert.equal(handoff.length, 2);
      for (const animation of handoff) animation.currentTime = 100;
      assert.equal(getComputedStyle(spinner).opacity, "0");
      assert.equal(getComputedStyle(indicator, "::before").opacity, "1");
      for (const animation of handoff) animation.currentTime = 350;
      assert.equal(getComputedStyle(spinner).opacity, "1");
      assert.equal(getComputedStyle(indicator, "::before").opacity, "0");

      finish();
      await Promise.all([first, second]);
      await conditionPromise(() => !view.getElement().querySelector(".action-pending-spinner"));
      assert.ok(indicator.classList.contains("icon-ellipsis"));
      assert.equal(getComputedStyle(indicator, "::before").opacity, "1");
      assert.equal(view.isActionPending(), false);
      assert.equal(view.getAvailableActions()[0].pending, false);
      assert.equal(view.getElement().hasAttribute("aria-busy"), false);
    });

    it("refreshes pending rows while the shared action picker is open", async () => {
      let finish;
      createHostedInputDialog({
        commands: {
          "spec:slow": () => new Promise((resolve) => (finish = resolve)),
        },
        actions: [
          {
            command: "spec:slow",
            context: "dialog",
            disposition: "stay",
            primary: true,
          },
        ],
      });
      host.show();
      const running = view.confirm();
      await conditionPromise(() => view.isActionPending("spec:slow"));
      await host.showActions();
      const picker = getActionPicker();
      assert.ok(
        picker
          .getElement()
          .querySelector('[aria-busy="true"]')
          .textContent.includes("In progress…"),
      );

      finish();
      await running;
      await conditionPromise(
        () =>
          picker.getElement().querySelector('[role="option"]')?.getAttribute("aria-busy") == null,
      );
      assert.ok(!picker.getElement().textContent.includes("In progress…"));
    });

    it("supports dynamic action registration on the full model", () => {
      view = createInputDialog({});
      const registration = view.addAction({
        command: "spec:temporary",
        context: "dialog",
        disposition: "stay",
      });

      assert.deepEqual(
        view.getActions().map(({ command }) => command),
        ["spec:temporary"],
      );
      registration.dispose();
      assert.deepEqual(view.getActions(), []);
    });

    it("lets an action registration be disposed after the dialog", async () => {
      view = createInputDialog({});
      const registration = view.addAction({
        command: "spec:temporary",
        context: "dialog",
        disposition: "stay",
      });
      await view.destroy();
      view = null;

      assert.doesNotThrow(() => registration.dispose());
    });

    it("validates contextual presentation and keeps omitted command descriptions", () => {
      view = createInputDialog({
        commands: { "spec:run": { description: "Run a task.", didDispatch() {} } },
      });
      const action = { command: "spec:run", context: "dialog", disposition: "stay" };
      const present = (value) => {
        view.setActions([{ ...action, presentation: () => value }]);
        return view.getAvailableActions()[0];
      };
      assert.equal(present({ label: "Run task" }).description, "Run a task.");
      assert.equal(
        present({ label: "Run task", description: undefined }).description,
        "Run a task.",
      );
      for (const value of [null, 42, "Run", []]) {
        assert.throws(
          () => present(value),
          (error) =>
            error instanceof TypeError &&
            /'spec:run' presentation must return an object/.test(error.message),
        );
      }
      for (const value of [null, 42, "   "]) {
        assert.throws(
          () => present({ label: value }),
          (error) =>
            error instanceof TypeError &&
            /presentation\.label must be a non-empty string/.test(error.message),
        );
        assert.throws(
          () => present({ label: "Run", description: value }),
          (error) =>
            error instanceof TypeError &&
            /presentation\.description must be a non-empty string/.test(error.message),
        );
      }
      assert.throws(
        () => present({}),
        (error) =>
          error instanceof TypeError &&
          /presentation\.label must be a non-empty string/.test(error.message),
      );
      view.setActions([{ ...action, presentation: async () => ({ label: "Run" }) }]);
      assert.throws(
        () => view.getAvailableActions(),
        (error) =>
          error instanceof TypeError &&
          /'spec:run' presentation must be synchronous/.test(error.message),
      );
    });

    it("resolves workspace action metadata while the dialog is detached", () => {
      const registration = lumine.commands.add(lumine.workspace.getElement(), {
        "spec:workspace-action": {
          description: "Run against the whole workspace.",
          didDispatch() {},
        },
      });
      view = createInputDialog({
        actions: [
          {
            command: "spec:workspace-action",
            context: "dialog",
            disposition: "stay",
            dispatch: "workspace",
          },
        ],
      });

      assert.equal(view.getAvailableActions()[0].description, "Run against the whole workspace.");
      registration.dispose();
    });

    it("resolves the query editor's keymap once for local, opener, and confirmation actions", (t) => {
      const opener = document.createElement("button");
      const openerCommand = lumine.commands.add(opener, "spec:opener-action", {
        description: "Act on the opener.",
        didDispatch() {},
      });
      view = createInputDialog({
        commands: {
          "spec:local-action": {
            displayName: "Use value",
            isAvailable: ({ detail }) => detail.query === "ready",
            didDispatch() {},
          },
        },
        actions: [
          { command: "spec:local-action", context: "dialog", disposition: "stay", primary: true },
          {
            command: "spec:opener-action",
            context: "dialog",
            disposition: "stay",
            dispatch: "opener",
          },
        ],
      });
      view.getElement();
      view.getQueryEditor().getElement().classList.add("dialog-presentation-query");
      const keymaps = lumine.keymaps.add("dialog-presentation-spec", {
        ".dialog-presentation-query": {
          "ctrl-alt-shift-f7": "spec:local-action",
          "ctrl-alt-shift-f8": "spec:opener-action",
          "ctrl-alt-shift-f9": "core:confirm",
        },
      });
      try {
        view.setQuery("ready");
        const keymapReads = t.mock.method(lumine.keymaps, "findKeyBindings");
        const readActions = () => view.getAvailableActions({ ...view.getActionContext(), opener });
        const [local, external] = readActions();

        assert.deepEqual(globalThis.callArgs(keymapReads), [[]]);
        assert.equal(local.displayName, "Use value");
        assert.equal(local.enabled, true);
        assert.deepEqual(local.commandKeystrokes, ["ctrl-alt-shift-f7"]);
        assert.ok(local.keystrokes.includes("ctrl-alt-shift-f9"));
        assert.equal(external.description, "Act on the opener.");
        assert.deepEqual(external.commandKeystrokes, ["ctrl-alt-shift-f8"]);

        view.setQuery("waiting");
        keymaps.dispose();
        keymapReads.mock.resetCalls();
        const [updated, updatedExternal] = readActions();
        assert.deepEqual(globalThis.callArgs(keymapReads), [[]]);
        assert.equal(updated.enabled, false);
        assert.deepEqual(updated.commandKeystrokes, []);
        assert.deepEqual(updatedExternal.commandKeystrokes, []);
      } finally {
        keymaps.dispose();
        openerCommand.dispose();
      }
    });

    it("uses the workspace action service without exposing a nested list", async () => {
      const dispatches = [];
      createHostedInputDialog(
        {
          commands: {
            "spec:stay": (event) => dispatches.push(event.detail.query),
          },
          actions: [
            {
              command: "spec:stay",
              context: "dialog",
              disposition: "stay",
            },
          ],
        },
        { className: "owner-dialog" },
      );
      await host.show({ query: "kept" });

      assert.equal(await host.showActions(), true);
      const actionList = lumine.workspace
        .getElement()
        .querySelector(".select-list-actions lumine-input-dialog");
      assert.notEqual(actionList, null);
      assert.equal(actionList.classList.contains("owner-dialog"), false);
      await lumine.commands.dispatch(actionList, "core:confirm");

      assert.deepEqual(dispatches, ["kept"]);
      assert.equal(host.isVisible(), true);
    });

    it("keeps a selected danger action red", async () => {
      createHostedInputDialog({
        commands: {
          "spec:keep": () => {},
          "spec:trash": () => {},
        },
        actions: [
          { command: "spec:keep", context: "dialog", disposition: "stay" },
          {
            command: "spec:trash",
            context: "dialog",
            disposition: "stay",
            tone: "danger",
          },
        ],
      });
      host.show();
      await host.showActions();
      const picker = getActionPicker();
      await picker.selectItemById("spec:trash");
      const row = picker.getElement().querySelector("[role='option'].text-error.selected");
      const probe = document.createElement("span");
      probe.style.color = "var(--text-color-error)";
      lumine.workspace.getElement().appendChild(probe);

      assert.notEqual(row, null);
      assert.equal(getComputedStyle(row).color, getComputedStyle(probe).color);
      probe.remove();
    });

    it("bridges owner keybindings without making Enter run the owner's primary action", async () => {
      const dispatches = [];
      const keymaps = lumine.keymaps.add("input-dialog-action-spec", {
        ".owner-dialog lumine-text-editor[mini]": {
          "ctrl-alt-o": "spec:alternate",
        },
      });
      createHostedInputDialog(
        {
          commands: {
            "spec:primary": () => dispatches.push("primary"),
            "spec:alternate": () => dispatches.push("alternate"),
          },
          actions: [
            {
              command: "spec:primary",
              context: "dialog",
              disposition: "stay",
              primary: true,
            },
            { command: "spec:alternate", context: "dialog", disposition: "stay" },
          ],
        },
        { className: "owner-dialog" },
      );
      try {
        host.show();
        await host.showActions();
        let picker = getActionPicker();

        lumine.keymaps.handleKeyboardEvent(
          buildKeydownEvent({
            key: "o",
            ctrlKey: true,
            altKey: true,
            target: picker.getQueryEditor().getElement(),
          }),
        );
        await conditionPromise(() => dispatches.length === 1);
        assert.deepEqual(dispatches, ["alternate"]);

        await host.showActions();
        picker = getActionPicker();
        await picker.selectItemById("spec:alternate");
        lumine.keymaps.handleKeyboardEvent(
          buildKeydownEvent({ key: "Enter", target: picker.getQueryEditor().getElement() }),
        );
        await conditionPromise(() => dispatches.length === 2);
        assert.deepEqual(dispatches, ["alternate", "alternate"]);
      } finally {
        keymaps.dispose();
      }
    });

    it("finalizes a suspended owner when the action picker is cancelled", async () => {
      let sourceSignal;
      let finishLoad;
      const cancellationReasons = [];
      let hides = 0;
      createHostedInputDialog({
        source: {
          mode: "snapshot",
          load({ signal }) {
            sourceSignal = signal;
            return new Promise((resolve) => (finishLoad = resolve));
          },
        },
        commands: { "spec:stay": () => {} },
        actions: [{ command: "spec:stay", context: "dialog", disposition: "stay" }],
      });
      host.onDidCancel(({ reason }) => cancellationReasons.push(reason));
      host.onDidHide(() => hides++);
      void host.show();
      await conditionPromise(() => sourceSignal != null);
      await host.showActions();
      const picker = getActionPicker();

      await lumine.commands.dispatch(picker.getElement(), "core:cancel");

      assert.deepEqual(cancellationReasons, ["modal-flow"]);
      assert.equal(hides, 1);
      assert.equal(sourceSignal.aborted, true);
      assert.equal(host.isVisible(), false);
      finishLoad();
    });
  });

  describe("data sources", () => {
    it("loads a snapshot on a fresh show and applies its publication", async (t) => {
      const load = t.mock.fn(({ query, parsedQuery, signal }) => {
        assert.equal(query, "seed");
        assert.deepEqual(parsedQuery, { text: "seed", data: null });
        assert.equal(signal instanceof AbortSignal, true);
        return { infoMessage: "Loaded" };
      });
      createHostedInputDialog({ source: { mode: "snapshot", load } });

      await host.show({ query: "seed" });

      assert.equal(load.mock.callCount(), 1);
      assert.equal(view.getInfoMessage(), "Loaded");
      assert.equal(view.isLoading(), false);
    });

    it("keeps the previous source when a replacement is invalid", () => {
      const source = { mode: "snapshot", load() {} };
      view = createInputDialog({ source });

      assert.throws(() => view.setSource({ mode: "invalid", load() {} }), TypeError);
      assert.equal(view.getSource(), source);
    });
  });

  describe("focus policy", () => {
    function panelRect() {
      return {
        x: 100,
        y: 50,
        left: 100,
        top: 50,
        right: 300,
        bottom: 150,
        width: 200,
        height: 100,
        toJSON() {},
      };
    }

    it("keeps the dialog when the focus trap restores focus before cancellation", async (t) => {
      t.mock.method(document, "hasFocus", () => true);
      const cancelled = t.mock.fn();
      createHostedInputDialog({});
      host.onDidCancel(cancelled);
      await host.show();
      const outside = document.createElement("input");
      lumine.workspace.getElement().appendChild(outside);

      try {
        outside.focus();
        assert.equal(view.getElement().contains(document.activeElement), true);
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);

        assert.equal(cancelled.mock.callCount(), 0);
        assert.equal(host.isVisible(), true);
      } finally {
        outside.remove();
      }
    });

    it("lets an outside mousedown through and cancels after the event", async (t) => {
      t.mock.method(document, "hasFocus", () => true);
      const cancellations = [];
      const click = t.mock.fn();
      const outside = document.createElement("div");
      outside.addEventListener("click", click);
      lumine.workspace.getElement().appendChild(outside);
      createHostedInputDialog({});
      host.onDidCancel(({ reason }) => cancellations.push(reason));
      host.show();
      const event = new MouseEvent("mousedown", {
        bubbles: true,
        button: 0,
        cancelable: true,
      });

      outside.dispatchEvent(event);
      outside.dispatchEvent(
        new MouseEvent("click", { bubbles: true, button: 0, cancelable: true }),
      );
      await new Promise(requestAnimationFrame);

      assert.equal(event.defaultPrevented, false);
      assert.notEqual(click.mock.callCount(), 0);
      assert.deepEqual(cancellations, ["click-outside"]);
      assert.equal(host.isVisible(), false);
      outside.remove();
    });

    it("lets window controls run without dismissing the dialog or releasing its focus trap", async (t) => {
      t.mock.method(document, "hasFocus", () => true);
      const cancelled = t.mock.fn();
      const activateWindowControl = t.mock.fn();
      const windowControl = document.createElement("button");
      windowControl.setAttribute("data-window-control", "minimize");
      const icon = document.createElement("span");
      windowControl.appendChild(icon);
      windowControl.addEventListener("click", activateWindowControl);
      lumine.workspace.getElement().appendChild(windowControl);
      createHostedInputDialog({});
      host.onDidCancel(cancelled);

      try {
        await host.show();
        const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
        icon.dispatchEvent(press);
        windowControl.focus();
        icon.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);

        assert.equal(press.defaultPrevented, false);
        assert.equal(activateWindowControl.mock.callCount(), 1);
        assert.equal(cancelled.mock.callCount(), 0);
        assert.equal(host.isVisible(), true);
        assert.equal(view.getElement().contains(document.activeElement), true);
      } finally {
        windowControl.remove();
      }
    });

    it("treats the panel's backdrop pseudo-element as an outside click", async (t) => {
      t.mock.method(document, "hasFocus", () => true);
      const cancellations = [];
      createHostedInputDialog({});
      host.onDidCancel(({ reason }) => cancellations.push(reason));
      host.show();
      const panelElement = host.getPanel().getElement();
      t.mock.method(panelElement, "getBoundingClientRect", mockResults.returns(panelRect()));

      panelElement.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          button: 0,
          cancelable: true,
          clientX: 20,
          clientY: 200,
        }),
      );
      await new Promise(requestAnimationFrame);

      assert.deepEqual(cancellations, ["click-outside"]);
      assert.equal(host.isVisible(), false);
    });

    it("keeps a panel pseudo-element click inside the panel rectangle", async (t) => {
      t.mock.method(document, "hasFocus", () => true);
      const cancellations = [];
      createHostedInputDialog({});
      host.onDidCancel(({ reason }) => cancellations.push(reason));
      host.show();
      const panelElement = host.getPanel().getElement();
      t.mock.method(panelElement, "getBoundingClientRect", mockResults.returns(panelRect()));

      panelElement.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          button: 0,
          cancelable: true,
          clientX: 150,
          clientY: 100,
        }),
      );
      await new Promise(requestAnimationFrame);

      assert.deepEqual(cancellations, []);
      assert.equal(host.isVisible(), true);
    });

    it("keeps focus in the query editor when pressing non-interactive content", () => {
      const content = document.createElement("div");
      content.textContent = "static";
      createHostedInputDialog({ contentElement: content });
      host.show();

      const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      content.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
    });

    it("lets interactive controls inside the content take focus", () => {
      const content = document.createElement("div");
      const input = document.createElement("input");
      content.appendChild(input);
      createHostedInputDialog({ contentElement: content });
      host.show();

      const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      input.dispatchEvent(event);
      assert.equal(event.defaultPrevented, false);

      input.focus();
      assert.equal(document.activeElement, input);
    });

    it("does not refocus when focus moves into the query editor's own subtree", (t) => {
      // Refocusing here would re-fire focusout and recurse (RangeError). The
      // guard skips the refocus when the new focus target is inside the editor.
      createHostedInputDialog({});
      host.show();
      const editorElement = view.getQueryEditor().getElement();
      const inner = editorElement.querySelector("input") || editorElement;
      t.mock.method(editorElement, "focus", () => {});

      const event = new FocusEvent("focusout", { bubbles: true, relatedTarget: inner });
      view.getElement().dispatchEvent(event);

      assert.equal(editorElement.focus.mock.callCount(), 0);
    });
  });

  describe("typing", () => {
    it("lets a backtick through as a normal character", () => {
      view = createInputDialog({});
      const event = new KeyboardEvent("keydown", { key: "`", bubbles: true, cancelable: true });
      view.getQueryEditor().getElement().dispatchEvent(event);
      assert.equal(event.defaultPrevented, false);
    });
  });

  describe("class hierarchy", () => {
    it("is the base class of SelectList", () => {
      assert.equal(Object.getPrototypeOf(SelectList), InputDialog);
    });
  });
});
