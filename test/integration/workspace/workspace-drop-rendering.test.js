const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { conditionPromise, waitForFrames } = require("../../../spec/helpers/async-spec-helpers");

function dispatchDrag(type, target, dataTransfer, x, y) {
  const event = new DragEvent(type, {
    bubbles: true,
    cancelable: true,
    dataTransfer,
    clientX: x,
    clientY: y,
  });
  target.dispatchEvent(event);
  return event;
}

function expectBounds(actual, expected) {
  for (const field of ["left", "top", "width", "height"]) {
    assert.ok(Math.abs(actual[field] - expected[field]) < 0.5 * 10 ** -3);
  }
}

describe("workspace drop preview rendering", () => {
  const filePath = path.join(
    require("node:path").resolve(__dirname, "../../../spec"),
    "fixtures",
    "sample.js",
  );
  let workspaceElement,
    workspaceStyle,
    manager,
    overlayStyle,
    item,
    pane,
    itemViews,
    controls,
    indicator,
    reporter,
    reporterVisibility;

  beforeEach(() => {
    workspaceElement = lumine.workspace.getElement();
    workspaceStyle = workspaceElement.style.cssText;
    workspaceElement.style.cssText = `position: fixed; left: 17px; top: 23px; width: ${Math.min(640, window.innerWidth - 40)}px; height: ${Math.min(480, window.innerHeight - 60)}px;`;
    globalThis.attachToDOM(workspaceElement);
    reporter = document.querySelector(".spec-reporter-container");
    if (reporter) {
      reporterVisibility = reporter.style.visibility;
      reporter.style.visibility = "hidden";
    }
    manager = lumine.workspaceDrops;
    overlayStyle = manager.overlay.style.cssText;
    pane = lumine.workspace.getCenter().getActivePane();
    item = document.createElement("div");
    item.canCopy = () => false;
    controls = document.createElement("button");
    controls.textContent = "Pane Controls";
    controls.style.cssText =
      "position: absolute; left: 10px; top: 0; width: 120px; height: 40px; z-index: 2147483647;";
    indicator = document.createElement("div");
    indicator.style.cssText =
      "position: absolute; left: 50%; top: 50%; width: 80px; height: 80px; transform: translate(-50%, -50%); z-index: 2147483647;";
    item.append(controls, indicator);
    pane.addItem(item);
    pane.activateItem(item);
    itemViews = pane.getElement().querySelector(":scope > .item-views");
  });

  afterEach(async () => {
    manager.clearActiveClaim();
    manager.overlay.style.cssText = overlayStyle;
    workspaceElement.style.cssText = workspaceStyle;
    if (reporter) reporter.style.visibility = reporterVisibility;
    for (const candidate of lumine.workspace.getCenter().getPanes()) {
      for (const paneItem of candidate.getItems()) await candidate.destroyItem(paneItem);
    }
  });

  function treeFileDrag() {
    const dataTransfer = new DataTransfer();
    manager.write(dataTransfer, {
      kind: "tree-entries",
      effect: "copyMove",
      allowedLocations: ["center"],
      source: { windowId: lumine.window.getId() },
      items: [{ type: "file", path: filePath }],
    });
    return dataTransfer;
  }

  function showFullPreview() {
    const rect = itemViews.getBoundingClientRect();
    const dataTransfer = treeFileDrag();
    const event = dispatchDrag(
      "dragover",
      item,
      dataTransfer,
      rect.left + rect.width / 2,
      rect.top + rect.height / 2,
    );
    assert.equal(event.defaultPrevented, true);
    return { rect, dataTransfer };
  }

  function transitionFor(property) {
    return manager.overlay.getAnimations().find((a) => a.transitionProperty === property);
  }

  function startLeftTransition() {
    // Exercise motion even when the test machine requests reduced motion.
    manager.overlay.style.setProperty("--lumine-reveal-transition", "120ms ease-out");
    const { rect, dataTransfer } = showFullPreview();
    assert.notEqual(transitionFor("opacity"), undefined);
    assert.equal(transitionFor("transform"), undefined);
    const x = rect.left + 5;
    const y = rect.top + rect.height / 2;
    dispatchDrag("dragover", item, dataTransfer, x, y);
    const motion = transitionFor("transform");
    motion.pause();
    motion.currentTime = 60;
    return { rect, dataTransfer, x, y, motion };
  }

  it("fades in and retargets the same pane without restarting on repeated dragover", () => {
    const overlay = manager.overlay;
    const { rect, dataTransfer, x, y, motion } = startLeftTransition();
    const midway = overlay.getBoundingClientRect();
    assert.ok(midway.width > rect.width / 2);
    assert.ok(midway.width < rect.width);
    dispatchDrag("dragover", item, dataTransfer, x, y);
    assert.equal(transitionFor("transform"), motion);

    dispatchDrag("dragover", item, dataTransfer, rect.left + rect.width / 2, rect.top + 5);
    expectBounds(overlay.getBoundingClientRect(), midway);
    transitionFor("transform").finish();
    expectBounds(overlay.getBoundingClientRect(), { ...rect.toJSON(), height: rect.height / 2 });
  });

  it("snaps to another pane even during a zone transition", () => {
    const other = document.createElement("div");
    const right = pane.splitRight({ items: [other], activate: false });
    const target = right.getElement().querySelector(":scope > .item-views").getBoundingClientRect();
    const { dataTransfer } = startLeftTransition();
    dispatchDrag(
      "dragover",
      other,
      dataTransfer,
      target.left + target.width / 2,
      target.top + target.height / 2,
    );
    assert.equal(transitionFor("transform"), undefined);
    expectBounds(manager.overlay.getBoundingClientRect(), target);
  });

  it("snaps to a resized pane when its new bounds change the zone under the pointer", () => {
    const { rect, dataTransfer, y } = startLeftTransition();
    workspaceElement.style.width = `${rect.width / 2}px`;
    const resized = itemViews.getBoundingClientRect();
    const x = resized.left + resized.width / 2;
    dispatchDrag("dragover", item, dataTransfer, x, y);
    assert.equal(transitionFor("transform"), undefined);
    expectBounds(manager.overlay.getBoundingClientRect(), resized);
    dispatchDrag("dragover", item, dataTransfer, resized.left + 5, y);
    assert.notEqual(transitionFor("transform"), undefined);
  });

  it("uses the drop position and closes immediately during a transition", async () => {
    const { rect, dataTransfer, y } = startLeftTransition();
    dispatchDrag("drop", item, dataTransfer, rect.right - 5, y);
    assert.equal(manager.overlay.matches(":popover-open"), false);
    assert.deepEqual(manager.overlay.getAnimations(), []);
    await conditionPromise(() => !manager.activeClaim, "tree file drop");
    const [left, right] = pane.getParent().getChildren();
    assert.equal(left, pane);
    assert.equal(right.getActiveItem().getPath(), filePath);
  });

  it("shows the destination immediately when animations are disabled", () => {
    workspaceElement.classList.add("disable-animations");
    try {
      const { rect, dataTransfer } = showFullPreview();
      assert.deepEqual(manager.overlay.getAnimations(), []);
      dispatchDrag("dragover", item, dataTransfer, rect.left + 5, rect.top + rect.height / 2);
      assert.deepEqual(manager.overlay.getAnimations(), []);
      expectBounds(manager.overlay.getBoundingClientRect(), {
        ...rect.toJSON(),
        width: rect.width / 2,
      });
    } finally {
      workspaceElement.classList.remove("disable-animations");
    }
  });

  it("paints above pane controls and indicators without intercepting the drag", () => {
    controls.focus();
    assert.equal(document.activeElement, controls);
    const { rect } = showFullPreview();
    const overlay = manager.overlay;
    expectBounds(overlay.getBoundingClientRect(), rect);
    assert.equal(getComputedStyle(overlay).pointerEvents, "none");
    assert.equal(overlay.matches(":popover-open"), true);
    assert.equal(document.activeElement, controls);

    try {
      for (const element of [controls, indicator]) {
        const bounds = element.getBoundingClientRect();
        const x = bounds.left + bounds.width / 2;
        const y = bounds.top + bounds.height / 2;
        assert.ok(bounds.width > 0);
        assert.ok(bounds.height > 0);
        assert.equal(document.elementFromPoint(x, y), element);
        // Temporarily hit-test the visual-only preview to inspect its paint order.
        overlay.style.pointerEvents = "auto";
        assert.equal(document.elementFromPoint(x, y), overlay);
        overlay.style.pointerEvents = "none";
      }
    } finally {
      overlay.style.cssText = overlayStyle;
    }
    manager.clearActiveClaim();
    assert.equal(document.activeElement, controls);
  });

  it("preserves the drop preview across a control blur until the window loses focus", () => {
    controls.focus();
    showFullPreview();
    assert.equal(manager.overlay.matches(":popover-open"), true);
    controls.dispatchEvent(new FocusEvent("blur", { relatedTarget: item }));
    assert.equal(manager.overlay.matches(":popover-open"), true);
    window.dispatchEvent(new FocusEvent("blur"));
    assert.equal(manager.overlay.matches(":popover-open"), false);
    assert.equal(manager.activeClaim, null);
  });

  it("removes the preview from the top layer when a drag ends", () => {
    const { dataTransfer } = showFullPreview();
    assert.equal(manager.overlay.matches(":popover-open"), true);
    dispatchDrag("dragend", item, dataTransfer, 0, 0);
    assert.equal(manager.overlay.matches(":popover-open"), false);
    assert.equal(manager.activeClaim, null);
  });

  for (const entry of [null, { isDirectory: true }]) {
    it(`closes a file preview for native folders with ${entry ? "readable" : "protected"} entry details`, () => {
      const { rect } = showFullPreview();
      assert.equal(manager.overlay.matches(":popover-open"), true);
      const dataTransfer = new DataTransfer();
      Object.defineProperty(dataTransfer, "items", {
        value: [{ kind: "file", webkitGetAsEntry: () => entry }],
      });

      dispatchDrag(
        "dragover",
        item,
        dataTransfer,
        rect.left + (rect.width * 5) / 6,
        rect.top + rect.height / 2,
      );

      assert.equal(manager.overlay.classList.contains("visible"), false);
      assert.equal(manager.overlay.matches(":popover-open"), false);
      assert.deepEqual(pane.getContainer().getPanes(), [pane]);
    });
  }

  it("tracks fractional pane bounds without rewriting unchanged preview geometry", () => {
    workspaceElement.style.left = "17.25px";
    workspaceElement.style.top = "23.5px";
    workspaceElement.style.width = "401.375px";
    workspaceElement.style.height = "301.625px";
    const { rect, dataTransfer } = showFullPreview();
    expectBounds(manager.overlay.getBoundingClientRect(), rect);
    const observer = new MutationObserver(() => {});
    observer.observe(manager.overlay, { attributes: true, attributeFilter: ["style"] });
    try {
      dispatchDrag(
        "dragover",
        item,
        dataTransfer,
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      );
      assert.equal(observer.takeRecords().length, 0);

      workspaceElement.style.width = "451.625px";
      const resizedRect = itemViews.getBoundingClientRect();
      dispatchDrag(
        "dragover",
        item,
        dataTransfer,
        resizedRect.left + resizedRect.width / 2,
        resizedRect.top + resizedRect.height / 2,
      );
      expectBounds(manager.overlay.getBoundingClientRect(), resizedRect);
      assert.equal(observer.takeRecords().length, 1);
    } finally {
      observer.disconnect();
    }
  });

  it("closes the previous preview when the workspace is rebound", () => {
    showFullPreview();
    const previousOverlay = manager.overlay;
    const replacement = document.createElement("div");
    workspaceElement.appendChild(replacement);
    try {
      manager.rebind(replacement);
      assert.equal(previousOverlay.matches(":popover-open"), false);
      assert.equal(previousOverlay.isConnected, false);
      assert.equal(manager.overlay.matches(":popover-open"), false);
      assert.equal(manager.activeClaim, null);
    } finally {
      manager.rebind(workspaceElement);
      replacement.remove();
    }
  });

  for (const direction of ["left", "right", "up", "down"]) {
    it(`previews and opens a tree file in a split ${direction} of a pane item`, async () => {
      const rect = itemViews.getBoundingClientRect();
      const horizontal = direction === "left" || direction === "right";
      const before = direction === "left" || direction === "up";
      const x = rect.left + rect.width * (horizontal ? (before ? 1 / 6 : 5 / 6) : 1 / 2);
      const y = rect.top + rect.height * (horizontal ? 1 / 2 : before ? 1 / 6 : 5 / 6);
      const dataTransfer = treeFileDrag();
      const drag = dispatchDrag("dragover", item, dataTransfer, x, y);
      assert.equal(drag.defaultPrevented, true);
      expectBounds(manager.overlay.getBoundingClientRect(), {
        left: rect.left + (direction === "right" ? rect.width / 2 : 0),
        top: rect.top + (direction === "down" ? rect.height / 2 : 0),
        width: horizontal ? rect.width / 2 : rect.width,
        height: horizontal ? rect.height : rect.height / 2,
      });

      const drop = dispatchDrag("drop", item, dataTransfer, x, y);
      assert.equal(drop.defaultPrevented, true);
      await conditionPromise(
        () => !manager.activeClaim && lumine.workspace.getCenter().getPanes().length === 2,
        "tree file split",
      );
      const destination = lumine.workspace
        .getCenter()
        .getPanes()
        .find((candidate) => candidate !== pane);
      const editor = destination.getActiveItem();
      assert.equal(lumine.workspace.isTextEditor(editor), true);
      assert.equal(editor.getPath(), filePath);
      assert.equal(pane.getActiveItem(), item);
      assert.equal(lumine.workspace.paneForItem(item), pane);
      assert.equal(pane.getParent().getOrientation(), horizontal ? "horizontal" : "vertical");
      assert.deepEqual(
        pane.getParent().getChildren(),
        before ? [destination, pane] : [pane, destination],
      );
      await waitForFrames(() => editor.getElement().offsetHeight > 0, {
        description: "opened editor layout",
      });
      expectBounds(
        editor.getElement().getBoundingClientRect(),
        destination.getElement().querySelector(":scope > .item-views").getBoundingClientRect(),
      );
      assert.equal(manager.overlay.matches(":popover-open"), false);
    });
  }
});
