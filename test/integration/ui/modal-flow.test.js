const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("modal flow", () => {
  let workspaceElement;
  let panels;

  beforeEach(() => {
    workspaceElement = lumine.workspace.getElement();
    globalThis.attachToDOM(workspaceElement);
    panels = [];
  });

  afterEach(() => {
    for (const panel of panels) panel.destroy();
  });

  function addModal(options = {}) {
    const item = document.createElement("div");
    const panel = lumine.workspace.addModalPanel({ item, visible: false, ...options });
    panels.push(panel);
    return panel;
  }

  function strip() {
    return workspaceElement.querySelector(".modal-breadcrumbs");
  }

  function stripLabels() {
    return Array.from(strip()?.querySelectorAll(".modal-breadcrumb") ?? [], (el) => el.textContent);
  }

  describe("Panel::show with a crumb", () => {
    it("adopts the visible modal as the trail root and shows the step", () => {
      const root = addModal({ crumb: "Branches" });
      const step = addModal();
      root.show();

      step.show({ crumb: "Create from" });

      assert.equal(root.isVisible(), false);
      assert.equal(step.isVisible(), true);
      assert.deepEqual(lumine.workspace.getModalTrail(), ["Branches", "Create from"]);
    });

    it("labels an adopted root without a declared crumb as Modal", () => {
      const root = addModal();
      const step = addModal();
      root.show();

      step.show({ crumb: "Details" });

      assert.deepEqual(lumine.workspace.getModalTrail(), ["Modal", "Details"]);
    });

    it("uses the declared crumb when the option is true", () => {
      const root = addModal({ crumb: "Servers" });
      const step = addModal({ crumb: "Actions" });
      root.show();

      step.show({ crumb: true });

      assert.deepEqual(lumine.workspace.getModalTrail(), ["Servers", "Actions"]);
    });

    it("starts a single-entry trail when no modal is visible", () => {
      const panel = addModal();

      panel.show({ crumb: "Alone" });

      assert.equal(panel.isVisible(), true);
      assert.deepEqual(lumine.workspace.getModalTrail(), ["Alone"]);
      assert.equal(strip()?.style.display ?? "none", "none");
    });

    it("marks the parent's hide as a flow transition", () => {
      const root = addModal({ crumb: "Root" });
      const step = addModal();
      root.show();

      let flagDuringHide = null;
      root.onDidChangeVisible((visible) => {
        if (!visible) flagDuringHide = root.flowTransition;
      });

      step.show({ crumb: "Step" });

      assert.equal(flagDuringHide, true);
      assert.equal(root.flowTransition, false);
    });

    it("rejects unknown options and non-modal usage", () => {
      const modal = addModal();
      assert.throws(() => modal.show({ crumbs: "typo" }), { message: /unknown option "crumbs"/ });
      assert.throws(() => modal.show({ crumb: 5 }), { message: /string or true/ });

      const item = document.createElement("div");
      const left = lumine.workspace.addLeftPanel({ item, visible: false });
      panels.push(left);
      assert.throws(() => left.show({ crumb: "Nope" }), {
        message: /only supported on modal panels/,
      });
      assert.throws(() => lumine.workspace.addLeftPanel({ item, visible: false, crumb: "Nope" }));
    });
  });

  describe("going back", () => {
    it("pops one step, re-shows the parent, and keeps earlier labels", () => {
      const root = addModal({ crumb: "Branches" });
      const step = addModal();
      root.show();
      step.show({ crumb: "Create from" });

      assert.equal(lumine.workspace.popModal(), true);

      assert.equal(step.isVisible(), false);
      assert.equal(root.isVisible(), true);
      assert.deepEqual(lumine.workspace.getModalTrail(), ["Branches"]);
    });

    it("returns false when there is nothing to go back to", () => {
      assert.equal(lumine.workspace.popModal(), false);

      const panel = addModal();
      panel.show({ crumb: "Alone" });
      assert.equal(lumine.workspace.popModal(), false);
      assert.equal(panel.isVisible(), true);
    });

    it("does not fire a cancel-style hide on the popped step", () => {
      const root = addModal({ crumb: "Root" });
      const step = addModal();
      root.show();
      step.show({ crumb: "Step" });

      let flagDuringHide = null;
      step.onDidChangeVisible((visible) => {
        if (!visible) flagDuringHide = step.flowTransition;
      });

      lumine.workspace.popModal();
      assert.equal(flagDuringHide, true);
      assert.equal(step.flowTransition, false);
    });

    it("jumps to an earlier step through popModalTo", () => {
      const root = addModal({ crumb: "One" });
      const second = addModal();
      const third = addModal();
      root.show();
      second.show({ crumb: "Two" });
      third.show({ crumb: "Three" });

      assert.equal(lumine.workspace.popModalTo(0), true);

      assert.equal(third.isVisible(), false);
      assert.equal(second.isVisible(), false);
      assert.equal(root.isVisible(), true);
      assert.deepEqual(lumine.workspace.getModalTrail(), ["One"]);
    });

    it("rejects popModalTo targets that are not earlier steps", () => {
      const root = addModal({ crumb: "One" });
      const second = addModal();
      root.show();
      second.show({ crumb: "Two" });

      assert.equal(lumine.workspace.popModalTo(1), false);
      assert.equal(lumine.workspace.popModalTo(5), false);
      assert.equal(lumine.workspace.popModalTo(-1), false);
      assert.deepEqual(lumine.workspace.getModalTrail(), ["One", "Two"]);
    });

    it("is dispatched by the modal:go-back command", () => {
      const root = addModal({ crumb: "Root" });
      const step = addModal();
      root.show();
      step.show({ crumb: "Step" });

      lumine.commands.dispatch(workspaceElement, "modal:go-back");

      assert.equal(root.isVisible(), true);
      assert.deepEqual(lumine.workspace.getModalTrail(), ["Root"]);
    });
  });

  describe("trail teardown", () => {
    it("clears when the top step is hidden by its owner", () => {
      const root = addModal({ crumb: "Root" });
      const step = addModal();
      root.show();
      step.show({ crumb: "Step" });

      step.hide();

      assert.deepEqual(lumine.workspace.getModalTrail(), []);
      assert.equal(root.isVisible(), false);
      assert.equal(strip().style.display, "none");
    });

    it("clears when an unrelated modal takes over", () => {
      const root = addModal({ crumb: "Root" });
      const step = addModal();
      const unrelated = addModal();
      root.show();
      step.show({ crumb: "Step" });
      assert.deepEqual(lumine.workspace.getModalTrail(), ["Root", "Step"]);

      unrelated.show();

      assert.equal(step.isVisible(), false);
      assert.deepEqual(lumine.workspace.getModalTrail(), []);
    });

    it("clears when any panel of the trail is destroyed", () => {
      const root = addModal({ crumb: "Root" });
      const step = addModal();
      root.show();
      step.show({ crumb: "Step" });

      root.destroy();

      assert.deepEqual(lumine.workspace.getModalTrail(), []);
    });

    it("reports changes through onDidChangeModalTrail", () => {
      const trails = [];
      const subscription = lumine.workspace.onDidChangeModalTrail((trail) => trails.push(trail));
      const root = addModal({ crumb: "Root" });
      const step = addModal();
      root.show();

      step.show({ crumb: "Step" });
      lumine.workspace.popModal();
      root.hide();

      assert.deepEqual(trails, [["Root", "Step"], ["Root"], []]);
      subscription.dispose();
    });
  });

  describe("breadcrumb strip", () => {
    it("appears at depth two with the current step marked", () => {
      const root = addModal({ crumb: "Branches" });
      const step = addModal();
      root.show();
      assert.equal(strip()?.style.display ?? "none", "none");

      step.show({ crumb: "Create from" });

      assert.equal(strip().style.display, "");
      assert.deepEqual(stripLabels(), ["Branches", "Create from"]);
      const crumbs = strip().querySelectorAll(".modal-breadcrumb");
      assert.equal(crumbs[1].classList.contains("current"), true);
      assert.equal(crumbs[1].getAttribute("aria-current"), "step");
      assert.equal(crumbs[0].classList.contains("current"), false);
      assert.equal(crumbs[0].hasAttribute("aria-current"), false);
    });

    it("does not repeat breadcrumb labels in title attributes", () => {
      const root = addModal({ crumb: "Branches" });
      const step = addModal();
      root.show();

      step.show({ crumb: "Create from" });

      const crumbs = strip().querySelectorAll(".modal-breadcrumb");
      assert.equal(
        Array.from(crumbs).every((crumb) => !crumb.hasAttribute("title")),
        true,
      );
    });

    it("navigates back when an earlier crumb is clicked, without stealing focus", () => {
      const root = addModal({ crumb: "One" });
      const second = addModal();
      const third = addModal();
      root.show();
      second.show({ crumb: "Two" });
      third.show({ crumb: "Three" });

      const crumb = strip().querySelectorAll(".modal-breadcrumb")[0];
      const mousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      crumb.dispatchEvent(mousedown);
      assert.equal(mousedown.defaultPrevented, true);

      crumb.dispatchEvent(new MouseEvent("click", { bubbles: true }));

      assert.equal(root.isVisible(), true);
      assert.deepEqual(lumine.workspace.getModalTrail(), ["One"]);
    });
  });

  describe("appear-animation settling", () => {
    let style;

    beforeEach(() => {
      // Stand-ins for a theme's modal-appear animation, a content spinner, and
      // the focus-ring transition on a query editor. Long durations keep them
      // observably "running" unless settled.
      style = document.createElement("style");
      style.textContent = `
        @keyframes flow-spec-appear { from { opacity: 0.99; } to { opacity: 1; } }
        lumine-panel.modal { animation: flow-spec-appear 60s linear; }
        .flow-spec-spinner { animation: flow-spec-appear 60s linear infinite; }
        .flow-spec-input { opacity: 0.99; transition: opacity 60s linear; }
        .flow-spec-input.flow-spec-focused { opacity: 1; }
      `;
      document.head.appendChild(style);
    });

    afterEach(() => {
      style.remove();
    });

    function runningPanelAnimations(panel) {
      const element = panel.getElement();
      return element
        .getAnimations({ subtree: true })
        .filter((animation) => animation.effect?.target === element)
        .filter((animation) => animation.playState === "running");
    }

    it("keeps the appear animation on a fresh show and settles it on switches", () => {
      const root = addModal({ crumb: "Root" });
      const step = addModal();

      root.show();
      assert.ok(runningPanelAnimations(root).length > 0);

      step.show({ crumb: "Step" });
      assert.equal(runningPanelAnimations(step).length, 0);

      assert.equal(lumine.workspace.popModal(), true);
      assert.equal(runningPanelAnimations(root).length, 0);
    });

    it("leaves animations inside the content running across a switch", async () => {
      const root = addModal({ crumb: "Root" });
      const item = document.createElement("div");
      const spinner = document.createElement("div");
      spinner.classList.add("flow-spec-spinner");
      item.appendChild(spinner);
      const step = lumine.workspace.addModalPanel({ item, visible: false });
      panels.push(step);

      root.show();
      step.show({ crumb: "Step" });

      assert.equal(runningPanelAnimations(step).length, 0);
      const running = () => spinner.getAnimations().filter((a) => a.playState === "running");
      assert.equal(running().length, 1);

      // The post-switch sweep finishes transitions only; the spinner must
      // still be spinning after the sweep's frames have passed.
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      assert.equal(running().length, 1);
    });

    it("settles a transition that starts as focus lands after a switch", async () => {
      const root = addModal({ crumb: "Root" });
      const item = document.createElement("div");
      const input = document.createElement("div");
      input.classList.add("flow-spec-input");
      item.appendChild(input);
      const step = lumine.workspace.addModalPanel({ item, visible: false });
      panels.push(step);

      root.show();
      step.show({ crumb: "Step" });

      const running = () => input.getAnimations().filter((a) => a.playState === "running");

      // Give the input a before-change style, then mimic the editor component
      // applying `.is-focused` on its next frame — the timing the synchronous
      // settle pass cannot reach.
      getComputedStyle(input).opacity;
      await new Promise(requestAnimationFrame);
      input.classList.add("flow-spec-focused");
      assert.equal(running().length, 1);

      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      assert.equal(running().length, 0);
    });

    it("keeps a late transition on a panel that has since left the flow", async () => {
      const root = addModal({ crumb: "Root" });
      const item = document.createElement("div");
      const input = document.createElement("div");
      input.classList.add("flow-spec-input");
      item.appendChild(input);
      const step = lumine.workspace.addModalPanel({ item, visible: false });
      panels.push(step);

      root.show();
      step.show({ crumb: "Step" });
      // Dismiss immediately: the sweep scheduled by the switch must not reach
      // a panel that is no longer the trail's visible top.
      step.hide();
      step.show();

      const running = () => input.getAnimations().filter((a) => a.playState === "running");
      getComputedStyle(input).opacity;
      await new Promise(requestAnimationFrame);
      input.classList.add("flow-spec-focused");
      assert.equal(running().length, 1);

      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      assert.equal(running().length, 1);
    });
  });

  describe("focus restoration across a flow", () => {
    it("returns focus to the pre-flow element after the flow ends", () => {
      const outside = document.createElement("input");
      globalThis.attachToDOM(outside);
      outside.focus();
      assert.equal(document.activeElement, outside);

      const root = addModal({ crumb: "Root" });
      const stepItem = document.createElement("div");
      const inside = document.createElement("input");
      stepItem.appendChild(inside);
      const step = lumine.workspace.addModalPanel({ item: stepItem, visible: false });
      panels.push(step);

      root.show();
      step.show({ crumb: "Step" });
      inside.focus();
      assert.equal(document.activeElement, inside);

      step.hide();

      assert.deepEqual(lumine.workspace.getModalTrail(), []);
      assert.equal(document.activeElement, outside);
    });
  });
});
