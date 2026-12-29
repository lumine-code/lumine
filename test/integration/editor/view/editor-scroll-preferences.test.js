"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../../src/editor/text-editor");
const { conditionPromise } = require("../../../../spec/helpers/async-spec-helpers");

const frame = () => new Promise(requestAnimationFrame);

async function settle() {
  await frame();
  await frame();
}

function preference(t, reduced = false, owner = window) {
  const matchMedia = owner.matchMedia.bind(owner);
  const query = Object.assign(new owner.EventTarget(), { matches: reduced });
  const add = t.mock.method(query, "addEventListener");
  const remove = t.mock.method(query, "removeEventListener");
  t.mock.method(owner, "matchMedia", (text) =>
    text === "(prefers-reduced-motion: reduce)" ? query : matchMedia(text),
  );
  return {
    add,
    remove,
    set(matches) {
      query.matches = matches;
      query.dispatchEvent(new owner.Event("change"));
    },
  };
}

async function mount(t, options = {}) {
  const editor = new TextEditor({
    autoHeight: false,
    autoWidth: false,
    softWrapped: false,
    scrollPastEnd: false,
    ...options,
  });
  const host = document.createElement("div");
  t.after(() => {
    editor.destroy();
    host.remove();
  });
  editor.setText("Line of text\n".repeat(900));
  const element = editor.getElement();
  element.style.cssText = "width:550px;height:360px;line-height:20px;font-size:16px";
  host.className = "item-views";
  host.append(element);
  globalThis.attachToDOM(host);
  element.setScrollTop(5000);
  await settle();
  const view = element.getComponent();
  return { host, editor, element, view, port: view.refs.clientContainer };
}

describe("Editor scroll preferences", () => {
  it("uses a single direct wheel step when motion is reduced before attachment", async (t) => {
    preference(t, true);
    const { element, view, port } = await mount(t, { smoothScrolling: true });
    assert.ok(!view.nativeScroll);
    const positions = [];
    element.onDidChangeScrollTop((top) => positions.push(top));
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 120 });
    port.dispatchEvent(event);
    assert.ok(event.defaultPrevented);
    await settle();
    assert.deepEqual(positions, [5120]);
    assert.ok(!view.scrollAnimator.isAnimating());
  });

  it("switches between native and reduced motion and preserves the reading position", async (t) => {
    const motion = preference(t);
    const { element, view, port } = await mount(t);
    assert.ok(view.nativeScroll);
    port.scrollTop += 100;
    port.dispatchEvent(new Event("scroll"));
    assert.equal(element.getScrollTop(), 5100);
    motion.set(true);
    await settle();
    assert.ok(!view.nativeScroll);
    assert.equal(element.getScrollTop(), 5100);
    motion.set(false);
    await settle();
    assert.ok(view.nativeScroll);
    assert.equal(element.getScrollTop(), 5100);
    assert.equal(port.scrollTop, 5100);
  });

  it("takes immediate up and down command steps under reduced motion", async (t) => {
    const motion = preference(t, true);
    const { element, view } = await mount(t);
    const step = view.keyboardScroll.stepDistance;
    await lumine.commands.dispatch(element, "editor:scroll-down");
    assert.equal(element.getScrollTop(), 5000 + step);
    assert.ok(!view.scrollAnimator.isAnimating());
    await lumine.commands.dispatch(element, "editor:scroll-up");
    assert.equal(element.getScrollTop(), 5000);
    assert.ok(!view.scrollAnimator.isAnimating());
    motion.set(false);
    await settle();
    await lumine.commands.dispatch(element, "editor:scroll-down");
    assert.ok(view.scrollAnimator.isAnimating());
    motion.set(true);
    assert.ok(!view.scrollAnimator.isAnimating());
  });

  it("uses one cursor movement per key repeat at a scroll margin under reduced motion", async (t) => {
    preference(t, true);
    const { editor, view, element } = await mount(t);
    editor.setCursorScreenPosition([300, 2], { mode: 100 });
    await settle();
    const top = element.getScrollTop();
    const key = "ArrowDown";
    const input = view.getHiddenInput();
    for (const repeat of [false, true, true]) {
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key,
          code: key,
          repeat,
          bubbles: true,
          cancelable: true,
        }),
      );
      await settle();
      assert.ok(!view.scrollAnimator.isAnimating());
      assert.ok(!view.keyboardScroll.trackingCursor);
    }
    input.dispatchEvent(new KeyboardEvent("keyup", { key, code: key, bubbles: true }));
    assert.equal(editor.getCursorScreenPosition().row, 303);
    assert.equal(element.getScrollTop(), top + 3 * view.getLineHeight());
  });

  it("updates inherited gain, duration and smoothing without an unrelated render", async (t) => {
    preference(t);
    const { view, port, element } = await mount(t);
    assert.equal(view.nativeScroll.gain, 1);
    lumine.config.set("core.wheelScrollMultiplier", 0.5);
    await settle();
    assert.equal(view.nativeScroll.gain, 0.5);
    assert.equal(port.scrollTop, 10000);
    port.scrollTop += 500;
    port.dispatchEvent(new Event("scroll"));
    assert.equal(element.getScrollTop(), 5250);
    lumine.config.set("editor.wheelScrollDuration", 200);
    await settle();
    assert.ok(!view.nativeScroll);
    lumine.config.unset("editor.wheelScrollDuration");
    await settle();
    assert.equal(view.nativeScroll.gain, 0.5);
    lumine.config.set("core.smoothScrolling", false);
    await settle();
    assert.ok(!view.nativeScroll);
    lumine.config.set("editor.smoothScrolling", true);
    await settle();
    assert.equal(view.nativeScroll.gain, 0.5);
    assert.equal(element.getScrollTop(), 5250);
  });

  it("leaves explicit editor overrides alone and follows newly inherited values", async (t) => {
    preference(t);
    const { view, editor } = await mount(t, {
      wheelScrollMultiplier: 1,
      wheelScrollDuration: 120,
      smoothScrolling: true,
    });
    const schedule = t.mock.method(view, "scheduleUpdate");
    lumine.config.set("editor.wheelScrollMultiplier", 0.5);
    lumine.config.set("editor.wheelScrollDuration", 0);
    lumine.config.set("editor.smoothScrolling", false);
    assert.equal(schedule.mock.callCount(), 0);
    assert.equal(view.nativeScroll.gain, 1);
    editor.update({ wheelScrollMultiplier: null });
    await settle();
    assert.equal(view.nativeScroll.gain, 0.5);
    lumine.config.set("editor.wheelScrollMultiplier", 2);
    await settle();
    assert.equal(view.nativeScroll.gain, 2);
  });

  it("shares the listener across attached views and releases the last lease", async (t) => {
    const motion = preference(t);
    const observe = t.mock.method(lumine.config, "onDidChange");
    const first = await mount(t);
    const second = await mount(t);
    const subscriptions = observe.mock.calls.filter(
      ({ arguments: args }) =>
        args.length === 2 &&
        [
          "editor.smoothScrolling",
          "editor.wheelScrollDuration",
          "editor.wheelScrollMultiplier",
        ].includes(args[0]),
    );
    assert.equal(subscriptions.length, 3);
    assert.equal(motion.add.mock.callCount(), 1);
    first.host.remove();
    assert.equal(motion.remove.mock.callCount(), 0);
    motion.set(true);
    await settle();
    assert.ok(!second.view.nativeScroll);
    second.editor.destroy();
    assert.ok(subscriptions.every(({ result }) => result.disposed));
    assert.equal(motion.remove.mock.callCount(), 1);
    assert.equal(motion.add.mock.calls[0].arguments[1], motion.remove.mock.calls[0].arguments[1]);
    const schedule = t.mock.method(second.view, "scheduleUpdate");
    lumine.config.set("editor.wheelScrollMultiplier", 0.5);
    motion.set(false);
    assert.equal(schedule.mock.callCount(), 0);
  });

  it("moves the listener to the destination window and ignores the old preference", async (t) => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    t.after(() => lumine.workspace.discardEditorWindows());
    const from = preference(t);
    const to = preference(t, true, extra.getDOMWindow());
    const { host, element, view } = await mount(t);
    assert.ok(view.nativeScroll);
    extra.getDocument().body.append(host);
    await conditionPromise(
      () => view.window === extra.getDOMWindow() && view.visible,
      "attach in the second window",
    );
    assert.ok(!view.nativeScroll);
    assert.equal(from.remove.mock.callCount(), 1);
    to.set(false);
    await conditionPromise(() => view.nativeScroll, "enable native scrolling in the second window");
    from.set(true);
    await settle();
    assert.ok(view.nativeScroll);
    assert.equal(element.getScrollTop(), 5000);
  });
});
