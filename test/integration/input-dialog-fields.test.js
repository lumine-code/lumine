const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { buildKeydownEvent } = require("../../spec/keymap-spec-helpers/helpers");

describe("InputDialog named fields", () => {
  const fields = [
    { id: "name", placeholderText: "Name", infoMessage: "Choose a name." },
    { id: "url", placeholderText: "URL", infoMessage: "Enter a URL.", maxLength: 32 },
  ];
  let host, model;

  beforeEach(() => {
    attachToDOM(lumine.workspace.getElement());
  });

  afterEach(async () => {
    await host?.destroy();
    await model?.destroy();
    host = model = null;
  });

  function form(options = {}) {
    host = lumine.workspace.addInputDialog({ fields, ...options }, { crumb: "Form" });
    model = host.getModel();
    return host;
  }

  function press(key, shiftKey = false) {
    lumine.keymaps.handleKeyboardEvent(
      buildKeydownEvent({ key, shiftKey, target: document.activeElement }),
    );
  }

  it("tracks choices, tab order and read-only state across a mixed form", async (t) => {
    const changed = t.mock.fn();
    const submitted = t.mock.fn();
    await form({
      fields: [
        {
          id: "scope",
          type: "select",
          items: ["local", { value: "all", label: "All repositories" }],
        },
        fields[0],
      ],
    }).show();
    model.onDidChangeValues(changed);
    model.onDidConfirm(submitted);
    const select = model.getFieldElement("scope");
    assert.equal(document.activeElement, select);
    assert.equal(model.getValues().scope, "local");
    select.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    assert.equal(changed.mock.calls.at(-1).arguments[0].id, "scope");
    assert.equal(model.getValues().scope, "all");
    press("Tab");
    assert.equal(model.getFieldElement("name").hasFocus(), true);
    press("Tab", true);
    assert.equal(document.activeElement, select);
    model.setReadOnly(true);
    assert.equal(select.disabled, true);
    assert.equal(model.getFieldEditor("name").isReadOnly(), true);
    assert.equal(model.canConfirm(), false);
    model.confirm();
    assert.ok(!(submitted.mock.callCount() > 0));
    model.setReadOnly(false);
    assert.throws(() => model.setValues({ scope: "invalid" }));
    model.confirm();
    assert.equal(submitted.mock.calls.at(0).arguments[0].values.scope, "all");
    host.hide();
    await host.show();
    assert.equal(model.getValues().scope, "local");
    host.restoreQuery();
    assert.equal(model.getValues().scope, "all");
  });

  it("keeps a locked form open when the focused select becomes disabled", async (t) => {
    t.mock.method(document, "hasFocus", () => true);
    await form({
      fields: [{ id: "mode", type: "select", items: ["one", "two"] }, fields[0]],
    }).show();
    assert.equal(document.activeElement, model.getFieldElement("mode"));
    model.setReadOnly(true);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    assert.equal(host.isVisible(), true);
    assert.equal(model.getElement().contains(document.activeElement), true);
    model.setReadOnly(false);
    await model.setStatus({ type: "error", message: "Save failed" });
    assert.equal(host.isVisible(), true);
  });

  it("validates all fields before dispatching a primary action", async (t) => {
    const save = t.mock.fn();
    await form({
      fields: [
        { id: "name", validate: (value) => (value ? null : "Required.") },
        {
          id: "repeat",
          validate: (value, { name }) => (value === name && value ? null : "Repeat the name."),
        },
      ],
      commands: { "spec:save": save },
      actions: [{ command: "spec:save", primary: true, context: "dialog", disposition: "stay" }],
    }).show();
    await model.confirm();
    await model.update();
    assert.equal(model.getElement().querySelectorAll('[role="alert"]').length, 2);
    assert.ok(!(save.mock.callCount() > 0));
    model.getFieldEditor("name").setText("example");
    await model.confirm();
    assert.equal(model.getFieldElement("repeat").hasFocus(), true);
    model.getFieldEditor("repeat").setText("example");
    await model.confirm();
    assert.equal(save.mock.callCount(), 1);
  });

  it("rejects ambiguous declarations, query options, and updates to unknown fields", () => {
    for (const invalid of [[], [{ id: "" }], [fields[0], fields[0]]]) {
      assert.throws(() => lumine.workspace.buildInputDialog({ fields: invalid }));
    }
    assert.throws(() => lumine.workspace.buildSelectList({ fields }));
    assert.throws(() => lumine.workspace.buildInputDialog({ fields, query: "x" }));
    form();
    assert.throws(() => host.show({ query: "x" }));
    assert.throws(() => model.setSource({ mode: "query", load() {} }));
    assert.throws(() => model.update({ fields }));
    assert.throws(() => model.setValues({ name: "x", missing: "y" }));
    assert.deepEqual(model.getValues(), { name: "", url: "" });
    assert.throws(() => model.getFieldEditor("missing"));
    assert.throws(() => model.getQuery());
  });

  it("owns one connected input per field and labels each input with its own description", async () => {
    model = lumine.workspace.buildInputDialog({ fields });
    const editors = fields.map(({ id }) => model.getFieldEditor(id));
    const element = model.getElement();
    for (const editor of editors) assert.equal(lumine.textEditors.roleFor(editor), null);
    attachToDOM(element);
    for (const [i, editor] of editors.entries()) {
      assert.equal(lumine.textEditors.roleFor(editor), "input");
      const input = editor.getElement().getInputElement();
      assert.equal(input.getAttribute("aria-label"), fields[i].placeholderText);
      const message = document.getElementById(input.getAttribute("aria-describedby"));
      assert.equal(message.textContent, fields[i].infoMessage);
    }
    element.remove();
    for (const editor of editors) assert.equal(lumine.textEditors.roleFor(editor), null);
    await model.destroy();
    for (const editor of editors) assert.equal(editor.isDestroyed(), true);
  });

  it("cycles focus locally, confirms all fields from the second input and cancels", async (t) => {
    await form().show({ values: { name: "Docs", url: "example" } });
    const name = model.getFieldEditor("name").getElement();
    const url = model.getFieldEditor("url").getElement();
    const confirmed = t.mock.fn();
    model.onDidConfirm(confirmed);
    assert.equal(name.hasFocus(), true);
    press("Tab");
    assert.equal(url.hasFocus(), true);
    press("Tab");
    assert.equal(name.hasFocus(), true);
    press("Tab", true);
    assert.equal(url.hasFocus(), true);
    press("Enter");
    assert.deepEqual(
      confirmed.mock.calls.map((call) => call.arguments),
      [
        [
          {
            dialog: model,
            values: { name: "Docs", url: "example" },
          },
        ],
      ],
    );
    press("Escape");
    assert.equal(host.isVisible(), false);
  });

  it("preserves the other field's status and publishes one immutable change per replacement", async () => {
    await form().show();
    const changes = [];
    model.onDidChangeValues(({ values }) => changes.push(values));
    await model.setValues({ name: "Docs", url: "invalid" });
    assert.deepEqual(changes, [{ name: "Docs", url: "invalid" }]);
    assert.equal(Object.isFrozen(changes[0]), true);
    await model.setFieldStatus("name", { type: "error", message: "Duplicate name" });
    await model.setFieldStatus("url", { type: "error", message: "Invalid URL" });
    model.getFieldEditor("name").setText("New");
    await model.update();
    assert.ok(model.getElement().textContent.includes(fields[0].infoMessage));
    assert.ok(model.getElement().textContent.includes("Invalid URL"));
    assert.deepEqual(changes[1], { name: "New", url: "invalid" });
    await model.setValues({ name: "Other" });
    assert.deepEqual(model.getValues(), { name: "Other", url: "" });
  });

  it("suspends confirmation, actions and publication before reading any oversized field", async (t) => {
    const run = t.mock.fn();
    await form({
      commands: { "spec:save": run },
      actions: [{ command: "spec:save", primary: true, context: "dialog", disposition: "stay" }],
    }).show();
    const editor = model.getFieldEditor("url");
    const changes = t.mock.fn();
    model.onDidChangeValues(changes);
    const read = t.mock.method(editor, "getText", () => {
      throw new Error("oversized read");
    });
    editor.setText("x".repeat(33));
    await model.update();
    assert.ok(model.getElement().textContent.includes("32 UTF-16"));
    assert.equal(model.canConfirm(), false);
    assert.deepEqual(model.getAvailableActions(), []);
    assert.throws(
      () => model.getValues(),
      (error) => error instanceof Error && /exceeds/.test(error.message),
    );
    model.confirm();
    assert.ok(!(run.mock.callCount() > 0));
    assert.ok(!(changes.mock.callCount() > 0));
    assert.ok(!(read.mock.callCount() > 0));
    read.mock.restore();
    editor.setText("ok");
    await model.confirm();
    assert.equal(run.mock.callCount(), 1);
    assert.deepEqual(run.mock.calls.at(0).arguments[0].detail.values, { name: "", url: "ok" });
  });

  it("resumes the active field and restores whole drafts across sessions", async () => {
    const values = { name: "Docs", url: "https://example.org" };
    await form().show({ values });
    model.focusField("url");
    const step = lumine.workspace.addInputDialog({});
    try {
      await step.show({ crumb: "Step" });
      assert.equal(lumine.workspace.popModal(), true);
      assert.equal(model.getFieldEditor("url").getElement().hasFocus(), true);
      assert.deepEqual(model.getValues(), values);
      host.hide();
      await host.show();
      assert.deepEqual(model.getValues(), { name: "", url: "" });
      assert.equal(model.getFieldEditor("name").getElement().hasFocus(), true);
      assert.equal(host.restoreQuery(), true);
      assert.deepEqual(model.getValues(), values);
    } finally {
      await step.destroy();
    }
  });
});
