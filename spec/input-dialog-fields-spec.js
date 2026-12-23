const { buildKeydownEvent } = require("./keymap-spec-helpers/helpers");

describe("InputDialog named fields", () => {
  const fields = [
    { id: "name", placeholderText: "Name", infoMessage: "Choose a name." },
    { id: "url", placeholderText: "URL", infoMessage: "Enter a URL.", maxLength: 32 },
  ];
  let host, model;

  beforeEach(() => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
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

  it("tracks choices, tab order and read-only state across a mixed form", async () => {
    const changed = jasmine.createSpy("changed");
    const submitted = jasmine.createSpy("submitted");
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
    expect(document.activeElement).toBe(select);
    expect(model.getValues().scope).toBe("local");
    select.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(changed.calls.mostRecent().args[0].id).toBe("scope");
    expect(model.getValues().scope).toBe("all");
    press("Tab");
    expect(model.getFieldElement("name").hasFocus()).toBeTrue();
    press("Tab", true);
    expect(document.activeElement).toBe(select);
    model.setReadOnly(true);
    expect(select.disabled).toBeTrue();
    expect(model.getFieldEditor("name").isReadOnly()).toBeTrue();
    expect(model.canConfirm()).toBeFalse();
    model.confirm();
    expect(submitted).not.toHaveBeenCalled();
    model.setReadOnly(false);
    expect(() => model.setValues({ scope: "invalid" })).toThrow();
    model.confirm();
    expect(submitted.calls.first().args[0].values.scope).toBe("all");
    host.hide();
    await host.show();
    expect(model.getValues().scope).toBe("local");
    host.restoreQuery();
    expect(model.getValues().scope).toBe("all");
  });

  it("keeps a locked form open when the focused select becomes disabled", async () => {
    spyOn(document, "hasFocus").and.returnValue(true);
    await form({
      fields: [{ id: "mode", type: "select", items: ["one", "two"] }, fields[0]],
    }).show();
    expect(document.activeElement).toBe(model.getFieldElement("mode"));
    model.setReadOnly(true);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(host.isVisible()).toBeTrue();
    expect(model.getElement().contains(document.activeElement)).toBeTrue();
    model.setReadOnly(false);
    await model.setStatus({ type: "error", message: "Save failed" });
    expect(host.isVisible()).toBeTrue();
  });

  it("validates all fields before dispatching a primary action", async () => {
    const save = jasmine.createSpy("save");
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
    expect(model.getElement().querySelectorAll('[role="alert"]').length).toBe(2);
    expect(save).not.toHaveBeenCalled();
    model.getFieldEditor("name").setText("example");
    await model.confirm();
    expect(model.getFieldElement("repeat").hasFocus()).toBeTrue();
    model.getFieldEditor("repeat").setText("example");
    await model.confirm();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("rejects ambiguous declarations, query options, and updates to unknown fields", () => {
    for (const invalid of [[], [{ id: "" }], [fields[0], fields[0]]]) {
      expect(() => lumine.workspace.buildInputDialog({ fields: invalid })).toThrow();
    }
    expect(() => lumine.workspace.buildSelectList({ fields })).toThrow();
    expect(() => lumine.workspace.buildInputDialog({ fields, query: "x" })).toThrow();
    form();
    expect(() => host.show({ query: "x" })).toThrow();
    expect(() => model.setSource({ mode: "query", load() {} })).toThrow();
    expect(() => model.update({ fields })).toThrow();
    expect(() => model.setValues({ name: "x", missing: "y" })).toThrow();
    expect(model.getValues()).toEqual({ name: "", url: "" });
    expect(() => model.getFieldEditor("missing")).toThrow();
    expect(() => model.getQuery()).toThrow();
  });

  it("owns one connected input per field and labels each input with its own description", async () => {
    model = lumine.workspace.buildInputDialog({ fields });
    const editors = fields.map(({ id }) => model.getFieldEditor(id));
    const element = model.getElement();
    for (const editor of editors) expect(lumine.textEditors.roleFor(editor)).toBeNull();
    jasmine.attachToDOM(element);
    for (const [i, editor] of editors.entries()) {
      expect(lumine.textEditors.roleFor(editor)).toBe("input");
      const input = editor.getElement().getInputElement();
      expect(input.getAttribute("aria-label")).toBe(fields[i].placeholderText);
      const message = document.getElementById(input.getAttribute("aria-describedby"));
      expect(message.textContent).toBe(fields[i].infoMessage);
    }
    element.remove();
    for (const editor of editors) expect(lumine.textEditors.roleFor(editor)).toBeNull();
    await model.destroy();
    for (const editor of editors) expect(editor.isDestroyed()).toBeTrue();
  });

  it("cycles focus locally, confirms all fields from the second input and cancels", async () => {
    await form().show({ values: { name: "Docs", url: "example" } });
    const name = model.getFieldEditor("name").getElement();
    const url = model.getFieldEditor("url").getElement();
    const confirmed = jasmine.createSpy("confirmed");
    model.onDidConfirm(confirmed);
    expect(name.hasFocus()).toBeTrue();
    press("Tab");
    expect(url.hasFocus()).toBeTrue();
    press("Tab");
    expect(name.hasFocus()).toBeTrue();
    press("Tab", true);
    expect(url.hasFocus()).toBeTrue();
    press("Enter");
    expect(confirmed).toHaveBeenCalledOnceWith({
      dialog: model,
      values: { name: "Docs", url: "example" },
    });
    press("Escape");
    expect(host.isVisible()).toBeFalse();
  });

  it("preserves the other field's status and publishes one immutable change per replacement", async () => {
    await form().show();
    const changes = [];
    model.onDidChangeValues(({ values }) => changes.push(values));
    await model.setValues({ name: "Docs", url: "invalid" });
    expect(changes).toEqual([{ name: "Docs", url: "invalid" }]);
    expect(Object.isFrozen(changes[0])).toBeTrue();
    await model.setFieldStatus("name", { type: "error", message: "Duplicate name" });
    await model.setFieldStatus("url", { type: "error", message: "Invalid URL" });
    model.getFieldEditor("name").setText("New");
    await model.update();
    expect(model.getElement().textContent).toContain(fields[0].infoMessage);
    expect(model.getElement().textContent).toContain("Invalid URL");
    expect(changes[1]).toEqual({ name: "New", url: "invalid" });
    await model.setValues({ name: "Other" });
    expect(model.getValues()).toEqual({ name: "Other", url: "" });
  });

  it("suspends confirmation, actions and publication before reading any oversized field", async () => {
    const run = jasmine.createSpy("run");
    await form({
      commands: { "spec:save": run },
      actions: [{ command: "spec:save", primary: true, context: "dialog", disposition: "stay" }],
    }).show();
    const editor = model.getFieldEditor("url");
    const changes = jasmine.createSpy("changes");
    model.onDidChangeValues(changes);
    const read = spyOn(editor, "getText").and.throwError("oversized read");
    editor.setText("x".repeat(33));
    await model.update();
    expect(model.getElement().textContent).toContain("32 UTF-16");
    expect(model.canConfirm()).toBeFalse();
    expect(model.getAvailableActions()).toEqual([]);
    expect(() => model.getValues()).toThrowError(/exceeds/);
    model.confirm();
    expect(run).not.toHaveBeenCalled();
    expect(changes).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    read.and.callThrough();
    editor.setText("ok");
    await model.confirm();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.calls.first().args[0].detail.values).toEqual({ name: "", url: "ok" });
  });

  it("resumes the active field and restores whole drafts across sessions", async () => {
    const values = { name: "Docs", url: "https://example.org" };
    await form().show({ values });
    model.focusField("url");
    const step = lumine.workspace.addInputDialog({});
    try {
      await step.show({ crumb: "Step" });
      expect(lumine.workspace.popModal()).toBeTrue();
      expect(model.getFieldEditor("url").getElement().hasFocus()).toBeTrue();
      expect(model.getValues()).toEqual(values);
      host.hide();
      await host.show();
      expect(model.getValues()).toEqual({ name: "", url: "" });
      expect(model.getFieldEditor("name").getElement().hasFocus()).toBeTrue();
      expect(host.restoreQuery()).toBeTrue();
      expect(model.getValues()).toEqual(values);
    } finally {
      await step.destroy();
    }
  });
});
