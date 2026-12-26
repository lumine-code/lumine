const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createScrollbarRuntime } = require("../../../../src/ui/scroll/overlay-scrollbar");
const hostDocument = document;
const frameCSS = fs.readFileSync(
  path.join(
    require("node:path").resolve(__dirname, "../../../../spec"),
    "../static/core-ui/scrollbars.css",
  ),
  "utf8",
);

describe("DOM overlay scrollbar end inset", () => {
  let frame, document, window, manager, element, content, controller, authoredStyle;

  afterEach(() => {
    manager?.dispose();
    frame?.remove();
  });

  async function scrollport({
    layout = "overlay",
    width = 900,
    height = 1000,
    padding = "",
    css = "",
    display = "block",
  } = {}) {
    frame = hostDocument.createElement("iframe");
    frame.style.cssText = "position:absolute;left:20px;top:20px;width:340px;height:220px";
    globalThis.attachToDOM(frame);
    document = frame.contentDocument;
    window = frame.contentWindow;
    document.body.dataset.scrollbarLayout = "gutter";
    // Use the same browser-only factory and stylesheet as isolated outputs.
    // About:blank inherits the editor's CSP, which forbids inline scripts.
    const coreStyle = document.createElement("style");
    coreStyle.textContent = frameCSS;
    document.head.appendChild(coreStyle);
    authoredStyle = document.createElement("style");
    authoredStyle.textContent = `
      * { box-sizing: border-box; }
      html, body { margin: 0; }
      #fixture { position: absolute; left: 10px; top: 10px; width: 300px; height: 180px; }
      #port { width: 100%; height: 100%; overflow: auto; }
      ${css}
    `;
    document.head.appendChild(authoredStyle);
    const fixture = document.createElement("section");
    fixture.id = "fixture";
    element = document.createElement("div");
    element.id = "port";
    element.dataset.scrollbarLayout = layout;
    element.style.display = display;
    if (padding) element.style.paddingBottom = padding;
    content = document.createElement("article");
    content.style.cssText = `width:${width}px;height:${height}px;flex-shrink:0`;
    element.appendChild(content);
    fixture.appendChild(element);
    document.body.appendChild(fixture);
    manager = new (createScrollbarRuntime().DOMScrollbarManager)({ document });
    controller = manager.attach(element, { policy: "always" });
    return fixture;
  }

  async function settle(condition = () => true, inspect = () => {}) {
    let stableFrames = 0;
    await waitForFrames(
      () => {
        inspect();
        const geometry = controller.publicGeometry;
        const stable =
          geometry &&
          geometry.viewportWidth === element.clientWidth &&
          geometry.viewportHeight === element.clientHeight &&
          geometry.scrollWidth === element.scrollWidth &&
          geometry.scrollHeight === element.scrollHeight &&
          !manager.pending &&
          !manager.writeRequest &&
          manager.dirty.size === 0 &&
          condition(geometry);
        stableFrames = stable ? stableFrames + 1 : 0;
        return stableFrames >= 2;
      },
      { frames: 120, description: "settled end-inset geometry" },
    );
    return controller.publicGeometry;
  }

  function expectLastContentAboveRail() {
    element.scrollTo({ top: element.scrollHeight, behavior: "instant" });
    const lastBottom = content.getBoundingClientRect().bottom;
    const trackTop = controller.horizontal.element.getBoundingClientRect().top;
    assert.ok(lastBottom <= trackTop + 0.5);
  }

  it("adds physical end space in the standalone frame without changing the viewport or children", async () => {
    const fixture = await scrollport();
    const geometry = await settle((value) => value.scrollEndInset === 10);
    assert.equal(geometry.scrollHeight, 1010);
    assert.equal(geometry.viewportWidth, 300);
    assert.equal(geometry.viewportHeight, 180);
    assert.equal(element.getBoundingClientRect().height, 180);
    assert.equal(element.parentElement, fixture);
    assert.deepEqual([...element.children], [content]);
    assert.equal(controller.layer.parentElement, fixture);
    assert.equal(window.getComputedStyle(element).paddingBottom, "10px");
    expectLastContentAboveRail();
  });

  for (const height of [20, 175, 180]) {
    it(`keeps ${height}px-high horizontally overflowing content above its rail`, async () => {
      await scrollport({ height });
      const geometry = await settle((value) => value.scrollEndInset === 10);
      assert.equal(geometry.canScrollVertically, height + 10 > 180);
      assert.equal(geometry.viewportHeight, 180);
      expectLastContentAboveRail();
    });
  }

  it("leaves vertical-only content alone and removes only its own reserve when horizontal overflow ends", async () => {
    await scrollport({ width: 240, padding: "6px" });
    let geometry = await settle((value) => value.scrollEndInset === 0);
    assert.equal(geometry.canScrollVertically, true);
    assert.equal(element.style.paddingBottom, "6px");
    assert.equal(element.style.getPropertyPriority("padding-bottom"), "");
    content.style.width = "900px";
    await settle((value) => value.scrollEndInset === 10);
    assert.equal(window.getComputedStyle(element).paddingBottom, "16px");
    expectLastContentAboveRail();
    content.style.width = "240px";
    geometry = await settle((value) => value.scrollEndInset === 0);
    assert.equal(geometry.canScrollHorizontally, false);
    assert.equal(element.style.paddingBottom, "6px");
    assert.equal(element.style.getPropertyPriority("padding-bottom"), "");
  });

  it("uses the native horizontal gutter once across overlay and gutter transitions", async () => {
    await scrollport({ padding: "4px" });
    await settle((value) => value.scrollEndInset === 10);
    element.dataset.scrollbarLayout = "gutter";
    let geometry = await settle((value) => value.layout === "gutter" && value.scrollEndInset === 0);
    assert.equal(element.style.paddingBottom, "4px");
    assert.equal(element.offsetHeight - element.clientHeight, geometry.horizontalSize);
    assert.equal(geometry.scrollHeight, 1004);
    expectLastContentAboveRail();
    element.dataset.scrollbarLayout = "overlay";
    geometry = await settle((value) => value.layout === "overlay" && value.scrollEndInset === 10);
    assert.equal(element.offsetHeight, element.clientHeight);
    assert.equal(geometry.scrollHeight, 1014);
    expectLastContentAboveRail();
  });

  it("recalculates gutter geometry when authored bottom padding is removed", async () => {
    await scrollport({ layout: "gutter", height: 480 });
    element.style.padding = "0";
    await settle((geometry) => geometry.scrollHeight === 480);
    element.style.paddingBottom = "120px";
    await settle((geometry) => geometry.scrollHeight === 600);
    const height = element.clientHeight;

    element.style.paddingBottom = "";
    const geometry = await settle();
    assert.equal(element.clientHeight, height);
    assert.equal(geometry.scrollHeight, 480);
    assert.equal(geometry.scrollEndInset, 0);
    assert.equal(element.style.paddingBottom, "");
  });

  it("preserves stylesheet padding, including important priority, across disposal", async () => {
    await scrollport({ css: "#port { padding-bottom: 7px !important; }" });
    await settle((value) => value.scrollEndInset === 10);
    assert.equal(window.getComputedStyle(element).paddingBottom, "17px");
    expectLastContentAboveRail();
    controller.dispose();
    assert.equal(element.style.paddingBottom, "");
    assert.equal(window.getComputedStyle(element).paddingBottom, "7px");
  });

  it("does not rediscover disposed chrome through its own padding restoration mutations", async () => {
    await scrollport({ padding: "5px" });
    await settle((value) => value.scrollEndInset === 10);
    controller.dispose();
    let frames = 0;
    await waitForFrames(() => ++frames >= 5, { frames: 20 });
    assert.equal(manager.controllers.has(element), false);
    assert.equal(element.style.paddingBottom, "5px");
    assert.equal(element.style.scrollPaddingBottom, "");
    assert.equal(element.classList.contains("lumine-scrollport"), false);
  });

  it("remeasures inherited authored padding after a same-document move with unchanged dimensions", async () => {
    const fixture = await scrollport({
      css: ".before #port { padding-bottom: 5px; scroll-padding-bottom: 7px; } .after #port { padding-bottom: 20px; scroll-padding-bottom: 9px; }",
    });
    fixture.className = "before";
    await settle(() => window.getComputedStyle(element).paddingBottom === "15px");
    const destination = document.createElement("section");
    destination.className = "after";
    destination.style.cssText =
      fixture.style.cssText || "position:absolute;left:10px;top:10px;width:300px;height:180px";
    document.body.appendChild(destination);
    destination.appendChild(element);
    await settle(() => window.getComputedStyle(element).paddingBottom === "30px");
    assert.equal(window.getComputedStyle(element).scrollPaddingBottom, "19px");
    expectLastContentAboveRail();
    controller.dispose();
    assert.equal(element.style.paddingBottom, "");
    assert.equal(window.getComputedStyle(element).paddingBottom, "20px");
  });

  for (const priority of ["", "important"]) {
    it(`restores the original authored inline padding with ${priority || "normal"} priority`, async () => {
      await scrollport({ width: 240 });
      element.style.setProperty("padding-bottom", "calc(3px + 5px)", priority);
      await settle((value) => value.scrollEndInset === 0);
      const original = element.style.getPropertyValue("padding-bottom");
      content.style.width = "900px";
      await settle((value) => value.scrollEndInset === 10);
      assert.equal(window.getComputedStyle(element).paddingBottom, "18px");
      controller.dispose();
      assert.equal(element.style.getPropertyValue("padding-bottom"), original);
      assert.equal(element.style.getPropertyPriority("padding-bottom"), priority);
    });
  }

  it("adopts a later authored inline change rather than restoring stale padding", async () => {
    await scrollport({ padding: "3px" });
    await settle((value) => value.scrollEndInset === 10);
    element.style.setProperty("padding-bottom", "11px", "important");
    await settle(() => window.getComputedStyle(element).paddingBottom === "21px");
    content.style.width = "240px";
    await settle((value) => value.scrollEndInset === 0);
    assert.equal(element.style.paddingBottom, "11px");
    assert.equal(element.style.getPropertyPriority("padding-bottom"), "important");
  });

  it("reinstates compensation when the author resets padding to its original value", async () => {
    await scrollport({ padding: "6px" });
    await settle((value) => value.scrollEndInset === 10);
    element.style.paddingBottom = "6px";
    await settle(() => window.getComputedStyle(element).paddingBottom === "16px");
    manager.refresh();
    await settle(() => window.getComputedStyle(element).paddingBottom === "16px");
    expectLastContentAboveRail();
    controller.dispose();
    assert.equal(element.style.paddingBottom, "6px");
    assert.equal(element.style.getPropertyPriority("padding-bottom"), "");
  });

  it("keeps native nearest-row reveal clear of the rail before reaching the end", async () => {
    await scrollport();
    const precedingRows = document.createElement("div");
    precedingRows.style.height = "960px";
    const row = document.createElement("div");
    row.style.cssText = "height:20px;width:100px";
    content.append(precedingRows, row);
    await settle((value) => value.scrollEndInset === 10);
    element.scrollTop = 790;
    row.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    assert.ok(
      row.getBoundingClientRect().bottom <=
        controller.horizontal.element.getBoundingClientRect().top + 0.5,
    );
    assert.ok(element.scrollTop < element.scrollHeight - element.clientHeight);
  });

  it("adds to authored scroll-padding and restores its original value and priority", async () => {
    await scrollport({ width: 240 });
    element.style.setProperty("scroll-padding-bottom", "7px", "important");
    await settle((value) => value.scrollEndInset === 0);
    assert.equal(window.getComputedStyle(element).scrollPaddingBottom, "7px");
    content.style.width = "900px";
    await settle((value) => value.scrollEndInset === 10);
    assert.equal(window.getComputedStyle(element).scrollPaddingBottom, "17px");
    content.style.width = "240px";
    await settle((value) => value.scrollEndInset === 0);
    assert.equal(element.style.getPropertyValue("scroll-padding-bottom"), "7px");
    assert.equal(element.style.getPropertyPriority("scroll-padding-bottom"), "important");
    content.style.width = "900px";
    await settle((value) => value.scrollEndInset === 10);
    controller.dispose();
    assert.equal(element.style.getPropertyValue("scroll-padding-bottom"), "7px");
    assert.equal(element.style.getPropertyPriority("scroll-padding-bottom"), "important");
  });

  for (const { value, ratio, fixed, priority } of [
    { value: "20%", ratio: 0.2, fixed: 0, priority: "" },
    { value: "calc(10% + 4px)", ratio: 0.1, fixed: 4, priority: "important" },
  ]) {
    it(`preserves ${value} scroll-padding semantics during native nearest reveal`, async () => {
      await scrollport({ width: 240 });
      element.style.setProperty("scroll-padding-bottom", value, priority);
      const original = element.style.getPropertyValue("scroll-padding-bottom");
      const precedingRows = document.createElement("div");
      precedingRows.style.height = "800px";
      const row = document.createElement("div");
      row.style.cssText = "height:20px;width:100px";
      content.append(precedingRows, row);
      await settle((geometry) => geometry.scrollEndInset === 0);
      content.style.width = "900px";
      const geometry = await settle((snapshot) => snapshot.scrollEndInset === 10);
      element.scrollTop = 650;
      row.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      const reserved = element.clientHeight * ratio + fixed + geometry.scrollEndInset;
      assert.ok(
        Math.abs(
          row.getBoundingClientRect().bottom - (element.getBoundingClientRect().bottom - reserved),
        ) <
          0.5 * 10 ** -0,
      );
      content.style.width = "240px";
      await settle((snapshot) => snapshot.scrollEndInset === 0);
      assert.equal(element.style.getPropertyValue("scroll-padding-bottom"), original);
      assert.equal(element.style.getPropertyPriority("scroll-padding-bottom"), priority);
      content.style.width = "900px";
      await settle((snapshot) => snapshot.scrollEndInset === 10);
      controller.dispose();
      assert.equal(element.style.getPropertyValue("scroll-padding-bottom"), original);
      assert.equal(element.style.getPropertyPriority("scroll-padding-bottom"), priority);
    });
  }

  it("re-evaluates dynamic class padding and rail thickness without accumulating reserve", async () => {
    await scrollport({
      css: "#port { padding-bottom: 4px; } #port.roomy { padding-bottom: 13px; }",
    });
    await settle((value) => value.scrollEndInset === 10);
    element.classList.add("roomy");
    await settle(() => window.getComputedStyle(element).paddingBottom === "23px");
    document.documentElement.style.setProperty("--scrollbar-size", "16px");
    manager.refresh();
    const geometry = await settle((value) => value.scrollEndInset === 16);
    assert.equal(window.getComputedStyle(element).paddingBottom, "29px");
    assert.equal(geometry.horizontalSize, 16);
    expectLastContentAboveRail();
    manager.refresh();
    await settle((value) => value.scrollEndInset === 16);
    assert.equal(window.getComputedStyle(element).paddingBottom, "29px");
    controller.dispose();
    assert.equal(window.getComputedStyle(element).paddingBottom, "13px");
  });

  it("recomputes percentage padding after a containing-block resize and removes reserve when width fits", async () => {
    const fixture = await scrollport({ css: "#port { padding-bottom: 5%; }", width: 420 });
    await settle((value) => value.scrollEndInset === 10);
    assert.equal(window.getComputedStyle(element).paddingBottom, "25px");
    fixture.style.width = "400px";
    await settle(
      (value) =>
        value.viewportWidth === 400 && window.getComputedStyle(element).paddingBottom === "30px",
    );
    expectLastContentAboveRail();
    fixture.style.width = "500px";
    await settle((value) => value.viewportWidth === 500 && value.scrollEndInset === 0);
    assert.equal(window.getComputedStyle(element).paddingBottom, "25px");
    assert.equal(element.style.paddingBottom, "");
  });

  for (const display of ["flex", "grid"]) {
    it(`reserves space for ${display} children without inserting a spacer or reparenting`, async () => {
      const fixture = await scrollport({ display });
      if (display === "flex") element.style.flexDirection = "column";
      await settle((value) => value.scrollEndInset === 10);
      assert.deepEqual([...element.children], [content]);
      assert.equal(element.parentElement, fixture);
      assert.equal(content.parentElement, element);
      expectLastContentAboveRail();
    });
  }

  it("lets virtual sizers extend their owned extent using the shared end inset", async () => {
    await scrollport();
    element.style.position = "relative";
    content.style.position = "absolute";
    content.style.left = "0";
    content.style.top = "0";
    const lastRow = document.createElement("div");
    lastRow.style.cssText = "position:absolute;top:980px;height:20px;width:100px";
    content.appendChild(lastRow);
    controller.callbacks.add(({ scrollEndInset }) => {
      content.style.height = `${1000 + scrollEndInset}px`;
    });
    let geometry = await settle(
      (value) => value.scrollEndInset === 10 && value.scrollHeight === 1010,
    );
    assert.deepEqual([...element.children], [content]);
    element.scrollTo({ top: element.scrollHeight, behavior: "instant" });
    assert.ok(
      lastRow.getBoundingClientRect().bottom <=
        controller.horizontal.element.getBoundingClientRect().top + 0.5,
    );
    assert.equal(geometry.scrollHeight, 1010);
    content.style.width = "240px";
    geometry = await settle((value) => value.scrollEndInset === 0 && value.scrollHeight === 1000);
    assert.equal(content.style.height, "1000px");
    assert.equal(geometry.canScrollHorizontally, false);
  });

  it("does not read layout or publish geometry on ordinary scroll events after settling", async (t) => {
    await scrollport();
    await settle((value) => value.scrollEndInset === 10);
    const changed = t.mock.fn();
    controller.callbacks.add(changed);
    const read = t.mock.method(controller, "read");
    const prepareRead = t.mock.method(controller, "prepareRead");
    const scan = t.mock.method(manager, "scan");
    element.scrollTop = 200;
    for (let index = 0; index < 1000; index++) element.dispatchEvent(new window.Event("scroll"));
    await settle();
    assert.equal(read.mock.callCount(), 0);
    assert.equal(prepareRead.mock.callCount(), 0);
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(changed.mock.callCount(), 0);
  });

  it("preserves the native end offset across repeated authored-style baseline probes", async () => {
    await scrollport();
    await settle((value) => value.scrollEndInset === 10);
    element.scrollTo({ top: element.scrollHeight, behavior: "instant" });
    const endOffset = element.scrollTop;
    for (let attempt = 0; attempt < 3; attempt++) {
      manager.refresh();
      await settle((value) => value.scrollEndInset === 10);
      assert.equal(element.scrollTop, endOffset);
      assert.equal(controller.vertical.metrics.position, endOffset);
      assert.ok(
        content.getBoundingClientRect().bottom <=
          controller.horizontal.element.getBoundingClientRect().top + 0.5,
      );
    }
  });

  it("keeps the bottom anchor above the rail in every frame after ancestor class changes", async () => {
    const fixture = await scrollport();
    await settle((value) => value.scrollEndInset === 10);
    element.scrollTo({ top: element.scrollHeight, behavior: "instant" });
    const endOffset = element.scrollTop;
    for (let attempt = 0; attempt < 3; attempt++) {
      fixture.classList.toggle("active");
      let stableFrames = 0;
      await waitForFrames(
        () => {
          assert.equal(element.scrollTop, endOffset);
          assert.ok(
            content.getBoundingClientRect().bottom <=
              controller.horizontal.element.getBoundingClientRect().top + 0.5,
          );
          const stable = !manager.pending && !manager.writeRequest && manager.dirty.size === 0;
          stableFrames = stable ? stableFrames + 1 : 0;
          return stableFrames >= 2;
        },
        { frames: 30, description: "an ancestor class change without a clamped frame" },
      );
    }
  });

  it("does not expose a baseline probe when its queued snapshot becomes stale", async (t) => {
    await scrollport();
    await settle((value) => value.scrollEndInset === 10);
    element.scrollTo({ top: element.scrollHeight, behavior: "instant" });
    const endOffset = element.scrollTop;
    const write = controller.write.bind(controller);
    let invalidated = false;
    t.mock.method(controller, "write", (snapshot) => {
      if (!invalidated && controller.paddingScrollPosition) {
        invalidated = true;
        manager.invalidate(controller);
      }
      write(snapshot);
    });
    manager.refresh();
    await settle(
      (value) => value.scrollEndInset === 10,
      () => {
        assert.equal(element.scrollTop, endOffset);
        assert.ok(
          content.getBoundingClientRect().bottom <=
            controller.horizontal.element.getBoundingClientRect().top + 0.5,
        );
      },
    );
    assert.equal(invalidated, true);
  });

  for (const { padding, moveAway, invalidate } of [
    { padding: "", moveAway: false, invalidate: false },
    { padding: "13px", moveAway: false, invalidate: false },
    { padding: "13px", moveAway: false, invalidate: true },
    { padding: "13px", moveAway: true, invalidate: false },
  ]) {
    it(`adopts authored ${padding || "0px"} padding before its queued write (input: ${moveAway}, stale: ${invalidate})`, async (t) => {
      await scrollport({ padding });
      await settle((value) => value.scrollEndInset === 10);
      element.scrollTo({ top: element.scrollHeight, behavior: "instant" });
      const write = controller.write.bind(controller);
      let authoredChange = false;
      t.mock.method(controller, "write", (snapshot) => {
        if (!authoredChange && controller.paddingScrollPosition) {
          authoredChange = true;
          element.style.setProperty("padding-bottom", "11px", "important");
          if (moveAway) element.scrollTop = 200;
          if (invalidate) manager.invalidate(controller, true);
        }
        write(snapshot);
      });
      manager.refresh();
      await settle(
        () => window.getComputedStyle(element).paddingBottom === "21px",
        () => {
          if (moveAway && authoredChange) assert.equal(element.scrollTop, 200);
          else
            assert.ok(
              content.getBoundingClientRect().bottom <=
                controller.horizontal.element.getBoundingClientRect().top + 0.5,
            );
        },
      );
      assert.equal(authoredChange, true);
      assert.equal(element.scrollTop, moveAway ? 200 : element.scrollHeight - element.clientHeight);
      controller.dispose();
      assert.equal(element.style.paddingBottom, "11px");
      assert.equal(element.style.getPropertyPriority("padding-bottom"), "important");
    });
  }

  it("keeps an existing bottom anchor when horizontal overflow appears or its rail grows", async () => {
    await scrollport({ width: 240 });
    await settle((value) => value.scrollEndInset === 0);
    element.scrollTo({ top: element.scrollHeight, behavior: "instant" });
    content.style.width = "900px";
    await settle((value) => value.scrollEndInset === 10);
    assert.equal(element.scrollTop, element.scrollHeight - element.clientHeight);
    assert.ok(
      content.getBoundingClientRect().bottom <=
        controller.horizontal.element.getBoundingClientRect().top + 0.5,
    );
    element.style.setProperty("--scrollbar-size", "20px");
    await settle((value) => value.scrollEndInset === 20);
    assert.equal(element.scrollTop, element.scrollHeight - element.clientHeight);
    assert.ok(
      content.getBoundingClientRect().bottom <=
        controller.horizontal.element.getBoundingClientRect().top + 0.5,
    );
  });

  it("does not pull an offset back when input moves away before stable publication", async (t) => {
    await scrollport();
    await settle((value) => value.scrollEndInset === 10);
    element.scrollTo({ top: element.scrollHeight, behavior: "instant" });
    const write = controller.write.bind(controller);
    let moved = false;
    t.mock.method(controller, "write", (snapshot) => {
      if (
        !moved &&
        controller.paddingScrollPosition &&
        controller.endStyles.get("padding-bottom").managed
      ) {
        // An authored/input update can run between a queued read and write.
        // This is the stable write after the probe has re-added its reserve.
        moved = true;
        element.scrollTop = 200;
      }
      write(snapshot);
    });
    manager.refresh();
    await settle((value) => value.scrollEndInset === 10);
    assert.equal(moved, true);
    assert.equal(element.scrollTop, 200);
    assert.equal(controller.vertical.metrics.position, 200);
  });

  it("preserves authored inline padding changed between the baseline read and queued write", async (t) => {
    await scrollport();
    await settle((value) => value.scrollEndInset === 10);
    const write = controller.write.bind(controller);
    let authoredChange = false;
    t.mock.method(controller, "write", (snapshot) => {
      if (!authoredChange && controller.paddingScrollPosition && snapshot.endPaddingChanged) {
        authoredChange = true;
        element.style.setProperty("padding-bottom", "11px", "important");
      }
      write(snapshot);
    });
    manager.refresh();
    await settle(() => window.getComputedStyle(element).paddingBottom === "21px");
    assert.equal(authoredChange, true);
    expectLastContentAboveRail();
    controller.dispose();
    assert.equal(element.style.paddingBottom, "11px");
    assert.equal(element.style.getPropertyPriority("padding-bottom"), "important");
  });
});
