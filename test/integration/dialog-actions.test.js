const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const DialogActions = require("../../src/dialog-actions");

describe("DialogActions", () => {
  let actions, dispatch, hooks;

  const itemAction = (command, options = {}) => ({
    command,
    context: "item",
    disposition: "stay",
    ...options,
  });

  const dialogAction = (command, options = {}) => ({
    command,
    context: "dialog",
    disposition: "stay",
    ...options,
  });

  beforeEach((t) => {
    dispatch = t.mock.fn(
      ((value) => () => {
        return Promise.resolve(value);
      })("result"),
    );
    hooks = {
      close: t.mock.fn(async () => {}),
      complete: t.mock.fn(async () => {}),
      stay: t.mock.fn(async () => {}),
      push: t.mock.fn(async () => {}),
      recordRecent: t.mock.fn(async () => {}),
    };
    actions = new DialogActions({ dispatch, hooks });
  });

  afterEach(async () => {
    await actions.destroy();
  });

  it("requires injected collaborators with valid types", () => {
    assert.throws(
      () => new DialogActions(),
      (error) => error instanceof TypeError && /dispatch callback/.test(error.message),
    );
    assert.throws(
      () => new DialogActions({ dispatch, confirm: true }),
      (error) => error instanceof TypeError && /confirm must be a function/.test(error.message),
    );
    assert.throws(
      () => new DialogActions({ dispatch, isAvailable: true }),
      (error) => error instanceof TypeError && /isAvailable must be a function/.test(error.message),
    );
    assert.throws(
      () => new DialogActions({ dispatch, hooks: { stay: true } }),
      (error) => error instanceof TypeError && /hook 'stay' must be a function/.test(error.message),
    );
  });

  describe("catalogue", () => {
    it("sets arrays and command-keyed maps atomically", () => {
      actions.set([dialogAction("spec:first"), dialogAction("spec:second")]);
      assert.deepEqual(
        actions.getAvailable().map(({ command }) => command),
        ["spec:first", "spec:second"],
      );
      assert.deepEqual(
        actions.getAll().map(({ command }) => command),
        ["spec:first", "spec:second"],
      );
      assert.equal(actions.has("spec:first"), true);
      assert.equal(actions.has("spec:missing"), false);

      actions.set({
        "spec:mapped": { context: "dialog", disposition: "close" },
      });
      assert.deepEqual(
        actions.getAvailable().map(({ command }) => command),
        ["spec:mapped"],
      );

      assert.throws(
        () => actions.set([dialogAction("spec:duplicate"), dialogAction("spec:duplicate")]),
        /duplicated/,
      );
      assert.deepEqual(
        actions.getAvailable().map(({ command }) => command),
        ["spec:mapped"],
      );
    });

    it("adds actions through both overloads and disposes only those registrations", () => {
      const first = actions.add("spec:first", {
        context: "dialog",
        disposition: "stay",
      });
      const more = actions.add([dialogAction("spec:second"), dialogAction("spec:third")]);
      assert.deepEqual(
        actions.getAvailable().map(({ command }) => command),
        ["spec:first", "spec:second", "spec:third"],
      );

      more.dispose();
      assert.deepEqual(
        actions.getAvailable().map(({ command }) => command),
        ["spec:first"],
      );

      actions.set([dialogAction("spec:first", { order: 7 })]);
      first.dispose();
      assert.equal(actions.getAvailable()[0].order, 7);
    });

    it("rejects duplicate additions and malformed descriptors", () => {
      actions.add(dialogAction("spec:one"));
      assert.throws(() => actions.add(dialogAction("spec:one")), /already registered/);
      assert.throws(
        () => actions.add({ command: "spec:no-context", disposition: "stay" }),
        /must declare context/,
      );
      assert.throws(
        () => actions.add({ command: "spec:no-disposition", context: "dialog" }),
        /must declare disposition/,
      );
      assert.throws(
        () => actions.add(dialogAction("spec:bad-order", { order: Number.POSITIVE_INFINITY })),
        /finite number/,
      );
      assert.throws(
        () => actions.add(dialogAction("spec:bad-dispatch", { dispatch: "pane" })),
        /dispatch must be/,
      );
      assert.throws(
        () => actions.add(dialogAction("spec:bad-tone", { tone: "loud" })),
        /tone must be/,
      );
      assert.throws(
        () => actions.add(itemAction("spec:open", { presentation: { label: "Open" } })),
        (error) =>
          error instanceof TypeError &&
          /'spec:open' presentation must be a function/.test(error.message),
      );
    });

    it("keeps groups in first-declaration order and actions in order/declaration order", () => {
      actions.set([
        dialogAction("spec:tools-late", { group: "tools", order: 20 }),
        dialogAction("spec:files-second", { group: "files", order: 0 }),
        dialogAction("spec:tools-first", { group: "tools", order: 10 }),
        dialogAction("spec:files-first", { group: "files", order: -1 }),
        dialogAction("spec:ungrouped-second", { order: 2 }),
        dialogAction("spec:ungrouped-first", { order: 1 }),
      ]);

      assert.deepEqual(
        actions.getAvailable().map(({ command }) => command),
        [
          "spec:tools-first",
          "spec:tools-late",
          "spec:files-first",
          "spec:files-second",
          "spec:ungrouped-first",
          "spec:ungrouped-second",
        ],
      );
    });
  });

  describe("availability", () => {
    it("separates visibility from enabled state and evaluates a disabled reason", () => {
      actions.set([
        dialogAction("spec:hidden", { when: false }),
        dialogAction("spec:disabled", {
          enabled: ({ canRun }) => canRun,
          disabledReason: ({ reason }) => reason,
        }),
        dialogAction("spec:enabled"),
      ]);

      const available = actions.getAvailable({ canRun: false, reason: "Not ready" });
      assert.deepEqual(
        available.map(({ command }) => command),
        ["spec:disabled", "spec:enabled"],
      );
      assert.equal(available[0].enabled, false);
      assert.equal(available[0].disabledReason, "Not ready");
      assert.equal(available[1].enabled, true);
      assert.equal(available[1].disabledReason, null);
      assert.equal(actions.hasAvailable({ canRun: false }), true);
    });

    it("omits item actions without an item but keeps dialog actions", () => {
      actions.set([itemAction("spec:item"), dialogAction("spec:dialog")]);
      assert.deepEqual(
        actions.getAvailable().map(({ command }) => command),
        ["spec:dialog"],
      );
      assert.deepEqual(
        actions.getAvailable({ item: "one" }).map(({ command }) => command),
        ["spec:item", "spec:dialog"],
      );
    });

    it("finds one dynamic primary and rejects multiple applicable primaries", () => {
      actions.set([
        itemAction("spec:first", { primary: ({ item }) => item.kind === "first" }),
        itemAction("spec:second", { primary: ({ item }) => item.kind === "second" }),
      ]);
      assert.equal(actions.getPrimary({ item: { kind: "second" } }).command, "spec:second");

      actions.add(
        itemAction("spec:also-second", { primary: ({ item }) => item.kind === "second" }),
      );
      assert.throws(
        () => actions.getAvailable({ item: { kind: "second" } }),
        /Multiple primary dialog actions apply: spec:second, spec:also-second/,
      );
      assert.throws(() => actions.hasAvailable({ item: { kind: "second" } }), /Multiple primary/);
    });

    it("uses a shallow frozen snapshot and rejects asynchronous predicates", () => {
      let seen;
      actions.set([
        dialogAction("spec:snapshot", {
          when: (context) => {
            seen = context;
            return true;
          },
        }),
      ]);
      const source = { query: "before", items: ["one"] };
      actions.getAvailable(source);
      source.query = "after";
      source.items.push("two");
      assert.equal(Object.isFrozen(seen), true);
      assert.equal(Object.isFrozen(seen.items), true);
      assert.equal(seen.query, "before");
      assert.deepEqual(seen.items, ["one"]);

      actions.set([dialogAction("spec:async", { when: () => Promise.resolve(true) })]);
      assert.throws(() => actions.getAvailable(), /when must be synchronous/);
    });
  });

  describe("runner", () => {
    it("dispatches with the snapshot, then records recency and applies disposition", async () => {
      const order = [];
      dispatch.mock.mockImplementation(async ({ context, signal }) => {
        order.push("dispatch");
        assert.equal(context.query, "before");
        assert.ok(signal instanceof AbortSignal);
        return "done";
      });
      hooks.recordRecent.mock.mockImplementation(() => order.push("recent"));
      hooks.close.mock.mockImplementation(() => order.push("close"));
      actions.set([
        dialogAction("spec:run", {
          disposition: "close",
          recordsRecent: true,
        }),
      ]);
      const context = { query: "before" };
      const promise = actions.run("spec:run", context);
      context.query = "after";
      const result = await promise;

      assert.equal(result.status, "success");
      assert.equal(result.value, "done");
      assert.deepEqual(order, ["dispatch", "recent", "close"]);
      assert.ok(!(hooks.stay.mock.callCount() > 0));
      assert.ok(!(hooks.push.mock.callCount() > 0));
    });

    it("passes every explicit disposition to its matching hook after dispatch", async () => {
      actions.set([
        dialogAction("spec:close", { disposition: "close" }),
        dialogAction("spec:complete", { disposition: "complete" }),
        dialogAction("spec:stay", { disposition: "stay" }),
        dialogAction("spec:push", { disposition: "push" }),
      ]);
      for (const disposition of ["close", "complete", "stay", "push"]) {
        await actions.run(`spec:${disposition}`);
        assert.ok(hooks[disposition].mock.callCount() > 0);
      }
      assert.equal(dispatch.mock.callCount(), 4);
    });

    it("does not dispatch actions that are unavailable or disabled", async () => {
      actions.set([
        dialogAction("spec:hidden", { when: false }),
        dialogAction("spec:disabled", {
          enabled: false,
          disabledReason: "No permission",
        }),
      ]);

      const hidden = await actions.run("spec:hidden");
      const disabled = await actions.run("spec:disabled");
      assert.equal(hidden.status, "unavailable");
      assert.equal(hidden.reason, "when");
      assert.equal(disabled.status, "disabled");
      assert.equal(disabled.reason, "No permission");
      assert.ok(!(dispatch.mock.callCount() > 0));
      assert.ok(!(hooks.stay.mock.callCount() > 0));
    });

    it("does not close or record recents when dispatch declines the action", async () => {
      dispatch.mock.mockImplementation(
        ((value) => () => {
          return Promise.resolve(value);
        })(DialogActions.DECLINED),
      );
      actions.set([dialogAction("spec:declined", { disposition: "close", recordsRecent: true })]);

      const result = await actions.run("spec:declined");

      assert.equal(result.status, "disabled");
      assert.equal(result.reason, undefined);
      assert.ok(!(hooks.close.mock.callCount() > 0));
      assert.ok(!(hooks.recordRecent.mock.callCount() > 0));
    });

    it("asks for confirmation only when the descriptor requests it", async (t) => {
      const confirm = t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })(false),
      );
      await actions.destroy();
      actions = new DialogActions({ dispatch, confirm, hooks });
      actions.set([
        dialogAction("spec:plain"),
        dialogAction("spec:confirmed", { confirm: { message: "Proceed?" } }),
      ]);

      assert.equal((await actions.run("spec:plain")).status, "success");
      assert.ok(!(confirm.mock.callCount() > 0));
      const cancelled = await actions.run("spec:confirmed");
      assert.equal(cancelled.status, "cancelled");
      assert.deepEqual(confirm.mock.calls.at(-1).arguments[0].confirmation, {
        message: "Proceed?",
      });
      assert.equal(dispatch.mock.callCount(), 1);
    });

    it("requires a confirmation collaborator for confirmed actions", async () => {
      actions.set([dialogAction("spec:confirmed", { confirm: true })]);
      await assert.rejects(actions.run("spec:confirmed"), /requires a confirm callback/);
    });

    it("revalidates an item by id and dispatches the matching current object", async (t) => {
      const oldItem = { id: "same", version: 1 };
      const newItem = { id: "same", version: 2 };
      const resolveItemById = t.mock.fn(() => newItem);
      await actions.destroy();
      actions = new DialogActions({ dispatch, resolveItemById, hooks });
      actions.set([itemAction("spec:item")]);

      const result = await actions.run("spec:item", { item: oldItem, query: "kept" });
      const [resolvedId, resolvedContext, resolvedSignal] =
        resolveItemById.mock.calls.at(0).arguments;
      assert.equal(resolvedId, "same");
      assert.equal(resolvedContext.item, oldItem);
      assert.ok(resolvedSignal instanceof AbortSignal);
      assert.equal(dispatch.mock.calls.at(-1).arguments[0].context.item, newItem);
      assert.equal(dispatch.mock.calls.at(-1).arguments[0].context.query, "kept");
      assert.equal(result.context.item, newItem);
    });

    it("never retargets an item action when the selected identity disappeared", async (t) => {
      const resolveItemById = t.mock.fn(() => null);
      await actions.destroy();
      actions = new DialogActions({ dispatch, resolveItemById, hooks });
      actions.set([itemAction("spec:remove", { recordsRecent: true })]);

      const result = await actions.run("spec:remove", { item: { id: "gone" } });
      assert.equal(result.status, "unavailable");
      assert.equal(result.reason, "missing-item");
      assert.ok(!(dispatch.mock.callCount() > 0));
      assert.ok(!(hooks.recordRecent.mock.callCount() > 0));
      assert.ok(!(hooks.stay.mock.callCount() > 0));
    });

    it("revalidates again after an asynchronous confirmation", async (t) => {
      let releaseConfirmation;
      const confirmation = new Promise((resolve) => (releaseConfirmation = resolve));
      const confirm = t.mock.fn(() => confirmation);
      let currentItem = { id: "item" };
      await actions.destroy();
      actions = new DialogActions({
        dispatch,
        confirm,
        resolveItemById: () => currentItem,
        hooks,
      });
      actions.set([itemAction("spec:remove", { confirm: true })]);

      const promise = actions.run("spec:remove", { item: currentItem });
      await conditionPromise(() => confirm.mock.callCount() === 1);
      currentItem = null;
      releaseConfirmation(true);

      const result = await promise;
      assert.equal(result.status, "unavailable");
      assert.equal(result.reason, "missing-item");
      assert.ok(!(dispatch.mock.callCount() > 0));
    });

    it("returns the same pending promise for a double submit and dispatches once", async () => {
      let release;
      dispatch.mock.mockImplementation(
        ((value) => () => {
          return value;
        })(new Promise((resolve) => (release = resolve))),
      );
      actions.set([dialogAction("spec:slow")]);

      const first = actions.run("spec:slow");
      const second = actions.run("spec:slow");
      assert.equal(second, first);
      assert.equal(actions.isPending(), true);
      assert.equal(actions.isPending("spec:slow"), true);
      await conditionPromise(() => dispatch.mock.callCount() === 1);
      release("done");
      await first;
      assert.equal(actions.isPending(), false);
      assert.equal(dispatch.mock.callCount(), 1);
    });

    it("blocks a duplicate submitted synchronously from did-start", async () => {
      actions.set([dialogAction("spec:reentrant")]);
      let duplicate;
      actions.onDidStart(() => {
        duplicate = actions.run("spec:reentrant");
      });

      const original = actions.run("spec:reentrant");
      const result = await original;
      assert.equal(duplicate, original);
      assert.equal(result.status, "success");
      assert.equal(dispatch.mock.callCount(), 1);
    });

    it("finishes and clears pending state when a did-start listener throws", async () => {
      const error = new Error("start listener failed");
      const finishes = [];
      actions.set([dialogAction("spec:start-error")]);
      actions.onDidStart(() => {
        throw error;
      });
      actions.onDidFinish((event) => finishes.push(event));

      await assert.rejects(actions.run("spec:start-error"), (thrown) =>
        require("node:util").isDeepStrictEqual(thrown, error),
      );

      assert.equal(finishes.length, 1);
      assert.equal(finishes[0].status, "error");
      assert.equal(actions.isPending(), false);
      assert.ok(!(dispatch.mock.callCount() > 0));
    });

    it("allows a finished action to be restarted from onDidFinish", async () => {
      actions.set([dialogAction("spec:repeat")]);
      let repeated;
      actions.onDidFinish(() => {
        if (dispatch.mock.callCount() === 1) repeated = actions.run("spec:repeat");
      });

      await actions.run("spec:repeat");
      await repeated;

      assert.equal(dispatch.mock.callCount(), 2);
      assert.equal(actions.isPending(), false);
    });

    it("emits one start and finish event and rethrows dispatch errors", async () => {
      const error = new Error("broken");
      dispatch.mock.mockImplementation(
        ((value) => () => {
          return Promise.reject(value);
        })(error),
      );
      actions.set([dialogAction("spec:error", { recordsRecent: true })]);
      const starts = [];
      const finishes = [];
      actions.onDidStart((event) => starts.push(event));
      actions.onDidFinish((event) => finishes.push(event));

      await assert.rejects(actions.run("spec:error"), (thrown) =>
        require("node:util").isDeepStrictEqual(thrown, error),
      );
      assert.equal(starts.length, 1);
      assert.equal(starts[0].command, "spec:error");
      assert.equal(finishes.length, 1);
      assert.equal(finishes[0].status, "error");
      assert.equal(finishes[0].error, error);
      assert.ok(!(hooks.recordRecent.mock.callCount() > 0));
      assert.ok(!(hooks.stay.mock.callCount() > 0));
    });

    it("does not dispatch a registration removed while item resolution is pending", async () => {
      let resolveItem;
      const resolution = new Promise((resolve) => (resolveItem = resolve));
      await actions.destroy();
      actions = new DialogActions({ dispatch, resolveItemById: () => resolution, hooks });
      const registration = actions.add(itemAction("spec:stale"));

      const promise = actions.run("spec:stale", { item: { id: "item" } });
      registration.dispose();
      resolveItem({ id: "item", current: true });

      const result = await promise;
      assert.equal(result.status, "unavailable");
      assert.ok(!(dispatch.mock.callCount() > 0));
    });

    it("aborts a pending dispatch on idempotent destruction", async () => {
      let signal;
      dispatch.mock.mockImplementation(({ signal: actionSignal }) => {
        signal = actionSignal;
        return new Promise(() => {});
      });
      actions.set([dialogAction("spec:slow", { recordsRecent: true })]);
      const finishes = [];
      actions.onDidFinish((event) => finishes.push(event));
      const runPromise = actions.run("spec:slow");
      await conditionPromise(() => Boolean(signal));

      const firstDestroy = actions.destroy();
      const secondDestroy = actions.destroy();
      assert.equal(secondDestroy, firstDestroy);
      assert.equal(signal.aborted, true);
      const result = await runPromise;
      await firstDestroy;

      assert.equal(result.status, "aborted");
      assert.deepEqual(
        finishes.map(({ status }) => status),
        ["aborted"],
      );
      assert.ok(!(hooks.recordRecent.mock.callCount() > 0));
      assert.ok(!(hooks.stay.mock.callCount() > 0));
      assert.deepEqual(actions.getAvailable(), []);
      assert.equal(actions.hasAvailable(), false);
      assert.equal((await actions.run("spec:slow")).status, "destroyed");
    });

    it("does not enter dispatch when destruction aborts pending item resolution", async () => {
      let beginResolution;
      const resolutionStarted = new Promise((resolve) => (beginResolution = resolve));
      let resolveItem;
      const resolution = new Promise((resolve) => (resolveItem = resolve));
      await actions.destroy();
      actions = new DialogActions({
        dispatch,
        resolveItemById: () => {
          beginResolution();
          return resolution;
        },
        hooks,
      });
      actions.set([itemAction("spec:waiting")]);

      const runPromise = actions.run("spec:waiting", { item: { id: "item" } });
      await resolutionStarted;
      const destroyPromise = actions.destroy();
      resolveItem({ id: "item" });

      assert.equal((await runPromise).status, "aborted");
      await destroyPromise;
      assert.ok(!(dispatch.mock.callCount() > 0));
    });
  });
});
