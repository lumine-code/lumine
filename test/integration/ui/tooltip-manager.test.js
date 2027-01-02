const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const specClock = require("../../../spec/helpers/test-clock")();
const { CompositeDisposable } = require("lumine");
const TooltipManager = require("../../../src/ui/tooltip-manager");
const Tooltip = require("../../../src/ui/tooltip");
const mac = process.platform === "darwin";

describe("TooltipManager", () => {
  let manager, element;

  const ctrlX = mac ? "⌃X" : "Ctrl+X";
  const ctrlY = mac ? "⌃Y" : "Ctrl+Y";

  const hover = function (element, fn) {
    mouseEnter(element);
    specClock.tick(manager.hoverDefaults.delay.show);
    fn();
    mouseLeave(element);
    specClock.tick(manager.hoverDefaults.delay.hide);
  };

  beforeEach(function () {
    manager = new TooltipManager({
      keymapManager: lumine.keymaps,
      viewRegistry: lumine.views,
    });
    element = createElement("foo");
  });

  afterEach(function () {
    manager.destroy();
  });

  it("replaces temporary feedback without rewriting a control or its native title", () => {
    element.title = "Copy the setting name";
    element.textContent = "Copy";
    const first = manager.showTemporary(element, "Copied");
    const feedback = () => document.querySelectorAll(".tooltip");
    assert.equal(feedback().length, 1);
    assert.equal(feedback()[0].textContent, "Copied");
    assert.equal(element.textContent, "Copy");
    specClock.tick(1000);
    manager.showTemporary(element, "<copied>");
    first.dispose();
    specClock.tick(500);
    assert.equal(feedback().length, 1);
    assert.equal(feedback()[0].textContent, "<copied>");
    specClock.tick(1000);
    assert.equal(feedback().length, 0);
    assert.equal(manager.findTooltips(element).length, 0);
    assert.equal(element.title, "Copy the setting name");
  });

  it("retires temporary messages on a new action, input and window teardown", () => {
    const next = createElement("button");
    manager.showTemporary(element, "First");
    manager.showTemporary(next, "Second");
    assert.equal(manager.findTooltips(element).length, 0);
    assert.equal(manager.findTooltips(next).length, 1);
    next.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(manager.findTooltips(next).length, 0);
    manager.showTemporary(next, "Third");
    manager.destroy();
    specClock.tick(2000);
    assert.equal(document.querySelector(".tooltip"), null);
    assert.equal(manager.findTooltips(next).length, 0);
  });

  it("does not construct unused hover tooltips and handles the first enter exactly once", (t) => {
    const init = t.mock.method(Tooltip.prototype, "init");
    const enter = t.mock.method(Tooltip.prototype, "enter");
    const discarded = manager.add(element, { title: "discarded" });
    discarded.dispose();
    manager.add(element, { title: "visible" });
    assert.equal(init.mock.callCount(), 0);
    mouseEnter(element);
    assert.equal(init.mock.callCount(), 1);
    assert.equal(enter.mock.callCount(), 1);
    specClock.tick(manager.hoverDefaults.delay.show);
    assert.equal(document.body.querySelector(".tooltip").textContent, "visible");
    mouseLeave(element);
    mouseEnter(element);
    assert.equal(enter.mock.callCount(), 2);
    assert.equal(init.mock.callCount(), 1);
  });

  it("keeps lookup order, native titles and first hover after an explicit lookup", (t) => {
    const init = t.mock.method(Tooltip.prototype, "init");
    manager.add(element, { title: "first" });
    manager.add(element, { title: "second" });
    const [first, second] = manager.findTooltips(element);
    assert.equal(first.getTitle(), "first");
    assert.equal(second.getTitle(), "second");
    assert.equal(manager.findTooltips(element)[0], first);
    mouseEnter(element);
    assert.equal(init.mock.callCount(), 2);
    const native = createElement("native");
    native.title = "Native title";
    manager.add(native, { title: "other" });
    assert.equal(native.title, "");
    assert.equal(manager.findTooltips(native)[0].getTitle(), "Native title");
  });

  it("keeps an untitled target unchanged on lookup and lazy on reuse", (t) => {
    const init = t.mock.method(Tooltip.prototype, "init");
    const before = element.outerHTML;
    const first = manager.add(element, { title: "First" });
    assert.equal(manager.findTooltips(element)[0].getTitle(), "First");
    assert.equal(element.outerHTML, before);
    first.dispose();
    assert.equal(element.outerHTML, before);
    const next = manager.add(element, { title: "Next" });
    assert.equal(init.mock.callCount(), 1);
    mouseEnter(element);
    assert.equal(init.mock.callCount(), 2);
    assert.equal(element.hasAttribute("title"), false);
    assert.equal(element.hasAttribute("data-original-title"), false);
    next.dispose();
    assert.equal(element.outerHTML, before);
  });

  it("suppresses an inherited title only until the last tooltip is disposed", () => {
    const parent = createElement("parent");
    parent.title = "Parent";
    const wrapper = document.createElement("div");
    parent.append(wrapper);
    wrapper.append(element);
    const first = manager.add(element, { title: "First" });
    const second = manager.add(element, { title: "Second" });
    mouseEnter(element);
    assert.equal(element.getAttribute("title"), "");
    assert.equal(element.hasAttribute("data-original-title"), false);
    first.dispose();
    assert.equal(element.getAttribute("title"), "");
    assert.equal(manager.findTooltips(element)[0].getTitle(), "Second");
    second.dispose();
    assert.equal(element.hasAttribute("title"), false);
    assert.equal(parent.title, "Parent");
  });

  it("checks the parent again when a looked-up target moves before hover", () => {
    const registration = manager.add(element, { title: "Child" });
    manager.findTooltips(element);
    const parent = createElement("parent");
    parent.title = "Parent";
    parent.append(element);
    hover(element, () => {
      assert.equal(element.getAttribute("title"), "");
      assert.equal(document.body.querySelector(".tooltip").textContent, "Child");
    });
    registration.dispose();
    assert.equal(element.hasAttribute("title"), false);
  });

  it("leaves an explicit empty title and an existing tooltip title alone", () => {
    const parent = createElement("parent");
    parent.title = "Parent";
    parent.append(element);
    element.title = "";
    const empty = manager.add(element, { title: "Fallback" });
    assert.equal(manager.findTooltips(element)[0].getTitle(), "Fallback");
    assert.equal(element.hasAttribute("data-original-title"), false);
    empty.dispose();
    assert.equal(element.getAttribute("title"), "");

    element.removeAttribute("title");
    element.setAttribute("data-original-title", "Provided");
    const provided = manager.add(element, { title: "Fallback" });
    assert.equal(manager.findTooltips(element)[0].getTitle(), "Provided");
    assert.equal(element.getAttribute("title"), "");
    provided.dispose();
    assert.equal(element.hasAttribute("title"), false);
    assert.equal(element.getAttribute("data-original-title"), "Provided");
  });

  it("restores both original title attributes after overlapping native registrations", () => {
    element.title = "Native";
    element.setAttribute("data-original-title", "Earlier");
    const first = manager.add(element, { title: "First" });
    const second = manager.add(element, { title: "Second" });
    assert.equal(element.getAttribute("title"), "");
    assert.deepEqual(
      manager.findTooltips(element).map((tip) => tip.getTitle()),
      ["Native", "Native"],
    );
    second.dispose();
    assert.equal(element.getAttribute("title"), "");
    first.dispose();
    assert.equal(element.title, "Native");
    assert.equal(element.getAttribute("data-original-title"), "Earlier");
  });

  it("keeps external title changes when a target is reused", () => {
    element.title = "Native";
    const first = manager.add(element, { title: "First" });
    element.title = "Replacement";
    first.dispose();
    assert.equal(element.title, "Replacement");
    assert.equal(element.hasAttribute("data-original-title"), false);
    const second = manager.add(element, { title: "Second" });
    assert.equal(manager.findTooltips(element)[0].getTitle(), "Replacement");
    element.setAttribute("data-original-title", "External");
    second.dispose();
    assert.equal(element.title, "Replacement");
    assert.equal(element.getAttribute("data-original-title"), "External");
  });

  it("uses a new native title on hover and does not resurrect it after removal", () => {
    element.title = "Original";
    const first = manager.add(element, { title: "First" });
    element.title = "Changed";
    hover(element, () => {
      assert.equal(element.getAttribute("title"), "");
      assert.equal(document.body.querySelector(".tooltip").textContent, "Changed");
    });
    element.removeAttribute("title");
    const second = manager.add(element, { title: "Second" });
    assert.deepEqual(
      manager.findTooltips(element).map((tip) => tip.getTitle()),
      ["First", "Second"],
    );
    first.dispose();
    second.dispose();
    assert.equal(element.hasAttribute("title"), false);
    assert.equal(element.hasAttribute("data-original-title"), false);
  });

  it("keeps an externally replaced empty title after suppressing an inherited one", () => {
    const parent = createElement("parent");
    parent.title = "Parent";
    parent.append(element);
    const registration = manager.add(element, { title: "Child" });
    manager.findTooltips(element);
    element.removeAttribute("title");
    element.title = "";
    registration.dispose();
    assert.equal(element.getAttribute("title"), "");
  });

  it("disposes a tooltip after its target's auxiliary window closes", async () => {
    specClock.useRealClock();
    const disposable = manager.add(element, { title: "Title" });
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const child = extra.getDOMWindow();
    extra.getElement().append(element);
    await lumine.workspace.discardEditorWindows();

    // Native close acknowledgement can precede Chromium detaching the retained
    // document. Exercise disposal after that specific lifecycle transition.
    await conditionPromise(
      () => child.closed && element.ownerDocument.defaultView === null,
      "the closed auxiliary window's document to detach",
    );

    assert.equal(element.ownerDocument.defaultView, null);
    assert.doesNotThrow(() => disposable.dispose());
    assert.deepEqual(manager.findTooltips(element), []);
  });

  describe("while a menu suspends tooltips", () => {
    it("cancels visible and pending tooltips without a follow-through after closing", () => {
      manager.add(element, { title: "Title" });
      mouseEnter(element);
      specClock.tick(manager.hoverDefaults.delay.show);
      assert.equal(document.body.querySelector(".tooltip").textContent, "Title");

      const suspension = manager.suspend(document);
      assert.equal(document.body.querySelector(".tooltip"), null);
      mouseEnter(element);
      mouseLeave(element);
      specClock.tick(manager.hoverDefaults.delay.hide);
      suspension.dispose();
      assert.equal(document.body.querySelector(".tooltip"), null);

      mouseEnter(element);
      assert.equal(document.body.querySelector(".tooltip"), null);
      specClock.tick(manager.hoverDefaults.delay.show);
      assert.equal(document.body.querySelector(".tooltip").textContent, "Title");
      mouseLeave(element);
      specClock.tick(manager.hoverDefaults.delay.hide);
      specClock.tick(Tooltip.FOLLOW_THROUGH_DURATION);

      mouseEnter(element);
      const pendingSuspension = manager.suspend(document);
      pendingSuspension.dispose();
      specClock.tick(manager.hoverDefaults.delay.show);
      assert.equal(document.body.querySelector(".tooltip"), null);
    });

    it("suppresses newly registered manual, click and focus tooltips", () => {
      const suspension = manager.suspend(document);
      for (const trigger of ["manual", "click", "focus"]) {
        const disposable = manager.add(element, { title: trigger, trigger });
        element.click();
        element.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
        assert.equal(document.body.querySelector(".tooltip"), null);
        disposable.dispose();
      }
      suspension.dispose();
      manager.add(element, { title: "Hover" });
      mouseEnter(element);
      assert.equal(document.body.querySelector(".tooltip"), null);
      specClock.tick(manager.hoverDefaults.delay.show);
      assert.equal(document.body.querySelector(".tooltip").textContent, "Hover");
      mouseLeave(element);
      specClock.tick(manager.hoverDefaults.delay.hide);
      manager.add(element, { title: "Click", trigger: "click" });
      element.click();
      assert.equal(document.body.querySelector(".tooltip").textContent, "Click");
    });

    it("stays suspended when one of two overlapping menus closes", () => {
      manager.add(element, { title: "Title" });
      const first = manager.suspend(document);
      const second = manager.suspend(document);
      first.dispose();
      hover(element, () => assert.equal(document.body.querySelector(".tooltip"), null));
      second.dispose();
      hover(element, () =>
        assert.equal(document.body.querySelector(".tooltip").textContent, "Title"),
      );
    });

    it("only suppresses the document that owns the menu", () => {
      const frame = document.createElement("iframe");
      globalThis.attachToDOM(frame);
      const otherDocument = frame.contentDocument;
      const otherElement = otherDocument.createElement("button");
      otherDocument.body.appendChild(otherElement);
      const attachedWindow = manager.attachWindow(frame.contentWindow);
      const suspension = manager.suspend(document);
      try {
        manager.add(element, { title: "Main", trigger: "manual" });
        manager.add(otherElement, { title: "Other", trigger: "manual" });
        assert.equal(document.body.querySelector(".tooltip"), null);
        assert.equal(otherDocument.body.querySelector(".tooltip").textContent, "Other");
      } finally {
        suspension.dispose();
        attachedWindow.dispose();
      }
    });
  });

  describe("::add(target, options)", () => {
    it("escapes plain titles while rendering the primary keyboard shortcut", () => {
      const binding = lumine.keymaps.add("plain-tooltip-spec", {
        ".foo": { "ctrl-x": "tooltip-spec:primary" },
      });
      try {
        const options = manager.getTooltipOptions({
          html: false,
          title: "<File>",
          keyBindingCommand: "tooltip-spec:primary",
          keyBindingTarget: element,
        });
        assert.equal(options.html, true);
        assert.ok(options.title().includes("&lt;File&gt;"));
        assert.ok(options.title().includes('class="key-bindings"'));
        assert.ok(options.title().includes(ctrlX));
      } finally {
        binding.dispose();
      }
    });

    it("treats extra key labels as text even beside an HTML title", () => {
      const options = manager.getTooltipOptions({
        title: "<b>Save</b>",
        keyBindingExtra: "<b>custom</b>&",
        placement: undefined,
        delay: 0,
      });
      const node = document.createElement("div");
      node.innerHTML = options.title();
      assert.equal(node.querySelectorAll("b").length, 1);
      assert.equal(node.querySelector(".keystroke").textContent, "<b>custom</b>&");
      assert.equal(options.placement, manager.defaults.placement);
      assert.equal(options.delay, 0);
    });

    it("resolves changing keyboard targets at hover time and suppresses absent targets", () => {
      const binding = lumine.keymaps.add("dynamic-tooltip-spec", {
        ".foo": { "ctrl-x": "tooltip-spec:primary" },
        ".bar": { "ctrl-y": "tooltip-spec:primary" },
      });
      const other = createElement("bar");
      let target = element;
      try {
        const options = manager.getTooltipOptions({
          title: "Primary",
          keyBindingCommand: "tooltip-spec:primary",
          keyBindingTarget: () => target,
        });
        assert.ok(options.title().includes(ctrlX));
        target = other;
        assert.ok(options.title().includes(ctrlY));
        assert.ok(!options.title().includes(ctrlX));
        target = null;
        assert.equal(options.title(), "Primary");
      } finally {
        binding.dispose();
        other.remove();
      }
    });

    describe("when the trigger is 'hover' (the default)", () => {
      it("creates a tooltip when hovering over the target element", () => {
        manager.add(element, { title: "Title" });
        hover(element, () =>
          assert.equal(document.body.querySelector(".tooltip").textContent, "Title"),
        );
      });

      it("requires the full show delay on one target before the first tooltip appears", () => {
        const { show, hide } = manager.hoverDefaults.delay;
        const second = createElement("bar");
        const third = createElement("baz");
        manager.add(element, { title: "First" });
        manager.add(second, { title: "Second" });
        manager.add(third, { title: "Third" });

        // A fresh pointer action ends any follow-through from a prior hover.
        element.click();
        mouseEnter(element);
        specClock.tick(hide);
        mouseLeave(element);
        mouseEnter(second);
        specClock.tick(hide);
        mouseLeave(second);
        mouseEnter(third);
        assert.equal(document.body.querySelector(".tooltip"), null);
        specClock.tick(show - 1);
        assert.equal(document.body.querySelector(".tooltip"), null);
        specClock.tick(1);
        assert.equal(document.body.querySelector(".tooltip").textContent, "Third");

        mouseLeave(third);
        mouseEnter(second);
        assert.equal(document.body.querySelector(".tooltip").textContent, "Second");
      });

      it("keeps the show delay when an undisplayed tooltip is disposed", () => {
        const disposable = manager.add(element, { title: "First" });
        const second = createElement("bar");
        manager.add(second, { title: "Second" });

        element.click();
        mouseEnter(element);
        assert.equal(document.body.querySelector(".tooltip"), null);
        disposable.dispose();
        mouseEnter(second);
        assert.equal(document.body.querySelector(".tooltip"), null);
        specClock.tick(manager.hoverDefaults.delay.show);
        assert.equal(document.body.querySelector(".tooltip").textContent, "Second");
      });

      it("displays tooltips immediately when hovering over new elements once a tooltip has been displayed once", () => {
        const disposables = new CompositeDisposable();
        const element1 = createElement("foo");
        disposables.add(manager.add(element1, { title: "Title" }));
        const element2 = createElement("bar");
        disposables.add(manager.add(element2, { title: "Title" }));
        const element3 = createElement("baz");
        disposables.add(manager.add(element3, { title: "Title" }));

        hover(element1, () => {});
        assert.equal(document.body.querySelector(".tooltip"), null);

        mouseEnter(element2);
        assert.notEqual(document.body.querySelector(".tooltip"), null);
        mouseLeave(element2);
        specClock.tick(manager.hoverDefaults.delay.hide);
        assert.equal(document.body.querySelector(".tooltip"), null);

        specClock.tick(Tooltip.FOLLOW_THROUGH_DURATION);
        mouseEnter(element3);
        assert.equal(document.body.querySelector(".tooltip"), null);
        specClock.tick(manager.hoverDefaults.delay.show);
        assert.notEqual(document.body.querySelector(".tooltip"), null);

        disposables.dispose();
      });

      it("displays the next tooltip immediately while the previous one is hiding", () => {
        const element1 = createElement("foo");
        const element2 = createElement("bar");
        const disposables = new CompositeDisposable(
          manager.add(element1, { title: "Title 1" }),
          manager.add(element2, { title: "Title 2" }),
        );

        // Clear any follow-through state left by an earlier tooltip before
        // setting up the handoff being tested below.
        mouseEnter(element1);
        specClock.tick(manager.hoverDefaults.delay.show);
        mouseLeave(element1);
        specClock.tick(manager.hoverDefaults.delay.hide);
        specClock.tick(Tooltip.FOLLOW_THROUGH_DURATION);

        mouseEnter(element1);
        specClock.tick(manager.hoverDefaults.delay.show);
        assert.equal(document.body.querySelector(".tooltip").textContent, "Title 1");

        mouseLeave(element1);
        mouseEnter(element2);

        // The handoff is immediate in both directions: the second tooltip
        // shows without waiting for the show delay, and the first goes at
        // once rather than sitting on screen beside it for the hide delay.
        assert.equal(document.body.querySelectorAll(".tooltip").length, 1);
        assert.equal(document.body.querySelector(".tooltip").textContent, "Title 2");

        specClock.tick(manager.hoverDefaults.delay.hide);
        assert.equal(document.body.querySelectorAll(".tooltip").length, 1);
        assert.equal(document.body.querySelector(".tooltip").textContent, "Title 2");

        mouseLeave(element2);
        specClock.tick(manager.hoverDefaults.delay.hide);
        disposables.dispose();
      });

      // Sweeping along a row of status bar items is the case this protects:
      // every handoff falls inside the follow-through window, where the
      // incoming tooltip shows before the outgoing one's hide delay is up.
      it("never leaves two tooltips on screen while moving between neighbours", () => {
        const elements = ["foo", "bar", "baz"].map(createElement);
        const disposables = new CompositeDisposable(
          ...elements.map((element, index) =>
            manager.add(element, { title: `Title ${index + 1}` }),
          ),
        );

        mouseEnter(elements[0]);
        specClock.tick(manager.hoverDefaults.delay.show);

        for (let index = 1; index < elements.length; index++) {
          mouseLeave(elements[index - 1]);
          mouseEnter(elements[index]);
          assert.equal(document.body.querySelectorAll(".tooltip").length, 1);
          assert.equal(document.body.querySelector(".tooltip").textContent, `Title ${index + 1}`);
        }

        mouseLeave(elements[elements.length - 1]);
        specClock.tick(manager.hoverDefaults.delay.hide);
        assert.equal(document.body.querySelectorAll(".tooltip").length, 0);

        disposables.dispose();
      });

      // Core animates nothing; it only marks the shows a theme must not
      // animate, so a swept row of tooltips does not flash a fade per item.
      it("marks a tooltip that takes over from another as a follow-through", () => {
        const element1 = createElement("foo");
        const element2 = createElement("bar");
        const disposables = new CompositeDisposable(
          manager.add(element1, { title: "Title 1" }),
          manager.add(element2, { title: "Title 2" }),
        );

        // Clear any follow-through state left by an earlier tooltip. Advancing
        // the clock alone will not do it: the window is module state that
        // outlives a spec, while the fake clock its timer was scheduled on is
        // reset, so only a fresh cycle can retire it.
        mouseEnter(element1);
        specClock.tick(manager.hoverDefaults.delay.show);
        mouseLeave(element1);
        specClock.tick(manager.hoverDefaults.delay.hide);
        specClock.tick(Tooltip.FOLLOW_THROUGH_DURATION);

        // Nothing has been on screen recently, so this one arrives from nothing.
        mouseEnter(element1);
        specClock.tick(manager.hoverDefaults.delay.show);
        assert.ok(!document.body.querySelector(".tooltip").classList.contains("follow-through"));

        // Sweeping straight on: a continuation of what is already showing.
        mouseLeave(element1);
        mouseEnter(element2);
        assert.ok(document.body.querySelector(".tooltip").classList.contains("follow-through"));

        // The same tooltip entered cold again is an appearance once more, so
        // the mark has to come back off the element it is reused on.
        mouseLeave(element2);
        specClock.tick(manager.hoverDefaults.delay.hide);
        specClock.tick(Tooltip.FOLLOW_THROUGH_DURATION);
        mouseEnter(element2);
        specClock.tick(manager.hoverDefaults.delay.show);
        assert.ok(!document.body.querySelector(".tooltip").classList.contains("follow-through"));

        mouseLeave(element2);
        specClock.tick(manager.hoverDefaults.delay.hide);
        disposables.dispose();
      });

      it("hides the tooltip on keydown events", () => {
        const disposable = manager.add(element, {
          title: "Title",
          trigger: "hover",
        });
        hover(element, function () {
          assert.notEqual(document.body.querySelector(".tooltip"), null);
          window.dispatchEvent(
            new CustomEvent("keydown", {
              bubbles: true,
            }),
          );
          assert.equal(document.body.querySelector(".tooltip"), null);
          disposable.dispose();
        });
      });

      it("cancels pending and visible tooltips on click", () => {
        const disposable = manager.add(element, { title: "Title" });

        mouseEnter(element);
        element.click();
        specClock.tick(manager.hoverDefaults.delay.show);
        assert.equal(document.body.querySelector(".tooltip"), null);

        mouseLeave(element);
        mouseEnter(element);
        assert.equal(document.body.querySelector(".tooltip"), null);
        specClock.tick(manager.hoverDefaults.delay.show);
        assert.notEqual(document.body.querySelector(".tooltip"), null);
        document.body.click();
        assert.equal(document.body.querySelector(".tooltip"), null);
        disposable.dispose();
      });

      it("cancels a tooltip on RMB even when the target intercepts contextmenu", () => {
        const disposable = manager.add(element, { title: "Title" });
        element.addEventListener("contextmenu", (event) => event.stopPropagation());
        mouseEnter(element);
        specClock.tick(manager.hoverDefaults.delay.show);
        assert.notEqual(document.body.querySelector(".tooltip"), null);

        element.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
        );

        assert.equal(document.body.querySelector(".tooltip"), null);
        disposable.dispose();
      });

      // A scroll moves the target out from under a pointer that never moved,
      // and no mouseout follows to say so.
      it("hides the tooltip when a scroll moves the target", () => {
        const disposable = manager.add(element, {
          title: "Title",
          trigger: "hover",
        });
        hover(element, function () {
          assert.notEqual(document.body.querySelector(".tooltip"), null);
          element.style.position = "relative";
          element.style.top = "40px";
          scroll(element);
          assert.equal(document.body.querySelector(".tooltip"), null);
          disposable.dispose();
        });
      });

      it("keeps the tooltip when a scroll leaves the target where it was", () => {
        const disposable = manager.add(element, {
          title: "Title",
          trigger: "hover",
        });
        hover(element, function () {
          assert.notEqual(document.body.querySelector(".tooltip"), null);
          scroll(element);
          assert.notEqual(document.body.querySelector(".tooltip"), null);
          disposable.dispose();
        });
      });
    });

    describe("when the trigger is 'manual'", () => {
      it("keeps the normal tooltip class alongside several supplied classes", (t) => {
        const disposable = manager.add(element, {
          title: "Title",
          trigger: "manual",
          class: "  compact\tcustom-title\ncompact ",
        });
        t.after(() => disposable.dispose());
        const tip = document.querySelector(".tooltip.compact.custom-title");
        assert.ok(tip);
        assert.equal(tip.textContent, "Title");
        disposable.dispose();
        assert.equal(tip.isConnected, false);
      });

      it("creates a tooltip immediately and hides it on click", () => {
        const disposable = manager.add(element, {
          title: "Title",
          trigger: "manual",
        });
        assert.equal(document.body.querySelector(".tooltip").textContent, "Title");
        document.body.click();
        assert.equal(document.body.querySelector(".tooltip"), null);
        disposable.dispose();
        assert.equal(document.body.querySelector(".tooltip"), null);
      });
    });

    describe("when the trigger is 'click'", () => {
      it("shows and hides the tooltip when the target element is clicked", () => {
        manager.add(element, { title: "Title", trigger: "click" });
        assert.equal(document.body.querySelector(".tooltip"), null);
        element.click();
        assert.notEqual(document.body.querySelector(".tooltip"), null);
        element.click();
        assert.equal(document.body.querySelector(".tooltip"), null);

        // Any click outside the trigger hides the tooltip, including a click
        // inside the tooltip itself.
        element.click();
        assert.notEqual(document.body.querySelector(".tooltip"), null);
        document.body.querySelector(".tooltip").click();
        assert.equal(document.body.querySelector(".tooltip"), null);
        element.click();
        assert.notEqual(document.body.querySelector(".tooltip"), null);
        document.body.click();
        assert.equal(document.body.querySelector(".tooltip"), null);

        // Tooltip can show again after hiding due to clicking outside of the tooltip
        element.click();
        assert.notEqual(document.body.querySelector(".tooltip"), null);
        element.click();
        assert.equal(document.body.querySelector(".tooltip"), null);
      });
    });

    it("does not hide the tooltip on keyboard input", () => {
      manager.add(element, { title: "Title", trigger: "click" });
      element.click();
      assert.notEqual(document.body.querySelector(".tooltip"), null);
      window.dispatchEvent(
        new CustomEvent("keydown", {
          bubbles: true,
        }),
      );
      assert.notEqual(document.body.querySelector(".tooltip"), null);
      // click again to hide the tooltip because otherwise state leaks
      // into other tests.
      element.click();
    });

    // Only a tooltip the pointer opened is retired by the target scrolling out
    // from under it. A manual tooltip stands until it is disposed, and nothing
    // would bring it back.
    it("does not hide a manually triggered tooltip when a scroll moves the target", () => {
      const disposable = manager.add(element, {
        title: "Title",
        trigger: "manual",
      });
      assert.notEqual(document.body.querySelector(".tooltip"), null);
      element.style.position = "relative";
      element.style.top = "40px";
      scroll(element);
      assert.notEqual(document.body.querySelector(".tooltip"), null);
      disposable.dispose();
    });

    it("allows a custom item to be specified for the content of the tooltip", () => {
      const tooltipElement = document.createElement("div");
      manager.add(element, { item: { element: tooltipElement } });
      hover(element, () => assert.notEqual(tooltipElement.closest(".tooltip"), null));
    });

    it("allows a custom class to be specified for the tooltip", () => {
      manager.add(element, { title: "Title", class: "custom-tooltip-class" });
      hover(element, () =>
        assert.equal(
          document.body.querySelector(".tooltip").classList.contains("custom-tooltip-class"),
          true,
        ),
      );
    });

    it("allows jQuery elements to be passed as the target", () => {
      const element2 = document.createElement("div");
      globalThis.attachToDOM(element2);

      const fakeJqueryWrapper = {
        0: element,
        1: element2,
        length: 2,
        jquery: "any-version",
      };
      const disposable = manager.add(fakeJqueryWrapper, { title: "Title" });

      hover(element, () =>
        assert.equal(document.body.querySelector(".tooltip").textContent, "Title"),
      );
      assert.equal(document.body.querySelector(".tooltip"), null);
      hover(element2, () =>
        assert.equal(document.body.querySelector(".tooltip").textContent, "Title"),
      );
      assert.equal(document.body.querySelector(".tooltip"), null);

      disposable.dispose();

      hover(element, () => assert.equal(document.body.querySelector(".tooltip"), null));
      hover(element2, () => assert.equal(document.body.querySelector(".tooltip"), null));
    });

    describe("when a keyBindingCommand is specified", () => {
      describe("when a title is specified", () => {
        it("appends the key binding corresponding to the command to the title", () => {
          lumine.keymaps.add("test", {
            ".foo": { "ctrl-x ctrl-y": "test-command" },
            ".bar": { "ctrl-x ctrl-z": "test-command" },
          });

          manager.add(element, {
            title: "Title",
            keyBindingCommand: "test-command",
          });

          hover(element, function () {
            const tooltipElement = document.body.querySelector(".tooltip");
            assert.equal(tooltipElement.textContent, `Title ${ctrlX} ${ctrlY}`);
          });
        });
      });

      describe("when no title is specified", () => {
        it("shows the key binding corresponding to the command alone", () => {
          lumine.keymaps.add("test", {
            ".foo": { "ctrl-x ctrl-y": "test-command" },
          });

          manager.add(element, { keyBindingCommand: "test-command" });

          hover(element, function () {
            const tooltipElement = document.body.querySelector(".tooltip");
            assert.equal(tooltipElement.textContent, `${ctrlX} ${ctrlY}`);
          });
        });
      });

      describe("when the title is a function", () => {
        it("calls the function and appends the key binding to the result", () => {
          lumine.keymaps.add("test", {
            ".foo": { "ctrl-x ctrl-y": "test-command" },
          });

          manager.add(element, {
            title: () => "Title",
            keyBindingCommand: "test-command",
          });

          hover(element, function () {
            const tooltipElement = document.body.querySelector(".tooltip");
            assert.equal(tooltipElement.textContent, `Title ${ctrlX} ${ctrlY}`);
          });
        });

        it("calls the function without appending anything when no key binding is found", () => {
          manager.add(element, {
            title: () => "Title",
            keyBindingCommand: "test-command",
          });

          hover(element, function () {
            const tooltipElement = document.body.querySelector(".tooltip");
            assert.equal(tooltipElement.textContent, "Title");
          });
        });
      });

      describe("when the keymap changes after the tooltip is registered", () => {
        it("shows the updated key binding when a string title is specified", () => {
          const initialKeymap = lumine.keymaps.add("initial", {
            ".foo": { "ctrl-x ctrl-z": "test-command" },
          });

          manager.add(element, {
            title: "Title",
            keyBindingCommand: "test-command",
          });

          initialKeymap.dispose();
          lumine.keymaps.add("test", {
            ".foo": { "ctrl-x ctrl-y": "test-command" },
          });

          hover(element, function () {
            const tooltipElement = document.body.querySelector(".tooltip");
            assert.equal(tooltipElement.textContent, `Title ${ctrlX} ${ctrlY}`);
          });
        });

        it("shows the updated key binding when no title is specified", () => {
          const initialKeymap = lumine.keymaps.add("initial", {
            ".foo": { "ctrl-x ctrl-z": "test-command" },
          });

          manager.add(element, { keyBindingCommand: "test-command" });

          initialKeymap.dispose();
          lumine.keymaps.add("test", {
            ".foo": { "ctrl-x ctrl-y": "test-command" },
          });

          hover(element, function () {
            const tooltipElement = document.body.querySelector(".tooltip");
            assert.equal(tooltipElement.textContent, `${ctrlX} ${ctrlY}`);
          });
        });

        it("shows the updated key binding when the title is a function", () => {
          const initialKeymap = lumine.keymaps.add("initial", {
            ".foo": { "ctrl-x ctrl-z": "test-command" },
          });

          manager.add(element, {
            title: () => "Title",
            keyBindingCommand: "test-command",
          });

          initialKeymap.dispose();
          lumine.keymaps.add("test", {
            ".foo": { "ctrl-x ctrl-y": "test-command" },
          });

          hover(element, function () {
            const tooltipElement = document.body.querySelector(".tooltip");
            assert.equal(tooltipElement.textContent, `Title ${ctrlX} ${ctrlY}`);
          });
        });
      });

      describe("when a keyBindingTarget is specified", () => {
        it("looks up the key binding relative to the target", () => {
          lumine.keymaps.add("test", {
            ".bar": { "ctrl-x ctrl-z": "test-command" },
            ".foo": { "ctrl-x ctrl-y": "test-command" },
          });

          manager.add(element, {
            keyBindingCommand: "test-command",
            keyBindingTarget: element,
          });

          hover(element, function () {
            const tooltipElement = document.body.querySelector(".tooltip");
            assert.equal(tooltipElement.textContent, `${ctrlX} ${ctrlY}`);
          });
        });

        it("does not display the keybinding if there is nothing mapped to the specified keyBindingCommand", () => {
          manager.add(element, {
            title: "A Title",
            keyBindingCommand: "test-command",
            keyBindingTarget: element,
          });

          hover(element, function () {
            const tooltipElement = document.body.querySelector(".tooltip");
            assert.equal(tooltipElement.textContent, "A Title");
          });
        });
      });
    });

    describe("::addComposite(target, entries)", () => {
      it("renders each tooltip entry on a separate line", () => {
        lumine.keymaps.add("test", {
          ".foo": {
            "ctrl-x": "sticky-command",
            "ctrl-y": "picker-command",
          },
        });

        manager.addComposite(element, [
          { title: "Column selection" },
          {
            title: "Toggle sticky mode",
            keyBindingExtra: "LMB",
            keyBindingCommand: "sticky-command",
          },
          { title: "Toggle picker mode", keyBindingCommand: "picker-command" },
        ]);

        hover(element, function () {
          assert.notEqual(document.body.querySelector(".tooltip-composite"), null);
          const rows = document.body.querySelectorAll(".tooltip-composite-item");
          assert.equal(rows.length, 3);
          assert.equal(rows[0].textContent, "Column selection");
          assert.equal(rows[0].classList.contains("has-key-binding"), false);
          assert.equal(rows[1].textContent, `Toggle sticky mode LMB ${ctrlX}`);
          assert.equal(rows[1].classList.contains("has-key-binding"), true);
          assert.notEqual(rows[1].querySelector(".key-bindings"), null);
          assert.equal(rows[1].querySelectorAll(".keystroke").length, 2);
          assert.equal(rows[2].textContent, `Toggle picker mode ${ctrlY}`);
          assert.equal(rows[2].classList.contains("has-key-binding"), true);
        });
      });

      it("composes multiline hints without key bindings", () => {
        manager.addComposite(element, [{ title: "First hint" }, { title: () => "Second hint" }]);

        hover(element, function () {
          const rows = document.body.querySelectorAll(".tooltip-composite-item");
          assert.deepEqual(
            Array.from(rows, (row) => row.textContent),
            ["First hint", "Second hint"],
          );
          assert.equal(document.body.querySelector(".key-bindings"), null);
        });
      });

      it("resolves platform modifiers in extra key bindings", () => {
        manager.addComposite(element, [
          { title: "More actions", keyBindingExtra: "cmdorctrl+RMB" },
          { title: "Shift action", keyBindingExtra: "Shift+LMB" },
        ]);

        hover(element, function () {
          const keystrokes = Array.from(
            document.body.querySelectorAll(".keystroke"),
            (element) => element.textContent,
          );
          assert.deepEqual(keystrokes, [mac ? "⌘RMB" : "Ctrl+RMB", mac ? "⇧LMB" : "Shift+LMB"]);
        });
      });

      it("requires at least one entry", () => {
        assert.throws(() => manager.addComposite(element, []), {
          message: "`entries` must be a non-empty array of tooltip options.",
        });
      });
    });

    describe("when .dispose() is called on the returned disposable", () => {
      it("no longer displays the tooltip on hover", () => {
        const disposable = manager.add(element, { title: "Title" });

        hover(element, () =>
          assert.equal(document.body.querySelector(".tooltip").textContent, "Title"),
        );

        disposable.dispose();

        hover(element, () => assert.equal(document.body.querySelector(".tooltip"), null));
      });
    });

    describe("when the window is resized", () => {
      it("hides the tooltips", () => {
        const disposable = manager.add(element, { title: "Title" });
        hover(element, function () {
          assert.notEqual(document.body.querySelector(".tooltip"), null);
          window.dispatchEvent(new CustomEvent("resize"));
          assert.equal(document.body.querySelector(".tooltip"), null);
          disposable.dispose();
        });
      });
    });

    describe("findTooltips", () => {
      it("adds and remove tooltips correctly", () => {
        assert.equal(manager.findTooltips(element).length, 0);
        const disposable1 = manager.add(element, { title: "elem1" });
        assert.equal(manager.findTooltips(element).length, 1);
        const disposable2 = manager.add(element, { title: "elem2" });
        assert.equal(manager.findTooltips(element).length, 2);
        disposable1.dispose();
        assert.equal(manager.findTooltips(element).length, 1);
        disposable2.dispose();
        assert.equal(manager.findTooltips(element).length, 0);
      });

      it("lets us hide tooltips programmatically", () => {
        const disposable = manager.add(element, { title: "Title" });
        hover(element, function () {
          assert.notEqual(document.body.querySelector(".tooltip"), null);
          manager.findTooltips(element)[0].hide();
          assert.equal(document.body.querySelector(".tooltip"), null);
          disposable.dispose();
        });
      });
    });
  });
});

function createElement(className) {
  const el = document.createElement("div");
  el.classList.add(className);
  globalThis.attachToDOM(el);
  return el;
}

function mouseEnter(element) {
  element.dispatchEvent(new CustomEvent("mouseenter", { bubbles: false }));
  element.dispatchEvent(new CustomEvent("mouseover", { bubbles: true }));
}

function mouseLeave(element) {
  element.dispatchEvent(new CustomEvent("mouseleave", { bubbles: false }));
  element.dispatchEvent(new CustomEvent("mouseout", { bubbles: true }));
}

// A scroll event never bubbles, so this only reaches a listener that captures.
function scroll(element) {
  element.dispatchEvent(new CustomEvent("scroll", { bubbles: false }));
}
