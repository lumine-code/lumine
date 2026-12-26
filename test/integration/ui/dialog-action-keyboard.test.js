const { describe, beforeEach, afterEach, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const CSON = require("@lumine-code/season");
const { ipcRenderer } = require("electron");
const { buildKeydownEvent } = require("../../../spec/keymap-spec-helpers/helpers");

describe("dialog action keyboard activation", () => {
  let host, bindings;

  beforeEach(() => {
    attachToDOM(lumine.workspace.getElement());
    bindings = lumine.keymaps.add(
      "dialog-action-keyboard-spec",
      CSON.readFileSync(path.join(__dirname, "../../../spec", "../keymaps/base.json")),
    );
  });

  afterEach(async () => {
    await host?.destroy();
    bindings.dispose();
  });

  async function createDialog() {
    const actions = document.createElement("div");
    actions.className = "dialog-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn";
    cancel.textContent = "Cancel";
    actions.append(cancel);
    host = lumine.workspace.addInputDialog({ contentElement: actions });
    const confirmed = mock.fn();
    const cancelled = mock.fn();
    host.getModel().onDidConfirm(confirmed);
    host.onDidCancel(cancelled);
    cancel.addEventListener("click", () => host.cancel());
    await host.show();
    cancel.focus();
    return { cancel, confirmed, cancelled };
  }

  it("preserves native Enter on Cancel instead of dispatching the primary action", async () => {
    const { cancel, confirmed } = await createDialog();
    const keydown = buildKeydownEvent({ key: "Enter", target: cancel });
    lumine.keymaps.handleKeyboardEvent(keydown);
    assert.equal(keydown.defaultPrevented, false);
    assert.equal(confirmed.mock.callCount(), 0);
    assert.equal(host.isVisible(), true);
  });

  itWithDocumentFocus("activates the focused Cancel with a real Enter key", async () => {
    const { cancel, confirmed, cancelled } = await createDialog();
    assert.equal(document.activeElement, cancel);
    for (const type of ["keyDown", "char", "keyUp"]) {
      await ipcRenderer.invoke("lumine:window", "sendInputEvent", {
        type,
        keyCode: "Enter",
      });
    }
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    assert.equal(host.isVisible(), false);
    assert.equal(cancelled.mock.callCount(), 1);
    assert.equal(confirmed.mock.callCount(), 0);
  });

  itWithDocumentFocus("moves one field per physical Tab inside the modal focus trap", async () => {
    host = lumine.workspace.addInputDialog({
      fields: [{ id: "one" }, { id: "two" }, { id: "three" }],
    });
    await host.show();
    const dialog = host.getModel();
    for (const [id, modifiers] of [
      ["two", []],
      ["one", ["shift"]],
      ["three", ["shift"]],
      ["one", []],
    ]) {
      for (const type of ["keyDown", "keyUp"]) {
        await ipcRenderer.invoke("lumine:window", "sendInputEvent", {
          type,
          keyCode: "Tab",
          modifiers,
        });
      }
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      assert.equal(dialog.getFieldEditor(id).getElement().hasFocus(), true, id);
    }
    assert.deepEqual(dialog.getValues(), { one: "", two: "", three: "" });
  });
});
