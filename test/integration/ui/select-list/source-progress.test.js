"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const useSelectList = require("../../../helpers/select-list-fixture");

const fixture = useSelectList();
const message = "Loading branches…";
const items = ["Create new branch…", "Checkout detached…", "main"];

function firstRowGap() {
  const first = fixture.find("ol.list-group li");
  const query = fixture.find(".query-row");
  assert.ok(first.offsetHeight > 0);
  return first.getBoundingClientRect().top - query.getBoundingClientRect().bottom;
}

function checkRefresh(view) {
  assert.equal(view.isLoading(), true);
  assert.equal(view.getLoadingState().message, message);
  assert.equal(fixture.find(".message-line.loading"), null);
  const spinner = fixture.find(".query-row .source-progress");
  assert.equal(spinner.getAttribute("aria-label"), message);
  assert.equal(getComputedStyle(spinner).position, "absolute");
}

describe("SelectList source progress", () => {
  it("replaces the initial loading line in the same render that publishes rows", async () => {
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const view = fixture.textItems({
      items: [],
      source: {
        mode: "snapshot",
        loadingMessage: message,
        load(request) {
          started.resolve(request);
          return finish.promise;
        },
      },
    });
    const opening = fixture.addHost().show();
    try {
      const { publish } = await started.promise;
      await view.updateComponent();
      assert.equal(fixture.find(".loading-message").textContent, message);
      assert.equal(fixture.find(".source-progress"), null);
      await publish(items);
      checkRefresh(view);
      const during = firstRowGap();
      finish.resolve();
      await opening;
      await conditionPromise(() => !view.isLoading());
      await view.updateComponent();
      assert.equal(fixture.find(".source-progress"), null);
      assert.ok(Math.abs(firstRowGap() - during) < 1);
    } finally {
      finish.resolve();
      await opening;
    }
  });

  it("keeps retained results, actions and a resting hint in place during a reload", async () => {
    const finish = Promise.withResolvers();
    let loads = 0;
    const view = fixture.textItems({
      items,
      infoMessage: "Choose an item",
      commands: { "test:open": { description: "Open", didDispatch() {} } },
      actions: [{ command: "test:open", context: "item", primary: true, disposition: "close" }],
      source: {
        mode: "snapshot",
        loadingMessage: message,
        load: () => (++loads === 1 ? items : finish.promise),
      },
    });
    await fixture.addHost().show();
    await conditionPromise(() => loads === 1 && !view.isLoading());
    await view.updateComponent();
    const before = firstRowGap();
    const action = fixture.find(".item-actions-indicator");
    const reload = view.reload();
    try {
      await view.updateComponent();
      checkRefresh(view);
      assert.equal(fixture.find(".info-message").textContent, "Choose an item");
      assert.ok(Math.abs(firstRowGap() - before) < 1);
      assert.equal(action.hidden, false);
      assert.equal(action.disabled, false);
      const refresh = fixture.find(".source-progress").getBoundingClientRect();
      assert.ok(refresh.width > 0 && refresh.right <= action.getBoundingClientRect().left);
    } finally {
      finish.resolve([...items, "new branch"]);
      await reload;
    }
    await view.updateComponent();
    assert.ok(Math.abs(firstRowGap() - before) < 1);
    assert.equal(fixture.find(".source-progress"), null);
    assert.deepEqual(fixture.listTexts(), [...items, "new branch"]);
  });

  it("keeps mounted rows through progress alone and publishes a changed snapshot", async (t) => {
    let next;
    const rendered = t.mock.fn((item) => ({ primary: item }));
    const view = fixture.textItems({
      items,
      renderItem: rendered,
      source: { mode: "snapshot", loadingMessage: message, load: () => next?.promise ?? items },
    });
    await fixture.addHost().show();
    await conditionPromise(() => !view.isLoading());
    await view.updateComponent();
    const first = fixture.find("ol.list-group li");
    const count = rendered.mock.callCount();
    next = Promise.withResolvers();
    const reload = view.reload();
    try {
      await conditionPromise(() => !!fixture.find(".source-progress"));
      assert.ok(fixture.find("ol.list-group li") === first);
      assert.equal(rendered.mock.callCount(), count);
    } finally {
      next.resolve();
      await reload;
    }
    await conditionPromise(() => !fixture.find(".source-progress"));
    assert.ok(fixture.find("ol.list-group li") === first);
    assert.equal(rendered.mock.callCount(), count);
    next = Promise.withResolvers();
    const changed = view.reload();
    next.resolve(["different"]);
    await changed;
    await conditionPromise(() => fixture.listTexts()[0] === "different");
    assert.deepEqual(fixture.listTexts(), ["different"]);
    assert.ok(!first.isConnected);
  });

  it("does not suppress an explicit row update in the same frame as progress", async () => {
    const finish = Promise.withResolvers();
    let first = true;
    const view = fixture.textItems({
      items,
      source: {
        mode: "snapshot",
        load() {
          if (!first) return finish.promise;
          first = false;
          return items;
        },
      },
    });
    await fixture.addHost().show();
    await conditionPromise(() => !view.isLoading());
    const reload = view.reload();
    try {
      await view.update({ renderItem: (item) => ({ primary: "New " + item }) });
      assert.deepEqual(
        fixture.listTexts(),
        items.map((item) => "New " + item),
      );
    } finally {
      finish.resolve();
      await reload;
    }
  });

  it("keeps explicitly supplied loading messages and their badges in the message line", async () => {
    const view = fixture.textItems();
    await view.setLoadingState({ message, badge: 3 });
    assert.equal(fixture.find(".message-line.loading .loading-message").textContent, message);
    assert.equal(fixture.find(".message-line.loading .badge").textContent, "3");
    assert.equal(fixture.find(".source-progress"), null);
  });

  it("keeps a manual message and badge when a retained-row refresh finishes", async () => {
    const finish = Promise.withResolvers();
    const view = fixture.textItems({
      items,
      source: { mode: "snapshot", loadingMessage: message, load: () => finish.promise },
    });
    globalThis.attachToDOM(view.getElement());
    const reload = view.reload();
    const manual = { message: "Checking out…", badge: 3 };
    try {
      await view.updateComponent();
      checkRefresh(view);
      await view.setLoadingState(manual);
      assert.equal(fixture.find(".source-progress"), null);
      assert.equal(fixture.find(".loading-message").textContent, manual.message);
      assert.equal(fixture.find(".message-line.loading .badge").textContent, "3");
    } finally {
      finish.resolve([...items, "new branch"]);
      await reload;
    }
    await view.updateComponent();
    assert.equal(view.isLoading(), false);
    assert.deepEqual(view.getLoadingState(), manual);
    assert.equal(fixture.find(".message-line.loading .badge").textContent, "3");
    await view.clearLoadingState();
    assert.equal(view.getLoadingState(), null);
  });

  it("resumes inline progress after clearing a message and keeps a later message on cancellation", async () => {
    const finish = Promise.withResolvers();
    const view = fixture.textItems({
      items,
      loadingMessage: "Preparing…",
      source: { mode: "snapshot", loadingMessage: message, load: () => finish.promise },
    });
    globalThis.attachToDOM(view.getElement());
    const reload = view.reload();
    try {
      await view.updateComponent();
      assert.equal(fixture.find(".loading-message").textContent, "Preparing…");
      await view.clearLoadingState();
      checkRefresh(view);
      await view.update({ loadingMessage: "Saving…", loadingBadge: 2 });
      await view.setSource(null);
      await reload;
      assert.equal(view.isLoading(), false);
      assert.deepEqual(view.getLoadingState(), { message: "Saving…", badge: 2 });
      assert.equal(fixture.find(".source-progress"), null);
    } finally {
      finish.resolve();
      await reload;
    }
  });
});
