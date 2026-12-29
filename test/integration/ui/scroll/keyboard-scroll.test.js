const { describe, beforeEach, afterEach, it } = require("node:test");
const enableScrollMotion = require("../../../../spec/helpers/enable-scroll-motion");
const assert = require("node:assert/strict");
const TextEditor = require("../../../../src/editor/text-editor");

describe("Keyboard scrolling", () => {
  const FRAME = 1000 / 60;
  const wheelScrollMultiplier = 0.3;
  const editors = [];

  beforeEach((t) => enableScrollMotion(t));

  afterEach(() => {
    for (const editor of editors) editor.destroy();
    editors.length = 0;
  });

  function buildSmoothComponent({ text, height, width, ...options }) {
    const editor = new TextEditor({
      autoHeight: false,
      smoothScrolling: true,
      wheelScrollMultiplier,
      ...options,
    });
    editors.push(editor);
    editor.setText(text);
    const element = editor.getElement();
    element.setUpdatedSynchronously(false);
    element.style.cssText = `width:${width}px;height:${height}px;--scrollbar-size-editor:10px`;
    attachToDOM(element);
    const component = element.getComponent();
    const animator = component.scrollAnimator;
    animator.raf = () => 1;
    animator.caf = () => {};
    animator.now = () => animator.lastUpdateTime ?? 0;
    return { component, element, editor, animator };
  }

  function lineNodeForScreenRow(component, row) {
    const line = component.renderedScreenLineForRow(row);
    return component.lineComponentsByScreenLineId.get(line.id).element;
  }

  function driveAnimationToCompletion(component) {
    const animator = component.scrollAnimator;
    for (let frame = 0; animator.isAnimating() && frame < 1000; frame++) animator.advance(FRAME);
    assert.equal(animator.isAnimating(), false);
  }

  function advanceFrames(animator, milliseconds) {
    while (milliseconds > 0) {
      const elapsed = Math.min(16, milliseconds);
      animator.advance(elapsed);
      milliseconds -= elapsed;
    }
  }

  function buildPageEditor(params = {}) {
    const { editor, component, element, animator } = buildSmoothComponent({
      text: "example\n".repeat(800),
      height: 600,
      width: 360,
      ...params,
    });
    editor.setCursorScreenPosition([400, 2], { mode: "center" });
    component.updateSync();
    const start = component.getScrollTop();
    function page(key, repeat = false, shiftKey = false) {
      const event = new KeyboardEvent("keydown", {
        key,
        code: key,
        altKey: true,
        repeat,
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      component.getHiddenInput().dispatchEvent(event);
      component.updateSync();
    }
    function release(key) {
      component.getHiddenInput().dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
    }
    return { editor, component, element, animator, start, page, release };
  }

  it("replays a released chord prefix as one tap after the keymap timeout", () => {
    const { component, animator, start, page, release } = buildPageEditor();
    const binding = lumine.keymaps.add(
      "page-chord",
      {
        "lumine-text-editor:not([mini])": { "alt-pagedown x": "core:move-right" },
      },
      1000,
    );
    try {
      page("PageDown");
      release("PageDown");
      release("Alt");
      assert.equal(animator.isAnimating(), false);
      assert.ok(lumine.keymaps.pendingPartialMatches);
      lumine.keymaps.terminatePendingState(true);
      advanceFrames(animator, 1000);
      assert.ok(Math.round(Math.abs(component.getScrollTop() - (start + 150)) * 10000000) <= 5);
      assert.equal(animator.isAnimating(), false);
    } finally {
      lumine.keymaps.cancelPendingState();
      lumine.keymaps.clearQueuedKeystrokes();
      binding.dispose();
    }
  });

  for (const smoothScrolling of [true, false]) {
    it(`keeps a shifted repeat out of an unrelated binding with smoothScrolling=${smoothScrolling}`, () => {
      const { component, editor, animator, start, page, release } = buildPageEditor({
        smoothScrolling,
      });
      const binding = lumine.keymaps.add(
        "unrelated-shift",
        {
          "lumine-text-editor:not([mini])": { "alt-shift-pagedown": "core:move-right" },
        },
        1000,
      );
      try {
        page("PageDown");
        advanceFrames(animator, 200);
        component.getHiddenInput().dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Shift",
            altKey: true,
            shiftKey: true,
            bubbles: true,
          }),
        );
        page("PageDown", true, true);
        advanceFrames(animator, 100);
        assert.deepEqual(editor.getCursorScreenPosition().toArray(), [400, 2]);
        assert.ok(
          Math.round(
            Math.abs(component.getScrollTop() - (start + (smoothScrolling ? 225 : 187.5))) *
              10000000,
          ) <= 5,
        );
        release("PageDown");
        page("PageDown", false, true);
        assert.deepEqual(editor.getCursorScreenPosition().toArray(), [400, 3]);
      } finally {
        binding.dispose();
      }
    });
  }

  it("adds steps bound to different physical keys when both scroll down", () => {
    const { component, animator, start } = buildPageEditor();
    const binding = lumine.keymaps.add(
      "two-page-keys",
      {
        "lumine-text-editor:not([mini])": {
          "ctrl-f8": "editor:scroll-down",
          "ctrl-f9": "editor:scroll-down-precisely",
        },
      },
      1000,
    );
    const tap = (key) => {
      for (const type of ["keydown", "keyup"])
        component.getHiddenInput().dispatchEvent(
          new KeyboardEvent(type, {
            key,
            code: key,
            ctrlKey: true,
            cancelable: true,
            bubbles: true,
          }),
        );
    };
    try {
      tap("F8");
      advanceFrames(animator, 60);
      tap("F9");
      advanceFrames(animator, 90);
      assert.ok(Math.round(Math.abs(component.getScrollTop() - (start + 150)) * 10000000) <= 5);
      advanceFrames(animator, 150);
      assert.ok(Math.round(Math.abs(component.getScrollTop() - (start + 187.5)) * 10000000) <= 5);
      assert.equal(animator.isAnimating(), false);
    } finally {
      binding.dispose();
    }
  });

  for (const released of [false, true]) {
    it(`lets wheel input supersede a queued page command with released=${released}`, async () => {
      const { editor, component, animator, start, page, release } = buildPageEditor();
      require("../../../../src/editor/input/input-queue")(editor, () => Promise.resolve());
      page("PageDown");
      if (released) release("PageDown");
      component.didMouseWheel({ deltaY: 90, preventDefault() {} });
      await editor.whenPendingTextInputSettled();
      advanceFrames(animator, 400);
      assert.ok(Math.abs(component.getScrollTop() - (start + 90 * wheelScrollMultiplier)) <= 1);
      assert.equal(animator.isAnimating(), false);
      if (!released) release("PageDown");
      page("PageDown");
      release("PageDown");
      advanceFrames(animator, 150);
      assert.ok(
        Math.abs(component.getScrollTop() - (start + 90 * wheelScrollMultiplier + 150)) <= 1,
      );
    });
  }

  for (const [key, direction, shift, distance] of [
    ["PageUp", -1, false, 150],
    ["PageDown", 1, false, 150],
    ["PageUp", -1, true, 37.5],
    ["PageDown", 1, true, 37.5],
  ]) {
    const shortcut = `Alt+${shift ? "Shift+" : ""}${key}`;
    it(`scrolls ${distance}px in 150 ms for a ${shortcut} tap in a 600px editor`, () => {
      const { editor, component, animator, start, page, release } = buildPageEditor();
      page(key, false, shift);
      if (shift) release("Shift");
      release(key);
      advanceFrames(animator, 75);
      const progress = direction * (component.getScrollTop() - start);
      assert.ok(Math.round(Math.abs(progress - distance / 2) * 10000000) <= 5);
      advanceFrames(animator, 75);
      assert.equal(animator.isAnimating(), false);
      assert.ok(
        Math.round(
          Math.abs(component.getScrollTop() - (start + direction * distance)) * 10000000,
        ) <= 5,
      );
      assert.equal(editor.getCommandScrollDistance(), 0.25);
      assert.deepEqual(editor.getCursorScreenPosition().toArray(), [400, 2]);
    });

    for (const hz of [60, 120]) {
      it(`holds ${shortcut} at constant speed at ${hz} Hz without a tail`, () => {
        const { editor, component, element, animator, start, page, release } = buildPageEditor();
        const speed = distance / 0.15;
        let starts = 0;
        element.onDidStartScrollAnimation(() => starts++);
        page(key, false, shift);
        for (let frame = 1; frame <= hz; frame++) {
          // Neither the initial delay nor a burst of repeats changes the frame delta.
          if (frame > hz / 2 && frame % 7 === 0) {
            page(key, true, shift);
            page(key, true, shift);
          }
          animator.advance(1000 / hz);
          assert.ok(
            Math.round(
              Math.abs(component.getScrollTop() - (start + (direction * speed * frame) / hz)) *
                10000000,
            ) <= 5,
          );
          if (frame > hz / 2 && frame % 5 === 0) page(key, true, shift);
        }
        assert.equal(starts, 1);
        assert.equal(element.querySelector(".pinned-cursor-line"), null);
        assert.deepEqual(editor.getCursorScreenPosition().toArray(), [400, 2]);
        release(key);
        assert.equal(animator.isAnimating(), false);
        animator.advance(1000);
        assert.ok(Math.abs(component.getScrollTop() - (start + direction * speed)) <= 1);
      });
    }
  }

  for (const modifier of ["Control", "Escape"]) {
    it(`keeps Page Down claimed after ${modifier} interrupts a precise hold`, () => {
      const { editor, component, animator, start, page, release } = buildPageEditor();
      const input = component.getHiddenInput();
      page("PageDown", false, true);
      advanceFrames(animator, 200);
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: modifier,
          altKey: true,
          ctrlKey: modifier === "Control",
          shiftKey: true,
          bubbles: true,
        }),
      );
      release(modifier);
      release("Alt");
      for (const shiftKey of [true, false]) {
        input.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "PageDown",
            code: "PageDown",
            shiftKey,
            repeat: true,
            cancelable: true,
            bubbles: true,
          }),
        );
        component.updateSync();
        assert.equal(editor.getLastSelection().isEmpty(), true);
        assert.deepEqual(editor.getCursorScreenPosition().toArray(), [400, 2]);
        assert.ok(Math.abs(component.getScrollTop() - (start + 50)) <= 1);
      }
      release("PageDown");
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "PageDown", code: "PageDown", bubbles: true }),
      );
      assert.ok(editor.getCursorScreenPosition().row > 400);
    });
  }

  it("leaves repeats alone when another command owns Alt+Page Down", () => {
    const { component, editor, page, release } = buildPageEditor();
    const binding = lumine.keymaps.add(
      "other-binding",
      {
        "lumine-text-editor:not([mini])": { "alt-pagedown": "core:move-right" },
      },
      1000,
    );
    try {
      page("PageDown");
      assert.equal(editor.getCursorScreenPosition().column, 3);
      release("Alt");
      component.getHiddenInput().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "PageDown",
          code: "PageDown",
          repeat: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      assert.ok(editor.getCursorScreenPosition().row > 400);
    } finally {
      binding.dispose();
    }
  });

  for (const shift of [false, true]) {
    it(`keeps the remapped command speed with initial Shift=${shift} and toggles relative to it`, () => {
      const { component, animator, start, page, release } = buildPageEditor();
      const binding = lumine.keymaps.add(
        "alternate-page-binding",
        {
          "lumine-text-editor:not([mini])": {
            "alt-pagedown": "editor:scroll-down-precisely",
            "alt-shift-pagedown": "editor:scroll-down",
          },
        },
        1000,
      );
      const step = shift ? 150 : 37.5;
      const alternate = shift ? 37.5 : 150;
      const setShift = (pressed) =>
        component.getHiddenInput().dispatchEvent(
          new KeyboardEvent(pressed ? "keydown" : "keyup", {
            key: "Shift",
            shiftKey: pressed,
            altKey: true,
            bubbles: true,
          }),
        );
      try {
        page("PageDown", false, shift);
        advanceFrames(animator, 300);
        assert.ok(
          Math.round(Math.abs(component.getScrollTop() - (start + 2 * step)) * 10000000) <= 5,
        );
        setShift(!shift);
        page("PageDown", true, !shift);
        advanceFrames(animator, 150);
        assert.ok(
          Math.round(
            Math.abs(component.getScrollTop() - (start + 2 * step + alternate)) * 10000000,
          ) <= 5,
        );
        setShift(shift);
        advanceFrames(animator, 150);
        assert.ok(
          Math.round(
            Math.abs(component.getScrollTop() - (start + 3 * step + alternate)) * 10000000,
          ) <= 5,
        );
        release("PageDown");
        assert.equal(animator.isAnimating(), false);
      } finally {
        binding.dispose();
      }
    });
  }

  for (const key of ["ArrowDown", "PageDown"]) {
    it(`drops a queued ${key} when the element changes models`, async () => {
      const { editor, component, element, animator } = buildPageEditor();
      const replacement = new TextEditor({ autoHeight: false });
      replacement.setText("replacement\n".repeat(100));
      replacement.setCursorScreenPosition([10, 2]);
      editors.push(replacement);
      require("../../../../src/editor/input/input-queue")(editor, () => Promise.resolve());
      component.getHiddenInput().dispatchEvent(
        new KeyboardEvent("keydown", {
          key,
          code: key,
          altKey: key === "PageDown",
          cancelable: true,
          bubbles: true,
        }),
      );
      element.setModel(replacement);
      await editor.whenPendingTextInputSettled();
      component.updateSync();
      assert.equal(animator.isAnimating(), false);
      assert.deepEqual(replacement.getCursorScreenPosition().toArray(), [10, 2]);
      assert.deepEqual(editor.getCursorScreenPosition().toArray(), [400, 2]);
    });
  }

  for (const when of ["last frame", "end"]) {
    it(`honors a new step from the ${when} observer of the preceding step`, async () => {
      const { component, animator, element, start } = buildPageEditor();
      const next = () => {
        if (component.getScrollTop() < start + 149.99) return;
        subscription.dispose();
        lumine.commands.dispatch(element, "editor:scroll-down");
      };
      const subscription =
        when === "last frame"
          ? element.onDidChangeScrollTop(next)
          : element.onDidEndScrollAnimation(next);
      await lumine.commands.dispatch(element, "editor:scroll-down");
      advanceFrames(animator, 320);
      assert.ok(Math.round(Math.abs(component.getScrollTop() - (start + 300)) * 10000000) <= 5);
      assert.equal(animator.isAnimating(), false);
    });
  }

  it("keeps a reversal started by an end observer under keyboard control", () => {
    const { component, animator, element, page, release } = buildPageEditor();
    const sub = element.onDidEndScrollAnimation(() => {
      sub.dispose();
      page("PageUp");
    });
    page("PageDown");
    release("PageDown");
    advanceFrames(animator, 400);
    const top = component.getScrollTop();
    release("PageUp");
    assert.equal(animator.isAnimating(), false);
    advanceFrames(animator, 100);
    assert.equal(component.getScrollTop(), top);
  });

  it("tracks a precise command bound to a different physical key until its modifier is released", () => {
    const { component, element, animator, start } = buildPageEditor();
    const binding = lumine.keymaps.add(
      "custom-precision",
      {
        "lumine-text-editor:not([mini])": { "ctrl-f8": "editor:scroll-down-precisely" },
      },
      1000,
    );
    const send = (type, key, extra = {}) =>
      component.getHiddenInput().dispatchEvent(
        new KeyboardEvent(type, {
          key,
          code: key,
          ctrlKey: true,
          cancelable: true,
          bubbles: true,
          ...extra,
        }),
      );
    try {
      let starts = 0;
      element.onDidStartScrollAnimation(() => starts++);
      send("keydown", "F8");
      advanceFrames(animator, 300);
      assert.ok(Math.round(Math.abs(component.getScrollTop() - (start + 75)) * 10000000) <= 5);
      send("keydown", "F8", { repeat: true });
      send("keydown", "Shift", { shiftKey: true });
      advanceFrames(animator, 150);
      assert.ok(Math.round(Math.abs(component.getScrollTop() - (start + 225)) * 10000000) <= 5);
      send("keyup", "Control", { ctrlKey: false });
      assert.equal(animator.isAnimating(), false);
      assert.equal(starts, 1);
      send("keyup", "F8", { ctrlKey: false });
    } finally {
      binding.dispose();
    }
  });

  it("uses the same linear speed for a fractional tap and a hold without any repeats", () => {
    const { component, animator, page, release, start } = buildPageEditor({
      commandScrollDistance: 0.125,
      commandScrollDuration: 250,
    });
    page("PageDown");
    release("PageDown");
    for (let frame = 1; frame <= 10; frame++) {
      animator.advance(25);
      assert.ok(
        Math.round(Math.abs(component.getScrollTop() - (start + 7.5 * frame)) * 10000000) <= 5,
      );
    }
    assert.equal(animator.isAnimating(), false);
    page("PageDown");
    for (let frame = 1; frame <= 32; frame++) {
      animator.advance(25);
      assert.ok(
        Math.round(Math.abs(component.getScrollTop() - (start + 75 + 7.5 * frame)) * 10000000) <= 5,
      );
    }
    release("Alt");
    assert.equal(animator.isAnimating(), false);
    assert.ok(Math.abs(component.getScrollTop() - (start + 315)) <= 1);
  });

  it("keeps the original pace through a frame crossing the first step and a late repeat", () => {
    const { component, animator, start, page, release } = buildPageEditor({
      commandScrollDistance: 0.125,
      commandScrollDuration: 250,
    });
    page("PageUp");
    advanceFrames(animator, 241);
    animator.advance(26);
    assert.ok(Math.round(Math.abs(start - component.getScrollTop() - 80.1) * 10000000) <= 5);
    advanceFrames(animator, 233);
    page("PageUp", true);
    animator.advance(17);
    release("PageUp");
    assert.ok(Math.round(Math.abs(start - component.getScrollTop() - 155.1) * 10000000) <= 5);
    assert.equal(animator.isAnimating(), false);
  });

  it("uses the configured time per step for both modes and releases exactly at a step boundary", () => {
    const { component, animator, page, release, start } = buildPageEditor({
      commandScrollDuration: 400,
      commandScrollDistance: 1,
    });
    page("PageUp");
    advanceFrames(animator, 100);
    assert.ok(Math.abs(component.getScrollTop() - (start - 150)) <= 1);
    release("Alt");
    advanceFrames(animator, 500);
    assert.ok(Math.abs(component.getScrollTop() - (start - 600)) <= 1);
    assert.equal(animator.isAnimating(), false);
    page("PageDown");
    advanceFrames(animator, 400);
    release("PageDown");
    assert.equal(animator.isAnimating(), false);
    assert.ok(Math.abs(component.getScrollTop() - start) <= 1);
  });

  it("runs a programmatic scroll command for exactly one linear step", async () => {
    const { element, component, animator, start } = buildPageEditor();
    await lumine.commands.dispatch(element, "editor:scroll-down");
    advanceFrames(animator, 75);
    assert.ok(Math.abs(component.getScrollTop() - (start + 75)) <= 1);
    advanceFrames(animator, 75);
    assert.ok(Math.abs(component.getScrollTop() - (start + 150)) <= 1);
    assert.equal(animator.isAnimating(), false);
  });

  it("switches precision during a hold without restarting or changing the normal step", () => {
    const { editor, component, animator, start, page, release } = buildPageEditor();
    page("PageDown");
    advanceFrames(animator, 200);
    const input = component.getHiddenInput();
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Shift", shiftKey: true, altKey: true, bubbles: true }),
    );
    page("PageDown", true, true);
    advanceFrames(animator, 100);
    assert.ok(Math.round(Math.abs(component.getScrollTop() - (start + 225)) * 10000000) <= 5);
    release("Shift");
    advanceFrames(animator, 100);
    assert.ok(Math.round(Math.abs(component.getScrollTop() - (start + 325)) * 10000000) <= 5);
    release("PageDown");
    assert.equal(animator.isAnimating(), false);
    assert.equal(editor.getCommandScrollDistance(), 0.25);
  });

  it("uses a quarter of a configured step for precise commands without a keyboard event", async () => {
    const { editor, element, component, animator, start } = buildPageEditor({
      commandScrollDistance: 0.4,
    });
    await lumine.commands.dispatch(element, "editor:scroll-down-precisely");
    advanceFrames(animator, 150);
    assert.ok(Math.abs(component.getScrollTop() - (start + 60)) <= 1);
    await lumine.commands.dispatch(element, "editor:scroll-up-precisely");
    advanceFrames(animator, 150);
    assert.ok(Math.abs(component.getScrollTop() - start) <= 1);
    assert.equal(editor.getCommandScrollDistance(), 0.4);
  });

  it("preserves one precise tap released while the previous command is still queued", async () => {
    const { editor, component, animator, start, page, release } = buildPageEditor();
    require("../../../../src/editor/input/input-queue")(editor, () => Promise.resolve());
    page("PageDown", false, true);
    page("PageDown", true, true);
    release("PageDown");
    await editor.whenPendingTextInputSettled();
    advanceFrames(animator, 500);
    assert.equal(animator.isAnimating(), false);
    assert.ok(Math.abs(component.getScrollTop() - (start + 37.5)) <= 1);
  });

  for (const precise of [false, true]) {
    it(`finishes both rapid ${precise ? "precise" : "normal"} taps in the same direction`, () => {
      const { component, element, animator, start, page, release } = buildPageEditor();
      const distance = precise ? 37.5 : 150;
      let starts = 0;
      element.onDidStartScrollAnimation(() => starts++);
      page("PageDown", false, precise);
      release("PageDown");
      advanceFrames(animator, 60);
      page("PageDown", false, precise);
      release("PageDown");
      advanceFrames(animator, 90);
      assert.ok(
        Math.round(Math.abs(component.getScrollTop() - (start + distance)) * 10000000) <= 5,
      );
      advanceFrames(animator, 150);
      assert.ok(
        Math.round(Math.abs(component.getScrollTop() - (start + 2 * distance)) * 10000000) <= 5,
      );
      assert.equal(starts, 1);
      assert.equal(animator.isAnimating(), false);
    });

    it(`ignores Page Down repeats after releasing Alt with Shift=${precise} until keyup`, () => {
      const { editor, component, animator, page, release } = buildPageEditor();
      page("PageDown", false, precise);
      advanceFrames(animator, 200);
      release("Alt");
      const top = component.getScrollTop();
      const sendPage = (repeat) => {
        component.getHiddenInput().dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "PageDown",
            code: "PageDown",
            repeat,
            shiftKey: precise,
            bubbles: true,
            cancelable: true,
          }),
        );
        component.updateSync();
      };
      sendPage(true);
      sendPage(true);
      assert.deepEqual(editor.getCursorScreenPosition().toArray(), [400, 2]);
      assert.equal(editor.getLastSelection().isEmpty(), true);
      assert.equal(component.getScrollTop(), top);
      release("PageDown");
      sendPage(false);
      assert.ok(editor.getCursorScreenPosition().row > 400);
      assert.equal(editor.getLastSelection().isEmpty(), !precise);
    });
  }

  it("keeps the speed of each tap across a change in precision", () => {
    const { component, animator, start, page, release } = buildPageEditor();
    page("PageUp");
    release("PageUp");
    advanceFrames(animator, 85);
    page("PageUp", false, true);
    release("Shift");
    release("PageUp");
    advanceFrames(animator, 100);
    assert.ok(
      Math.round(Math.abs(start - component.getScrollTop() - (150 + 35 * 0.25)) * 10000000) <= 5,
    );
    driveAnimationToCompletion(component);
    assert.ok(Math.round(Math.abs(start - component.getScrollTop() - 187.5) * 10000000) <= 5);
  });

  it("caps a stalled page frame and stops immediately when animation is disabled", () => {
    const { component, editor, animator, start, page, release } = buildPageEditor();
    page("PageDown");
    advanceFrames(animator, 200);
    animator.advance(1400);
    assert.ok(Math.round(Math.abs(component.getScrollTop() - (start + 250)) * 10000000) <= 5);
    editor.update({ smoothScrolling: false });
    assert.equal(animator.isAnimating(), false);
    animator.advance(500);
    assert.ok(Math.round(Math.abs(component.getScrollTop() - (start + 250)) * 10000000) <= 5);
    release("PageDown");
  });

  it("does not start scrolling after a queued keydown loses its window", async () => {
    const { editor, component, animator, start, page } = buildPageEditor();
    require("../../../../src/editor/input/input-queue")(editor, () => Promise.resolve());
    page("PageDown");
    window.dispatchEvent(new Event("blur"));
    await editor.whenPendingTextInputSettled();
    component.updateSync();
    assert.equal(animator.isAnimating(), false);
    assert.equal(component.getScrollTop(), start);
  });

  it("stops at a scroll limit and lets the wheel take over a reversed hold", () => {
    const { component, animator, page, release } = buildPageEditor();
    component.setScrollTop(5);
    page("PageUp");
    animator.advance(FRAME);
    assert.equal(component.getScrollTop(), 0);
    assert.equal(animator.isAnimating(), false);
    page("PageDown");
    animator.advance(0);
    animator.advance(FRAME);
    assert.ok(Math.abs(component.getScrollTop() - 1000 / 60) <= 1);
    component.didMouseWheel({ deltaY: 20, preventDefault() {} });
    release("Alt");
    driveAnimationToCompletion(component);
    assert.ok(Math.abs(component.getScrollTop() - (1000 / 60 + 20 * wheelScrollMultiplier)) <= 1);
  });

  it("keeps direct page commands when smooth scrolling is disabled", () => {
    const { component, animator, start, page } = buildPageEditor({ smoothScrolling: false });
    page("PageDown", true);
    assert.equal(animator.isAnimating(), false);
    assert.ok(Math.abs(component.getScrollTop() - (start + 150)) <= 1);
    page("PageUp", true, true);
    assert.ok(Math.abs(component.getScrollTop() - (start + 112.5)) <= 1);
  });

  it("keeps a zero command duration discrete on repeats", () => {
    const { component, animator, start, page } = buildPageEditor({ commandScrollDuration: 0 });
    page("PageUp", true);
    animator.advance(FRAME);
    assert.equal(animator.isAnimating(), false);
    assert.ok(Math.abs(component.getScrollTop() - (start - 150)) <= 1);
  });

  it("stops a page hold when the editor or its window loses focus", () => {
    const { component, animator, page } = buildPageEditor();
    page("PageDown");
    animator.advance(FRAME);
    const top = component.getScrollTop();
    component
      .getHiddenInput()
      .dispatchEvent(new FocusEvent("blur", { relatedTarget: document.body }));
    assert.equal(animator.isAnimating(), false);
    assert.equal(component.getScrollTop(), top);
    page("PageDown");
    assert.equal(animator.isAnimating(), true);
    window.dispatchEvent(new Event("blur"));
    animator.advance(1000);
    assert.equal(animator.isAnimating(), false);
    assert.equal(component.getScrollTop(), top);
  });

  function buildArrowEditor(direction, params = {}) {
    const { editor, component, element, animator } = buildSmoothComponent({
      text: "example\n".repeat(100),
      height: 240,
      width: 360,
      ...params,
    });
    editor.setCursorScreenPosition([40, 2], { mode: direction > 0 ? 100 : 0 });
    component.updateSync();
    const start = component.getScrollTop();
    const height = component.getLineHeight();
    function arrow(repeat = true, step = direction) {
      const key = step > 0 ? "ArrowDown" : "ArrowUp";
      const event = new KeyboardEvent("keydown", {
        key,
        code: key,
        repeat,
        cancelable: true,
        bubbles: true,
      });
      component.getHiddenInput().dispatchEvent(event);
      component.updateSync();
    }
    return { editor, component, element, animator, start, height, arrow };
  }

  for (const direction of [-1, 1]) {
    it(`keeps the caret and highlight fixed while holding ${direction > 0 ? "Down" : "Up"} across tiles`, () => {
      const style = document.createElement("style");
      style.textContent =
        "lumine-text-editor .line.cursor-line { box-shadow: inset 0 0 0 2px red; }";
      attachToDOM(style);
      const { editor, component, element, animator, start, height, arrow } =
        buildArrowEditor(direction);
      let starts = 0;
      element.onDidStartScrollAnimation(() => starts++);
      arrow(false);
      assert.ok(Math.abs(component.getScrollTop() - (start + direction * height)) <= 1);
      assert.equal(starts, 0);
      const caret = element.querySelector(".cursor");
      const y = caret.getBoundingClientRect().top;
      const shadow = getComputedStyle(element.querySelector(".line.cursor-line")).boxShadow;
      assert.notEqual(shadow, "none");
      for (let i = 2; i <= 20; i++) {
        const previous = component.getScrollTop();
        arrow();
        const row = 40 + i * direction;
        assert.equal(component.getScrollTop(), previous);
        assert.ok(Math.abs(caret.getBoundingClientRect().top - y) <= 1);
        const band = element.querySelector(".pinned-cursor-line");
        assert.equal(getComputedStyle(band).boxShadow, shadow);
        for (let frame = 0; frame < 2; frame++) {
          const before = lineNodeForScreenRow(component, row).getBoundingClientRect().top;
          animator.advance(FRAME);
          assert.equal(editor.getCursorScreenPosition().row, row);
          assert.equal(getComputedStyle(lineNodeForScreenRow(component, row)).boxShadow, "none");
          const textY = lineNodeForScreenRow(component, row).getBoundingClientRect().top;
          const number = element.querySelector(`.line-number[data-screen-row="${row}"]`);
          assert.ok(Math.abs(direction * (before - textY) - height / 2) <= 1);
          assert.ok(Math.abs(number.getBoundingClientRect().top - textY) <= 1);
          assert.ok(Math.abs(caret.getBoundingClientRect().top - y) <= 1);
          assert.ok(Math.abs(component.getHiddenInput().getBoundingClientRect().top - y) <= 1);
          assert.ok(Math.abs(band.getBoundingClientRect().top - y) <= 1);
        }
      }
      component.getHiddenInput().dispatchEvent(
        new KeyboardEvent("keyup", {
          key: direction > 0 ? "ArrowDown" : "ArrowUp",
          bubbles: true,
        }),
      );
      driveAnimationToCompletion(component);
      assert.equal(starts, 1);
      assert.ok(Math.abs(component.getScrollTop() - (start + direction * 20 * height)) <= 1);
      assert.ok(Math.abs(caret.getBoundingClientRect().top - y) <= 1);
      assert.equal(element.querySelector(".pinned-cursor-line"), null);
      assert.equal(getComputedStyle(element.querySelector(".line.cursor-line")).boxShadow, shadow);
    });
  }

  it("keeps pinned cursor geometry local to the highlight and gutter", () => {
    const { component, element, arrow } = buildArrowEditor(1);
    const gutter = component.refs.gutterContainer.element;
    arrow(false);
    arrow();
    const band = element.querySelector(".pinned-cursor-line");
    const text = lineNodeForScreenRow(component, 40);
    const css = getComputedStyle(gutter, "::after");
    assert.equal(css.top, getComputedStyle(band).top);
    assert.equal(css.height, getComputedStyle(band).height);
    const number = gutter.querySelector(".line-number");
    for (const property of ["--pinned-cursor-top", "--pinned-cursor-height"]) {
      assert.equal(getComputedStyle(text).getPropertyValue(property), "");
      assert.equal(getComputedStyle(number).getPropertyValue(property), "");
    }
    component.keyboardScroll.interrupt();
    assert.equal(gutter.hasAttribute("data-pinned-cursor"), false);
    assert.equal(gutter.style.getPropertyValue("--pinned-cursor-top"), "");
    assert.equal(gutter.style.getPropertyValue("--pinned-cursor-height"), "");
    assert.equal(element.querySelector(".pinned-cursor-line"), null);
  });

  it("keeps arrow repeats direct without smooth scrolling and for multiple cursors", () => {
    const { editor, component, animator, start, height, arrow } = buildArrowEditor(1, {
      smoothScrolling: false,
    });
    arrow();
    assert.equal(animator.isAnimating(), false);
    assert.ok(Math.abs(component.getScrollTop() - (start + height)) <= 1);
    editor.update({ smoothScrolling: true });
    editor.addCursorAtScreenPosition([42, 2]);
    component.updateSync();
    arrow();
    assert.equal(animator.isAnimating(), false);
    assert.ok(Math.abs(component.getScrollTop() - (start + 3 * height)) <= 1);
  });

  it("follows a short line horizontally and restores the goal column without moving vertically", () => {
    const { editor, element, animator, arrow } = buildArrowEditor(1, {
      text: "example\n".repeat(41) + "x\n" + "example\n".repeat(60),
    });
    const caret = element.querySelector(".cursor");
    const { left, top } = caret.getBoundingClientRect();
    arrow();
    animator.advance(FRAME);
    assert.deepEqual(editor.getCursorScreenPosition().toArray(), [41, 1]);
    assert.ok(caret.getBoundingClientRect().left < left);
    assert.ok(Math.abs(caret.getBoundingClientRect().top - top) <= 1);
    animator.advance(FRAME);
    arrow();
    animator.advance(FRAME);
    assert.deepEqual(editor.getCursorScreenPosition().toArray(), [42, 2]);
    assert.ok(Math.abs(caret.getBoundingClientRect().left - left) <= 1);
    assert.ok(Math.abs(caret.getBoundingClientRect().top - top) <= 1);
    element
      .getComponent()
      .getHiddenInput()
      .dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowDown", bubbles: true }));
    driveAnimationToCompletion(element.getComponent());
  });

  for (const hz of [60, 120, 144]) {
    it(`scrolls at 30 rows/s at ${hz} Hz despite missing and bunched repeats`, () => {
      const { component, editor, animator, start, height, arrow } = buildArrowEditor(1);
      arrow();
      for (let frame = 1; frame <= hz; frame++) {
        if (frame % 11 === 0) {
          arrow();
          arrow();
          arrow();
        }
        animator.advance(1000 / hz);
        const rows = (frame * 30) / hz;
        assert.ok(
          Math.round(Math.abs((component.getScrollTop() - start) / height - rows) * 10000000) <= 5,
        );
        assert.equal(editor.getCursorScreenPosition().row, 40 + Math.ceil(rows));
      }
      component
        .getHiddenInput()
        .dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowDown", bubbles: true }));
      driveAnimationToCompletion(component);
      assert.ok(Math.abs(component.getScrollTop() - (start + 30 * height)) <= 1);
      assert.equal(editor.getCursorScreenPosition().row, 70);
    });
  }

  it("settles only the current row on keyup between frames", () => {
    const { component, editor, animator, start, height, arrow } = buildArrowEditor(1);
    arrow();
    for (const elapsed of [8, 24, 12, 47, 21]) animator.advance(elapsed);
    assert.ok(
      Math.round(Math.abs((component.getScrollTop() - start) / height - 3.36) * 10000000) <= 5,
    );
    assert.equal(editor.getCursorScreenPosition().row, 44);
    component
      .getHiddenInput()
      .dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowDown", bubbles: true }));
    driveAnimationToCompletion(component);
    assert.ok(Math.abs(component.getScrollTop() - (start + 4 * height)) <= 1);
    assert.equal(editor.getCursorScreenPosition().row, 44);
  });

  it("executes a queued arrow repeat only once after keyup and types on the intended row", async () => {
    const { editor, component, animator, arrow } = buildArrowEditor(1);
    arrow(false);
    require("../../../../src/editor/input/input-queue")(editor, () => Promise.resolve());
    arrow();
    component
      .getHiddenInput()
      .dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowDown", bubbles: true }));
    await editor.whenPendingTextInputSettled();
    component.updateSync();
    advanceFrames(animator, 400);
    assert.equal(animator.isAnimating(), false);
    assert.deepEqual(editor.getCursorScreenPosition().toArray(), [42, 2]);
    component.didTextInput({ data: "X", preventDefault() {}, stopPropagation() {} });
    assert.equal(editor.lineTextForBufferRow(42), "exXample");
  });

  for (const focus of ["child", "window"]) {
    it(`stops a pinned arrow when focus changes to another ${focus}`, () => {
      const { editor, element, component, animator, arrow } = buildArrowEditor(1);
      const input = component.getHiddenInput();
      input.focus();
      arrow(false);
      arrow();
      animator.advance(FRAME);
      assert.equal(animator.isAnimating(), true);
      if (focus === "child") {
        const button = document.createElement("button");
        element.appendChild(button);
        button.focus();
        assert.equal(document.activeElement, button);
      } else {
        window.dispatchEvent(new Event("blur"));
      }
      advanceFrames(animator, 400);
      assert.deepEqual(editor.getCursorScreenPosition().toArray(), [42, 2]);
      assert.equal(animator.isAnimating(), false);
      assert.equal(element.querySelector(".pinned-cursor-line"), null);
    });
  }

  it("keeps line decorations on their rows as the cursor scrolls across them", () => {
    const style = document.createElement("style");
    style.textContent = `
      lumine-text-editor .line.cursor-line { box-shadow: inset 0 0 0 2px blue; }
      lumine-text-editor .line.review-added { background-color: rgb(0, 128, 0); }
      lumine-text-editor .line.review-removed { background-color: rgb(128, 0, 0); box-shadow: inset 0 0 0 1px red; }
    `;
    attachToDOM(style);
    const { editor, component, element, animator, arrow } = buildArrowEditor(1);
    for (const [row, name] of [
      [41, "added"],
      [43, "removed"],
    ]) {
      editor.decorateMarker(editor.markBufferPosition([row, 0]), {
        type: "line",
        class: "review-" + name,
      });
    }
    component.updateSync();
    const lineStyle = (row) => getComputedStyle(lineNodeForScreenRow(component, row));
    const cursorShadow = lineStyle(40).boxShadow;
    const cursorColor = lineStyle(40).backgroundColor;
    const removedShadow = lineStyle(43).boxShadow;
    arrow();
    const band = element.querySelector(".pinned-cursor-line");
    assert.equal(getComputedStyle(band).backgroundColor, cursorColor);
    assert.equal(lineStyle(41).backgroundColor, "rgb(0, 128, 0)");
    advanceFrames(animator, 85);
    assert.equal(editor.getCursorScreenPosition().row, 43);
    assert.equal(getComputedStyle(band).boxShadow, cursorShadow);
    assert.equal(lineStyle(43).backgroundColor, "rgb(128, 0, 0)");
    assert.equal(lineStyle(43).boxShadow, removedShadow);
    component.getHiddenInput().dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowDown" }));
    driveAnimationToCompletion(component);
    assert.ok(lineNodeForScreenRow(component, 43).classList.contains("cursor-line"));
    assert.equal(lineNodeForScreenRow(component, 41).classList.contains("cursor-line"), false);
  });

  it("measures the caret and input when pinning and restoring a theme with different letter spacing", () => {
    const style = document.createElement("style");
    style.textContent = "lumine-text-editor .line.cursor-line { letter-spacing: 7px; }";
    attachToDOM(style);
    const { component, element, animator, editor, arrow } = buildArrowEditor(1);
    editor.setCursorScreenPosition([40, 6], { mode: 100 });
    component.updateSync();
    const expectAligned = () => {
      const { row, column } = editor.getCursorScreenPosition();
      const line = lineNodeForScreenRow(component, row);
      const node = document.createTreeWalker(line, NodeFilter.SHOW_TEXT).nextNode();
      const range = document.createRange();
      range.setStart(node, column);
      range.setEnd(node, column + 1);
      const x = range.getBoundingClientRect().left;
      assert.ok(Math.abs(element.querySelector(".cursor").getBoundingClientRect().left - x) <= 1);
      assert.ok(Math.abs(component.getHiddenInput().getBoundingClientRect().left - x) <= 1);
    };
    expectAligned();
    arrow();
    animator.advance(FRAME);
    expectAligned();
    advanceFrames(animator, 70);
    expectAligned();
    component.getHiddenInput().dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowDown" }));
    driveAnimationToCompletion(component);
    expectAligned();
    component.updateSync();
    expectAligned();
  });

  it("keeps an opaque background highlight behind the pinned text and restores it on release", () => {
    const style = document.createElement("style");
    style.textContent =
      "lumine-text-editor .line.cursor-line { background-color: rgb(11, 22, 33); box-shadow: none; }";
    attachToDOM(style);
    const { element, component, animator, arrow, editor } = buildArrowEditor(1);
    arrow();
    animator.advance(FRAME);
    const band = element.querySelector(".pinned-cursor-line");
    assert.equal(band.nextElementSibling, component.refs.content);
    assert.equal(getComputedStyle(band).backgroundColor, "rgb(11, 22, 33)");
    assert.equal(
      getComputedStyle(lineNodeForScreenRow(component, 41)).backgroundColor,
      "rgba(0, 0, 0, 0)",
    );
    editor.update({ smoothScrolling: false });
    assert.equal(animator.isAnimating(), false);
    assert.equal(band.isConnected, false);
    assert.equal(
      getComputedStyle(lineNodeForScreenRow(component, 41)).backgroundColor,
      "rgb(11, 22, 33)",
    );
  });

  it("stops a held arrow on blur without waiting for keyup", () => {
    const { component, editor, animator, start, height, arrow } = buildArrowEditor(1);
    arrow();
    animator.advance(FRAME);
    component
      .getHiddenInput()
      .dispatchEvent(new FocusEvent("blur", { relatedTarget: document.body }));
    assert.equal(animator.isAnimating(), false);
    assert.ok(Math.abs(component.getScrollTop() - (start + height)) <= 1);
    assert.equal(editor.getCursorScreenPosition().row, 41);
  });

  it("does not turn a suspended frame into extra cursor movement", () => {
    const { component, editor, animator, start, height, arrow } = buildArrowEditor(1);
    arrow();
    animator.advance(FRAME);
    animator.advance(1500);
    assert.equal(animator.isAnimating(), false);
    assert.ok(Math.abs(component.getScrollTop() - (start + height)) <= 1);
    assert.equal(editor.getCursorScreenPosition().row, 41);
  });

  it("releases the cursor at the last screen row while Down is still held", () => {
    const { component, editor, element, animator, arrow } = buildArrowEditor(1, {
      text: "example\n".repeat(43) + "last",
    });
    editor.update({ scrollPastEnd: true });
    component.updateSync();
    arrow();
    for (let frame = 0; frame < 8; frame++) animator.advance(FRAME);
    component.updateSync();
    assert.equal(editor.getCursorScreenPosition().row, 43);
    assert.equal(animator.isAnimating(), false);
    assert.equal(element.querySelector(".pinned-cursor-line"), null);
  });

  it("hands the last rows back to normal movement at the scroll limit", () => {
    const { component, editor, animator, arrow } = buildArrowEditor(1, {
      text: "example\n".repeat(43) + "last",
    });
    assert.equal(editor.getScrollPastEnd(), false);
    arrow();
    assert.equal(animator.isAnimating(), true);
    driveAnimationToCompletion(component);
    assert.ok(Math.abs(component.getScrollTop() - component.getMaxScrollTop()) <= 1);
    assert.equal(editor.getCursorScreenPosition().row, 41);
    arrow();
    arrow();
    assert.equal(editor.getCursorScreenPosition().row, 43);
    assert.equal(animator.isAnimating(), false);
  });

  it("stops at the visible text when the mouse takes over", () => {
    const { editor, component, element, animator, arrow } = buildArrowEditor(1);
    arrow();
    animator.advance(FRAME);
    const top = component.getScrollTop();
    const target = lineNodeForScreenRow(component, 39);
    const rect = target.getBoundingClientRect();
    target.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        button: 0,
        detail: 1,
        clientX: rect.left + 2,
        clientY: rect.top + rect.height / 2,
      }),
    );
    window.dispatchEvent(new MouseEvent("mouseup"));
    component.updateSync();
    assert.equal(animator.isAnimating(), false);
    assert.equal(component.getScrollTop(), top);
    assert.equal(editor.getCursorScreenPosition().row, 39);
    assert.equal(element.querySelector(".pinned-cursor-line"), null);
    assert.ok(
      Math.abs(element.querySelector(".cursor").getBoundingClientRect().top - rect.top) <= 1,
    );
  });

  it("aligns the actual insertion row before handling text input", () => {
    const { editor, component, element, animator, start, height, arrow } = buildArrowEditor(1);
    arrow();
    animator.advance(FRAME);
    assert.equal(animator.isAnimating(), true);
    component.didTextInput({ data: "X", preventDefault() {}, stopPropagation() {} });
    component.updateSync();
    assert.equal(animator.isAnimating(), false);
    assert.equal(editor.lineTextForBufferRow(41), "exXample");
    assert.ok(Math.abs(component.getScrollTop() - (start + height)) <= 1);
    assert.equal(element.querySelector(".pinned-cursor-line"), null);
    assert.equal(component.refs.cursorsAndInput.element.style.translate, "");
  });

  it("releases the pin on reversal, wheel input and programmatic movement", () => {
    const { editor, component, element, animator, arrow } = buildArrowEditor(1);
    arrow();
    animator.advance(FRAME);
    const top = component.getScrollTop();
    arrow(true, -1);
    assert.equal(animator.isAnimating(), false);
    assert.equal(component.getScrollTop(), top);
    arrow();
    assert.equal(animator.isAnimating(), true);
    component.didMouseWheel({ deltaY: 20, preventDefault() {} });
    assert.equal(element.querySelector(".pinned-cursor-line"), null);
    driveAnimationToCompletion(component);
    assert.ok(Math.abs(component.getScrollTop() - (top + 20 * wheelScrollMultiplier)) <= 1);
    arrow();
    assert.equal(animator.isAnimating(), true);
    editor.moveDown();
    component.updateSync();
    assert.equal(animator.isAnimating(), false);
    assert.equal(element.querySelector(".pinned-cursor-line"), null);
  });
});
