const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { buildKeydownEvent } = require("../../../../spec/keymap-spec-helpers/helpers");
const useSelectList = require("../../../helpers/select-list-fixture");

const fixture = useSelectList();
describe("hosted actions", () => {
  it("binds F12 to the shared model rather than unrelated controls using its CSS class", () => {
    const view = fixture.textItems();
    const command = "select-list:toggle-keep-open";
    const actual = lumine.keymaps.findKeyBindings({
      command,
      target: view.getQueryEditor().getElement(),
    });
    assert.deepEqual(
      actual.map(({ keystrokes }) => keystrokes),
      ["f12"],
    );
    const styled = document.createElement("div");
    styled.className = "select-list";
    const input = document.createElement("lumine-text-editor");
    input.setAttribute("mini", "");
    styled.appendChild(input);
    assert.deepEqual(lumine.keymaps.findKeyBindings({ command, target: input }), []);
  });

  function repeatableList(disposition = "close", didDispatch = () => {}, props = {}) {
    fixture.textItems({
      commands: { "spec:use-item": { didDispatch } },
      actions: [{ command: "spec:use-item", context: "item", primary: true, disposition }],
      ...props,
    });
    fixture.addHost().show();
    return fixture.view;
  }

  function actionPicker() {
    return lumine.workspace
      .getElement()
      .querySelector(".select-list-actions lumine-input-dialog")
      ?.getModel();
  }

  async function inspectActions(query, count, optionsForIndex) {
    const names = Array.from({ length: count }, (_, i) => `spec:inspect-${100 + i}`);
    repeatableList("stay", () => {}, {
      supportsKeepOpen: false,
      commands: Object.fromEntries(names.map((name) => [name, () => {}])),
      actions: names.map((command, index) => ({
        command,
        context: "item",
        disposition: "stay",
        ...optionsForIndex(index),
      })),
    });
    await fixture.host.showActions();
    const picker = actionPicker();
    if (query) await picker.setQuery(query);
    const scroller = picker.getElement().querySelector("ol.list-group");
    scroller.style.cssText = "max-height: 100px; overflow-y: auto";
    return { names, picker, scroller };
  }

  for (const query of ["", "inspect"]) {
    const mode = query ? "filtered" : "unfiltered";

    it(`keeps the scrolled Actions viewport during ${mode} availability refreshes`, async () => {
      let enabled = true;
      const { names, picker, scroller } = await inspectActions(query, 40, (index) => ({
        enabled: () => index !== 3 || enabled,
      }));
      await picker.selectItemById(names[1]);
      const first = scroller.firstElementChild;
      picker.setScrollTop(360);
      const top = picker.getScrollTop();
      assert.ok(top > 0);

      lumine.commands.invalidateAvailability();
      await flushMicrotasks();
      await conditionPromise(() => !picker.isFiltering());
      await new Promise(requestAnimationFrame);
      assert.equal(scroller.firstElementChild, first);
      assert.equal(picker.getScrollTop(), top);

      enabled = false;
      lumine.commands.invalidateAvailability();
      await conditionPromise(() => scroller.querySelector('[aria-disabled="true"]'));
      await new Promise(requestAnimationFrame);
      assert.equal(picker.getScrollTop(), top);
      assert.equal(picker.getSelectedItemId(), names[1]);
      assert.equal(picker.getQuery(), query);

      await picker.selectNext();
      assert.equal(picker.getSelectedItemId(), names[2]);
      assert.ok(picker.getScrollTop() < top);

      await picker.selectFirst();
      picker.setScrollTop(top);
      await picker.setQuery(query ? "inspec" : "inspect");
      assert.equal(picker.getSelectedItemId(), names[0]);
      assert.equal(picker.getScrollTop(), 0);
    });

    it(`keeps the ${mode} Actions viewport when the selected action disappears`, async () => {
      let hidden = null;
      const { names, picker, scroller } = await inspectActions(query, 40, (index) => ({
        when: () => index !== hidden,
      }));
      await picker.selectFirst();
      picker.setScrollTop(360);
      const top = picker.getScrollTop();
      assert.ok(top > 0);

      // The first fallback already has a row. The second one must be mounted again.
      for (const [removed, selected] of [
        [0, 1],
        [1, 0],
        [null, 0],
      ]) {
        hidden = removed;
        lumine.commands.invalidateAvailability();
        await flushMicrotasks();
        await conditionPromise(() => !picker.isFiltering());
        await new Promise(requestAnimationFrame);
        assert.equal(picker.getDisplayedItems().length, removed == null ? 40 : 39);
        assert.equal(picker.getSelectedItemId(), names[selected]);
        assert.equal(scroller.firstElementChild.classList.contains("selected"), true);
        assert.equal(picker.getScrollTop(), top);
      }
      await picker.selectNext();
      assert.equal(picker.getSelectedItemId(), names[1]);
      assert.ok(picker.getScrollTop() < top);
    });

    it(`keeps expanded ${mode} Actions pages when availability changes`, async () => {
      let enabled = true;
      const { names, picker, scroller } = await inspectActions(query, 120, (index) => ({
        enabled: () => index !== 3 || enabled,
      }));
      assert.equal(picker.getDisplayedItems().length, 99);
      await picker.showMore();
      await picker.selectFirst();
      picker.setScrollTop(scroller.scrollHeight);
      const top = picker.getScrollTop();
      assert.ok(top > 0);

      enabled = false;
      lumine.commands.invalidateAvailability();
      await conditionPromise(() => scroller.querySelector('[aria-disabled="true"]'));
      await new Promise(requestAnimationFrame);
      assert.equal(picker.getSelectedItemId(), names[0]);
      assert.equal(picker.getDisplayedItems().length, 120);
      assert.equal(scroller.querySelector(".show-more-item"), null);
      assert.equal(picker.getScrollTop(), top);
    });
  }

  it("consumes right-clicks inside Actions without opening another level", async (t) => {
    const used = t.mock.fn();
    repeatableList("stay", used);
    await fixture.host.showActions();
    const picker = actionPicker();
    const selected = picker.getSelectedItemId();
    const trail = lumine.workspace.getModalTrail();
    const request = t.mock.method(picker, "requestActions");
    const row = picker.getElement().querySelector('[role="option"]:not(.selected)');
    const event = new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true });
    row.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
    assert.equal(request.mock.callCount(), 0);
    assert.equal(picker.hasAvailableActions(), false);
    assert.deepEqual(picker.getAvailableActions(), []);
    assert.equal(await picker.host.showActions(), false);
    assert.equal(picker.getSelectedItemId(), selected);
    assert.deepEqual(lumine.workspace.getModalTrail(), trail);
    assert.equal(used.mock.callCount(), 0);
    await picker.confirmSelection();
    assert.equal(used.mock.callCount(), 1);
    assert.equal(fixture.host.isVisible(), true);
  });

  it("returns to the original list after right-clicking an action and toggling Actions", async () => {
    repeatableList();
    const rightClick = (row) =>
      row.dispatchEvent(
        new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true }),
      );
    rightClick(fixture.find('[role="option"]:nth-child(2)'));
    await conditionPromise(() => actionPicker()?.host.isVisible());
    const picker = actionPicker();
    rightClick(picker.getElement().querySelector('[role="option"]'));
    await lumine.commands.dispatch(picker.getQueryEditor().getElement(), "select-list:actions");
    assert.equal(fixture.host.isVisible(), true);
    assert.equal(fixture.view.getSelectedItem(), "two");
    assert.equal(picker.host.isVisible(), false);
  });

  it("uses the selected item's name and description only for presentation and forwarding", async (t) => {
    const command = "spec:use-item";
    const used = t.mock.fn();
    const presentation = t.mock.fn(({ item }) => ({
      label: item.label,
      description: item.description,
    }));
    const first = { id: "one", label: "Use: one" };
    const second = { id: "two", label: "Use: two", description: "Run the second task." };
    repeatableList("stay", used, {
      items: [first, second],
      getItemId: (item) => item.id,
      search: { getFilterText: (item) => item.label },
      renderItem: (item) => ({ primary: item.label }),
      actions: [{ command, context: "item", primary: true, disposition: "stay", presentation }],
    });
    assert.equal(fixture.view.hasAvailableActions(), true);
    assert.equal(fixture.view.isActionAvailable(command), true);
    assert.equal((await fixture.view.getActionAvailability(command)).status, "available");
    await fixture.view.confirmSelection();
    assert.equal(used.mock.callCount(), 1);
    assert.equal(presentation.mock.callCount(), 0);

    assert.equal(fixture.view.getAvailableActions()[0].name, "Use: one");
    assert.equal(presentation.mock.callCount(), 1);
    assert.equal(Object.isFrozen(presentation.mock.calls[0].arguments[0]), true);
    await fixture.view.selectItemById("two");
    await fixture.host.showActions();
    const picker = lumine.workspace
      .getElement()
      .querySelector(".select-list-actions lumine-input-dialog")
      .getModel();
    const target = picker.getElement();
    const forwarded = () => lumine.commands.getCommandPresentation(command, { target });
    assert.equal(picker.getSelectedItem().name, "Use: two");
    assert.equal(picker.getSelectedItem().description, second.description);
    assert.equal(forwarded().displayName, "Use: two");
    assert.equal(forwarded().description, second.description);

    const renamed = { ...second, label: "Run: two" };
    await fixture.view.setItems([first, renamed]);
    lumine.commands.invalidateAvailability({ target: fixture.view.getElement() });
    await conditionPromise(() => picker.getSelectedItem()?.name === renamed.label);
    assert.equal(forwarded().displayName, renamed.label);

    const replacement = { ...renamed, description: "Run the changed task." };
    await fixture.view.setItems([first, replacement]);
    lumine.commands.invalidateAvailability({ target: fixture.view.getElement() });
    await conditionPromise(() => picker.getSelectedItem()?.description === replacement.description);
    assert.equal(forwarded().description, replacement.description);
    await picker.setQuery("changed");
    await conditionPromise(() => !picker.isFiltering());
    assert.deepEqual(
      picker.getFilteredItems().map((item) => item.command),
      [command],
    );
    await picker.confirmSelection();
    assert.equal(used.mock.calls.at(-1).arguments[0].detail.item, replacement);
    assert.equal(
      lumine.commands.getCommandPresentation(command, { target: fixture.view.getElement() })
        .displayName,
      "Spec: Use Item",
    );
  });

  it("executes the same registered toggle action from F12 and the Actions list", async () => {
    repeatableList();
    const query = fixture.view.getQueryEditor().getElement();
    assert.equal(fixture.view.isKeepOpen(), false);
    assert.equal(
      fixture.view
        .getAvailableActions()
        .some(({ command }) => command === "select-list:toggle-keep-open"),
      true,
    );
    lumine.keymaps.handleKeyboardEvent(buildKeydownEvent({ key: "F12", target: query }));
    await conditionPromise(() => fixture.view.isKeepOpen());
    assert.equal(fixture.host.getPanel().getElement().hasAttribute("keep-open"), true);

    await fixture.host.showActions();
    const picker = lumine.workspace
      .getElement()
      .querySelector(".select-list-actions lumine-input-dialog")
      .getModel();
    assert.equal(
      picker.getActions().some(({ command }) => command === "select-list:toggle-keep-open"),
      false,
    );
    await picker.selectItemById("select-list:toggle-keep-open");
    await picker.confirmSelection();
    assert.equal(fixture.view.isKeepOpen(), false);
    assert.equal(fixture.host.isVisible(), true);
    assert.equal(fixture.host.getPanel().getElement().hasAttribute("keep-open"), false);
  });

  it("preserves the rows, action control and viewport when F12 toggles", async () => {
    repeatableList("close", () => {}, {
      items: Array.from({ length: 40 }, (_, index) => `item-${index}`),
    });
    const scroller = fixture.find("ol.list-group");
    scroller.style.cssText = "max-height: 100px; overflow-y: auto";
    await fixture.nextUpdate();
    scroller.scrollTop = scroller.scrollHeight;
    const scrollTop = fixture.view.getScrollTop();
    assert.ok(scrollTop > 0);
    const rows = Array.from(scroller.children);
    const indicator = fixture.find(".item-actions-indicator");
    const mutations = [];
    const observer = new MutationObserver((records) => mutations.push(...records));
    observer.observe(scroller, { childList: true, subtree: true });
    observer.observe(indicator, { attributes: true, childList: true, subtree: true });

    try {
      for (const keepOpen of [true, false]) {
        const finished = new Promise((resolve) => {
          const subscription = fixture.view.onDidFinishAction((event) => {
            subscription.dispose();
            resolve(event);
          });
        });
        lumine.keymaps.handleKeyboardEvent(
          buildKeydownEvent({ key: "F12", target: fixture.view.getQueryEditor().getElement() }),
        );
        assert.equal((await finished).status, "success");
        await new Promise(requestAnimationFrame);
        assert.equal(fixture.view.isKeepOpen(), keepOpen);
        assert.equal(fixture.view.getSelectedItem(), "item-0");
        assert.equal(fixture.host.getPanel().getElement().hasAttribute("keep-open"), keepOpen);
        assert.equal(fixture.view.getScrollTop(), scrollTop);
        rows.forEach((row, index) => assert.equal(scroller.children[index], row));
        assert.equal(mutations.length, 0);
      }
    } finally {
      observer.disconnect();
    }
  });

  it("repeats successful actions without resetting the query, selection or scroll", async () => {
    const used = [];
    repeatableList("close", ({ detail }) => used.push(detail.item), {
      items: Array.from({ length: 40 }, (_, index) => `item-${index}`),
    });
    const scroller = fixture.find("ol.list-group");
    scroller.style.cssText = "max-height: 100px; overflow-y: auto";
    await fixture.view.setQuery("item");
    await fixture.view.selectItem("item-20");
    await fixture.view.runAction("select-list:toggle-keep-open");
    scroller.scrollTop = 0;
    const scrollTop = fixture.view.getScrollTop();
    await fixture.view.confirmSelection();
    await fixture.nextUpdate();
    assert.equal(fixture.view.getScrollTop(), scrollTop);
    await fixture.view.confirmSelection();
    await fixture.nextUpdate();
    assert.deepEqual(used, ["item-20", "item-20"]);
    assert.equal(fixture.host.isVisible(), true);
    assert.equal(fixture.view.getQuery(), "item");
    assert.equal(fixture.view.getSelectedItem(), "item-20");
    assert.equal(fixture.view.getScrollTop(), scrollTop);
    await fixture.view.runAction("select-list:toggle-keep-open");
    await fixture.view.confirmSelection();
    assert.equal(fixture.host.isVisible(), false);
  });

  it("always closes a completed one-shot choice even in keep-open mode", async () => {
    repeatableList("complete");
    await fixture.view.setKeepOpen(true);
    await fixture.view.confirmSelection();
    assert.equal(fixture.host.isVisible(), false);
  });

  it("lets a list opt out of the mode, its Action and F12", async () => {
    repeatableList();
    await fixture.view.update({ supportsKeepOpen: false });
    assert.equal(fixture.view.supportsKeepOpen(), false);
    assert.equal(
      fixture.view
        .getAvailableActions()
        .some(({ command }) => command === "select-list:toggle-keep-open"),
      false,
    );
    assert.equal(
      lumine.commands.canDispatch(fixture.view.getElement(), "select-list:toggle-keep-open"),
      false,
    );
    lumine.keymaps.handleKeyboardEvent(
      buildKeydownEvent({ key: "F12", target: fixture.view.getQueryEditor().getElement() }),
    );
    assert.equal(fixture.view.isKeepOpen(), false);
    assert.throws(() => fixture.view.setKeepOpen(true), { message: /does not support keep-open/ });
    await fixture.view.confirmSelection();
    assert.equal(fixture.host.isVisible(), false);
  });

  it("turns the mode off when a list withdraws support and can enable support again", async () => {
    repeatableList();
    await fixture.view.setKeepOpen(true);
    await fixture.view.update({ supportsKeepOpen: false });
    assert.equal(fixture.view.isKeepOpen(), false);
    assert.equal(fixture.host.getPanel().getElement().hasAttribute("keep-open"), false);
    assert.throws(() => fixture.view.update({ supportsKeepOpen: "yes" }), {
      message: /must be a boolean/,
    });
    assert.equal(fixture.view.supportsKeepOpen(), false);
    await fixture.view.update({ supportsKeepOpen: true });
    await fixture.view.runAction("select-list:toggle-keep-open");
    assert.equal(fixture.view.isKeepOpen(), true);
  });

  it("captures the closing policy at invocation while asynchronous work runs", async () => {
    let finish;
    repeatableList(
      "close",
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await fixture.view.setKeepOpen(true);
    const action = fixture.view.confirmSelection();
    await conditionPromise(() => finish != null);
    await fixture.view.setKeepOpen(false);
    finish();
    await action;
    assert.equal(fixture.host.isVisible(), true);
  });

  it("preserves mode through Actions and resets it on a fresh opening", async () => {
    repeatableList();
    await fixture.view.setKeepOpen(true);
    await fixture.host.showActions();
    lumine.workspace.popModal();
    assert.equal(fixture.host.isVisible(), true);
    assert.equal(fixture.view.isKeepOpen(), true);
    fixture.host.hide();
    await fixture.host.show();
    assert.equal(fixture.view.isKeepOpen(), false);
  });

  it("ignores late completion belonging to a previous modal session", async () => {
    let finish;
    repeatableList(
      "complete",
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const action = fixture.view.confirmSelection();
    await conditionPromise(() => finish != null);
    fixture.host.hide();
    await fixture.host.show();
    finish();
    await action;
    assert.equal(fixture.host.isVisible(), true);
  });

  it("does not start an old action after its session has already been replaced", async (t) => {
    const used = t.mock.fn();
    repeatableList("close", used);
    const action = fixture.view.confirmSelection();
    fixture.host.hide();
    await fixture.host.show();
    await action;
    assert.equal(used.mock.callCount(), 0);
    assert.equal(fixture.host.isVisible(), true);
    assert.equal(fixture.view.getStatus(), null);
  });

  it("keeps a fresh session's status when a previous action fails late", async () => {
    let rejectPrevious;
    repeatableList(
      "close",
      () =>
        new Promise((_resolve, reject) => {
          rejectPrevious = reject;
        }),
    );
    const action = fixture.view.confirmSelection();
    await conditionPromise(() => rejectPrevious != null);
    fixture.host.hide();
    await fixture.host.show();
    await fixture.view.setStatus({ type: "info", message: "Current session" });
    rejectPrevious(new Error("Previous session"));
    await assert.rejects(action, { message: "Previous session" });
    assert.deepEqual(fixture.view.getStatus(), { type: "info", message: "Current session" });
    assert.equal(fixture.host.isVisible(), true);
  });

  it("returns focus after an action focuses the document without a delayed cancellation", async (t) => {
    t.mock.method(document, "hasFocus", () => true);
    const editor = await lumine.workspace.open();
    repeatableList("close", () => editor.getElement().focus());
    await fixture.view.setKeepOpen(true);
    await fixture.view.confirmSelection();
    await new Promise(requestAnimationFrame);
    assert.equal(fixture.host.isVisible(), true);
    assert.equal(fixture.view.getQueryEditor().getElement().contains(document.activeElement), true);
  });

  it("applies the same policy to conditional completion requests", async () => {
    repeatableList();
    await fixture.view.setKeepOpen(true);
    const context = fixture.view.getActionContext();
    await fixture.view.setKeepOpen(false);
    fixture.view.requestDisposition("close", { context });
    assert.equal(fixture.host.isVisible(), true);
    fixture.view.requestDisposition("complete", { context });
    assert.equal(fixture.host.isVisible(), false);
  });

  it("keeps a selected danger action in the error colour", async () => {
    fixture.textItems({
      commands: {
        "spec:remove-item": {
          description: "Remove the selected item.",
          didDispatch() {},
        },
      },
      actions: [
        {
          command: "spec:remove-item",
          context: "item",
          disposition: "stay",
          tone: "danger",
        },
      ],
    });
    fixture.addHost({ crumb: "Items" }).show();

    await fixture.host.showActions();

    const selectedAction = lumine.workspace
      .getElement()
      .querySelector(".select-list-actions [role='option'].selected");
    assert.equal(selectedAction.classList.contains("text-error"), true);

    const errorText = document.createElement("span");
    errorText.className = "text-error";
    lumine.workspace.getElement().appendChild(errorText);
    assert.equal(getComputedStyle(selectedAction).color, getComputedStyle(errorText).color);
    errorText.remove();
  });
});
