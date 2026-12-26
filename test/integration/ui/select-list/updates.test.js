const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const useSelectList = require("../../../helpers/select-list-fixture");

const fixture = useSelectList();
describe("update()", () => {
  it("replaces items, query and messages", async () => {
    const view = fixture.textItems();

    await view.update({ items: ["four", "five"] });
    assert.deepEqual(fixture.listTexts(), ["four", "five"]);

    await view.update({ query: "fi" });
    assert.deepEqual(fixture.listTexts(), ["five"]);

    // One line, highest source wins: loading covers the status, which covers
    // the resting info line.
    await view.update({
      status: { type: "error", message: "boom" },
      infoMessage: "fyi",
      loadingMessage: "wait",
    });
    assert.equal(fixture.find(".loading-message").textContent, "wait");
    assert.equal(fixture.find(".status-message"), null);
    assert.equal(fixture.find(".info-message"), null);

    await view.update({ loadingMessage: null });
    assert.equal(fixture.find(".status-message").textContent, "boom");
    assert.equal(fixture.find(".info-message"), null);

    await view.update({ status: null });
    assert.equal(fixture.find(".info-message").textContent, "fyi");
  });

  it("leaves model, query, DOM, and events unchanged when an atomic update fails", async (t) => {
    const view = fixture.create({
      items: [
        { id: "one", label: "One" },
        { id: "two", label: "Two" },
      ],
      search: { getFilterText: (item) => item.label },
      renderItem: (item) => ({ primary: item.label }),
    });
    await view.selectItemById("two");
    const itemChanges = t.mock.fn();
    const selectionChanges = t.mock.fn();
    view.onDidChangeItems(itemChanges);
    view.onDidChangeSelection(selectionChanges);

    assert.throws(
      () =>
        view.update({
          items: [
            { id: "duplicate", label: "First" },
            { id: "duplicate", label: "Second" },
          ],
          query: "broken",
          recentItemIds: ["duplicate"],
        }),
      { message: /Duplicate item ID/ },
    );

    assert.equal(view.getQuery(), "");
    assert.deepEqual(
      view.getItems().map(({ id }) => id),
      ["one", "two"],
    );
    assert.equal(view.getSelectedItemId(), "two");
    assert.deepEqual(view.getRecentItemIds(), []);
    assert.deepEqual(
      Array.from(fixture.listElement().querySelectorAll("li"), (row) => row.textContent),
      ["One", "Two"],
    );
    assert.equal(itemChanges.mock.callCount(), 0);
    assert.equal(selectionChanges.mock.callCount(), 0);
  });

  it("validates common options before committing a list update", async (t) => {
    const oldCommand = t.mock.fn();
    const view = fixture.textItems({ commands: { "spec:old": oldCommand } });

    assert.throws(
      () =>
        view.update({
          items: ["replacement"],
          commands: { "spec:broken": {} },
        }),
      { message: /didDispatch/ },
    );

    assert.deepEqual(view.getItems(), ["one", "two", "three"]);
    assert.deepEqual(fixture.listTexts(), ["one", "two", "three"]);
    await lumine.commands.dispatch(view.getElement(), "spec:old");
    assert.notEqual(oldCommand.mock.callCount(), 0);
  });

  it("validates an initial selection in the same model transaction", () => {
    const view = fixture.textItems();

    assert.throws(
      () =>
        view.update({
          items: ["replacement"],
          selection: { initial: { id: "missing" } },
        }),
      { message: /No filtered item has ID missing/ },
    );

    assert.deepEqual(view.getItems(), ["one", "two", "three"]);
    assert.equal(view.getSelectedItem(), "one");
    assert.deepEqual(fixture.listTexts(), ["one", "two", "three"]);
  });
});

describe("the message line", () => {
  it("colours a status by severity and marks an error as an alert", async () => {
    const view = fixture.textItems();

    await view.update({ status: { message: "plain" } });
    assert.equal(fixture.find(".status-message").classList.contains("text-info"), true);
    assert.equal(fixture.find(".status-message").getAttribute("role"), "status");

    await view.update({ status: { type: "warning", message: "careful" } });
    assert.equal(fixture.find(".status-message").classList.contains("text-warning"), true);

    await view.update({ status: { type: "error", message: "broken" } });
    assert.equal(fixture.find(".status-message").classList.contains("text-error"), true);
    assert.equal(fixture.find(".status-message").getAttribute("role"), "alert");
  });

  it("renders a spinner beside every loading message", async () => {
    const view = fixture.textItems();
    await view.update({ loadingMessage: "Indexing…", loadingBadge: 7 });
    assert.notEqual(fixture.find(".loading .loading-spinner-tiny"), null);
    assert.equal(fixture.find(".loading .badge").textContent, "7");
  });

  it("clears a status on the next query change, but keeps a sticky one", async () => {
    const view = fixture.textItems({ infoMessage: "resting" });

    await view.update({ status: { type: "error", message: "Enter a value." } });
    view.getQueryEditor().setText("o");
    // Polled rather than awaiting the next update: the render may already
    // have flushed by the time we ask, leaving no next update to wait for.
    await conditionPromise(() => !fixture.find(".status-message"));
    // Clearing the overlay uncovers the resting line; nothing had to save it.
    assert.equal(fixture.find(".info-message").textContent, "resting");

    await view.update({ status: { type: "error", message: "background", sticky: true } });
    view.getQueryEditor().setText("on");
    // A sticky status is expected not to move, so there is nothing to poll
    // for; flush with an update of our own instead.
    await view.update({});
    assert.equal(fixture.find(".status-message").textContent, "background");
  });

  describe("status expiry", () => {
    const specClock = require("../../../../spec/helpers/test-clock")();
    it("expires a status after its duration", async () => {
      const view = fixture.textItems({ infoMessage: "resting" });

      await view.update({ status: { message: "Copied", duration: 2000 } });
      assert.equal(fixture.find(".status-message").textContent, "Copied");

      specClock.tick(2000);
      assert.equal(view.getStatus(), null);
      await conditionPromise(() => Boolean(fixture.find(".info-message")));
      assert.equal(fixture.find(".status-message"), null);
    });

    it("cancels a pending expiry when the status is superseded", async () => {
      const view = fixture.textItems();

      await view.update({ status: { message: "first", duration: 2000 } });
      await view.update({ status: { message: "second" } });

      // The first message's timer must not wipe the one that replaced it.
      specClock.tick(2000);
      assert.equal(view.getStatus().message, "second");
      assert.equal(fixture.find(".status-message").textContent, "second");
    });

    it("cancels a pending expiry when the view is destroyed", async () => {
      const view = fixture.textItems();
      await view.update({ status: { message: "Copied", duration: 2000 } });
      await fixture.destroyView();
      // Updating a destroyed etch component throws, so a surviving timer would
      // fail the spec here.
      specClock.tick(2000);
    });
  });
  it("stands the empty message down while a message is showing", async () => {
    const view = fixture.textItems({ emptyMessage: "nothing here" });
    view.getQueryEditor().setText("zzz");
    await fixture.nextUpdate();
    assert.equal(fixture.find(".empty-message").textContent, "nothing here");

    // A failure and an empty result are the same fact; reporting both twice
    // is what stacking used to do.
    await view.update({ status: { type: "error", message: "Load failed." } });
    assert.equal(fixture.find(".empty-message"), null);

    await view.update({ status: null, loadingMessage: "Reloading…" });
    assert.equal(fixture.find(".empty-message"), null);

    await view.update({ loadingMessage: null });
    assert.equal(fixture.find(".empty-message").textContent, "nothing here");
  });

  it("keeps the resting info line alongside an empty list", async () => {
    // A stat line and "no matches" are two different statements.
    const view = fixture.textItems({ emptyMessage: "nothing here", infoMessage: "3 items" });
    view.getQueryEditor().setText("zzz");
    await fixture.nextUpdate();
    assert.equal(fixture.find(".info-message").textContent, "3 items");
    assert.equal(fixture.find(".empty-message").textContent, "nothing here");
  });
});

describe("contentElement", () => {
  it("renders the content element inside the panel and preserves it across updates", async () => {
    const content = document.createElement("div");
    content.className = "custom-content";
    const view = fixture.textItems({ contentElement: content });
    assert.equal(fixture.listElement().contains(content), true);

    view.getQueryEditor().setText("tw");
    await fixture.nextUpdate();
    assert.equal(fixture.listElement().contains(content), true);

    const replacement = document.createElement("div");
    await view.update({ contentElement: replacement });
    assert.equal(fixture.listElement().contains(content), false);
    assert.equal(fixture.listElement().contains(replacement), true);
  });

  it("supports dialog-style views with no items", () => {
    const content = document.createElement("div");
    content.textContent = "dialog body";
    let confirmedEmpty = false;
    const view = fixture.create({
      items: [],
      contentElement: content,
    });
    view.onDidConfirmEmptySelection(() => (confirmedEmpty = true));
    assert.equal(fixture.listElement().contains(content), true);
    assert.equal(fixture.find("li"), null);

    view.confirmSelection();
    assert.equal(confirmedEmpty, true);
  });
});
