const { describe, beforeEach, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { copyableElement } = require("../../../spec/helpers/pane-item-fixtures");
const PaneContainer = require("../../../src/workspace/panes/pane-container");

describe("PaneElement", function () {
  let [paneElement, container, containerElement, pane] = [];

  beforeEach(function (t) {
    t.mock.method(lumine.applicationDelegate, "open", () => {});

    container = new PaneContainer({
      location: "center",
      config: lumine.config,
      confirm: lumine.window.confirm.bind(lumine.window),
      viewRegistry: lumine.views,
      applicationDelegate: lumine.applicationDelegate,
    });
    containerElement = container.getElement();
    pane = container.getActivePane();
    paneElement = pane.getElement();
  });

  describe("when the pane's active status changes", function () {
    it("preserves the .active class when an active pane is attached", function () {
      assert.equal(pane.isActive(), true);
      assert.match(paneElement.className, /active/);

      globalThis.attachToDOM(paneElement);

      assert.match(paneElement.className, /active/);
    });

    it("adds or removes the .active class as appropriate", function () {
      const pane2 = pane.splitRight();
      assert.equal(pane2.isActive(), true);

      assert.doesNotMatch(paneElement.className, /active/);
      pane.activate();
      assert.match(paneElement.className, /active/);
      pane2.activate();
      assert.doesNotMatch(paneElement.className, /active/);
    });
  });

  describe("when the pane is empty", function () {
    const watermarkStyle = () => getComputedStyle(paneElement.itemViews, "::after");

    beforeEach(function () {
      containerElement.style.setProperty("--text-color-faded", "rgb(1, 2, 3)");
      containerElement.style.width = "800px";
      containerElement.style.height = "500px";
      globalThis.attachToDOM(containerElement);
    });

    afterEach(function () {
      document.body.classList.remove("is-unloading");
      lumine.config.unset("core.showEmptyPaneLogo");
    });

    it("shows the Lumine mark until an item is added", async function () {
      assert.equal(watermarkStyle().content, '""');
      assert.equal(watermarkStyle().backgroundColor, "rgb(1, 2, 3)");
      assert.ok(watermarkStyle().webkitMaskImage.includes("lumine-raw.svg"));
      assert.ok(watermarkStyle().maskImage.includes("lumine-raw.png"));
      assert.equal(watermarkStyle().maskSize, "contain");
      assert.equal(watermarkStyle().maskRepeat, "no-repeat");
      const urls = [...watermarkStyle().maskImage.matchAll(/url\("([^"]+)"\)/g)];
      assert.equal(urls.length, 2);
      for (const [, url] of urls) {
        const image = new Image();
        image.src = url;
        await image.decode();
        assert.equal(image.naturalWidth, url.endsWith(".png") ? 1024 : 128);
        assert.equal(image.naturalHeight, image.naturalWidth);
      }

      const item = copyableElement("div");
      pane.addItem(item);
      assert.equal(watermarkStyle().content, "none");

      await pane.destroyItem(item);
      assert.equal(watermarkStyle().content, '""');
    });

    it("blocks native selection on the empty surface while keeping it a drop target", function () {
      const surface = paneElement.itemViews;
      assert.equal(getComputedStyle(surface).userSelect, "none");
      assert.equal(getComputedStyle(surface).pointerEvents, "auto");

      pane.addItem(copyableElement("div"));
      assert.notEqual(getComputedStyle(surface).userSelect, "none");
    });

    it("does not show the mark in a dock pane", function () {
      const dock = document.createElement("lumine-dock");
      containerElement.remove();
      dock.appendChild(containerElement);
      globalThis.attachToDOM(dock);

      assert.equal(watermarkStyle().content, "none");
    });

    it("follows the empty-pane logo setting live", function () {
      assert.equal(lumine.config.get("core.showEmptyPaneLogo"), true);
      assert.ok(paneElement.classList.contains("empty-pane-logo-visible"));
      assert.equal(watermarkStyle().content, '""');

      lumine.config.set("core.showEmptyPaneLogo", false);
      assert.ok(!paneElement.classList.contains("empty-pane-logo-visible"));
      assert.equal(watermarkStyle().content, "none");

      lumine.config.set("core.showEmptyPaneLogo", true);
      assert.ok(paneElement.classList.contains("empty-pane-logo-visible"));
      assert.equal(watermarkStyle().content, '""');
    });

    it("hides the mark while the editor window unloads", function () {
      assert.equal(watermarkStyle().content, '""');

      document.body.classList.add("is-unloading");

      assert.equal(watermarkStyle().content, "none");
    });

    window.itWithDocumentFocus(
      "keeps a selected empty pane neutral while its window is blurred",
      function () {
        const wasBlurred = document.body.classList.contains("is-blurred");
        const probe = document.createElement("span");
        paneElement.appendChild(probe);
        const color = (value) => {
          probe.style.backgroundColor = value;
          return getComputedStyle(probe).backgroundColor;
        };
        const accent = color("var(--accent-indicator-color)");
        const neutral = color(
          "color-mix(in srgb, var(--pane-active-indicator-color) 75%, var(--text-color))",
        );
        const indicator = () => getComputedStyle(paneElement.itemViews, "::before");
        try {
          paneElement.focus();
          assert.equal(paneElement.matches(":focus-within"), true);
          for (const visible of [true, false]) {
            lumine.config.set("core.showEmptyPaneLogo", visible);
            document.body.classList.remove("is-blurred");
            assert.equal(indicator().backgroundColor, accent);
            document.body.classList.add("is-blurred");
            assert.equal(pane.isActive(), true);
            assert.equal(indicator().visibility, "visible");
            assert.equal(indicator().backgroundColor, neutral);
          }
        } finally {
          document.body.classList.toggle("is-blurred", wasBlurred);
          probe.remove();
        }
      },
    );

    it("moves the mark above background tips and restores it when they leave", function () {
      const styles = document.createElement("style");
      styles.textContent =
        "lumine-pane > .item-views:empty::after { transition: none !important; }";
      globalThis.attachToDOM(styles);
      const centeredTransform = watermarkStyle().transform;
      const centeredTop = watermarkStyle().top;
      assert.notEqual(centeredTransform, "none");
      const transform = new DOMMatrixReadOnly(centeredTransform);
      assert.ok(Math.abs(transform.m41 - -parseFloat(watermarkStyle().width) / 2) < 0.5 * 10 ** -1);
      assert.ok(
        Math.abs(transform.m42 - -parseFloat(watermarkStyle().height) / 2) < 0.5 * 10 ** -1,
      );

      const backgroundTips = document.createElement("background-tips");
      paneElement.appendChild(backgroundTips);
      assert.notEqual(watermarkStyle().transform, "none");
      assert.notEqual(watermarkStyle().transform, centeredTransform);
      assert.equal(watermarkStyle().top, centeredTop);

      backgroundTips.remove();
      assert.equal(watermarkStyle().transform, centeredTransform);
      assert.equal(watermarkStyle().top, centeredTop);
    });

    it("animates toward background tips but returns to centre immediately", function () {
      assert.equal(watermarkStyle().transitionDuration, "0s");

      const backgroundTips = document.createElement("background-tips");
      paneElement.appendChild(backgroundTips);
      assert.equal(watermarkStyle().transitionDuration, "0.3s");
      assert.equal(watermarkStyle().transitionProperty, "transform");

      backgroundTips.remove();
      assert.equal(watermarkStyle().transitionDuration, "0s");
    });

    it("keeps the indicator centred on the moving logo after closing the active sibling", async function () {
      const sibling = pane.splitRight();
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      await frame();
      await frame();
      sibling.destroy();
      paneElement.appendChild(document.createElement("background-tips"));

      const centre = (pseudo) => {
        const style = getComputedStyle(paneElement.itemViews, pseudo);
        const matrix = new DOMMatrixReadOnly(style.transform);
        return {
          x: parseFloat(style.left) + matrix.m41 + parseFloat(style.width) / 2,
          y: parseFloat(style.top) + matrix.m42 + parseFloat(style.height) / 2,
        };
      };
      centre("::after");
      const transitions = paneElement.itemViews
        .getAnimations({ subtree: true })
        .filter((animation) => animation.transitionProperty === "transform");
      for (const transition of transitions) transition.pause();
      const positions = [];
      for (const time of [0, 75, 150, 225, 300]) {
        for (const transition of transitions) transition.currentTime = time;
        const indicator = centre("::before");
        const logo = centre("::after");
        assert.ok(Math.abs(indicator.x - logo.x) < 0.5 * 10 ** -2);
        assert.ok(Math.abs(indicator.y - logo.y) < 0.5 * 10 ** -2);
        positions.push(logo.y);
      }
      assert.ok(Math.abs(positions.at(-1) - positions[0]) > 1);
      for (const transition of transitions) transition.finish();
    });

    it("keeps its composition position when the empty viewport is resized", function () {
      const styles = document.createElement("style");
      styles.textContent =
        "lumine-pane > .item-views:empty::after { transition: none !important; }";
      globalThis.attachToDOM(styles);
      containerElement.style.setProperty("--ui-spacing", "8px");
      const backgroundTips = document.createElement("background-tips");
      paneElement.appendChild(backgroundTips);
      for (const height of [300.375, 900.625]) {
        containerElement.style.height = `${height}px`;
        const viewportHeight = paneElement.itemViews.getBoundingClientRect().height;
        const markHeight = parseFloat(watermarkStyle().height);
        const rootFontSize = parseFloat(getComputedStyle(document.documentElement).fontSize);
        const offset = Math.min(8 * rootFontSize, 0.18 * viewportHeight);
        const transform = new DOMMatrixReadOnly(watermarkStyle().transform);
        assert.ok(Math.abs(parseFloat(watermarkStyle().top) - viewportHeight / 2) < 0.5 * 10 ** -1);
        assert.ok(Math.abs(transform.m42 - (offset - markHeight - 24)) < 0.5 * 10 ** -1);
      }
    });

    it("centres a six-pixel indicator over the mark at default and custom offsets", function () {
      const styles = document.createElement("style");
      styles.textContent =
        "lumine-pane > .item-views:empty::before, lumine-pane > .item-views:empty::after { transition: none !important; }";
      globalThis.attachToDOM(styles);
      const indicator = () => getComputedStyle(paneElement.itemViews, "::before");
      const centre = (style) => {
        const transform = new DOMMatrixReadOnly(style.transform);
        return [
          parseFloat(style.left) + transform.m41 + parseFloat(style.width) / 2,
          parseFloat(style.top) + transform.m42 + parseFloat(style.height) / 2,
        ];
      };
      assert.equal(indicator().width, "6px");
      assert.equal(indicator().height, "6px");
      assert.equal(indicator().borderRadius, "50%");
      for (const tips of [false, true]) {
        if (tips) paneElement.appendChild(document.createElement("background-tips"));
        for (const height of [300.375, 900.625]) {
          containerElement.style.height = height + "px";
          for (const offset of ["", "30px", "20%", "min(8rem, 25%)"]) {
            paneElement.style.setProperty("--empty-pane-content-offset", offset);
            const [x, y] = centre(indicator());
            const [markX, markY] = centre(watermarkStyle());
            assert.ok(
              Math.abs(x - markX) < 0.05 && Math.abs(y - markY) < 0.05,
              "indicator moved off centre",
            );
          }
        }
      }
    });

    it("preserves custom offsets and leaves populated viewports outside size containment", function () {
      const backgroundTips = document.createElement("background-tips");
      paneElement.appendChild(backgroundTips);
      for (const offset of ["30px", "20%", "min(8rem, 25%)"]) {
        paneElement.style.setProperty("--empty-pane-content-offset", offset);
        assert.equal(getComputedStyle(paneElement.itemViews).containerType, "normal");
        assert.equal(watermarkStyle().transitionProperty, "top, transform");
      }
      paneElement.style.removeProperty("--empty-pane-content-offset");
      assert.equal(getComputedStyle(paneElement.itemViews).containerType, "size");
      pane.addItem(copyableElement("div"));
      assert.equal(getComputedStyle(paneElement.itemViews).containerType, "normal");
      assert.equal(watermarkStyle().content, "none");
    });

    it("keeps background tips after the item views when the pane reconnects", function () {
      const backgroundTips = document.createElement("background-tips");
      paneElement.appendChild(backgroundTips);
      assert.equal(paneElement.itemViews.nextElementSibling, backgroundTips);

      containerElement.remove();
      globalThis.attachToDOM(containerElement);

      assert.equal(paneElement.itemViews.nextElementSibling, backgroundTips);
    });
  });

  describe("the active pane item marker", function () {
    const markedViews = (element = paneElement) =>
      Array.from(element.itemViews.querySelectorAll(":scope > [data-active-pane-item]"));

    it("marks only the selected root in each pane independently of focus", function () {
      const separated = copyableElement("div");
      separated.classList.add("tab-content-separated");
      const connected = copyableElement("div");
      pane.addItem(separated);
      pane.addItem(connected);
      assert.deepEqual(markedViews(), [separated]);

      pane.activateItem(connected);
      assert.deepEqual(markedViews(), [connected]);
      assert.equal(separated.parentNode, paneElement.itemViews);
      assert.equal(separated.classList.contains("tab-content-separated"), true);

      const siblingItem = copyableElement("div");
      const sibling = pane.splitRight({ items: [siblingItem] });
      assert.deepEqual(markedViews(), [connected]);
      assert.deepEqual(markedViews(sibling.getElement()), [siblingItem]);
      pane.activate();
      assert.deepEqual(markedViews(), [connected]);
      assert.deepEqual(markedViews(sibling.getElement()), [siblingItem]);
    });

    it("clears a retained root when the pane becomes empty and marks it again on reuse", function () {
      const item = copyableElement("div");
      pane.addItem(item);
      assert.deepEqual(markedViews(), [item]);

      pane.removeItem(item, true, { preservePane: true, retainView: true });
      assert.equal(item.parentNode, paneElement.itemViews);
      assert.deepEqual(markedViews(), []);

      pane.addItem(item, { moved: true });
      assert.deepEqual(markedViews(), [item]);
    });

    it("does not carry selection into an occupied destination until the moved item is activated", function () {
      globalThis.attachToDOM(containerElement);
      const remaining = copyableElement("div");
      const moved = copyableElement("div");
      moved.classList.add("tab-content-separated");
      pane.addItems([remaining, moved]);
      pane.activateItem(moved);
      const destinationItem = copyableElement("div");
      const destination = pane.splitRight({ items: [destinationItem] });

      pane.moveItemToPane(moved, destination);
      assert.deepEqual(markedViews(), [remaining]);
      assert.deepEqual(markedViews(destination.getElement()), [destinationItem]);
      assert.equal(moved.hasAttribute("data-active-pane-item"), false);
      assert.equal(moved.classList.contains("tab-content-separated"), true);

      destination.activateItem(moved);
      assert.deepEqual(markedViews(destination.getElement()), [moved]);
      assert.equal(destinationItem.hasAttribute("data-active-pane-item"), false);
    });

    it("restores the source marker when a move is rejected during removal", function () {
      const item = copyableElement("div");
      pane.addItem(item);
      const destination = pane.splitRight();
      const subscription = pane.onDidRemoveItem(() => destination.destroy());
      try {
        assert.throws(() => pane.moveItemToPane(item, destination));
        assert.equal(pane.getActiveItem(), item);
        assert.equal(item.parentNode, paneElement.itemViews);
        assert.deepEqual(markedViews(), [item]);
      } finally {
        subscription.dispose();
      }
    });

    it("releases the marker when its pane is destroyed", function () {
      const item = copyableElement("div");
      pane.addItem(item);
      assert.equal(item.hasAttribute("data-active-pane-item"), true);

      pane.destroy();
      assert.equal(item.hasAttribute("data-active-pane-item"), false);
    });
  });

  describe("when the active item changes", function () {
    it("keeps a partially visible pane in place when focus follows the selected editor", async (t) => {
      const viewport = document.createElement("div");
      viewport.style.cssText =
        "position:fixed;left:0;top:0;width:720px;height:340px;overflow:auto;overflow-anchor:none";
      const spacer = document.createElement("div");
      spacer.style.height = "370px";
      containerElement.style.cssText = "position:relative;width:660px;height:280px";
      viewport.append(spacer, containerElement, spacer.cloneNode());
      globalThis.attachToDOM(viewport);
      const first = lumine.workspace.buildTextEditor({ autoHeight: false });
      const second = lumine.workspace.buildTextEditor({ autoHeight: false });
      t.after(() => {
        first.destroy();
        second.destroy();
      });
      first.setText("text\n".repeat(150));
      pane.activateItem(first);
      await waitForFrames(() => first.getElement().getMaxScrollTop() > 370);
      first.getElement().setScrollTop(370);
      pane.activateItem(second);
      second.getElement().focus();
      viewport.scrollTop = 128;
      await new Promise(requestAnimationFrame);
      assert.ok(second.getElement().contains(document.activeElement));
      const top = viewport.scrollTop;
      assert.ok(top > 0);
      pane.activateItem(first);
      await new Promise(requestAnimationFrame);
      assert.ok(first.getElement().contains(document.activeElement));
      assert.equal(first.getElement().getScrollTop(), 370);
      assert.equal(viewport.scrollTop, top);
    });

    for (const previous of ["", "old text"]) {
      it(`paints a hidden edit before revealing a ${previous ? "stale" : "blank"} tab without taking focus`, async (t) => {
        containerElement.style.cssText = "width: 640px; height: 360px";
        globalThis.attachToDOM(containerElement);
        const editor = lumine.workspace.buildTextEditor({ autoHeight: false });
        t.after(() => editor.destroy());
        editor.setText(previous);
        const element = editor.getElement();
        element.setUpdatedSynchronously(false);
        pane.activateItem(editor);
        const line = () => element.querySelector(".line:not(.dummy):not([data-off-screen])");
        await waitForFrames(() => line()?.textContent.trim() === previous);
        const other = copyableElement("div");
        pane.activateItem(other);
        const control = document.createElement("button");
        globalThis.attachToDOM(control);
        control.focus();
        await waitForFrames(() => !element.component.visible && !element.offsetWidth);
        editor.setText("current text");

        // Resize observers run after layout and before paint. Waiting only
        // for the next animation frame misses a stale frame on tab reveal.
        let firstPaint;
        const observer = new ResizeObserver(([entry]) => {
          if (entry.contentRect.width > 0 && !firstPaint) {
            firstPaint = { text: line()?.textContent.trim(), focus: document.activeElement };
          }
        });
        t.after(() => observer.disconnect());
        observer.observe(element);
        pane.activateItem(editor);
        await waitForFrames(() => firstPaint);
        assert.equal(firstPaint.text, "current text");
        assert.equal(firstPaint.focus, control);
        assert.equal(document.activeElement, control);
      });
    }

    it("does not resume an active editor resized outside the viewport", async (t) => {
      containerElement.style.cssText = "position:fixed;left:-2000px;width:640px;height:360px";
      globalThis.attachToDOM(containerElement);
      const editor = lumine.workspace.buildTextEditor({ autoHeight: false });
      t.after(() => editor.destroy());
      const element = editor.getElement();
      pane.activateItem(editor);
      await waitForFrames(() => element.offsetWidth > 0 && !element.component.visible);

      const initialWidth = element.offsetWidth;
      let resized = false;
      const observer = new ResizeObserver(() => {
        if (element.offsetWidth !== initialWidth) resized = true;
      });
      observer.observe(element);
      t.after(() => observer.disconnect());
      containerElement.style.width = "480px";
      await waitForFrames(() => resized);
      assert.equal(element.component.visible, false);
    });

    it("hides all item elements except the active one", function () {
      const item1 = copyableElement("div");
      const item2 = copyableElement("div");
      const item3 = copyableElement("div");
      pane.addItem(item1);
      pane.addItem(item2);
      pane.addItem(item3);

      assert.equal(pane.getActiveItem(), item1);
      assert.notEqual(item1.parentElement, undefined);
      assert.equal(item1.style.display, "");
      assert.equal(item2.parentElement, null);
      assert.equal(item3.parentElement, null);

      pane.activateItem(item2);
      assert.notEqual(item2.parentElement, undefined);
      assert.equal(item1.style.display, "none");
      assert.equal(item2.style.display, "");
      assert.equal(item1.hasAttribute("data-active-pane-item"), false);
      assert.equal(item2.hasAttribute("data-active-pane-item"), true);
      assert.equal(item3.parentElement, null);

      pane.activateItem(item3);
      assert.notEqual(item3.parentElement, undefined);
      assert.equal(item1.style.display, "none");
      assert.equal(item2.style.display, "none");
      assert.equal(item3.style.display, "");
    });

    it("shows the active item's view when the pane element is reattached", function () {
      // Splitting a pane replaces it with an axis containing it, so the pane
      // element is detached and reattached. An item activated during that
      // window is only hidden, never shown, so reattaching has to show it.
      const item1 = copyableElement("div");
      const item2 = copyableElement("div");
      pane.addItem(item1);
      pane.addItem(item2);
      globalThis.attachToDOM(paneElement);

      pane.activateItem(item2);
      pane.activateItem(item1);
      assert.equal(item2.style.display, "none");

      paneElement.remove();
      pane.activateItem(item2);
      globalThis.attachToDOM(paneElement);

      assert.equal(item1.style.display, "none");
      assert.equal(item2.style.display, "");
    });

    it("transfers focus to the new item if the previous item was focused", function () {
      const item1 = copyableElement("div");
      item1.tabIndex = -1;
      const item2 = copyableElement("div");
      item2.tabIndex = -1;
      pane.addItem(item1);
      pane.addItem(item2);
      globalThis.attachToDOM(paneElement);
      paneElement.focus();

      assert.equal(document.activeElement, item1);
      pane.activateItem(item2);
      assert.equal(document.activeElement, item2);
    });

    it("keeps focus in the pane when the focused last item is destroyed", async function () {
      // Removing the focused element drops focus on `body` without firing any
      // blur event. With no next item to hand focus to, the pane element
      // itself has to take it, or the workspace ends up with nothing focused.
      const item = copyableElement("div");
      item.tabIndex = -1;
      pane.addItem(item);
      globalThis.attachToDOM(paneElement);
      item.focus();
      assert.equal(document.activeElement, item);

      await pane.destroyItem(item);

      assert.equal(pane.isAlive(), true);
      assert.equal(pane.getItems().length, 0);
      assert.equal(document.activeElement, paneElement);
    });

    describe("if the active item is a model object", () => {
      it("retrieves the associated view from lumine.views and appends it to the itemViews div", function () {
        class TestModel {
          canCopy() {
            return false;
          }
        }

        lumine.views.addViewProvider(TestModel, function (model) {
          const view = copyableElement("div");
          view.model = model;
          return view;
        });

        const item1 = new TestModel();
        const item2 = new TestModel();
        pane.addItem(item1);
        pane.addItem(item2);

        assert.equal(paneElement.itemViews.children[0].model, item1);
        assert.equal(paneElement.itemViews.children[0].style.display, "");
        pane.activateItem(item2);
        assert.equal(paneElement.itemViews.children[1].model, item2);
        assert.equal(paneElement.itemViews.children[0].style.display, "none");
        assert.equal(paneElement.itemViews.children[1].style.display, "");
        assert.equal(
          paneElement.itemViews.children[0].hasAttribute("data-active-pane-item"),
          false,
        );
        assert.equal(paneElement.itemViews.children[1].hasAttribute("data-active-pane-item"), true);
      });
    });

    describe("when the new active implements .getPath()", function () {
      it("adds the file path and file name as a data attribute on the pane", function () {
        const item1 = copyableElement("div");
        item1.getPath = () => "/foo/bar.txt";
        const item2 = copyableElement("div");
        pane.addItem(item1);
        pane.addItem(item2);

        assert.equal(paneElement.dataset.activeItemPath, "/foo/bar.txt");
        assert.equal(paneElement.dataset.activeItemName, "bar.txt");

        pane.activateItem(item2);

        assert.equal(paneElement.dataset.activeItemPath, undefined);
        assert.equal(paneElement.dataset.activeItemName, undefined);

        pane.activateItem(item1);
        assert.equal(paneElement.dataset.activeItemPath, "/foo/bar.txt");
        assert.equal(paneElement.dataset.activeItemName, "bar.txt");

        pane.destroyItems();
        assert.equal(paneElement.dataset.activeItemPath, undefined);
        assert.equal(paneElement.dataset.activeItemName, undefined);
      });

      describe("when the path of the item changes", function () {
        let [item1, item2] = [];

        beforeEach(function () {
          item1 = copyableElement("div");
          item1.path = "/foo/bar.txt";
          item1.changePathCallbacks = [];
          item1.setPath = function (path) {
            this.path = path;
            for (let callback of Array.from(this.changePathCallbacks)) {
              callback();
            }
          };
          item1.getPath = function () {
            return this.path;
          };
          item1.onDidChangePath = function (callback) {
            this.changePathCallbacks.push(callback);
            return {
              dispose: () => {
                this.changePathCallbacks = this.changePathCallbacks.filter((f) => f !== callback);
              },
            };
          };

          item2 = copyableElement("div");

          pane.addItem(item1);
          pane.addItem(item2);
        });

        it("only updates changed attributes and follows the selected item across reattachment", () => {
          item2.getPath = () => "/other/bar.txt";
          globalThis.attachToDOM(paneElement);
          const observer = new MutationObserver(() => {});
          observer.observe(paneElement, {
            attributeFilter: ["data-active-item-name", "data-active-item-path"],
          });
          for (const item of [item2, item1, item2]) {
            pane.activateItem(item);
            assert.deepEqual(
              observer.takeRecords().map((entry) => entry.attributeName),
              ["data-active-item-path"],
            );
            assert.equal(paneElement.dataset.activeItemPath, item.getPath());
            assert.equal(paneElement.dataset.activeItemName, "bar.txt");
          }
          observer.disconnect();

          paneElement.remove();
          item1.setPath(null);
          pane.activateItem(item1);
          globalThis.attachToDOM(paneElement);
          assert.equal(paneElement.dataset.activeItemPath, undefined);
          assert.equal(item1.changePathCallbacks.length, 1);
          item1.setPath("/new/main.js");
          assert.equal(paneElement.dataset.activeItemPath, "/new/main.js");
          assert.equal(paneElement.dataset.activeItemName, "main.js");
          pane.activateItem(item2);
          assert.equal(item1.changePathCallbacks.length, 0);
        });

        it("changes the file path and file name data attributes on the pane if the active item path is changed", function () {
          assert.equal(paneElement.dataset.activeItemPath, "/foo/bar.txt");
          assert.equal(paneElement.dataset.activeItemName, "bar.txt");

          item1.setPath("/foo/bar1.txt");

          assert.equal(paneElement.dataset.activeItemPath, "/foo/bar1.txt");
          assert.equal(paneElement.dataset.activeItemName, "bar1.txt");

          pane.activateItem(item2);

          assert.equal(paneElement.dataset.activeItemPath, undefined);
          assert.equal(paneElement.dataset.activeItemName, undefined);

          item1.setPath("/foo/bar2.txt");

          assert.equal(paneElement.dataset.activeItemPath, undefined);
          assert.equal(paneElement.dataset.activeItemName, undefined);

          pane.activateItem(item1);

          assert.equal(paneElement.dataset.activeItemPath, "/foo/bar2.txt");
          assert.equal(paneElement.dataset.activeItemName, "bar2.txt");
        });
      });
    });
  });

  describe("when an item is removed from the pane", function () {
    describe("when the destroyed item is an element", () => {
      it("removes the item from the itemViews div", function () {
        const item1 = copyableElement("div");
        const item2 = copyableElement("div");
        pane.addItem(item1);
        pane.addItem(item2);
        paneElement = pane.getElement();

        assert.equal(item1.parentElement, paneElement.itemViews);
        pane.destroyItem(item1);
        assert.equal(item1.parentElement, null);
        assert.equal(item2.parentElement, paneElement.itemViews);
        pane.destroyItem(item2);
        assert.equal(item2.parentElement, null);
      });
    });

    describe("when the destroyed item is a model", () => {
      it("removes the model's associated view", function () {
        class TestModel {
          canCopy() {
            return false;
          }
        }

        lumine.views.addViewProvider(TestModel, function (model) {
          const view = copyableElement("div");
          model.element = view;
          view.model = model;
          return view;
        });

        const item1 = new TestModel();
        const item2 = new TestModel();
        pane.addItem(item1);
        pane.addItem(item2);

        assert.equal(item1.element.parentElement, paneElement.itemViews);
        pane.destroyItem(item1);
        assert.equal(item1.element.parentElement, null);
        assert.equal(item2.element.parentElement, paneElement.itemViews);
        pane.destroyItem(item2);
        assert.equal(item2.element.parentElement, null);
      });
    });
  });

  describe("when the pane element is focused", function () {
    it("keeps keyboard input in the pane when switching to an unfocusable tab", async () => {
      const previous = copyableElement("div");
      const input = document.createElement("input");
      previous.appendChild(input);
      previous.setAttribute("data-retain-pane-layout", "");
      pane.activateItem(previous);
      globalThis.attachToDOM(paneElement);
      input.focus();
      assert.ok(document.activeElement === input);
      pane.activateItem(copyableElement("div"));
      assert.ok(document.activeElement === paneElement, "immediate pane fallback");
      await new Promise(requestAnimationFrame);
      assert.ok(document.activeElement === paneElement, "fallback survived layout");
    });

    it("honors focus chosen by an attachment hook during a tab switch", (t) => {
      const previous = copyableElement("div");
      const next = copyableElement("div");
      previous.tabIndex = next.tabIndex = -1;
      const field = document.createElement("input");
      pane.activateItem(previous);
      globalThis.attachToDOM(paneElement);
      globalThis.attachToDOM(field);
      previous.focus();
      assert.ok(document.activeElement === previous);
      const attach = lumine.views.didAttachPaneItem.bind(lumine.views);
      t.mock.method(lumine.views, "didAttachPaneItem", (...args) => {
        attach(...args);
        if (args[0] === next) field.focus();
      });
      pane.activateItem(next);
      assert.ok(document.activeElement === field, "the newer focus must win");
    });

    it("transfers focus to the active view", function () {
      const item = copyableElement("div");
      item.tabIndex = -1;
      pane.activateItem(item);
      globalThis.attachToDOM(paneElement);

      assert.equal(document.activeElement, document.body);
      paneElement.focus();
      assert.equal(document.activeElement, item);

      document.body.focus();
      pane.activate();
      assert.equal(document.activeElement, item);
    });

    it("leaves focus with an external field chosen while activating the item", (t) => {
      const field = document.createElement("input");
      const item = copyableElement("div");
      pane.activateItem(item);
      globalThis.attachToDOM(paneElement);
      globalThis.attachToDOM(field);
      const focus = t.mock.method(item, "focus", () => field.focus());
      paneElement.focusActiveView();
      assert.equal(focus.mock.callCount(), 1);
      assert.ok(document.activeElement === field);
    });

    it("restores normal focus handling after a view throws during activation", (t) => {
      const item = copyableElement("div");
      pane.activateItem(item);
      globalThis.attachToDOM(paneElement);
      const failure = new Error("failed focus");
      t.mock.method(item, "focus", () => {
        throw failure;
      });
      const previous = paneElement.isActivating;
      assert.throws(() => paneElement.activated(), failure);
      assert.equal(paneElement.isActivating, previous);
    });

    it("falls back to the pane when the active view cannot take focus from its tab bar", function () {
      const item = copyableElement("div");
      pane.activateItem(item);
      const tabBar = document.createElement("ul");
      tabBar.className = "tab-bar";
      tabBar.tabIndex = -1;
      globalThis.attachToDOM(paneElement);
      paneElement.insertBefore(tabBar, paneElement.itemViews);
      tabBar.focus();
      assert.equal(document.activeElement, tabBar);

      paneElement.focusActiveView();

      assert.equal(document.activeElement, paneElement);
    });

    it("reaches the active view even when no focus event is delivered", function () {
      const item = copyableElement("div");
      item.tabIndex = -1;
      pane.activateItem(item);
      globalThis.attachToDOM(paneElement);
      document.body.focus();

      // The pane element only hands focus on to its item from its own capture
      // listener, and a `focus()` call fires no event at all while the window
      // is not the focused one -- the state a native menu leaves the renderer
      // in. Swallowing the event here stands in for that, and what is left has
      // to be enough on its own.
      const swallow = (event) => event.stopPropagation();
      document.addEventListener("focus", swallow, { capture: true });
      try {
        pane.activate();
      } finally {
        document.removeEventListener("focus", swallow, { capture: true });
      }

      assert.equal(document.activeElement, item);
    });

    it("makes the pane active", function () {
      pane.splitRight();
      assert.equal(pane.isActive(), false);

      globalThis.attachToDOM(paneElement);
      paneElement.focus();

      assert.equal(pane.isActive(), true);
    });

    it("does not re-activate the pane when focus changes within the pane", function () {
      const item = copyableElement("div");
      const itemChild = copyableElement("div");
      item.tabIndex = -1;
      itemChild.tabIndex = -1;
      item.appendChild(itemChild);
      globalThis.attachToDOM(paneElement);

      pane.activateItem(item);
      pane.activate();

      let activationCount = 0;
      pane.onDidActivate(() => activationCount++);

      itemChild.focus();
      assert.equal(activationCount, 0);
    });
  });

  describe("when focus leaves the pane", function () {
    // Chromium fires a blur with a null relatedTarget while it unfocuses a
    // subtree that is about to be detached -- what collapsing an axis does to
    // the surviving pane. `connectedCallback` restores focus from the model's
    // claim after that reparent, so only a blur that names a successor may
    // clear the claim.
    it("keeps the model's focus claim when the blur names no successor", function () {
      globalThis.attachToDOM(paneElement);
      paneElement.focus();
      assert.equal(pane.isFocused(), true);

      paneElement.dispatchEvent(new FocusEvent("blur", { relatedTarget: null }));
      assert.equal(pane.isFocused(), true);
    });

    it("clears the model's focus claim when the blur names an element outside the pane", function () {
      globalThis.attachToDOM(paneElement);
      paneElement.focus();
      assert.equal(pane.isFocused(), true);

      const outside = document.createElement("div");
      outside.tabIndex = -1;
      globalThis.attachToDOM(outside);
      paneElement.dispatchEvent(new FocusEvent("blur", { relatedTarget: outside }));
      assert.equal(pane.isFocused(), false);
    });
  });

  describe("when the pane element is attached", () => {
    it("focuses the pane element if isFocused() returns true on its model", function () {
      pane.focus();
      globalThis.attachToDOM(paneElement);
      assert.equal(document.activeElement, paneElement);
    });
  });

  describe("resize", () => {
    it("shrinks independently of its contents' width", function () {
      globalThis.attachToDOM(containerElement);
      const item = copyableElement("div");
      item.style.width = "2000px";
      item.style.height = "30px";
      paneElement.insertBefore(item, paneElement.children[0]);

      paneElement.style.flexGrow = 0.1;
      assert.ok(paneElement.getBoundingClientRect().width > 0);
      assert.ok(paneElement.getBoundingClientRect().width < item.getBoundingClientRect().width);

      paneElement.style.flexGrow = 0;
      assert.equal(paneElement.getBoundingClientRect().width, 0);
    });
  });
});
