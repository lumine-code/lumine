const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ipcRenderer } = require("electron");
const ContextViewManager = require("../../../src/commands/menus/context-view-manager");
const SelectBoxView = require("../../../src/ui/lists/select-box-view");

describe("SelectBox choice state", () => {
  let testMocks;
  beforeEach((t) => {
    testMocks = t.mock;
  });
  let contextViews, selectBoxes, styles;

  beforeEach(() => {
    contextViews = new ContextViewManager({ document, window });
    selectBoxes = [];
    styles = document.createElement("style");
    styles.textContent = ["inputs.css", "select-box.css"]
      .map((name) =>
        fs.readFileSync(
          path.join(
            require("node:path").resolve(__dirname, "../../../spec"),
            "../static/lumine-ui/styles",
            name,
          ),
          "utf8",
        ),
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
    let created = 0;
    const count = (records) => {
      for (const { addedNodes } of records)
        for (const node of addedNodes) if (node.classList?.contains("select-box-option")) created++;
    };
    const observer = new MutationObserver(count);
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      await box.open();
      count(observer.takeRecords());
    } finally {
      observer.disconnect();
    }
    const port = box.listElement;
    assert.ok(created > 0 && created < 200, "Unexpected option insertions: " + created);
    assert.ok(port.querySelectorAll(".select-box-option").length < 160);
    assert.equal(port.querySelector(".active").textContent, "choice 4300");
    const active = port.querySelector(".active").getBoundingClientRect();
    const bounds = port.getBoundingClientRect();
    assert.ok(active.top >= bounds.top && active.bottom <= bounds.bottom + 1);
    box.setValue(4999);
    assert.equal(box.element.getAttribute("aria-activedescendant"), box.optionElements[4999].id);
    const viewport = box.viewport;
    box.setItems(["short"]);
    assert.equal(viewport.disposed, true);
    assert.equal(port.querySelectorAll(".select-box-option").length, 1);
  });

  function keydown(target, key) {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  }

  it("keeps a medium picker bounded and sized for an initially unmounted label", async () => {
    const items = Array.from({ length: 400 }, (_, value) => ({ value, label: String(value) }));
    items[120].label = "Unusually wide choice ".repeat(2);
    const box = createSelectBox({ items, value: 380 });
    await box.open();
    const list = box.listElement;
    const width = list.clientWidth;
    assert.ok(list.querySelectorAll('[role="option"]').length < items.length / 2);
    assert.ok(!box.optionElements[120]);
    assert.ok(box.optionElements[380].classList.contains("active"));
    keydown(list, "Home");
    assert.equal(list.getAttribute("aria-activedescendant"), box.optionElements[0].id);
    keydown(list, "End");
    assert.equal(list.getAttribute("aria-activedescendant"), box.optionElements[399].id);
    box.setValue(120);
    const label = box.optionElements[120].querySelector(".select-box-option-label");
    assert.equal(list.clientWidth, width);
    assert.ok(label.clientWidth > 0 && label.scrollWidth <= label.clientWidth + 1);
    assert.ok(
      box.optionElements[120].getBoundingClientRect().bottom <=
        list.getBoundingClientRect().bottom + 1,
    );
    box.setItems(["short", "menu"]);
    assert.equal(box.viewport, null);
    assert.equal(list.querySelectorAll('[role="option"]').length, 2);
  });

  it("retires a pending open without clearing the next request's busy state", async (t) => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const pending = [first, second];
    const onWillOpen = t.mock.fn(() => pending.shift().promise);
    const box = createSelectBox({ onWillOpen });
    const shown = t.mock.fn();
    box.onDidOpen(shown);
    const old = box.open();
    const duplicate = box.open();
    assert.equal(onWillOpen.mock.callCount(), 1);
    assert.equal(box.element.getAttribute("aria-busy"), "true");
    assert.equal(box.close(), true);
    assert.equal(box.element.hasAttribute("aria-busy"), false);
    const next = box.open();
    assert.equal(onWillOpen.mock.callCount(), 2);
    first.resolve();
    assert.ok((await old) === null && (await duplicate) === null);
    assert.equal(box.element.getAttribute("aria-busy"), "true");
    assert.equal(shown.mock.callCount(), 0);
    second.resolve();
    const popup = await next;
    assert.ok(popup && popup === box.popup);
    assert.equal(box.element.hasAttribute("aria-busy"), false);
    assert.equal(shown.mock.callCount(), 1);
  });

  for (const action of [
    "another click",
    "Escape",
    "disabling",
    "an outside press",
    "focus moving",
    "replacement",
    "destruction",
  ]) {
    it(`does not reopen a delayed picker after ${action}`, async (t) => {
      const request = Promise.withResolvers();
      const box = createSelectBox({ onWillOpen: () => request.promise });
      const other = createSelectBox();
      const opened = t.mock.fn();
      box.onDidOpen(opened);
      box.focus();
      const opening = box.open();
      if (action === "another click") box.element.click();
      if (action === "Escape") keydown(box.element, "Escape");
      if (action === "disabling") {
        box.setEnabled(false);
        box.setEnabled(true);
      }
      if (action === "an outside press")
        document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      if (action === "focus moving") other.focus();
      if (action === "replacement") await other.open();
      if (action === "destruction") box.destroy();
      const focus = document.activeElement;
      request.resolve();
      assert.ok((await opening) === null, "an abandoned open must not publish a popup");
      assert.equal(opened.mock.callCount(), 0);
      assert.equal(box.element.hasAttribute("aria-busy"), false);
      assert.equal(box.element.getAttribute("aria-expanded"), "false");
      assert.ok(document.activeElement === focus, "the newer focus must survive the reply");
      if (action === "replacement") assert.ok(other.popup && other.listElement.isConnected);
    });
  }

  it("does not publish an open that was closed during context view activation", async (t) => {
    const box = createSelectBox();
    const opened = t.mock.fn();
    box.onDidOpen(opened);
    const sub = contextViews.onDidChangeActive((active) => {
      if (active) contextViews.hide({ cancelled: true });
    });
    t.after(() => sub.dispose());
    const handle = await box.open();
    assert.ok(!handle && !box.popup);
    assert.equal(opened.mock.callCount(), 0);
    assert.equal(box.element.getAttribute("aria-expanded"), "false");
    sub.dispose();
    assert.ok(await box.open(), "the next attempt can open normally");
  });

  it("discards a delayed result if the owning pane was hidden while loading", async () => {
    const request = Promise.withResolvers();
    const box = createSelectBox({ onWillOpen: () => request.promise });
    const container = document.body.appendChild(document.createElement("div"));
    container.appendChild(box.element);
    try {
      const current = box.open();
      container.style.display = "none";
      request.resolve();
      assert.ok((await current) === null);
      assert.equal(box.element.hasAttribute("aria-busy"), false);
      assert.equal(box.element.getAttribute("aria-expanded"), "false");
    } finally {
      container.remove();
    }
  });

  it("leaves a replacement field focused when a close callback opens it", async () => {
    const box = createSelectBox();
    const other = createSelectBox();
    box.onDidClose(() => other.focus());
    for (const key of ["Escape", "Enter", "Tab"]) {
      box.focus();
      await box.open();
      keydown(box.listElement, key);
      assert.ok(document.activeElement === other.element, `focus after ${key}`);
      assert.ok(!box.popup);
    }
  });

  for (const count of [12, 5000]) {
    it(`keeps navigation and scroll while refreshing the same ${count} choices`, async (t) => {
      const items = Array.from({ length: count }, (_, i) => ({ label: "Item " + i, value: i }));
      const box = createSelectBox({ items, value: 2 });
      await box.open();
      const list = box.listElement;
      keydown(list, "End");
      const active = box.optionElements[count - 1];
      const label = box.labelElement.firstChild;
      const previous = list.scrollTop;
      const render = t.mock.method(box, "renderList");
      box.setItems(
        items.map((item) => ({ ...item })),
        { value: 2 },
      );
      box.setValue(2);
      assert.equal(render.mock.callCount(), 0);
      assert.ok(box.labelElement.firstChild === label, "preserve the trigger's text node");
      assert.equal(list.scrollTop, previous);
      assert.ok(active.isConnected && active.classList.contains("active"));
      assert.equal(list.getAttribute("aria-activedescendant"), active.id);
      keydown(list, "Enter");
      assert.equal(box.value, count - 1);
    });
  }

  it("honors refreshed metadata and disabled rows even if every label is unchanged", async () => {
    const items = [{ value: 1 }, { value: 2, revision: 1 }, { value: 3 }];
    const box = createSelectBox({ items, value: 1 });
    const changes = [];
    box.onDidChange(({ item }) => changes.push(item.revision));
    await box.open();
    items[1].revision = 2;
    items[2].disabled = true;
    box.setItems(items);
    keydown(box.listElement, "End");
    keydown(box.listElement, "Enter");
    assert.deepEqual(changes, [2]);
  });

  it("starts a fresh typeahead search when the list is reopened immediately", async () => {
    const box = createSelectBox();
    await box.open();
    keydown(box.listElement, "d");
    assert.ok(box.optionElements[3].classList.contains("active"));
    keydown(box.listElement, "Escape");
    await box.open();
    keydown(box.listElement, "g");
    assert.ok(box.optionElements[2].classList.contains("active"));
    keydown(box.listElement, "Enter");
    assert.equal(box.value, "gamma");
  });

  it("keeps an unavailable list keyboard dismissible without an active descendant", async () => {
    const box = createSelectBox({ items: [{ value: 1, disabled: true }], value: 1 });
    await box.open();
    assert.ok(document.activeElement === box.listElement, "the menu owns the keyboard");
    assert.equal(box.listElement.hasAttribute("aria-activedescendant"), false);
    keydown(box.listElement, "Enter");
    assert.ok(box.popup);
    keydown(box.listElement, "Escape");
    assert.ok(!box.popup && document.activeElement === box.element);
  });

  function movePointer(target, clientY, pointerType = "mouse") {
    target.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, pointerType, clientX: 20, clientY }),
    );
  }

  function scrollUnderPointer(list, target) {
    // Synthetic input leaves Chromium's physical hover position unchanged.
    const matches = list.matches.bind(list);
    testMocks.method(list, "matches", (selector) => selector === ":hover" || matches(selector));
    list.style.maxHeight = "76px";
    target.dispatchEvent(
      new WheelEvent("wheel", { bubbles: true, clientX: 20, clientY: 40, deltaY: 240 }),
    );
    list.scrollTop = 240;
    assert.ok(list.scrollTop > 0);
    list.dispatchEvent(new Event("scroll"));
    assert.equal(list.hasAttribute("data-scroll-hover-muted"), true);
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
    assert.ok(width > selectBox.element.getBoundingClientRect().width);
    assert.ok(width < window.innerWidth - 16);
    assert.equal(label.scrollWidth, label.clientWidth);

    selectBox.setItems(["Short"]);
    assert.equal(
      selectBox.listElement.getBoundingClientRect().width,
      selectBox.element.getBoundingClientRect().width,
    );
  });

  it("keeps a wide option list within both viewport edges", async () => {
    const selectBox = createSelectBox({ items: ["Short", "Long ".repeat(1000)], value: "Short" });
    selectBox.element.style.cssText = "position:fixed;right:16px;top:40px;width:100px";
    await selectBox.open();

    const { left, right } = selectBox.listElement.getBoundingClientRect();
    assert.equal(left, 8);
    assert.equal(right, window.innerWidth - 8);
    const label = selectBox.optionElements[1].querySelector(".select-box-option-label");
    assert.ok(label.scrollWidth > label.clientWidth);
    assert.equal(getComputedStyle(label).textOverflow, "ellipsis");
  });

  it("caps the option list even when the anchor is wider than the viewport", async () => {
    const selectBox = createSelectBox();
    selectBox.element.style.cssText = "position:fixed;left:40px;top:40px;width:120vw";
    await selectBox.open();

    assert.equal(selectBox.listElement.getBoundingClientRect().width, window.innerWidth - 16);
  });

  it("keeps the current value marked while keyboard navigation moves to another option", async (t) => {
    const selectBox = createSelectBox();
    const changes = t.mock.fn();
    selectBox.onDidChange(changes);
    await selectBox.open();
    const list = selectBox.listElement;
    const rows = [...list.querySelectorAll('[role="option"]')];
    const indicators = rows.map((row) => row.querySelector(".select-box-option-indicator"));

    assert.equal(list.getAttribute("role"), "listbox");
    assert.deepEqual(
      rows.map((row) => row.textContent),
      ["Alpha", "Beta", "Gamma", "Delta"],
    );
    assert.equal(
      indicators.every((indicator) => indicator.getAttribute("aria-hidden") === "true"),
      true,
    );
    assert.equal(
      indicators.every((indicator) => !indicator.hasAttribute("tabindex")),
      true,
    );

    keydown(list, "ArrowDown");
    assert.equal(rows[2].classList.contains("active"), true);
    assert.equal(list.getAttribute("aria-activedescendant"), rows[2].id);
    assert.deepEqual(
      rows.map((row) => row.getAttribute("aria-selected")),
      ["true", "false", "false", "false"],
    );
    assert.deepEqual(
      indicators.map((indicator) => indicator.dataset.checked),
      ["true", "false", "false", "false"],
    );
    assert.equal(selectBox.value, "alpha");
    assert.equal(changes.mock.callCount(), 0);

    // The value marker owns the persistent state; row backgrounds own navigation.
    list.style.pointerEvents = "none";
    assert.equal(
      getComputedStyle(rows[0]).backgroundColor,
      getComputedStyle(rows[3]).backgroundColor,
    );
    assert.ok(parseFloat(getComputedStyle(indicators[0]).width) > 0);
    assert.equal(getComputedStyle(indicators[0]).width, getComputedStyle(indicators[2]).width);
    assert.notEqual(
      getComputedStyle(indicators[0]).backgroundColor,
      getComputedStyle(indicators[2]).backgroundColor,
    );

    keydown(list, "Escape");
    assert.equal(selectBox.value, "alpha");
    assert.equal(selectBox.element.getAttribute("aria-expanded"), "false");
    assert.equal(selectBox.element.hasAttribute("aria-activedescendant"), false);
    assert.equal(document.activeElement, selectBox.element);
  });

  it("commits the navigated option only on confirmation and restores trigger focus", async (t) => {
    const selectBox = createSelectBox();
    const changes = t.mock.fn();
    selectBox.onDidChange(changes);
    await selectBox.open();
    const list = selectBox.listElement;
    const rows = [...list.querySelectorAll('[role="option"]')];

    const reveal = t.mock.method(rows[2], "scrollIntoView", () => {});
    movePointer(rows[2].querySelector(".select-box-option-label"), 40);
    assert.equal(list.getAttribute("aria-activedescendant"), rows[2].id);
    assert.equal(reveal.mock.callCount(), 0);
    assert.equal(rows[0].getAttribute("aria-selected"), "true");
    assert.equal(rows[2].getAttribute("aria-selected"), "false");
    assert.equal(selectBox.value, "alpha");

    keydown(list, "Enter");
    assert.equal(selectBox.value, "gamma");
    assert.equal(changes.mock.callCount(), 1);
    assert.equal(changes.mock.calls.at(-1).arguments[0].value, "gamma");
    assert.equal(changes.mock.calls.at(-1).arguments[0].index, 2);
    assert.equal(selectBox.popup, null);
    assert.equal(document.activeElement, selectBox.element);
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
      assert.deepEqual(
        mutations.takeRecords().map((record) => record.target),
        [rows[0], rows[1]],
      );
      selectBox.setValue(1);
      assert.deepEqual(
        rows.map((row) => row.getAttribute("aria-selected")),
        ["false", "true", "true", "false", "false"],
      );
      for (const row of rows)
        assert.equal(row.firstElementChild.dataset.checked, row.getAttribute("aria-selected"));
      selectBox.setItems(["new", "replacement"]);
      rows[1].click();
      assert.equal(selectBox.value, "new");
      assert.notEqual(selectBox.popup, null);
    } finally {
      mutations.disconnect();
    }
  });

  it("keeps the keyboard choice through a wheel scroll under a stationary pointer", async (t) => {
    const selectBox = createSelectBox({ items: Array.from({ length: 60 }, (_, i) => i), value: 0 });
    selectBox.element.style.cssText = "position:fixed;left:40px;top:40px;width:180px";
    const changes = t.mock.fn();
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
      assert.equal(underPointer.classList.contains("active"), false);
      assert.equal(selectBox.value, 0);
      assert.equal(rows[0].getAttribute("aria-selected"), "true");
      assert.equal(list.getAttribute("aria-activedescendant"), rows[1].id);
      assert.equal(rows[1].classList.contains("active"), true);
      assert.equal(changes.mock.callCount(), 0);
      keydown(list, "Enter");
      assert.equal(selectBox.value, 1);
      assert.equal(changes.mock.callCount(), 1);
      assert.equal(document.activeElement, selectBox.element);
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
    assert.equal(list.getAttribute("aria-activedescendant"), rows[2].id);
    movePointer(rows[3], 70, "touch");
    assert.equal(list.hasAttribute("data-scroll-hover-muted"), true);
    assert.equal(list.getAttribute("aria-activedescendant"), rows[2].id);
    movePointer(rows[3], 71);
    assert.equal(list.hasAttribute("data-scroll-hover-muted"), false);
    assert.equal(list.getAttribute("aria-activedescendant"), rows[3].id);
    assert.equal(selectBox.value, "alpha");
    list.scrollTop = 0;
    list.dispatchEvent(new Event("scroll"));
    assert.equal(list.hasAttribute("data-scroll-hover-muted"), true);
    rows[2].dispatchEvent(new PointerEvent("click", { bubbles: true, pointerType: "touch" }));
    assert.equal(selectBox.value, "gamma");
    assert.equal(selectBox.popup, null);
  });

  it("lets the indicator, label and remaining row area select the same full-width option", async (t) => {
    const selectBox = createSelectBox();
    const changes = t.mock.fn();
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
      assert.equal(selectBox.value, "gamma");
      assert.equal(selectBox.popup, null);
    }
    assert.equal(changes.mock.callCount(), 3);
  });

  it("retains a disabled current value marker and skips it during navigation", async () => {
    const selectBox = createSelectBox({ value: "beta" });
    await selectBox.open();
    const list = selectBox.listElement;
    const rows = selectBox.optionElements;
    const indicator = rows[1].querySelector(".select-box-option-indicator");

    assert.equal(rows[1].getAttribute("aria-selected"), "true");
    assert.equal(rows[1].getAttribute("aria-disabled"), "true");
    assert.equal(indicator.dataset.checked, "true");
    assert.equal(indicator.dataset.disabled, "true");
    assert.equal(rows[2].classList.contains("active"), true);
    rows[1].click();
    assert.notEqual(selectBox.popup, null);
    assert.equal(selectBox.value, "beta");

    keydown(list, "Home");
    assert.equal(rows[0].classList.contains("active"), true);
    keydown(list, "End");
    assert.equal(rows[3].classList.contains("active"), true);
    keydown(list, " ");
    assert.equal(selectBox.value, "delta");
  });
});
