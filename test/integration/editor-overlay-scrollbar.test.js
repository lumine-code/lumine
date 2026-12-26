const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Editor overlay scrollbars", () => {
  let editor, element, component, itemViews;

  beforeEach(() => {
    // The factory reapplies scoped settings when the editor enters the DOM.
    lumine.config.set("editor.softWrap", false);
    editor = lumine.workspace.buildTextEditor({ autoHeight: false, softWrapped: false });
    editor.setText("long source line ".repeat(20) + "\n" + "row\n".repeat(100));
    element = editor.getElement();
    element.style.cssText = "width:640px;height:240px;--scrollbar-size-editor:12px";
    itemViews = document.createElement("div");
    itemViews.className = "item-views";
    itemViews.appendChild(element);
    attachToDOM(itemViews);
    element.setUpdatedSynchronously(true);
    component = element.component;
    editor.setSoftWrapped(false);
    component.updateSync();
  });

  afterEach(() => {
    editor.destroy();
    element.remove();
    itemViews.remove();
  });

  function pointer(rail, type, x, y) {
    rail.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        clientX: x,
        clientY: y,
      }),
    );
  }

  it("keeps the full viewport while wrapping before a stable overlay inset", () => {
    editor.setSoftWrapped(true);
    component.updateSync();
    const viewportWidth = component.getScrollContainerWidth();
    assert.equal(component.getScrollContainerClientWidth(), viewportWidth);
    assert.equal(component.getContentViewportWidth(), viewportWidth - 12);
    assert.equal(
      editor.getEditorWidthInChars(),
      Math.floor((viewportWidth - 12) / component.getBaseCharacterWidth()),
    );
    assert.equal(component.getScrollWidth(), viewportWidth);
    const wrappingWidth = editor.getEditorWidthInChars();
    component.didBlur({ relatedTarget: null });
    component.didFocus();
    component.updateSync();
    assert.equal(editor.getEditorWidthInChars(), wrappingWidth);
    editor.setText("short");
    component.updateSync();
    assert.equal(component.canScrollVertically(), false);
    assert.equal(component.getContentViewportWidth(), component.getScrollContainerWidth() - 12);
  });

  for (const layout of ["overlay", "gutter"]) {
    it(`keeps the final line above the ${layout} horizontal rail without scroll-past-end`, () => {
      element.dataset.scrollbarLayout = layout;
      editor.update({ scrollPastEnd: false });
      component.updateSync();
      const inset = layout === "overlay" ? 12 : 0;
      assert.equal(component.canScrollHorizontally(), true);
      assert.equal(lumine.scrollbars.getGeometry(element).scrollEndInset, inset);
      assert.equal(component.lastScrollGeometry.scrollEndInset, inset);
      assert.equal(component.getScrollHeight(), component.getContentHeight() + inset);
      component.setScrollTop(component.getMaxScrollTop());
      component.updateSync();
      assert.ok(
        component.getContentHeight() - component.getScrollTop() <=
          component.getContentViewportHeight() + 1,
      );
      editor.setSoftWrapped(true);
      component.updateSync();
      assert.equal(component.canScrollHorizontally(), false);
      assert.equal(lumine.scrollbars.getGeometry(element).scrollEndInset, 0);
    });

    it(`gives the ${layout} intersection to the full-height vertical rail and public geometry`, () => {
      element.dataset.scrollbarLayout = layout;
      component.updateSync();
      assert.equal(component.canScrollHorizontally(), true);
      assert.equal(component.canScrollVertically(), true);
      const vertical = component.refs.verticalScrollbar.element;
      const horizontal = component.refs.horizontalScrollbar.element;
      const container = component.refs.scrollContainer.getBoundingClientRect();
      const v = vertical.getBoundingClientRect();
      const h = horizontal.getBoundingClientRect();
      const geometry = lumine.scrollbars.getGeometry(element);
      assert.equal(v.height, geometry.verticalTrackSize);
      assert.equal(h.width, geometry.horizontalTrackSize);
      assert.equal(v.bottom, container.bottom);
      assert.equal(h.right, v.left);
      assert.equal(component.refs.scrollContainer.querySelector(".scrollbar-corner"), null);
      assert.equal(geometry.viewportHeight, container.height - (layout === "gutter" ? 12 : 0));
      const x = v.left + v.width / 2;
      const y = container.bottom - 2;
      const cornerTarget = document.elementFromPoint(x, y);
      assert.equal(cornerTarget, vertical);
      pointer(cornerTarget, "pointerdown", x, y);
      // Editor limits round to CSS pixels; the shared rail keeps fractional geometry.
      assert.equal(Math.round(component.getScrollTop()), component.getMaxScrollTop());
      assert.equal(component.getScrollLeft(), 0);
      pointer(cornerTarget, "pointerup", x, y);
      component.setScrollTop(component.getMaxScrollTop());
      component.setScrollLeft(component.getMaxScrollLeft());
      component.updateSync();
      const target = document.elementFromPoint(x, y);
      assert.equal(target, component.refs.verticalScrollbar.scrollbar.thumb);
      assert.equal(horizontal.contains(target), false);
    });
  }

  for (const [layout, kind, inset] of [
    ["overlay", "document", 12],
    ["overlay", "panel", 0],
    ["gutter", "inline", 0],
  ]) {
    it(`uses the ${layout} ${kind} horizontal rail's full available width without vertical overflow`, () => {
      element.dataset.scrollbarLayout = layout;
      element.dataset.scrollbarKind = kind;
      editor.setText("long source line ".repeat(20));
      component.updateSync();
      assert.equal(component.canScrollVertically(), false);
      assert.equal(component.canScrollHorizontally(), true);
      assert.equal(component.getContentViewportWidth(), component.getScrollContainerWidth() - 12);
      const container = component.refs.scrollContainer.getBoundingClientRect();
      const horizontal = component.refs.horizontalScrollbar.element.getBoundingClientRect();
      assert.equal(horizontal.right, container.right - inset);
      assert.equal(horizontal.width, lumine.scrollbars.getGeometry(element).horizontalTrackSize);
    });
  }

  it("publishes changed horizontal track geometry when a document becomes a utility panel", () => {
    editor.setText("long source line ".repeat(20));
    component.updateSync();
    const snapshots = [];
    const subscription = element.onDidChangeScrollGeometry((geometry) => snapshots.push(geometry));
    try {
      const before = lumine.scrollbars.getGeometry(element);
      element.dataset.scrollbarKind = "panel";
      component.updateSync();
      const after = lumine.scrollbars.getGeometry(element);
      assert.equal(after.viewportWidth, before.viewportWidth);
      assert.equal(after.viewportHeight, before.viewportHeight);
      assert.equal(after.scrollWidth, before.scrollWidth);
      assert.equal(after.scrollHeight, before.scrollHeight);
      assert.equal(after.horizontalTrackSize, before.horizontalTrackSize + 12);
      assert.equal(snapshots.length, 1);
      assert.equal(snapshots[0].horizontalTrackSize, after.horizontalTrackSize);
    } finally {
      subscription.dispose();
    }
  });

  for (const orientation of ["vertical", "horizontal"]) {
    it(`jumps a ${orientation} track click directly to the centered destination and cancels a wheel glide`, () => {
      const horizontal = orientation === "horizontal";
      const rail = component.refs[horizontal ? "horizontalScrollbar" : "verticalScrollbar"].element;
      const bounds = rail.getBoundingClientRect();
      const thumb = rail.querySelector(".scrollbar-thumb").getBoundingClientRect();
      const trackSize = horizontal ? bounds.width : bounds.height;
      const thumbSize = horizontal ? thumb.width : thumb.height;
      const maximum = horizontal ? component.getMaxScrollLeft() : component.getMaxScrollTop();
      assert.ok(maximum > 0);
      const offset = trackSize * 0.7;
      const expected =
        Math.max(0, Math.min(1, (offset - thumbSize / 2) / (trackSize - thumbSize))) * maximum;
      component.scrollAnimator.scrollBy({ x: 30, y: 30, duration: 120 });
      assert.equal(component.scrollAnimator.isAnimating(), true);
      const x = horizontal ? bounds.left + offset : bounds.left + bounds.width / 2;
      const y = horizontal ? bounds.top + bounds.height / 2 : bounds.top + offset;
      pointer(rail, "pointerdown", x, y);
      assert.equal(component.scrollAnimator.isAnimating(), false);
      assert.ok(
        Math.round(
          Math.abs((horizontal ? component.getScrollLeft() : component.getScrollTop()) - expected) *
            10,
        ) <= 5,
      );
      assert.equal(horizontal ? rail.scrollLeft : rail.scrollTop, 0);
      pointer(rail, "pointerup", x, y);
    });
  }

  it("updates thumb transforms without reading rail layout or native offsets on scroll-only frames", (t) => {
    if (component.updateScheduled) component.updateSync();
    const vertical = component.refs.verticalScrollbar;
    const horizontal = component.refs.horizontalScrollbar;
    const verticalRect = t.mock.method(vertical.element, "getBoundingClientRect");
    const horizontalRect = t.mock.method(horizontal.element, "getBoundingClientRect");
    const verticalOffset = t.mock.setter(vertical.element, "scrollTop");
    const horizontalOffset = t.mock.setter(horizontal.element, "scrollLeft");
    component.scrollAnimator.scrollBy({ x: 10, y: 10, duration: 120 });
    component.scrollAnimator.advance(1000 / 60);
    assert.equal(vertical.props.scrollTop, component.getScrollTop());
    assert.equal(horizontal.props.scrollLeft, component.getScrollLeft());
    assert.ok(!(verticalRect.mock.callCount() > 0));
    assert.ok(!(horizontalRect.mock.callCount() > 0));
    assert.ok(!(verticalOffset.mock.callCount() > 0));
    assert.ok(!(horizontalOffset.mock.callCount() > 0));
  });

  it("changes theme thickness in place and keeps the chosen logical position", () => {
    component.setScrollTop(100.25);
    component.updateSync();
    const vertical = component.refs.verticalScrollbar;
    element.style.setProperty("--scrollbar-size-editor", "18px");
    component.didUpdateScrollbarStyles();
    component.updateSync();
    assert.equal(component.refs.verticalScrollbar, vertical);
    assert.equal(component.getVerticalScrollbarWidth(), 18);
    assert.equal(component.getContentViewportWidth(), component.getScrollContainerWidth() - 18);
    assert.equal(component.getScrollTop(), 100.25);
    assert.equal(vertical.props.scrollTop, 100.25);
    assert.equal(vertical.element.getBoundingClientRect().width, 18);
  });

  it("publishes changed row geometry even when total height stays the same, without notifying on thumb movement", () => {
    const snapshots = [];
    const subscription = element.onDidChangeScrollGeometry((geometry) => snapshots.push(geometry));
    try {
      component.setScrollTop(10);
      component.updateSync();
      assert.deepEqual(snapshots, []);
      const items = [20, 40].map((height, index) => {
        const item = document.createElement("div");
        item.style.height = height + "px";
        const marker = editor.markBufferPosition([index + 2, 0]);
        const decoration = editor.decorateMarker(marker, {
          type: "block",
          item,
          position: "after",
        });
        return { item, decoration };
      });
      component.updateSync();
      const height = component.getScrollHeight();
      const version = snapshots.at(-1).rowGeometryVersion;
      snapshots.length = 0;
      items[0].item.style.height = "30px";
      items[1].item.style.height = "30px";
      element.setUpdatedSynchronously(false);
      for (const { decoration } of items) component.invalidateBlockDecorationDimensions(decoration);
      component.updateSync();
      assert.equal(component.getScrollHeight(), height);
      assert.equal(snapshots.length, 1);
      assert.ok(snapshots[0].rowGeometryVersion > version);
    } finally {
      subscription.dispose();
    }
  });
});
