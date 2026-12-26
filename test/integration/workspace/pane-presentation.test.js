const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { copyableElement } = require("../../../spec/helpers/pane-item-fixtures");

const PROBE_TAG = "pane-presentation-probe";
if (!customElements.get(PROBE_TAG)) {
  customElements.define(
    PROBE_TAG,
    class extends HTMLElement {
      connectedCallback() {
        this.connections = (this.connections ?? 0) + 1;
      }
      disconnectedCallback() {
        this.disconnections = (this.disconnections ?? 0) + 1;
      }
      connectedMoveCallback() {}
    },
  );
}

describe("Pane presentations", () => {
  let container, left, middle, right, workspaceElement, presentation;

  beforeEach(() => {
    lumine.config.set("core.destroyEmptyPanes", false);
    container = lumine.workspace.getMainWindow().getEditorContainer();
    left = container.getActivePane();
    middle = left.splitRight();
    right = middle.splitRight();
    left.setFlexScale(1);
    middle.setFlexScale(2);
    right.setFlexScale(1);
    middle.activate();
    workspaceElement = lumine.workspace.getElement();
    workspaceElement.style.width = "800px";
    workspaceElement.style.height = "500px";
    globalThis.attachToDOM(workspaceElement);
  });

  afterEach(() => {
    presentation?.dispose();
    container.dismissPanePresentation();
  });

  it("preserves split sizes, model order and the pane/resize-handle sequence", () => {
    const elements = [left, middle, right].map((pane) => pane.getElement());
    const before = elements.map((element) => element.getBoundingClientRect().width);
    const parent = middle.getElement().parentElement;
    presentation = container.presentPane(middle);
    // Presentation styling may take the live pane out of normal layout.
    middle.getElement().style.position = "fixed";
    const after = [elements[0], presentation.slot, elements[2]].map(
      (element) => element.getBoundingClientRect().width,
    );

    assert.deepEqual(container.getPanes(), [left, middle, right]);
    assert.equal(presentation.element, elements[1]);
    assert.equal(presentation.slot.model, middle);
    assert.equal(parent.children.length, 5);
    assert.equal(parent.children[2], presentation.slot);
    for (let index = 0; index < before.length; index++)
      assert.ok(Math.abs(after[index] - before[index]) < 0.5 * 10 ** -1);

    middle.getElement().style.removeProperty("position");
    presentation.dispose();
    assert.equal(middle.getElement().parentElement, parent);
    assert.equal(parent.children[2], elements[1]);
    assert.equal(middle.getFlexScale(), 2);
  });

  for (const orientation of ["horizontal", "vertical"]) {
    it(`preserves exact ${orientation} split rectangles with unequal scales and asymmetric boxes`, () => {
      if (orientation === "vertical") {
        right.destroy();
        middle.destroy();
        middle = left.splitDown({ activate: false });
        right = middle.splitDown({ activate: false });
        middle.activate();
      }
      const panes = [left, middle, right];
      for (const [index, pane] of panes.entries()) {
        const style = pane.getElement().style;
        style.borderStyle = "solid";
        style.borderWidth = `${index + 1}px ${index + 3}px ${index + 2}px ${index + 4}px`;
        style.padding = `${index + 2}px ${index + 1}px ${index + 4}px ${index + 3}px`;
        style.margin = `${index + 1}px ${index + 2}px ${index + 3}px ${index + 4}px`;
        pane.setFlexScale(index + 1);
      }
      const rectangle = (element) => {
        const { left, top, width, height } = element.getBoundingClientRect();
        return { left, top, width, height };
      };
      const before = panes.map((pane) => rectangle(pane.getElement()));
      presentation = container.presentPane(middle);
      middle.getElement().style.position = "fixed";
      const during = [left.getElement(), presentation.slot, right.getElement()].map(rectangle);
      assert.deepEqual(during, before);

      middle.getElement().style.removeProperty("position");
      presentation.dispose();
      assert.deepEqual(
        panes.map((pane) => rectangle(pane.getElement())),
        before,
      );
    });
  }

  it("does not disconnect or recreate the active item's live subtree", () => {
    const probe = document.createElement(PROBE_TAG);
    probe.canCopy = () => false;
    probe.getAllowedLocations = () => ["center"];
    middle.activateItem(probe);
    const connections = probe.connections;
    presentation = container.presentPane(middle);
    presentation.dispose();

    assert.equal(middle.getActiveItem(), probe);
    assert.equal(probe.connections, connections);
    assert.equal(probe.disconnections ?? 0, 0);
    assert.equal(probe.isConnected, true);
  });

  window.itWithDocumentFocus("retains the focused input and selection across presentation", () => {
    const input = copyableElement("input");
    input.value = "a live selection";
    middle.activateItem(input);
    input.focus();
    input.setSelectionRange(2, 6);

    presentation = container.presentPane(middle);
    assert.equal(document.activeElement, input);
    presentation.dispose();
    assert.equal(document.activeElement, input);
    assert.equal(input.selectionStart, 2);
    assert.equal(input.selectionEnd, 6);
  });

  it("retains the presentation when the active item changes inside its pane", () => {
    const first = copyableElement();
    const second = copyableElement();
    middle.activateItem(first);
    presentation = container.presentPane(middle);
    middle.activateItem(second);
    assert.equal(container.getPresentedPane(), middle);
    assert.equal(presentation.element.getActiveView(), second);
  });

  it("cancels before an explicitly selected sibling becomes active", (t) => {
    presentation = container.presentPane(middle);
    const disposed = t.mock.fn();
    presentation.onDidDispose(disposed);
    right.activate();
    assert.equal(container.getPresentedPane(), null);
    assert.equal(container.getActivePane(), right);
    assert.equal(presentation.disposed, true);
    assert.equal(disposed.mock.callCount(), 1);
    presentation.dispose();
    assert.equal(disposed.mock.callCount(), 1);
  });

  it("keeps the slot's flex weight synchronized without changing the model", () => {
    presentation = container.presentPane(middle);
    middle.setFlexScale(3);
    assert.equal(presentation.slot.style.flexGrow, "3");
    assert.equal(middle.getElement().getLayoutElement(), presentation.slot);
    presentation.dispose();
    assert.equal(middle.getElement().getLayoutElement(), middle.getElement());
    assert.equal(middle.getFlexScale(), 3);
  });

  for (const direction of ["Right", "Down"]) {
    it(`releases the presentation before a ${direction.toLowerCase()} split changes the tree`, () => {
      presentation = container.presentPane(middle);
      const added = middle[`split${direction}`]({ activate: false });
      assert.equal(presentation.disposed, true);
      assert.ok(container.getPanes().includes(added));
      assert.equal(container.getPresentedPane(), null);
      for (const pane of container.getPanes())
        assert.equal(pane.getElement().parentElement.model, pane.getParent());
      assert.equal(workspaceElement.querySelector(".pane-presentation-slot"), null);
    });
  }

  it("releases a presented pane before destroying it", () => {
    presentation = container.presentPane(middle);
    middle.destroy();
    assert.equal(presentation.disposed, true);
    assert.deepEqual(container.getPanes(), [left, right]);
    assert.equal(workspaceElement.querySelector(".pane-presentation-slot"), null);
  });

  it("releases the presentation before another pane is removed", () => {
    presentation = container.presentPane(middle);
    right.destroy();
    assert.equal(presentation.disposed, true);
    assert.deepEqual(container.getPanes(), [left, middle]);
    assert.equal(middle.getElement().parentElement.model, middle.getParent());
  });

  it("supports presenting the sole root pane", () => {
    right.destroy();
    left.destroy();
    presentation = container.presentPane(middle);
    assert.equal(container.getElement().firstElementChild, presentation.slot);
    presentation.dispose();
    assert.equal(container.getElement().firstElementChild, middle.getElement());
  });

  it("rejects panes owned by another container", () => {
    const other = lumine.workspace.getLeftDock().getActivePane();
    assert.throws(() => container.presentPane(other), { message: /live pane in this container/ });
  });

  it("leaves an existing presentation intact after rejecting a foreign activation", () => {
    presentation = container.presentPane(middle);
    assert.throws(() => container.didActivatePane(lumine.workspace.getLeftDock().getActivePane()), {
      message: /not present in pane container/,
    });
    assert.equal(container.getPresentedPane(), middle);
    assert.equal(presentation.disposed, false);
  });

  for (const change of ["redirect", "destroy"]) {
    it(`does not create a stale presentation when activation observers ${change} its pane`, () => {
      left.activate();
      const subscription = middle.onDidActivate(() => {
        if (change === "redirect") right.activate();
        else middle.destroy();
      });
      try {
        assert.throws(() => container.presentPane(middle), { message: /pane changed/ });
        assert.equal(container.getPresentedPane(), null);
        assert.equal(workspaceElement.querySelector(".pane-presentation-slot"), null);
        for (const pane of container.getPanes())
          assert.equal(pane.getElement().getLayoutElement(), pane.getElement());
      } finally {
        subscription.dispose();
      }
    });
  }

  it("restores DOM and subscriptions if creating the presentation fails", (t) => {
    const element = middle.getElement();
    const parent = element.parentElement;
    const listenerCount = middle.emitter.listenerCountForEventName("did-change-flex-scale");
    t.mock.method(middle, "onWillDestroy", () => {
      throw new Error("Unable to observe the pane lifetime");
    });

    assert.throws(() => container.presentPane(middle), {
      message: "Unable to observe the pane lifetime",
    });

    assert.equal(container.getPresentedPane(), null);
    assert.equal(element.parentElement, parent);
    assert.equal(element.getLayoutElement(), element);
    assert.equal(element.isConnected, true);
    assert.equal(middle.emitter.listenerCountForEventName("did-change-flex-scale"), listenerCount);
    assert.equal(workspaceElement.querySelector(".pane-presentation-slot"), null);
  });

  it("runs every disposal callback and releases ownership when a callback throws", (t) => {
    const element = middle.getElement();
    const parent = element.parentElement;
    const listenerCount = middle.emitter.listenerCountForEventName("did-change-flex-scale");
    presentation = container.presentPane(middle);
    const failure = new Error("Unable to finish owner cleanup");
    const cleanup = t.mock.fn();
    presentation.onDidDispose(() => {
      throw failure;
    });
    presentation.onDidDispose(cleanup);

    assert.throws(
      () => presentation.dispose(),
      (thrown) => thrown === failure,
    );

    assert.equal(cleanup.mock.callCount(), 1);
    assert.equal(container.getPresentedPane(), null);
    assert.equal(element.parentElement, parent);
    assert.equal(element.getLayoutElement(), element);
    assert.equal(element.isConnected, true);
    assert.equal(presentation.slot.isConnected, false);
    assert.equal(middle.emitter.listenerCountForEventName("did-change-flex-scale"), listenerCount);
    assert.doesNotThrow(() => presentation.dispose());
    assert.equal(cleanup.mock.callCount(), 1);
  });

  it("prevents a disposal observer from reopening a presentation during split mutation", () => {
    presentation = container.presentPane(middle);
    presentation.onDidDispose(() => {
      assert.throws(() => container.presentPane(left), { message: /already being changed/ });
    });
    const added = right.splitDown({ activate: false });
    assert.ok(container.getPanes().includes(added));
    assert.equal(container.getPresentedPane(), null);
    assert.equal(workspaceElement.querySelector(".pane-presentation-slot"), null);
  });

  it("serializes only the original split tree and active pane", () => {
    const before = container.serialize();
    presentation = container.presentPane(middle);
    assert.deepEqual(container.serialize(), before);
    presentation.dispose();
    assert.deepEqual(container.serialize(), before);
  });

  it("releases the presentation while transferring the exact live pane to another container", async () => {
    const PaneContainer = require("../../../src/workspace/panes/pane-container");
    const transferPaneLayout = require("../../../src/workspace/panes/pane-window-transfer");
    const center = lumine.workspace.getCenter();
    const target = new PaneContainer(center.params);
    center.addPaneContainer(target);
    globalThis.attachToDOM(target.getElement());
    const editor = lumine.workspace.buildTextEditor();
    middle.activateItem(editor);
    const paneElement = middle.getElement();
    const editorElement = editor.getElement();
    presentation = container.presentPane(middle);
    try {
      await transferPaneLayout(lumine.workspace, container, target, [middle]);
      assert.equal(presentation.disposed, true);
      assert.equal(container.getPresentedPane(), null);
      assert.equal(target.getActivePane(), middle);
      assert.equal(middle.getContainer(), target);
      assert.equal(middle.getElement(), paneElement);
      assert.equal(middle.getActiveItem(), editor);
      assert.equal(editor.getElement(), editorElement);
      assert.equal(paneElement.getLayoutElement(), paneElement);
      assert.equal(presentation.slot.isConnected, false);
    } finally {
      target.destroy();
      center.removePaneContainer(target);
    }
  });

  it("retains an embedded frame's browsing context through entry and restoration", async () => {
    const item = copyableElement();
    const frame = document.createElement("iframe");
    let loads = 0;
    const loaded = new Promise((resolve) => {
      frame.addEventListener("load", () => {
        loads++;
        resolve();
      });
    });
    frame.srcdoc = '<input value="A live frame">';
    item.appendChild(frame);
    middle.activateItem(item);
    await loaded;
    const runtime = frame.contentWindow;
    const state = { result: "retained output" };
    runtime.presentationState = state;

    presentation = container.presentPane(middle);
    presentation.dispose();
    await new Promise((resolve) => requestAnimationFrame(resolve));

    assert.equal(frame.contentWindow, runtime);
    assert.equal(frame.contentWindow.presentationState, state);
    assert.equal(frame.contentDocument.querySelector("input").value, "A live frame");
    assert.equal(loads, 1);
  });

  describe("directional navigation", () => {
    let leftDock, rightDock, bottomDock;

    beforeEach(() => {
      leftDock = lumine.workspace.getLeftDock();
      rightDock = lumine.workspace.getRightDock();
      bottomDock = lumine.workspace.getBottomDock();
      leftDock.show();
      rightDock.show();
      bottomDock.show();
      presentation = container.presentPane(middle);
    });

    it("exposes the presented pane as the center's only visible pane", () => {
      const visible = lumine.workspace.getVisiblePanes();
      assert.ok(visible.includes(middle));
      assert.ok(!visible.includes(left));
      assert.ok(!visible.includes(right));
      assert.ok(visible.includes(leftDock.getActivePane()));
    });

    for (const [direction, dockName] of [
      ["left", "getLeftDock"],
      ["right", "getRightDock"],
      ["down", "getBottomDock"],
    ]) {
      it(`navigates ${direction} directly to the visible dock`, () => {
        const target = lumine.workspace[dockName]().getActivePane();
        assert.equal(
          workspaceElement.nearestVisiblePaneInDirection(direction, middle),
          target.getElement(),
        );
        target.activate();
        assert.equal(container.getPresentedPane(), middle);
      });
    }

    for (const [direction, dockName] of [
      ["right", "getLeftDock"],
      ["left", "getRightDock"],
      ["up", "getBottomDock"],
    ]) {
      it(`returns from ${dockName} to the presented center pane`, () => {
        const source = lumine.workspace[dockName]().getActivePane();
        assert.equal(
          workspaceElement.nearestVisiblePaneInDirection(direction, source),
          middle.getElement(),
        );
      });
    }

    it("has no hidden sibling target when the dock is closed", () => {
      leftDock.hide();
      assert.equal(workspaceElement.nearestVisiblePaneInDirection("left", middle), undefined);
    });
  });
});
