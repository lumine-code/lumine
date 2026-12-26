const { mock, describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");
const { Emitter } = require("@lumine-code/event-kit");
const { createStylesElement } = require("../../../src/ui/themes/styles-element");
const Pane = require("../../../src/workspace/panes/pane");
const PaneAxis = require("../../../src/workspace/panes/pane-axis");
const { conditionPromise } = require("../../../spec/helpers/async-spec-helpers");

function viewItem({
  singleton = false,
  element = document.createElement("div"),
  uri = "test://item",
} = {}) {
  const emitter = new Emitter();
  let revision = 0;
  const item = {
    element,
    getTitle: () => "Test View",
    getURI: () => uri,
    getPaneItemRevision: () => revision,
    canCopy: () => !singleton,
    copy: () => viewItem({ uri }),
    onDidChangeURI: (callback) => emitter.on("uri", callback),
    onDidDestroy: (callback) => emitter.on("destroy", callback),
    isDestroyed: () => item.destroyed === true,
    destroy: mock.fn(() => {
      item.destroyed = true;
      emitter.emit("destroy");
    }),
    navigate(nextURI) {
      uri = nextURI;
      revision++;
      emitter.emit("uri");
    },
  };
  return item;
}

describe("workspace pane item operations", () => {
  let workspace, sourcePane, targetPane, item;

  beforeEach(() => {
    workspace = lumine.workspace;
    const root = workspace.getElement();
    root.style.width = "800px";
    root.style.height = "500px";
    globalThis.attachToDOM(root);
    sourcePane = workspace.getCenter().getActivePane();
    item = viewItem();
    sourcePane.activateItem(item, { activatePane: true });
    targetPane = sourcePane.splitRight({ activate: false });
  });

  it("accepts center items without copy or canCopy methods", (t) => {
    const readOnly = { element: document.createElement("div"), getTitle: () => "Read-only view" };
    const additions = t.mock.fn();
    const subscription = sourcePane.onDidAddItem(additions);
    sourcePane.addItem(readOnly);
    assert.deepEqual(sourcePane.getItems(), [item, readOnly]);
    assert.equal(workspace.paneForItem(readOnly), sourcePane);
    assert.equal(additions.mock.callCount(), 1);
    subscription.dispose();
  });

  it("rejects disallowed direct additions before changing the center or dock", () => {
    const dockOnly = viewItem({ singleton: true });
    dockOnly.getAllowedLocations = () => ["left"];
    assert.throws(
      () => sourcePane.addItem(dockOnly),
      (error) => error instanceof Error && /center/.test(error.message),
    );
    const dockPane = workspace.getLeftDock().getActivePane();
    assert.throws(
      () => dockPane.addItem(item),
      (error) => error instanceof Error && /left/.test(error.message),
    );
    assert.deepEqual(sourcePane.getItems(), [item]);
    assert.deepEqual(dockPane.getItems(), []);
    assert.doesNotThrow(() => dockPane.addItem(dockOnly));
  });

  it("rejects direct duplicate ownership across center and docks before moving its DOM", (t) => {
    item.getAllowedLocations = () => ["center", "left"];
    const dockPane = workspace.getLeftDock().getActivePane();
    const parent = item.element.parentNode;
    const added = t.mock.fn();
    const subscription = dockPane.onDidAddItem(added);
    assert.throws(
      () => dockPane.addItem(item),
      (error) => error instanceof Error && /one instance/.test(error.message),
    );
    assert.deepEqual(sourcePane.getItems(), [item]);
    assert.deepEqual(dockPane.getItems(), []);
    assert.equal(item.element.parentNode, parent);
    assert.equal(added.mock.callCount(), 0);
    subscription.dispose();
    sourcePane.moveItemToPane(item, dockPane);
    assert.throws(
      () => sourcePane.addItem(item),
      (error) => error instanceof Error && /one instance/.test(error.message),
    );
    assert.deepEqual(dockPane.getItems(), [item]);
  });

  it("validates split items before changing the layout", () => {
    const invalid = viewItem({ singleton: true });
    invalid.getAllowedLocations = () => ["left"];
    const panes = workspace.getPanes();
    assert.throws(
      () => sourcePane.splitDown({ items: [invalid] }),
      (error) => error instanceof Error && /center/.test(error.message),
    );
    assert.deepEqual(workspace.getPanes(), panes);
    assert.throws(
      () => sourcePane.splitDown({ items: [item] }),
      (error) => error instanceof Error && /one instance/.test(error.message),
    );
    assert.deepEqual(workspace.getPanes(), panes);
  });

  it("releases ownership when closing a pane whose item has no destroy method", () => {
    delete item.destroy;
    sourcePane.destroy();
    assert.deepEqual(sourcePane.getItems(), []);
    assert.equal(sourcePane.getContainer().paneForItem(item), undefined);
    assert.equal(sourcePane.getContainer().globalItemRegistry.hasItem(item), false);
    assert.doesNotThrow(() => targetPane.addItem(item));
    assert.equal(workspace.paneForItem(item), targetPane);
  });

  it("copies view state into a fresh item without deduplicating its URI", async () => {
    delete item.canCopy;
    const result = await workspace.copyPaneItem(item, { targetPane });
    assert.equal(result.pane, targetPane);
    assert.notEqual(result.item, item);
    assert.equal(result.item.getURI(), item.getURI());
    assert.notEqual(result.item.element, item.element);
    assert.equal(workspace.paneForItem(item), sourcePane);
    assert.equal(workspace.paneForItem(result.item), targetPane);
    assert.equal(workspace.getActivePane(), targetPane);
  });

  it("moves and splits an item without copy or canCopy while retaining its live view", async () => {
    delete item.copy;
    delete item.canCopy;
    const element = item.element;
    await workspace.movePaneItem(item, { targetPane });
    assert.equal(workspace.paneForItem(item), targetPane);
    assert.equal(item.element, element);
    const result = await workspace.movePaneItem(item, { splitDirection: "down" });
    assert.equal(result.item, item);
    assert.equal(workspace.paneForItem(item), result.pane);
    assert.equal(item.element, element);
    assert.equal(element.isConnected, true);
  });

  it("silently skips an item with canCopy returning true but no copy method", async () => {
    delete item.copy;
    sourcePane.setPendingItem(item);
    const panes = workspace.getPanes();
    await assert.deepEqual(await workspace.copyPaneItem(item, { splitDirection: "down" }), null);
    assert.deepEqual(workspace.getPanes(), panes);
    assert.equal(workspace.getActivePane(), sourcePane);
    assert.equal(sourcePane.getPendingItem(), item);
  });

  it("skips disabled copying without reading a lazy copy factory", async (t) => {
    item.canCopy = () => false;
    const factory = t.mock.fn(mockResults.throws("Must stay unloaded"));
    Object.defineProperty(item, "copy", { get: factory, configurable: true });
    await assert.deepEqual(await workspace.copyPaneItem(item, { splitDirection: "down" }), null);
    assert.equal(factory.mock.callCount(), 0);
  });

  it("preserves focused descendant input when moving its live pane item", async () => {
    item.element.tabIndex = -1;
    const field = document.createElement("input");
    item.element.appendChild(field);
    field.focus();
    assert.equal(document.activeElement, field);
    await workspace.movePaneItem(item, { targetPane });
    assert.equal(workspace.paneForItem(item), targetPane);
    assert.equal(field.isConnected, true);
    assert.equal(document.activeElement, field);
  });

  it("keeps the moving item's focus while the source activates its remaining tab", async () => {
    const remaining = viewItem({ uri: "test://remaining" });
    remaining.element.tabIndex = -1;
    sourcePane.addItem(remaining);
    item.element.tabIndex = -1;
    const field = document.createElement("input");
    item.element.appendChild(field);
    field.focus();
    assert.equal(document.activeElement, field);
    await workspace.movePaneItem(item, { targetPane });
    assert.equal(sourcePane.getActiveItem(), remaining);
    assert.equal(document.activeElement, field);
    assert.notEqual(item.element.style.display, "none");
  });

  it("does not resurrect ownership when an addition observer destroys the copy", async () => {
    const copy = viewItem();
    item.copy = () => copy;
    sourcePane.setPendingItem(item);
    const subscription = targetPane.onDidAddItem(({ item: added }) => added.destroy());
    await assert.rejects(workspace.copyPaneItem(item, { targetPane }));
    assert.ok(!targetPane.getItems().includes(copy));
    assert.equal(targetPane.getContainer().paneForItem(copy), undefined);
    assert.equal(targetPane.getContainer().globalItemRegistry.hasItem(copy), false);
    assert.equal(sourcePane.getPendingItem(), item);
    subscription.dispose();
  });

  it("releases a copy marked destroyed without a lifecycle event during addition", async () => {
    const copy = viewItem();
    item.copy = () => copy;
    const subscription = targetPane.onDidAddItem(({ item: added }) => {
      added.destroyed = true;
    });
    await assert.rejects(workspace.copyPaneItem(item, { targetPane }));
    assert.ok(!targetPane.getItems().includes(copy));
    assert.equal(targetPane.getContainer().paneForItem(copy), undefined);
    assert.equal(targetPane.getContainer().globalItemRegistry.hasItem(copy), false);
    subscription.dispose();
  });

  for (const throwObserver of [false, true]) {
    it(`restores the exact source view when a removal observer destroys the destination${throwObserver ? " and throws" : ""}`, async () => {
      targetPane.splitDown({ items: [viewItem({ singleton: true })], activate: false });
      const frame = document.createElement("iframe");
      frame.srcdoc = '<input id="state" value="retained">';
      const loaded = new Promise((resolve) =>
        frame.addEventListener("load", resolve, { once: true }),
      );
      item.element.appendChild(frame);
      await loaded;
      const contentDocument = frame.contentDocument;
      sourcePane.setPendingItem(item);
      const subscription = sourcePane.onDidRemoveItem(({ item: removed, moved }) => {
        if (removed !== item || !moved) return;
        targetPane.destroy();
        if (throwObserver) throw new Error("Removal observer failed after closing destination");
      });
      await assert.rejects(workspace.movePaneItem(item, { targetPane }));
      assert.equal(item.isDestroyed(), false);
      assert.equal(sourcePane.isDestroyed(), false);
      assert.equal(workspace.paneForItem(item), sourcePane);
      assert.equal(sourcePane.getActiveItem(), item);
      assert.equal(sourcePane.getPendingItem(), item);
      assert.equal(item.element.isConnected, true);
      assert.equal(frame.contentDocument, contentDocument);
      assert.equal(contentDocument.getElementById("state").value, "retained");
      subscription.dispose();
    });
  }

  it("preserves the destination preview while making a successful copy permanent", async () => {
    const preview = viewItem({ uri: "test://preview" });
    targetPane.addItem(preview, { pending: true });
    sourcePane.setPendingItem(item);
    const result = await workspace.copyPaneItem(item, { targetPane });
    assert.equal(sourcePane.getPendingItem(), null);
    assert.equal(targetPane.getPendingItem(), preview);
    assert.ok(targetPane.getItems().includes(preview));
    assert.equal(preview.destroy.mock.callCount(), 0);
    assert.equal(targetPane.getActiveItem(), result.item);
  });

  for (const direction of ["up", "down", "left", "right"]) {
    it(`moves a sole singleton into a new ${direction} split while preserving the explicit split`, async () => {
      lumine.config.set("core.destroyEmptyPanes", true);
      item.canCopy = () => false;
      targetPane.destroy();
      const result = await workspace.movePaneItem(item, { sourcePane, splitDirection: direction });
      assert.equal(workspace.getCenter().getPanes().length, 2);
      assert.equal(sourcePane.isDestroyed(), false);
      assert.deepEqual(sourcePane.getItems(), []);
      assert.equal(result.item, item);
      assert.equal(result.pane.getActiveItem(), item);
    });
  }

  for (const destination of ["existing", "split"]) {
    it(`refuses singleton copying to ${destination} without touching preview, layout or focus`, async () => {
      item.canCopy = () => false;
      sourcePane.setPendingItem(item);
      const panes = workspace.getPanes();
      const options = destination === "split" ? { splitDirection: "down" } : { targetPane };
      await assert.deepEqual(await workspace.copyPaneItem(item, options), null);
      assert.deepEqual(workspace.getPanes(), panes);
      assert.equal(workspace.getActivePane(), sourcePane);
      assert.equal(sourcePane.getPendingItem(), item);
    });
  }

  for (const invalid of ["source", "owned", "shared-root", "missing", "destroyed"]) {
    it(`rejects a ${invalid} copy result before creating a split`, async () => {
      const owned = viewItem();
      targetPane.addItem(owned);
      let result = viewItem();
      if (invalid === "source") result = item;
      if (invalid === "owned") result = owned;
      if (invalid === "shared-root") result.element = item.element;
      if (invalid === "missing") result = undefined;
      if (invalid === "destroyed") result.destroy();
      item.copy = () => result;
      sourcePane.setPendingItem(item);
      const panes = workspace.getPanes();
      await assert.rejects(workspace.copyPaneItem(item, { splitDirection: "down" }));
      assert.deepEqual(workspace.getPanes(), panes);
      assert.equal(workspace.paneForItem(item), sourcePane);
      assert.equal(sourcePane.getPendingItem(), item);
      assert.equal(workspace.paneForItem(owned), targetPane);
      assert.equal(item.destroy.mock.callCount(), 0);
      assert.equal(owned.destroy.mock.callCount(), 0);
    });
  }

  it("aborts immediately and disposes a provider result that arrives after cancellation", async () => {
    let finish;
    const copy = viewItem();
    item.copy = ({ signal }) => {
      item.copySignal = signal;
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    const controller = new AbortController();
    const operation = workspace.copyPaneItem(item, {
      splitDirection: "down",
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(operation, { code: "ABORT_ERR" });
    assert.equal(item.copySignal.aborted, true);
    finish(copy);
    await Promise.resolve();
    assert.notEqual(copy.destroy.mock.callCount(), 0);
    assert.equal(workspace.getCenter().getPanes().length, 2);
  });

  it("cancels URI A to B to A navigation even though the URI string returns", async () => {
    let finish;
    item.copy = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const operation = workspace.copyPaneItem(item, { splitDirection: "down" });
    item.navigate("test://other");
    item.navigate("test://item");
    await assert.rejects(operation, { code: "ABORT_ERR" });
    finish(viewItem());
    await Promise.resolve();
    assert.equal(workspace.getCenter().getPanes().length, 2);
  });

  it("observes cancellation that occurs synchronously inside a copy factory", async () => {
    let finish;
    item.copy = () => {
      item.navigate("test://replaced");
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    const operation = workspace.copyPaneItem(item, { splitDirection: "down" });
    await assert.rejects(operation, { code: "ABORT_ERR" });
    finish(viewItem());
    await Promise.resolve();
    assert.equal(workspace.getCenter().getPanes().length, 2);
  });

  it("rejects a changed document generation whose URI has remained the same", async () => {
    let revision = 0;
    let finish;
    const copy = viewItem();
    item.getPaneItemRevision = () => revision;
    item.copy = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const operation = workspace.copyPaneItem(item, { splitDirection: "down" });
    revision++;
    finish(copy);
    await assert.rejects(operation, { code: "ABORT_ERR" });
    assert.notEqual(copy.destroy.mock.callCount(), 0);
    assert.equal(workspace.getCenter().getPanes().length, 2);
  });

  it("does not steal focus when an asynchronous copy finishes after navigation elsewhere", async () => {
    let finish;
    item.copy = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const operation = workspace.copyPaneItem(item, { splitDirection: "down" });
    targetPane.activate();
    finish(viewItem());
    const result = await operation;
    assert.equal(workspace.getActivePane(), targetPane);
    assert.equal(workspace.paneForItem(result.item), result.pane);
  });

  it("preserves the user's selected destination item after an asynchronous copy", async () => {
    let finish;
    item.copy = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const operation = workspace.copyPaneItem(item, { targetPane });
    const selected = viewItem({ uri: "test://selected" });
    targetPane.activateItem(selected, { activatePane: true });
    finish(viewItem());
    const result = await operation;
    assert.equal(targetPane.getActiveItem(), selected);
    assert.ok(targetPane.getItems().includes(result.item));
    assert.equal(workspace.getActivePane(), targetPane);
  });

  it("does not take focus back from a modal input while a copy initializes", async () => {
    let finish;
    item.copy = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const operation = workspace.copyPaneItem(item, { splitDirection: "down" });
    const input = document.createElement("input");
    globalThis.attachToDOM(input);
    input.focus();
    finish(viewItem());
    await operation;
    assert.equal(document.activeElement, input);
    assert.equal(workspace.getActivePane(), sourcePane);
  });

  it("keeps a newly focused field inside the source view focused after an asynchronous copy", async () => {
    const first = document.createElement("input");
    const second = document.createElement("input");
    item.element.append(first, second);
    first.focus();
    let finish;
    item.copy = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const operation = workspace.copyPaneItem(item, { splitDirection: "down" });
    second.focus();
    finish(viewItem());
    await operation;
    assert.equal(document.activeElement, second);
    assert.equal(workspace.getActivePane(), sourcePane);
  });

  it("captures destination options before awaiting a provider", async () => {
    let finish;
    item.copy = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const options = { targetPane, activatePane: false };
    const operation = workspace.copyPaneItem(item, options);
    delete options.targetPane;
    options.splitDirection = "down";
    options.activatePane = true;
    finish(viewItem());
    const result = await operation;
    assert.equal(result.pane, targetPane);
    assert.equal(workspace.getCenter().getPanes().length, 2);
    assert.equal(workspace.getActivePane(), sourcePane);
  });

  it("terminates provider preview navigation after committing without cancelling its own copy", async (t) => {
    sourcePane.setPendingItem(item);
    item.terminatePendingState = t.mock.fn(() => item.navigate(item.getURI()));
    const result = await workspace.copyPaneItem(item, { splitDirection: "down" });
    assert.equal(result.pane.getActiveItem(), result.item);
    assert.notEqual(item.terminatePendingState.mock.callCount(), 0);
    assert.equal(sourcePane.getPendingItem(), null);
  });

  it("targets the containing pane item when dispatch comes from an embedded editor", async () => {
    const embedded = workspace.buildTextEditor({ mini: true });
    item.element.appendChild(embedded.getElement());
    targetPane.activate();
    await lumine.commands.dispatch(embedded.getElement(), "pane:move-active-item-right");
    assert.equal(workspace.paneForItem(item), targetPane);
    assert.equal(workspace.paneForItem(embedded), undefined);
    embedded.destroy();
  });

  it("dispatches split from the workspace when the native menu has no pane target", async () => {
    await lumine.commands.dispatch(workspace.getElement(), "pane:split-down-and-copy-active-item");
    assert.equal(workspace.getCenter().getPanes().length, 3);
    assert.notEqual(workspace.getActivePaneItem(), item);
  });

  for (const capability of ["disabled", "missing"]) {
    it(`silently skips every copy command when copying is ${capability} without touching layout, preview, focus or the provider`, async (t) => {
      if (capability === "disabled") item.canCopy = () => false;
      sourcePane.setPendingItem(item);
      const panes = workspace.getPanes();
      const warnings = t.mock.method(lumine.notifications, "addWarning", () => {});
      const errors = t.mock.method(lumine.notifications, "addError", () => {});
      const copy = t.mock.method(item, "copy");
      if (capability === "missing") {
        delete item.copy;
        delete item.canCopy;
      }
      for (const direction of ["up", "down", "left", "right"]) {
        await lumine.commands.dispatch(item.element, `pane:copy-active-item-${direction}`);
        await lumine.commands.dispatch(
          item.element,
          `pane:split-${direction}-and-copy-active-item`,
        );
      }
      assert.deepEqual(workspace.getPanes(), panes);
      assert.equal(workspace.getActivePane(), sourcePane);
      assert.equal(sourcePane.getPendingItem(), item);
      assert.equal(copy.mock.callCount(), 0);
      assert.equal(warnings.mock.callCount(), 0);
      assert.equal(errors.mock.callCount(), 0);
    });
  }

  it("captures the command's source before a queued document replacement can retarget it", async () => {
    const dispatch = lumine.commands.dispatch(item.element, "pane:split-down-and-copy-active-item");
    item.navigate("test://replacement");
    await dispatch;
    assert.equal(workspace.getCenter().getPanes().length, 2);
    assert.equal(sourcePane.getActiveItem(), item);
  });

  it("selects a permitted directional destination past a forbidden dock", async (t) => {
    const bottom = workspace.getBottomDock();
    bottom.show();
    const allowed = sourcePane.splitDown({ activate: false });
    const element = workspace.getElement();
    t.mock.method(element, "boundingBoxForPaneView", (view) => {
      const pane = view.getModel();
      const y = pane === sourcePane ? 0 : pane === bottom.getActivePane() ? 1 : 2;
      return {
        left: { x: 0, y },
        right: { x: 1, y },
        top: { x: 0, y },
        bottom: { x: 0, y: y + 1 },
      };
    });
    await lumine.commands.dispatch(item.element, "pane:move-active-item-down");
    assert.equal(workspace.paneForItem(item), allowed);
  });

  it("keeps an iframe document alive across move, axis wrapping and collapse", async (t) => {
    const frame = document.createElement("iframe");
    frame.srcdoc = '<input id="state" value="initial">';
    const loaded = new Promise((resolve) =>
      frame.addEventListener("load", resolve, { once: true }),
    );
    item.element.appendChild(frame);
    await loaded;
    const contentDocument = frame.contentDocument;
    contentDocument.getElementById("state").value = "retained";
    const loads = t.mock.fn();
    frame.addEventListener("load", loads);
    await workspace.movePaneItem(item, { targetPane });
    assert.equal(frame.contentDocument, contentDocument);
    const split = targetPane.splitDown({ activate: false });
    assert.equal(frame.contentDocument, contentDocument);
    split.destroy();
    assert.equal(frame.contentDocument, contentDocument);
    assert.equal(contentDocument.getElementById("state").value, "retained");
    await new Promise((resolve) => requestAnimationFrame(resolve));
    assert.equal(loads.mock.callCount(), 0);
  });

  it("keeps nested stylesheet subscriptions live through item and axis moves", async () => {
    const styles = createStylesElement();
    styles.initialize(lumine.styles);
    styles.setAttribute("context", "pane-move-test");
    item.element.appendChild(styles);
    const options = { context: "pane-move-test", sourcePath: "/spec/pane-move-theme.css" };
    const first = lumine.styles.addStyleSheet(".pane-move-test { color: red; }", options);
    let second;
    try {
      await workspace.movePaneItem(item, { targetPane });
      const split = targetPane.splitDown({ activate: false });
      split.destroy();
      second = lumine.styles.addStyleSheet(".pane-move-test { color: blue; }", options);
      assert.ok(styles.textContent.includes("color: blue"));
      assert.equal(styles.subscriptions.disposed, false);
    } finally {
      second?.dispose();
      first.dispose();
    }
  });

  it("retains an embedded dialog's editor registration and pending action during moves", async (t) => {
    let finish;
    const dialog = workspace.buildInputDialog({
      commands: {
        "spec:pending-validation": () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      },
      actions: [
        {
          command: "spec:pending-validation",
          context: "dialog",
          disposition: "stay",
          primary: true,
        },
      ],
    });
    item.element.appendChild(dialog.getElement());
    const registration = dialog.queryEditorRegistration;
    const detached = t.mock.method(dialog, "didDetachElement");
    const running = dialog.confirm();
    try {
      await conditionPromise(() => finish != null);
      await workspace.movePaneItem(item, { targetPane });
      const split = targetPane.splitDown({ activate: false });
      split.destroy();
      assert.equal(detached.mock.callCount(), 0);
      assert.equal(dialog.queryEditorRegistration, registration);
      assert.equal(lumine.textEditors.roleFor(dialog.getQueryEditor()), "input");
      finish();
      assert.equal((await running).status, "success");
    } finally {
      finish?.();
      await dialog.destroy();
    }
  });

  it("keeps an active resize gesture when its entire axis is atomically reparented", () => {
    const container = sourcePane.getContainer();
    const oldRoot = container.getRoot();
    const handle = oldRoot.getElement().querySelector("lumine-pane-resize-handle");
    handle.resizeStarted(new MouseEvent("mousedown", { button: 0, buttons: 1 }));
    const gesture = handle.layoutDrag;
    const extra = new Pane({
      config: lumine.config,
      viewRegistry: lumine.views,
      applicationDelegate: lumine.applicationDelegate,
    });
    try {
      container.setRoot(
        new PaneAxis({ orientation: "vertical", children: [oldRoot, extra] }, lumine.views),
      );
      assert.equal(handle.layoutDrag, gesture);
      assert.equal(handle.resizePreviousSibling, sourcePane.getElement());
      assert.equal(handle.resizeNextSibling, targetPane.getElement());
      assert.equal(handle.isHorizontal, true);
    } finally {
      handle.resizeStopped(false);
      extra.destroy();
    }
  });
});
