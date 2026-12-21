const fs = require("node:fs");
const path = require("node:path");
const { ipcRenderer } = require("electron");
const ContextViewManager = require("../src/context-view-manager");
const SelectBoxView = require("../src/select-box-view");

describe("SelectBox choice state", () => {
  let contextViews, selectBoxes, styles;

  beforeEach(() => {
    contextViews = new ContextViewManager({ document, window });
    selectBoxes = [];
    styles = document.createElement("style");
    styles.textContent = ["inputs.css", "select-box.css"]
      .map((name) =>
        fs.readFileSync(path.join(__dirname, "../static/lumine-ui/styles", name), "utf8"),
      )
      .join("\n");
    document.head.appendChild(styles);
  });

  afterEach(() => {
    for (const selectBox of selectBoxes) selectBox.destroy();
    contextViews.destroy();
    styles.remove();
  });

  function createSelectBox(options = {}) {
    const selectBox = new SelectBoxView(
      { contextViewManager: contextViews },
      {
        items: [
          { value: "alpha", label: "Alpha" },
          { value: "beta", label: "Beta", disabled: true },
          { value: "gamma", label: "Gamma" },
          { value: "delta", label: "Delta" },
        ],
        value: "alpha",
        ariaLabel: "Example choice",
        ...options,
      },
    );
    selectBoxes.push(selectBox);
    document.body.appendChild(selectBox.element);
    return selectBox;
  }

  it("bounds a large choice list, reveals deep values and releases it on replacement", async () => {
    const items = Array.from({ length: 5000 }, (_, i) => ({ label: "choice " + i, value: i }));
    const box = createSelectBox({ items, value: 4300 });
    await box.open();
    const port = box.listElement;
    expect(port.querySelectorAll(".select-box-option").length).toBeLessThan(160);
    expect(port.querySelector(".active").textContent).toBe("choice 4300");
    box.setValue(4999);
    expect(box.element.getAttribute("aria-activedescendant")).toBe(box.optionElements[4999].id);
    const viewport = box.viewport;
    box.setItems(["short"]);
    expect(viewport.disposed).toBeTrue();
    expect(port.querySelectorAll(".select-box-option").length).toBe(1);
  });

  function keydown(target, key) {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  }

  function movePointer(target, clientY, pointerType = "mouse") {
    target.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, pointerType, clientX: 20, clientY }),
    );
  }

  function scrollUnderPointer(list, target) {
    // Synthetic input leaves Chromium's physical hover position unchanged.
    const matches = list.matches.bind(list);
    spyOn(list, "matches").and.callFake((selector) => selector === ":hover" || matches(selector));
    list.style.maxHeight = "76px";
    target.dispatchEvent(
      new WheelEvent("wheel", { bubbles: true, clientX: 20, clientY: 40, deltaY: 240 }),
    );
    list.scrollTop = 240;
    expect(list.scrollTop).toBeGreaterThan(0);
    list.dispatchEvent(new Event("scroll"));
    expect(list.hasAttribute("data-scroll-hover-muted")).toBeTrue();
  }

  it("widens the option list to fit a longer label than the selected value", async () => {
    const selectBox = createSelectBox({
      items: ["Short", "A considerably longer option label"],
      value: "Short",
    });
    selectBox.element.style.cssText = "position:fixed;left:40px;top:40px;width:100px";
    await selectBox.open();

    const label = selectBox.optionElements[1].querySelector(".select-box-option-label");
    const width = selectBox.listElement.getBoundingClientRect().width;
    expect(width).toBeGreaterThan(selectBox.element.getBoundingClientRect().width);
    expect(width).toBeLessThan(window.innerWidth - 16);
    expect(label.scrollWidth).toBe(label.clientWidth);

    selectBox.setItems(["Short"]);
    expect(selectBox.listElement.getBoundingClientRect().width).toBe(
      selectBox.element.getBoundingClientRect().width,
    );
  });

  it("keeps a wide option list within both viewport edges", async () => {
    const selectBox = createSelectBox({ items: ["Short", "Long ".repeat(1000)], value: "Short" });
    selectBox.element.style.cssText = "position:fixed;right:16px;top:40px;width:100px";
    await selectBox.open();

    const { left, right } = selectBox.listElement.getBoundingClientRect();
    expect(left).toBe(8);
    expect(right).toBe(window.innerWidth - 8);
    const label = selectBox.optionElements[1].querySelector(".select-box-option-label");
    expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
    expect(getComputedStyle(label).textOverflow).toBe("ellipsis");
  });

  it("caps the option list even when the anchor is wider than the viewport", async () => {
    const selectBox = createSelectBox();
    selectBox.element.style.cssText = "position:fixed;left:40px;top:40px;width:120vw";
    await selectBox.open();

    expect(selectBox.listElement.getBoundingClientRect().width).toBe(window.innerWidth - 16);
  });

  it("keeps the current value marked while keyboard navigation moves to another option", async () => {
    const selectBox = createSelectBox();
    const changes = jasmine.createSpy("changes");
    selectBox.onDidChange(changes);
    await selectBox.open();
    const list = selectBox.listElement;
    const rows = [...list.querySelectorAll('[role="option"]')];
    const indicators = rows.map((row) => row.querySelector(".select-box-option-indicator"));

    expect(list.getAttribute("role")).toBe("listbox");
    expect(rows.map((row) => row.textContent)).toEqual(["Alpha", "Beta", "Gamma", "Delta"]);
    expect(indicators.every((indicator) => indicator.getAttribute("aria-hidden") === "true")).toBe(
      true,
    );
    expect(indicators.every((indicator) => !indicator.hasAttribute("tabindex"))).toBe(true);

    keydown(list, "ArrowDown");
    expect(rows[2].classList.contains("active")).toBe(true);
    expect(list.getAttribute("aria-activedescendant")).toBe(rows[2].id);
    expect(rows.map((row) => row.getAttribute("aria-selected"))).toEqual([
      "true",
      "false",
      "false",
      "false",
    ]);
    expect(indicators.map((indicator) => indicator.dataset.checked)).toEqual([
      "true",
      "false",
      "false",
      "false",
    ]);
    expect(selectBox.value).toBe("alpha");
    expect(changes).not.toHaveBeenCalled();

    // The value marker owns the persistent state; row backgrounds own navigation.
    list.style.pointerEvents = "none";
    expect(getComputedStyle(rows[0]).backgroundColor).toBe(
      getComputedStyle(rows[3]).backgroundColor,
    );
    expect(parseFloat(getComputedStyle(indicators[0]).width)).toBeGreaterThan(0);
    expect(getComputedStyle(indicators[0]).width).toBe(getComputedStyle(indicators[2]).width);
    expect(getComputedStyle(indicators[0]).backgroundColor).not.toBe(
      getComputedStyle(indicators[2]).backgroundColor,
    );

    keydown(list, "Escape");
    expect(selectBox.value).toBe("alpha");
    expect(selectBox.element.getAttribute("aria-expanded")).toBe("false");
    expect(selectBox.element.hasAttribute("aria-activedescendant")).toBe(false);
    expect(document.activeElement).toBe(selectBox.element);
  });

  it("commits the navigated option only on confirmation and restores trigger focus", async () => {
    const selectBox = createSelectBox();
    const changes = jasmine.createSpy("changes");
    selectBox.onDidChange(changes);
    await selectBox.open();
    const list = selectBox.listElement;
    const rows = [...list.querySelectorAll('[role="option"]')];

    const reveal = spyOn(rows[2], "scrollIntoView");
    movePointer(rows[2].querySelector(".select-box-option-label"), 40);
    expect(list.getAttribute("aria-activedescendant")).toBe(rows[2].id);
    expect(reveal).not.toHaveBeenCalled();
    expect(rows[0].getAttribute("aria-selected")).toBe("true");
    expect(rows[2].getAttribute("aria-selected")).toBe("false");
    expect(selectBox.value).toBe("alpha");

    keydown(list, "Enter");
    expect(selectBox.value).toBe("gamma");
    expect(changes).toHaveBeenCalledTimes(1);
    expect(changes.calls.mostRecent().args[0].value).toBe("gamma");
    expect(changes.calls.mostRecent().args[0].index).toBe(2);
    expect(selectBox.popup).toBeNull();
    expect(document.activeElement).toBe(selectBox.element);
  });

  it("updates only the old and new active rows until the value changes", async () => {
    const selectBox = createSelectBox({ items: [0, 1, 1, 2, 3], value: 0 });
    await selectBox.open();
    const rows = selectBox.optionElements;
    const mutations = new MutationObserver(() => {});
    mutations.observe(selectBox.listElement, {
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "aria-selected", "data-checked"],
    });
    try {
      keydown(selectBox.listElement, "ArrowDown");
      expect(mutations.takeRecords().map((record) => record.target)).toEqual([rows[0], rows[1]]);
      selectBox.setValue(1);
      expect(rows.map((row) => row.getAttribute("aria-selected"))).toEqual([
        "false",
        "true",
        "true",
        "false",
        "false",
      ]);
      for (const row of rows)
        expect(row.firstElementChild.dataset.checked).toBe(row.getAttribute("aria-selected"));
      selectBox.setItems(["new", "replacement"]);
      rows[1].click();
      expect(selectBox.value).toBe("new");
      expect(selectBox.popup).not.toBeNull();
    } finally {
      mutations.disconnect();
    }
  });

  it("keeps the keyboard choice through a wheel scroll under a stationary pointer", async () => {
    jasmine.useRealClock();
    const selectBox = createSelectBox({ items: Array.from({ length: 60 }, (_, i) => i), value: 0 });
    selectBox.element.style.cssText = "position:fixed;left:40px;top:40px;width:180px";
    const changes = jasmine.createSpy("changes");
    selectBox.onDidChange(changes);
    await selectBox.open();
    const list = selectBox.listElement;
    const rows = selectBox.optionElements;
    list.style.height = "160px";
    const send = (input) => ipcRenderer.invoke("lumine:window", "sendInputEvent", input);
    try {
      let frames = 0;
      await waitForFrames(() => ++frames >= 4);
      const bounds = rows[0].getBoundingClientRect();
      const x = Math.round(bounds.left + 32);
      const y = Math.round(bounds.top + bounds.height / 2);
      await send({ type: "mouseMove", x, y });
      await waitForFrames(() => rows[0].matches(":hover"), { frames: 60 });
      keydown(list, "ArrowDown");
      let ended = false;
      list.addEventListener(
        "scrollend",
        () => {
          ended = true;
        },
        { once: true },
      );
      await send({ type: "mouseWheel", x, y, deltaX: 0, deltaY: -120, canScroll: true });
      await waitForFrames(() => ended && list.scrollTop > bounds.height * 2, { frames: 90 });
      const underPointer = document.elementFromPoint(x, y).closest('[role="option"]');
      expect(underPointer.classList.contains("active")).toBeFalse();
      expect(selectBox.value).toBe(0);
      expect(rows[0].getAttribute("aria-selected")).toBe("true");
      expect(list.getAttribute("aria-activedescendant")).toBe(rows[1].id);
      expect(rows[1].classList.contains("active")).toBeTrue();
      expect(changes).not.toHaveBeenCalled();
      keydown(list, "Enter");
      expect(selectBox.value).toBe(1);
      expect(changes).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(selectBox.element);
    } finally {
      await send({ type: "mouseMove", x: 5, y: 5 });
    }
  });

  it("resumes pointer navigation after scrolling and leaves touch drags to the scrollport", async () => {
    const selectBox = createSelectBox();
    await selectBox.open();
    const list = selectBox.listElement;
    const rows = selectBox.optionElements;
    movePointer(rows[2], 40);
    scrollUnderPointer(list, rows[2]);
    rows[3].dispatchEvent(new MouseEvent("mouseenter"));
    expect(list.getAttribute("aria-activedescendant")).toBe(rows[2].id);
    movePointer(rows[3], 70, "touch");
    expect(list.hasAttribute("data-scroll-hover-muted")).toBeTrue();
    expect(list.getAttribute("aria-activedescendant")).toBe(rows[2].id);
    movePointer(rows[3], 71);
    expect(list.hasAttribute("data-scroll-hover-muted")).toBeFalse();
    expect(list.getAttribute("aria-activedescendant")).toBe(rows[3].id);
    expect(selectBox.value).toBe("alpha");
    list.scrollTop = 0;
    list.dispatchEvent(new Event("scroll"));
    expect(list.hasAttribute("data-scroll-hover-muted")).toBeTrue();
    rows[2].dispatchEvent(new PointerEvent("click", { bubbles: true, pointerType: "touch" }));
    expect(selectBox.value).toBe("gamma");
    expect(selectBox.popup).toBeNull();
  });

  it("lets the indicator, label and remaining row area select the same full-width option", async () => {
    const selectBox = createSelectBox();
    const changes = jasmine.createSpy("changes");
    selectBox.onDidChange(changes);

    for (const targetSelector of [
      ".select-box-option-indicator",
      ".select-box-option-label",
      null,
    ]) {
      selectBox.setValue("alpha");
      await selectBox.open();
      const row = selectBox.optionElements[2];
      (targetSelector ? row.querySelector(targetSelector) : row).click();
      expect(selectBox.value).toBe("gamma");
      expect(selectBox.popup).toBeNull();
    }
    expect(changes).toHaveBeenCalledTimes(3);
  });

  it("retains a disabled current value marker and skips it during navigation", async () => {
    const selectBox = createSelectBox({ value: "beta" });
    await selectBox.open();
    const list = selectBox.listElement;
    const rows = selectBox.optionElements;
    const indicator = rows[1].querySelector(".select-box-option-indicator");

    expect(rows[1].getAttribute("aria-selected")).toBe("true");
    expect(rows[1].getAttribute("aria-disabled")).toBe("true");
    expect(indicator.dataset.checked).toBe("true");
    expect(indicator.dataset.disabled).toBe("true");
    expect(rows[2].classList.contains("active")).toBe(true);
    rows[1].click();
    expect(selectBox.popup).not.toBeNull();
    expect(selectBox.value).toBe("beta");

    keydown(list, "Home");
    expect(rows[0].classList.contains("active")).toBe(true);
    keydown(list, "End");
    expect(rows[3].classList.contains("active")).toBe(true);
    keydown(list, " ");
    expect(selectBox.value).toBe("delta");
  });
});
