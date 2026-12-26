const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Dialog command availability", () => {
  let host, model, source, registration;
  const command = "dialog-availability:execute";

  beforeEach(() => {
    attachToDOM(lumine.workspace.getElement());
    source = document.createElement("button");
    lumine.workspace.getElement().appendChild(source);
  });

  afterEach(async () => {
    registration?.dispose();
    registration = null;
    await host?.destroy();
    host = model = null;
    source.remove();
  });

  async function openDialog(isAvailable, didDispatch, action = {}) {
    host = lumine.workspace.addInputDialog({
      commands: { [command]: { isAvailable, didDispatch } },
      actions: [{ command, context: "dialog", primary: true, disposition: "close", ...action }],
    });
    model = host.getModel();
    source.focus();
    await host.show();
    return model;
  }

  it("uses the actual query detail once per action presentation and remains silently disabled", async (t) => {
    const predicate = t.mock.fn(({ detail }) => detail.query === "run");
    const handler = t.mock.fn();
    await openDialog(predicate, handler, { disabledReason: "An unrelated local reason." });
    predicate.mock.resetCalls();

    const [action] = model.getAvailableActions();

    assert.equal(predicate.mock.callCount(), 1);
    assert.equal(action.enabled, false);
    assert.equal(action.disabledReason, null);
    assert.equal((await model.getActionAvailability(command)).status, "disabled");
    assert.equal((await model.confirm()).status, "disabled");
    assert.ok(!(handler.mock.callCount() > 0));
    assert.equal(host.isVisible(), true);
    assert.equal(model.getStatus(), null);
  });

  it("reflects local action eligibility in registry state even without a command predicate", async (t) => {
    let enabled = false;
    const handler = t.mock.fn();
    host = lumine.workspace.addSelectList({
      items: [],
      getItemId: (item) => item.id,
      commands: { [command]: handler },
      actions: [
        { command, context: "item", primary: true, disposition: "stay", enabled: () => enabled },
      ],
    });
    model = host.getModel();
    await host.show();
    const target = model.getQueryEditor().getElement();
    assert.equal(lumine.commands.canDispatch(target, command), false);
    await model.update({ items: [{ id: "one" }] });
    assert.equal(lumine.commands.canDispatch(target, command), false);
    enabled = true;
    assert.equal(lumine.commands.canDispatch(target, command), true);
    await model.confirmSelection();
    assert.equal(handler.mock.callCount(), 1);
  });

  it("lets a custom Confirm registration override the dialog default exactly once", async (t) => {
    const handler = t.mock.fn();
    host = lumine.workspace.addInputDialog({ commands: { "core:confirm": handler } });
    model = host.getModel();
    const defaultConfirm = t.mock.method(model, "confirm");
    await host.show();
    await lumine.commands.dispatch(model.getQueryEditor().getElement(), "core:confirm");
    assert.equal(handler.mock.callCount(), 1);
    assert.ok(!(defaultConfirm.mock.callCount() > 0));
  });

  it("keeps the existing bindings when a replacement command descriptor is rejected", async (t) => {
    const original = t.mock.fn();
    const replacement = t.mock.fn();
    const confirmed = t.mock.fn();
    const replacementCommand = "dialog-availability:replacement";
    host = lumine.workspace.addInputDialog({ commands: { [command]: original } });
    model = host.getModel();
    model.onDidConfirm(confirmed);
    await host.show();
    const target = model.getQueryEditor().getElement();

    assert.throws(
      () =>
        model.update({
          commands: {
            [replacementCommand]: replacement,
            "core:confirm": { checked: "unsupported", didDispatch() {} },
          },
        }),
      (error) => error instanceof TypeError && /Command checked/.test(error.message),
    );

    assert.equal(lumine.commands.canDispatch(target, replacementCommand), false);
    await lumine.commands.dispatch(target, command);
    await lumine.commands.dispatch(target, "core:confirm");
    assert.equal(original.mock.callCount(), 1);
    assert.equal(confirmed.mock.callCount(), 1);

    await model.update({ commands: { [replacementCommand]: replacement } });
    assert.equal(lumine.commands.canDispatch(target, command), false);
    await lumine.commands.dispatch(target, replacementCommand);
    assert.equal(replacement.mock.callCount(), 1);
  });

  it("disables a pending local command while allowing its owned dispatch exactly once", async (t) => {
    let finish;
    const handler = t.mock.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    host = lumine.workspace.addInputDialog({
      commands: { [command]: handler },
      actions: [{ command, context: "dialog", primary: true, disposition: "stay" }],
    });
    model = host.getModel();
    await host.show();
    const running = model.confirm();
    await conditionPromise(() => handler.mock.callCount() === 1);
    assert.equal(lumine.commands.canDispatch(model.getQueryEditor().getElement(), command), false);
    finish();
    await running;
    assert.equal(handler.mock.callCount(), 1);
    assert.equal(lumine.commands.canDispatch(model.getQueryEditor().getElement(), command), true);
  });

  it("updates picker forwarders and silently declines an action that became unavailable", async (t) => {
    let available = true;
    const handler = t.mock.fn();
    await openDialog(() => available, handler, { disposition: "stay" });
    await host.showActions();
    const picker = host.services.actionService.picker;
    assert.equal(lumine.commands.canDispatch(picker.getQueryEditor().getElement(), command), true);
    available = false;
    lumine.commands.invalidateAvailability({ target: model.getElement() });
    await globalThis.flushMicrotasks();
    assert.equal(lumine.commands.canDispatch(picker.getQueryEditor().getElement(), command), false);
    assert.equal(picker.getItems()[0].enabled, false);
    await picker.confirmSelection();
    assert.ok(!(handler.mock.callCount() > 0));
    assert.equal(picker.getStatus(), null);
  });

  it("adapts a local command keystroke to its action detail and invokes the handler once", async (t) => {
    const handler = t.mock.fn();
    await openDialog(({ detail }) => detail.query === "run", handler);
    await model.setQuery("run");

    await lumine.commands.dispatch(model.getQueryEditor().getElement(), command);

    assert.equal(handler.mock.callCount(), 1);
    assert.equal(handler.mock.calls.at(-1).arguments[0].detail.query, "run");
    assert.equal(host.isVisible(), false);
  });

  it("quietly declines if the condition changes at actual command dispatch", async (t) => {
    let available = true;
    const handler = t.mock.fn();
    await openDialog(() => available, handler);
    registration = lumine.commands.onWillDispatch((event) => {
      if (event.type === command && event.detail?.dialog === model) available = false;
    });

    const result = await model.confirm();

    assert.equal(result.status, "disabled");
    assert.ok(!(handler.mock.callCount() > 0));
    assert.equal(host.isVisible(), true);
    assert.equal(model.getStatus(), null);
  });

  it("queries and dispatches an opener action with the same selected item and target", async (t) => {
    const handler = t.mock.fn();
    registration = lumine.commands.add(source, command, {
      isAvailable: ({ target, detail }) => target === source && detail.item?.id === "allowed",
      didDispatch: handler,
    });
    host = lumine.workspace.addSelectList({
      items: [{ id: "blocked" }, { id: "allowed" }],
      getItemId: (item) => item.id,
      search: { getFilterText: (item) => item.id },
      actions: [
        { command, context: "item", dispatch: "opener", primary: true, disposition: "close" },
      ],
    });
    model = host.getModel();
    source.focus();
    await host.show();
    await model.selectItemById("blocked");
    assert.equal(model.getAvailableActions()[0].enabled, false);
    await model.selectItemById("allowed");
    assert.equal(model.getAvailableActions()[0].enabled, true);

    await model.confirmSelection();

    assert.equal(handler.mock.callCount(), 1);
    assert.equal(handler.mock.calls.at(-1).arguments[0].target, source);
    assert.equal(handler.mock.calls.at(-1).arguments[0].detail.item.id, "allowed");
    assert.equal(host.isVisible(), false);
  });
});
