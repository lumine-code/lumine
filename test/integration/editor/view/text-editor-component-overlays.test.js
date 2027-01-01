const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { waitForFrames } = require("../../../../spec/helpers/async-spec-helpers");
const {
  assertPixels,
  useEditorComponents,
  clientTopForLine,
  clientLeftForCharacter,
  setScrollTop,
  setScrollLeft,
} = require("../../../helpers/editor-component");

describe("TextEditorComponent", () => {
  const { buildComponent } = useEditorComponents();

  describe("overlay decorations", () => {
    function attachFakeWindow(t, component) {
      const fakeWindow = document.createElement("div");
      fakeWindow.style.position = "absolute";
      fakeWindow.style.padding = 20 + "px";
      fakeWindow.style.backgroundColor = "blue";
      fakeWindow.appendChild(component.element);
      globalThis.attachToDOM(fakeWindow);
      t.mock.method(
        component,
        "getWindowInnerWidth",
        () => fakeWindow.getBoundingClientRect().width,
      );
      t.mock.method(
        component,
        "getWindowInnerHeight",
        () => fakeWindow.getBoundingClientRect().height,
      );
      return fakeWindow;
    }

    it("renders overlay elements at the specified screen position unless it would overflow the window", async (t) => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 100,
        attach: false,
      });
      // Use a whole-pixel line height so the overflow-flip decisions below do
      // not depend on the platform's font metrics.
      element.style.lineHeight = "16px";
      const fakeWindow = attachFakeWindow(t, component);

      await setScrollTop(component, 50);
      await setScrollLeft(component, 100);

      const marker = editor.markScreenPosition([4, 25]);

      const overlayElement = document.createElement("div");
      overlayElement.style.width = "50px";
      overlayElement.style.height = "50px";
      overlayElement.style.margin = "3px";
      overlayElement.style.backgroundColor = "red";

      const decoration = editor.decorateMarker(marker, {
        type: "overlay",
        item: overlayElement,
        class: "a",
      });
      await component.getNextUpdatePromise();

      const overlayComponent = component.overlayComponents.values().next().value;

      const overlayWrapper = overlayElement.parentElement;
      assert.equal(overlayWrapper.classList.contains("a"), true);
      assertPixels(overlayWrapper.getBoundingClientRect().top, clientTopForLine(component, 5));
      assertPixels(
        overlayWrapper.getBoundingClientRect().left,
        clientLeftForCharacter(component, 4, 25),
      );

      // Updates the horizontal position on scroll
      await setScrollLeft(component, 150);
      assertPixels(
        overlayWrapper.getBoundingClientRect().left,
        clientLeftForCharacter(component, 4, 25),
      );

      // Shifts the overlay horizontally to ensure the overlay element does not
      // overflow the window
      await setScrollLeft(component, 30);
      assertPixels(
        overlayElement.getBoundingClientRect().right,
        fakeWindow.getBoundingClientRect().right,
      );
      await setScrollLeft(component, 280);
      assertPixels(
        overlayElement.getBoundingClientRect().left,
        fakeWindow.getBoundingClientRect().left,
      );

      // Updates the vertical position on scroll
      await setScrollTop(component, 60);
      assertPixels(overlayWrapper.getBoundingClientRect().top, clientTopForLine(component, 5));

      // Flips the overlay vertically to ensure the overlay element does not
      // overflow the bottom of the window
      setScrollLeft(component, 100);
      await setScrollTop(component, 0);
      assertPixels(overlayWrapper.getBoundingClientRect().bottom, clientTopForLine(component, 4));

      // Flips the overlay vertically on overlay resize if necessary
      await setScrollTop(component, 20);
      assertPixels(overlayWrapper.getBoundingClientRect().top, clientTopForLine(component, 5));
      overlayElement.style.height = 60 + "px";
      {
        const nextOverlayUpdate = overlayComponent.getNextUpdatePromise();
        overlayComponent.props.didResize(overlayComponent);
        await nextOverlayUpdate;
      }
      assertPixels(overlayWrapper.getBoundingClientRect().bottom, clientTopForLine(component, 4));

      // Does not flip the overlay vertically if it would overflow the top of the window
      overlayElement.style.height = 80 + "px";
      {
        const nextOverlayUpdate = overlayComponent.getNextUpdatePromise();
        overlayComponent.props.didResize(overlayComponent);
        await nextOverlayUpdate;
      }
      assertPixels(overlayWrapper.getBoundingClientRect().top, clientTopForLine(component, 5));

      // Reports where the annotated position ended up, for an overlay that
      // draws a pointer at it: which side of the line it was placed on, and
      // how far into its own box the position now falls once its margin and
      // the window edges have had their say.
      setScrollLeft(component, 100);
      await setScrollTop(component, 20);
      overlayElement.style.height = 50 + "px";
      {
        const nextOverlayUpdate = overlayComponent.getNextUpdatePromise();
        overlayComponent.props.didResize(overlayComponent);
        await nextOverlayUpdate;
      }
      assert.equal(overlayWrapper.dataset.overlayPosition, "below");
      // The margin is all that moved it, so the position sits that far in —
      // and the margin itself is reported, for a pointer drawn on the wrapper
      // rather than on an item that clips its overflow.
      assert.equal(overlayWrapper.style.getPropertyValue("--overlay-anchor-offset"), "-3px");
      assert.equal(overlayWrapper.style.getPropertyValue("--overlay-margin-left"), "3px");

      await setScrollTop(component, 0);
      assert.equal(overlayWrapper.dataset.overlayPosition, "above");

      // Pushed off the right edge, the position stays where it was and the
      // box slides out from under it.
      await setScrollLeft(component, 30);
      assert.ok(parseInt(overlayWrapper.style.getPropertyValue("--overlay-anchor-offset"), 10) > 0);

      // Can update overlay wrapper class
      decoration.setProperties({
        type: "overlay",
        item: overlayElement,
        class: "b",
      });
      await component.getNextUpdatePromise();
      assert.equal(overlayWrapper.classList.contains("a"), false);
      assert.equal(overlayWrapper.classList.contains("b"), true);

      decoration.setProperties({ type: "overlay", item: overlayElement });
      await component.getNextUpdatePromise();
      assert.equal(overlayWrapper.classList.contains("b"), false);
    });

    it("does not attempt to avoid overflowing the window if `avoidOverflow` is false on the decoration", async (t) => {
      const { component, editor } = buildComponent({
        width: 200,
        height: 100,
        attach: false,
      });
      const fakeWindow = attachFakeWindow(t, component);
      const overlayElement = document.createElement("div");
      overlayElement.style.width = "50px";
      overlayElement.style.height = "50px";
      overlayElement.style.margin = "3px";
      overlayElement.style.backgroundColor = "red";
      const marker = editor.markScreenPosition([4, 25]);
      editor.decorateMarker(marker, {
        type: "overlay",
        item: overlayElement,
        avoidOverflow: false,
      });
      await component.getNextUpdatePromise();

      await setScrollLeft(component, 30);
      assert.ok(
        overlayElement.getBoundingClientRect().right > fakeWindow.getBoundingClientRect().right,
      );
      await setScrollLeft(component, 280);
      assert.ok(
        overlayElement.getBoundingClientRect().left < fakeWindow.getBoundingClientRect().left,
      );
    });

    // The specs above are about the window edges deciding where an overlay
    // goes. These are about overlays deciding it between themselves, so the
    // window is pinned out of the way instead: a height the caller chooses, and
    // a width nothing can reach. The top edge is always the viewport's, so an
    // overlay that must not fit above is made tall rather than moved.
    function attachWithWindowHeight(t, component, getWindowInnerHeight) {
      globalThis.attachToDOM(component.element);
      t.mock.method(component, "getWindowInnerWidth", () => 100000);
      t.mock.method(component, "getWindowInnerHeight", getWindowInnerHeight);
      return () => component.refs.content.getBoundingClientRect().top;
    }

    function buildOverlayEditor(t) {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      attachWithWindowHeight(t, component, () => 100000);
      return { component, editor };
    }

    function buildOverlayItem(height = 20) {
      const item = document.createElement("div");
      item.style.width = "20px";
      item.style.height = `${height}px`;
      item.style.margin = "3px";
      item.style.backgroundColor = "red";
      return item;
    }

    function rectsIntersect(a, b) {
      return a.top < b.bottom && b.top < a.bottom && a.left < b.right && b.left < a.right;
    }

    function mountOverlay(item = buildOverlayItem()) {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        updatedSynchronously: true,
      });
      const decoration = editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item,
      });
      const overlay = component.overlayComponentsByElement.get(item);
      return { component, element, editor, item, decoration, overlay };
    }

    it("applies whitespace-separated overlay classes without erasing a package class", () => {
      const { component, item, overlay, decoration } = mountOverlay();
      const wrapper = overlay.element;
      wrapper.classList.add("outside");
      const apply = (className) => {
        decoration.setProperties({ type: "overlay", item, class: className });
        component.updateSync();
        assert.ok(item.parentElement === wrapper, "the placement wrapper must stay mounted");
        return Array.from(wrapper.classList).sort();
      };
      assert.deepEqual(apply("  first\tsecond\nfirst  "), ["first", "outside", "second"]);
      assert.deepEqual(apply("second third"), ["outside", "second", "third"]);
      assert.deepEqual(apply(""), ["outside"]);
      assert.deepEqual(apply("a\u00a0b"), ["a\u00a0b", "outside"]);
      assert.deepEqual(apply(undefined), ["outside"]);
    });

    it("mounts an overlay with more than one class on its first render", () => {
      const { component, editor } = buildComponent({
        width: 200,
        height: 300,
        updatedSynchronously: true,
      });
      const item = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item,
        class: "one two",
      });
      component.updateSync();
      assert.equal(item.parentElement.localName, "lumine-overlay");
      assert.ok(item.parentElement.matches(".one.two"));
    });

    it("leaves a stationary overlay untouched across editor updates", (t) => {
      const { component, item, overlay } = mountOverlay();
      component.updateSync();
      const observer = new MutationObserver(() => {});
      t.after(() => observer.disconnect());
      observer.observe(overlay.element, { attributes: true });
      for (let i = 0; i < 10; i++) component.updateSync();
      assert.equal(item.parentElement, overlay.element);
      assert.deepEqual(
        observer.takeRecords().map((record) => record.attributeName),
        [],
      );
    });

    for (const action of ["remove decoration", "close editor", "close detached editor"]) {
      it(`releases overlay content and settles a pending update on ${action}`, async () => {
        const { component, element, editor, item, decoration, overlay } = mountOverlay();
        if (action === "close detached editor") element.remove();
        let settled = false;
        overlay.getNextUpdatePromise().then(() => {
          settled = true;
        });
        if (action === "remove decoration") decoration.destroy();
        else editor.destroy();
        await Promise.resolve();
        assert.equal(settled, true);
        assert.equal(overlay.destroyed, true);
        assert.equal(overlay.nextUpdatePromise, null);
        assert.equal(component.overlayComponents.size, 0);
        assert.equal(component.overlayComponentsByElement.size, 0);
        assert.equal(component.decorationsToRender.overlays.length, 0);
        assert.equal(element.contains(item), false);
      });
    }

    it("keeps live overlay ownership and resumes observation after reattachment", async () => {
      const { component, element, item, overlay } = mountOverlay();
      const initialObserver = overlay.resizeObserver;
      let settled = false;
      overlay.getNextUpdatePromise().then(() => {
        settled = true;
      });
      element.remove();
      await Promise.resolve();
      assert.equal(settled, true);
      assert.equal(overlay.attached, false);
      assert.equal(item.parentElement, overlay.element);
      globalThis.attachToDOM(element);
      assert.equal(component.overlayComponentsByElement.get(item), overlay);
      assert.equal(overlay.attached, true);
      assert.notEqual(overlay.resizeObserver, initialObserver);
      item.style.height = "40px";
      await waitForFrames(() => overlay.currentContentRect?.height === 40, {
        frames: 60,
        description: "the reattached overlay to observe its current size",
      });
    });

    for (const phase of ["overlay disconnection", "editor destruction"]) {
      it(`allows a replacement model to reuse the overlay item during ${phase}`, (t) => {
        const tag = "test-overlay-content";
        if (!customElements.get(tag)) {
          customElements.define(
            tag,
            class extends HTMLElement {
              disconnectedCallback() {
                this.onDisconnect?.();
              }
            },
          );
        }
        const { component, element, editor, item, overlay } = mountOverlay(
          document.createElement(tag),
        );
        const replacement = lumine.workspace.buildTextEditor();
        t.after(() => replacement.destroy());
        replacement.decorateMarker(replacement.markScreenPosition([0, 0]), {
          type: "overlay",
          item,
        });
        const replace = () => {
          item.onDisconnect = null;
          element.setModel(replacement);
        };
        if (phase === "overlay disconnection") item.onDisconnect = replace;
        else editor.onDidDestroy(replace);
        editor.destroy();
        const current = component.overlayComponentsByElement.get(item);
        assert.equal(element.getModel(), replacement);
        assert.equal(overlay.destroyed, true);
        assert.notEqual(current, overlay);
        assert.equal(current.attached, true);
        assert.equal(item.parentElement, current.element);
        assert.equal(item.isConnected, true);
      });
    }

    it("places an overlay above the line when the decoration asks for that side", async (t) => {
      const { component, editor } = buildOverlayEditor(t);

      const item = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item,
        side: "above",
      });
      await component.getNextUpdatePromise();

      const wrapper = item.parentElement;
      assert.equal(wrapper.dataset.overlayPosition, "above");
      assertPixels(wrapper.getBoundingClientRect().bottom, clientTopForLine(component, 4));
    });

    it("uses the other side when the requested one would overflow the window", async (t) => {
      const { component, editor } = buildOverlayEditor(t);

      // Too tall to stand above the first row, whatever the window offers below.
      const item = buildOverlayItem(2000);
      editor.decorateMarker(editor.markScreenPosition([0, 0]), {
        type: "overlay",
        item,
        side: "above",
      });
      await component.getNextUpdatePromise();

      const wrapper = item.parentElement;
      assert.equal(wrapper.dataset.overlayPosition, "below");
      assertPixels(wrapper.getBoundingClientRect().top, clientTopForLine(component, 1));
    });

    for (const lockSide of [false, true]) {
      it(`${lockSide ? "retains" : "reconsiders"} the selected overlay side when scrolling opens space above`, async (t) => {
        const { component, element, editor } = buildComponent({
          text: "abcdefghijklmnopqrstuvwxyz\n".repeat(40),
          width: 200,
          height: 300,
          attach: false,
        });
        element.style.lineHeight = "16px";
        attachWithWindowHeight(t, component, () => 100000);
        await setScrollTop(component, 50);
        assert.equal(component.getScrollTop(), 50);

        const item = buildOverlayItem(40);
        editor.decorateMarker(editor.markScreenPosition([4, 5]), {
          type: "overlay",
          item,
          side: "above",
          lockSide,
        });
        await component.getNextUpdatePromise();
        const wrapper = item.parentElement;
        assert.equal(wrapper.dataset.overlayPosition, "below");
        const initialTop = wrapper.getBoundingClientRect().top;

        await setScrollTop(component, 0);

        assert.equal(wrapper.dataset.overlayPosition, lockSide ? "below" : "above");
        if (lockSide) {
          assertPixels(wrapper.getBoundingClientRect().top, clientTopForLine(component, 5));
          assertPixels(wrapper.getBoundingClientRect().top, initialTop + 50);
        } else {
          assertPixels(wrapper.getBoundingClientRect().bottom, clientTopForLine(component, 4));
        }
      });
    }

    it("retains the actual selected side when locked overlay content shrinks", async (t) => {
      const { component, editor } = buildOverlayEditor(t);
      const item = buildOverlayItem(2000);
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item,
        side: "above",
        lockSide: true,
      });
      await component.getNextUpdatePromise();
      assert.equal(item.parentElement.dataset.overlayPosition, "below");

      const overlayComponent = component.overlayComponentsByElement.get(item);
      item.style.height = "20px";
      const nextUpdate = overlayComponent.getNextUpdatePromise();
      overlayComponent.props.didResize(overlayComponent);
      await nextUpdate;

      assert.equal(item.parentElement.dataset.overlayPosition, "below");
      assertPixels(item.parentElement.getBoundingClientRect().top, clientTopForLine(component, 5));
    });

    it("retains a locked side when growing content overflows that window edge", async (t) => {
      const { component, editor } = buildOverlayEditor(t);
      const item = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item,
        side: "above",
        lockSide: true,
      });
      await component.getNextUpdatePromise();
      assert.equal(item.parentElement.dataset.overlayPosition, "above");

      const overlayComponent = component.overlayComponentsByElement.get(item);
      item.style.height = "2000px";
      const nextUpdate = overlayComponent.getNextUpdatePromise();
      overlayComponent.props.didResize(overlayComponent);
      await nextUpdate;

      assert.equal(item.parentElement.dataset.overlayPosition, "above");
      assert.ok(item.getBoundingClientRect().top < 0);
      assertPixels(
        item.parentElement.getBoundingClientRect().bottom,
        clientTopForLine(component, 4),
      );
    });

    it("chooses a fresh side when a new decoration reuses a mounted overlay element", async (t) => {
      const { component, element, editor } = buildComponent({
        text: "abcdefghijklmnopqrstuvwxyz\n".repeat(40),
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      attachWithWindowHeight(t, component, () => 100000);
      await setScrollTop(component, 50);
      assert.equal(component.getScrollTop(), 50);
      const item = buildOverlayItem(40);
      const marker = editor.markScreenPosition([4, 5]);
      const properties = { type: "overlay", item, side: "above", lockSide: true };
      const decoration = editor.decorateMarker(marker, properties);
      await component.getNextUpdatePromise();
      assert.equal(item.parentElement.dataset.overlayPosition, "below");
      await setScrollTop(component, 0);
      assert.equal(item.parentElement.dataset.overlayPosition, "below");

      // Replace it before a render removes the old wrapper. Content element
      // identity alone must not retain the previous decoration's choice.
      decoration.destroy();
      editor.decorateMarker(marker, properties);
      await component.getNextUpdatePromise();

      assert.equal(item.parentElement.dataset.overlayPosition, "above");
      assertPixels(
        item.parentElement.getBoundingClientRect().bottom,
        clientTopForLine(component, 4),
      );
    });

    for (const emptyDimension of ["width", "height"]) {
      it(`waits for a nonzero ${emptyDimension} before locking an overlay side`, async (t) => {
        const { component, element, editor } = buildComponent({
          width: 200,
          height: 300,
          attach: false,
          updatedSynchronously: true,
        });
        element.style.lineHeight = "16px";
        let windowInnerHeight = 100000;
        const contentTop = attachWithWindowHeight(t, component, () => windowInnerHeight);
        windowInnerHeight = contentTop() + 200;
        const item = buildOverlayItem();
        item.style[emptyDimension] = "0px";
        editor.decorateMarker(editor.markScreenPosition([10, 0]), {
          type: "overlay",
          item,
          lockSide: true,
        });
        const overlayComponent = component.overlayComponentsByElement.get(item);
        assert.equal(item.parentElement.dataset.overlayPosition, "below");

        item.style.width = "20px";
        item.style.height = "40px";
        const nextUpdate = overlayComponent.getNextUpdatePromise();
        overlayComponent.props.didResize(overlayComponent);
        await nextUpdate;
        assert.equal(item.parentElement.dataset.overlayPosition, "above");

        item.style.height = "20px";
        const nextResize = overlayComponent.getNextUpdatePromise();
        overlayComponent.props.didResize(overlayComponent);
        await nextResize;
        assert.equal(item.parentElement.dataset.overlayPosition, "above");
      });
    }

    it("keeps overlays on the same row off each other, highest priority first", async (t) => {
      const { component, editor } = buildOverlayEditor(t);

      const high = buildOverlayItem();
      const low = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: high,
        priority: 1,
      });
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: low,
        priority: 0,
      });
      await component.getNextUpdatePromise();

      assert.equal(high.parentElement.dataset.overlayPosition, "below");
      assert.equal(low.parentElement.dataset.overlayPosition, "above");
      assert.equal(
        rectsIntersect(
          high.parentElement.getBoundingClientRect(),
          low.parentElement.getBoundingClientRect(),
        ),
        false,
      );
    });

    it("gives the contested side to the higher priority overlay regardless of creation order", async (t) => {
      const { component, editor } = buildOverlayEditor(t);

      // The low-priority overlay is created first this time; the markers also
      // arrive in spatial order rather than creation order, so nothing about
      // the outcome may depend on either.
      const low = buildOverlayItem();
      const high = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: low,
        priority: 0,
      });
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: high,
        priority: 1,
      });
      await component.getNextUpdatePromise();

      assert.equal(high.parentElement.dataset.overlayPosition, "below");
      assert.equal(low.parentElement.dataset.overlayPosition, "above");
    });

    it("orders overlay elements by priority so the higher one paints last", async (t) => {
      const { component, editor } = buildOverlayEditor(t);

      const low = buildOverlayItem();
      const high = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: low,
        priority: 0,
      });
      editor.decorateMarker(editor.markScreenPosition([6, 5]), {
        type: "overlay",
        item: high,
        priority: 1,
      });
      await component.getNextUpdatePromise();

      const wrappers = Array.from(component.element.querySelectorAll("lumine-overlay"));
      assert.equal(wrappers.length, 2);
      assert.equal(wrappers[0], low.parentElement);
      assert.equal(wrappers[1], high.parentElement);
    });

    it("pushes an overlay past the one blocking its side when the other side will not fit", async (t) => {
      const { component, editor } = buildOverlayEditor(t);

      const high = buildOverlayItem();
      // On the first row and far too tall to stand above it, so the side it
      // asked for is taken and the other one is not available.
      const low = buildOverlayItem(2000);
      editor.decorateMarker(editor.markScreenPosition([0, 0]), {
        type: "overlay",
        item: high,
        priority: 1,
      });
      editor.decorateMarker(editor.markScreenPosition([0, 0]), {
        type: "overlay",
        item: low,
        priority: 0,
      });
      await component.getNextUpdatePromise();

      const highRect = high.parentElement.getBoundingClientRect();
      const lowRect = low.parentElement.getBoundingClientRect();
      assert.equal(high.parentElement.dataset.overlayPosition, "below");
      assert.equal(low.parentElement.dataset.overlayPosition, "below");
      assertPixels(lowRect.top, highRect.bottom);
      assert.equal(rectsIntersect(highRect, lowRect), false);
    });

    it("marks a displaced overlay, and only a displaced one", async (t) => {
      const { component, editor } = buildOverlayEditor(t);

      const high = buildOverlayItem();
      const pushed = buildOverlayItem(2000);
      // This one is contended with too, but has a free side to go to, so it
      // yields rather than being pushed.
      const yielded = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([0, 0]), {
        type: "overlay",
        item: high,
        priority: 1,
      });
      editor.decorateMarker(editor.markScreenPosition([0, 0]), {
        type: "overlay",
        item: pushed,
        priority: 0,
      });
      editor.decorateMarker(editor.markScreenPosition([6, 5]), {
        type: "overlay",
        item: yielded,
        priority: 1,
      });
      editor.decorateMarker(editor.markScreenPosition([6, 5]), {
        type: "overlay",
        item: buildOverlayItem(),
        priority: 0,
      });
      await component.getNextUpdatePromise();

      assert.equal(pushed.parentElement.hasAttribute("data-overlay-displaced"), true);
      assert.equal(high.parentElement.hasAttribute("data-overlay-displaced"), false);
      assert.equal(yielded.parentElement.hasAttribute("data-overlay-displaced"), false);
    });

    it("overlaps rather than leaving the window when displacement will not fit either", async (t) => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      let windowInnerHeight = 100000;
      const contentTop = attachWithWindowHeight(t, component, () => windowInnerHeight);

      // Room below for the tall overlay where it belongs, but not for it pushed
      // past the one already there. Half an overlay can be read; one past the
      // window edge cannot, so it takes the overlap.
      windowInnerHeight = contentTop() + 2030;

      const high = buildOverlayItem();
      // Asks for the side it cannot have — too tall to stand above the first
      // row — so the side it settles for is the one it did not ask for. That is
      // what separates taking the overlap from staying where it asked to be:
      // for an overlay whose own side still fits, the two are the same place.
      const low = buildOverlayItem(2000);
      editor.decorateMarker(editor.markScreenPosition([0, 0]), {
        type: "overlay",
        item: high,
        priority: 1,
      });
      editor.decorateMarker(editor.markScreenPosition([0, 0]), {
        type: "overlay",
        item: low,
        side: "above",
        priority: 0,
      });
      await component.getNextUpdatePromise();

      const lowWrapper = low.parentElement;
      assert.equal(lowWrapper.dataset.overlayPosition, "below");
      assert.equal(lowWrapper.hasAttribute("data-overlay-displaced"), false);
      assertPixels(lowWrapper.getBoundingClientRect().top, clientTopForLine(component, 1));
      assert.equal(
        rectsIntersect(
          high.parentElement.getBoundingClientRect(),
          lowWrapper.getBoundingClientRect(),
        ),
        true,
      );
    });

    it("does not let an overlay that opted out of overflow avoidance claim or block a side", async (t) => {
      const { component, editor } = buildOverlayEditor(t);

      const optedOut = buildOverlayItem();
      const normal = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: optedOut,
        avoidOverflow: false,
        priority: 1,
      });
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: normal,
        priority: 0,
      });
      await component.getNextUpdatePromise();

      assert.equal(normal.parentElement.dataset.overlayPosition, "below");
      assertPixels(
        normal.parentElement.getBoundingClientRect().top,
        clientTopForLine(component, 5),
      );
      assertPixels(
        optedOut.parentElement.getBoundingClientRect().top,
        clientTopForLine(component, 5),
      );
    });

    it("does not treat an overlay with no size as an obstacle", async (t) => {
      const { component, editor } = buildOverlayEditor(t);

      // Nothing drawn, but margins of its own — which must claim nothing.
      const empty = buildOverlayItem(0);
      empty.style.width = "0px";
      const normal = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: empty,
        priority: 1,
      });
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: normal,
        priority: 0,
      });
      await component.getNextUpdatePromise();

      assert.equal(normal.parentElement.dataset.overlayPosition, "below");
      assertPixels(
        normal.parentElement.getBoundingClientRect().top,
        clientTopForLine(component, 5),
      );
    });

    for (const initialHeight of [0, 20]) {
      it(`fits an initially ${initialHeight}px overlay after its first real size notification`, async (t) => {
        const { component, element, editor } = buildComponent({
          width: 200,
          height: 300,
          attach: false,
          updatedSynchronously: true,
        });
        element.style.lineHeight = "16px";
        let windowInnerHeight = 100000;
        const contentTop = attachWithWindowHeight(t, component, () => windowInnerHeight);
        windowInnerHeight = contentTop() + 200;

        const item = buildOverlayItem(initialHeight);
        editor.decorateMarker(editor.markScreenPosition([10, 0]), {
          type: "overlay",
          item,
        });
        const overlayComponent = component.overlayComponentsByElement.get(item);
        assert.equal(item.parentElement.dataset.overlayPosition, "below");
        assert.equal(overlayComponent.currentContentRect, null);

        // A synchronous caret measurement can mount the popup before its
        // queued content is written. Grow it in this same task, so the first
        // observer delivery already carries the final size, not a resize
        // relative to an earlier notification. No wheel or editor update is
        // allowed to repair the placement on the observer's behalf.
        item.style.height = "40px";
        await waitForFrames(() => overlayComponent.currentContentRect?.height === 40, {
          frames: 60,
          description: "the overlay's first real size notification",
        });

        assert.equal(item.parentElement.dataset.overlayPosition, "above");
        assert.ok(item.getBoundingClientRect().top >= 0);
        assert.ok(item.getBoundingClientRect().bottom <= windowInnerHeight);
      });
    }

    for (const lifecycle of ["destruction", "detachment"]) {
      it(`does not reobserve overlay content after ${lifecycle} during resize delivery`, async (t) => {
        const { component, element, editor } = buildComponent({
          width: 200,
          height: 300,
          attach: false,
          updatedSynchronously: true,
        });
        element.style.lineHeight = "16px";
        attachWithWindowHeight(t, component, () => 100000);

        const item = buildOverlayItem();
        const decoration = editor.decorateMarker(editor.markScreenPosition([4, 5]), {
          type: "overlay",
          item,
        });
        const overlayComponent = component.overlayComponentsByElement.get(item);
        await waitForFrames(() => overlayComponent.currentContentRect?.height === 20, {
          frames: 60,
          description: "the overlay's initial size notification",
        });

        // The rectangle is published before the initial observer reconnects on
        // nextTick. Finish that delivery before observing the later teardown.
        await new Promise((resolve) => process.nextTick(resolve));
        const observe = t.mock.method(overlayComponent.resizeObserver, "observe");
        const originalDidResize = overlayComponent.props.didResize;
        const resize = t.mock.method(overlayComponent.props, "didResize", (resized) => {
          originalDidResize(resized);
          if (lifecycle === "destruction") decoration.destroy();
          else overlayComponent.didDetach();
        });
        item.style.height = "40px";
        await waitForFrames(() => resize.mock.callCount() > 0, {
          frames: 60,
          description: `overlay ${lifecycle} during real resize delivery`,
        });
        await new Promise((resolve) => process.nextTick(resolve));

        assert.equal(observe.mock.callCount(), 0);
        if (lifecycle === "destruction") {
          assert.equal(component.overlayComponentsByElement.has(item), false);
          assert.equal(item.isConnected, false);
        }
      });
    }

    it("re-places every overlay when one of them resizes", async (t) => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      let windowInnerHeight = 100000;
      const contentTop = attachWithWindowHeight(t, component, () => windowInnerHeight);

      // Room below row 10 for a 20px overlay, but not for a 40px one.
      windowInnerHeight = contentTop() + 200;

      const high = buildOverlayItem();
      const low = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([10, 0]), {
        type: "overlay",
        item: high,
        priority: 1,
      });
      editor.decorateMarker(editor.markScreenPosition([10, 0]), {
        type: "overlay",
        item: low,
        priority: 0,
      });
      await component.getNextUpdatePromise();

      assert.equal(high.parentElement.dataset.overlayPosition, "below");
      assert.equal(low.parentElement.dataset.overlayPosition, "above");

      // The high-priority overlay grows out of the space below the line and
      // flips over it, which frees that space for the one that had yielded.
      const highComponent = component.overlayComponentsByElement.get(high);
      high.style.height = "40px";
      {
        const nextOverlayUpdate = highComponent.getNextUpdatePromise();
        highComponent.props.didResize(highComponent);
        await nextOverlayUpdate;
      }

      assert.equal(high.parentElement.dataset.overlayPosition, "above");
      assert.equal(low.parentElement.dataset.overlayPosition, "below");
    });

    it("resolves the resized overlay's update promise when its placement is unchanged", async (t) => {
      const { component, editor } = buildOverlayEditor(t);

      const item = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), { type: "overlay", item });
      await component.getNextUpdatePromise();

      // Nothing about the placement changes here. The overlay that reported the
      // resize is waiting on this promise all the same, so it is always updated
      // — skipping it because it did not move would hang rather than fail.
      const overlayComponent = component.overlayComponentsByElement.get(item);
      const nextOverlayUpdate = overlayComponent.getNextUpdatePromise();
      overlayComponent.props.didResize(overlayComponent);
      await nextOverlayUpdate;

      assert.equal(item.parentElement.dataset.overlayPosition, "below");
    });
  });
});
