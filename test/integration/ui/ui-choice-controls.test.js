const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const ContextViewManager = require("../../../src/commands/menus/context-view-manager");
const { showMenuPopup } = require("../../../src/commands/menus/menu-view");

describe("shared native and popup choice presentation", () => {
  let fixture;
  let stylesheet;
  let contextViews;

  beforeEach(() => {
    fixture = document.createElement("div");
    fixture.className = "ui-choice-controls-spec";
    globalThis.attachToDOM(fixture);
    stylesheet = lumine.styles.addStyleSheet(
      `:root {
        --use-custom-controls: true;
        --ui-icon-size: 16px;
        --ui-border-radius: 6px;
        --accent-indicator-color: rgb(30, 80, 160);
        --accent-indicator-text-color: rgb(245, 250, 255);
      }
      .ui-choice-controls-spec :is(.input-checkbox, .input-radio),
      .ui-choice-controls-spec :is(.input-checkbox, .input-radio)::before,
      .ui-choice-controls-spec :is(.input-checkbox, .input-radio)::after {
        transition: none;
      }`,
      { priority: 2 },
    );
  });

  afterEach(() => {
    contextViews?.destroy();
    contextViews = null;
    fixture.remove();
    stylesheet.dispose();
  });

  function pair(type, checked = false) {
    const input = document.createElement("input");
    input.type = type;
    input.className = `input-${type}`;
    input.checked = checked;
    const indicator = document.createElement("span");
    indicator.className = `choice-control${type === "radio" ? " choice-control-radio" : ""}`;
    indicator.setAttribute("aria-hidden", "true");
    indicator.dataset.checked = String(checked);
    fixture.append(input, indicator);
    return { input, indicator };
  }

  function settle(element) {
    // Flush style first so newly requested transitions are included as well.
    element.getBoundingClientRect();
    for (const animation of element.getAnimations({ subtree: true })) animation.finish();
  }

  function expectSameMark(input, indicator, pseudo) {
    const actual = getComputedStyle(indicator, pseudo);
    const expected = getComputedStyle(input, pseudo);
    for (const property of [
      "width",
      "height",
      "borderRadius",
      "backgroundColor",
      "transform",
      "transformOrigin",
      "opacity",
      "marginLeft",
      "marginTop",
    ]) {
      assert.equal(actual[property], expected[property], `${pseudo} ${property}`);
    }
    // Absolute pseudo-elements start inside the padding box. A popup outline
    // must not push the mark away from the borderless form control's centre.
    for (const [position, border] of [
      ["left", "borderLeftWidth"],
      ["top", "borderTopWidth"],
    ]) {
      const actualOrigin =
        parseFloat(getComputedStyle(indicator)[border]) + parseFloat(actual[position]);
      const expectedOrigin =
        parseFloat(getComputedStyle(input)[border]) + parseFloat(expected[position]);
      assert.ok(
        Math.abs(actualOrigin - expectedOrigin) < 0.5 * 10 ** -2,
        `${pseudo} outer ${position}`,
      );
    }
  }

  it("follows theme size and corner radius while preserving the same checked glyph", () => {
    for (const size of [16, 20]) {
      for (const radius of [3, 4, 6]) {
        const scope = lumine.styles.addStyleSheet(
          `:root { --ui-icon-size: ${size}px; --ui-border-radius: ${radius}px; }`,
          { priority: 2 },
        );
        try {
          const { input, indicator } = pair("checkbox", true);
          settle(fixture);
          const nativeStyle = getComputedStyle(input);
          const popupStyle = getComputedStyle(indicator);
          for (const property of ["width", "height", "borderRadius", "backgroundColor"]) {
            assert.equal(
              popupStyle[property],
              nativeStyle[property],
              `${size}/${radius} ${property}`,
            );
          }
          assert.equal(popupStyle.borderRadius, `${radius}px`);
          expectSameMark(input, indicator, "::before");
          expectSameMark(input, indicator, "::after");
          assert.equal(getComputedStyle(indicator, "::before").opacity, "1");
          assert.equal(getComputedStyle(indicator, "::after").opacity, "1");
        } finally {
          fixture.replaceChildren();
          scope.dispose();
        }
      }
    }
  });

  it("keeps unchecked popup outlines visible with the same size, corners and hidden mark", () => {
    const { input, indicator } = pair("checkbox");
    settle(fixture);
    for (const property of ["width", "height", "borderRadius"]) {
      assert.equal(
        getComputedStyle(indicator)[property],
        getComputedStyle(input)[property],
        property,
      );
    }
    assert.ok(parseFloat(getComputedStyle(indicator).borderTopWidth) > 0);
    for (const pseudo of ["::before", "::after"]) {
      expectSameMark(input, indicator, pseudo);
      assert.equal(getComputedStyle(indicator, pseudo).opacity, "0");
    }
  });

  it("shows the same single mixed dash regardless of the checkbox's retained checked value", () => {
    for (const checked of [false, true]) {
      const { input, indicator } = pair("checkbox", checked);
      input.indeterminate = true;
      indicator.dataset.checked = "mixed";
      settle(fixture);
      assert.equal(
        getComputedStyle(indicator).backgroundColor,
        getComputedStyle(input).backgroundColor,
      );
      assert.equal(getComputedStyle(input, "::before").opacity, "0", String(checked));
      assert.equal(getComputedStyle(indicator, "::before").opacity, "0");
      assert.equal(getComputedStyle(input, "::after").opacity, "1");
      expectSameMark(input, indicator, "::after");
      const dash = getComputedStyle(indicator, "::after");
      assert.ok(parseFloat(dash.width) > parseFloat(dash.height));
      const transform = new DOMMatrix(dash.transform);
      assert.equal(transform.b, 0);
      assert.equal(transform.c, 0);
    }
  });

  it("uses the same centred circular radio dot independently of the checkbox radius", () => {
    for (const checked of [false, true]) {
      const { input, indicator } = pair("radio", checked);
      settle(fixture);
      assert.equal(getComputedStyle(input).borderRadius, "50%");
      assert.equal(getComputedStyle(indicator).borderRadius, "50%");
      expectSameMark(input, indicator, "::before");
      const dot = getComputedStyle(indicator, "::before");
      assert.equal(dot.width, dot.height);
      assert.ok(
        Math.abs(parseFloat(dot.width) - parseFloat(getComputedStyle(indicator).width) / 3) <
          0.5 * 10 ** -1,
      );
      assert.equal(dot.borderRadius, "50%");
      if (checked) {
        assert.equal(
          getComputedStyle(indicator).backgroundColor,
          getComputedStyle(input).backgroundColor,
        );
        assert.equal(dot.opacity, "1");
      } else {
        assert.equal(dot.opacity, "0");
      }
    }
  });

  it("honours popup tokens in a local scope without changing native form controls", () => {
    const { input, indicator } = pair("checkbox");
    fixture.style.cssText = `
      --choice-control-size: 24px;
      --choice-control-border-width: 2px;
      --choice-control-radius: 8px;
      --choice-control-border-color: rgb(50, 60, 70);
      --choice-control-background-color: rgb(230, 235, 240);
      --choice-control-selected-border-color: rgb(70, 80, 90);
      --choice-control-selected-background-color: rgb(90, 110, 130);
      --choice-control-mark-color: rgb(240, 245, 250);
      --choice-control-disabled-opacity: 0.35;
    `;
    assert.equal(getComputedStyle(indicator).width, "24px");
    assert.equal(getComputedStyle(indicator).borderRadius, "8px");
    assert.equal(getComputedStyle(indicator).borderTopWidth, "2px");
    assert.equal(getComputedStyle(indicator).borderTopColor, "rgb(50, 60, 70)");
    assert.equal(getComputedStyle(indicator).backgroundColor, "rgb(230, 235, 240)");
    assert.equal(getComputedStyle(input).width, "16px");
    assert.equal(getComputedStyle(input).borderRadius, "6px");
    for (const checked of ["true", "mixed"]) {
      indicator.dataset.checked = checked;
      assert.equal(getComputedStyle(indicator).borderTopColor, "rgb(70, 80, 90)");
      assert.equal(getComputedStyle(indicator).backgroundColor, "rgb(90, 110, 130)");
      assert.equal(getComputedStyle(indicator, "::after").backgroundColor, "rgb(240, 245, 250)");
    }
    indicator.dataset.disabled = "true";
    assert.equal(getComputedStyle(indicator).opacity, "0.35");
    indicator.classList.add("choice-control-radio");
    indicator.dataset.checked = "true";
    assert.equal(getComputedStyle(indicator).borderRadius, "50%");
    assert.equal(getComputedStyle(indicator, "::before").width, "8px");
  });

  it("leaves semantics and keyboard focus on the owning menu row", () => {
    contextViews = new ContextViewManager({ document, window });
    const anchor = document.createElement("button");
    fixture.appendChild(anchor);
    const popup = showMenuPopup(contextViews, {
      anchor,
      template: [
        { label: "Choice", type: "checkbox", checked: true },
        { label: "Unavailable", type: "checkbox", checked: "mixed", enabled: false },
        { label: "Action" },
      ],
    });
    const [choice, unavailable, action] = popup.rootList.items;
    popup.rootList.selectItem(choice, { focus: true });
    assert.equal(document.activeElement, choice.element);
    assert.equal(choice.element.getAttribute("role"), "menuitemcheckbox");
    assert.equal(choice.element.getAttribute("aria-checked"), "true");
    choice.indicatorElement.focus();
    assert.equal(document.activeElement, choice.element);
    assert.equal(choice.indicatorElement.getAttribute("aria-hidden"), "true");
    assert.equal(choice.indicatorElement.tabIndex, -1);
    assert.equal(getComputedStyle(choice.indicatorElement).pointerEvents, "none");
    assert.equal(unavailable.element.getAttribute("aria-disabled"), "true");
    assert.equal(unavailable.element.getAttribute("aria-checked"), "mixed");
    assert.equal(unavailable.indicatorElement.dataset.disabled, "true");
    assert.equal(action.indicatorElement, null);
    assert.equal(action.element.hasAttribute("aria-checked"), false);
    assert.equal(popup.element.querySelector("input"), null);
  });

  it("keeps native fallback controls and readable decorative indicators when custom controls are off", () => {
    fixture.style.setProperty("--use-custom-controls", "false");
    for (const type of ["checkbox", "radio"]) {
      const { input, indicator } = pair(type, true);
      assert.notEqual(getComputedStyle(input).appearance, "none");
      for (const pseudo of ["::before", "::after"]) {
        assert.ok(["none", "normal"].includes(getComputedStyle(input, pseudo).content));
      }
      assert.ok(indicator.getBoundingClientRect().width > 0);
      assert.equal(
        getComputedStyle(indicator, type === "radio" ? "::before" : "::after").opacity,
        "1",
      );
      assert.equal(indicator.tabIndex, -1);
      assert.equal(indicator.querySelector("input"), null);
    }
  });
});
