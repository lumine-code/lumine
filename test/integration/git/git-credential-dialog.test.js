const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { promptForGitCredential } = require("../../../src/git/auth/credential-dialog");

describe("Git credential dialog", () => {
  let workspaceElement;
  let panel;

  beforeEach(() => {
    workspaceElement = lumine.workspace.getElement();
    attachToDOM(workspaceElement);
    panel = null;
  });

  afterEach(() => {
    panel?.destroy();
  });

  function prompt(options) {
    const result = promptForGitCredential({ prompt: "Password:" }, options);
    panel = lumine.workspace
      .getModalPanels()
      .find((candidate) => candidate.getElement().querySelector(".git-credential-dialog"));
    return result;
  }

  it("cancels the pending request without closing the document behind it", async () => {
    const editor = await lumine.workspace.open();
    const result = prompt();
    const cancelled = assert.rejects(
      result,
      (error) => error instanceof Error && error.message === "Git credential prompt was cancelled",
    );
    const input = panel.getElement().querySelector("lumine-text-editor[mini]");

    lumine.commands.dispatch(input, "core:cancel");

    await cancelled;
    assert.equal(panel.destroyed, true);
    assert.equal(editor.isDestroyed(), false);
    assert.ok(!lumine.workspace.getModalPanels().includes(panel));
  });

  it("settles a pending request when its panel is hidden", async () => {
    const result = prompt();
    const cancelled = assert.rejects(
      result,
      (error) => error instanceof Error && error.message === "Git credential prompt was cancelled",
    );

    panel.hide();

    await cancelled;
    assert.equal(panel.destroyed, true);
  });

  it("settles a pending request when its panel is destroyed", async () => {
    const result = prompt();
    const cancelled = assert.rejects(
      result,
      (error) => error instanceof Error && error.message === "Git credential prompt was cancelled",
    );

    panel.destroy();

    await cancelled;
  });

  it("returns credentials once and removes its command listeners", async () => {
    const result = prompt();
    const input = panel.getElement().querySelector("lumine-text-editor[mini]");
    const editor = input.getModel();
    editor.setText("secret");

    lumine.commands.dispatch(input, "core:confirm");

    await assert.deepEqual(await result, { password: "secret" });
    assert.equal(panel.destroyed, true);
    assert.equal(editor.isDestroyed(), true);
    assert.ok(
      !lumine.commands
        .findCommands({ target: input })
        .map(({ name }) => name)
        .includes("core:cancel"),
    );
  });

  it("masks the password mini editor and uses the shared form actions", async () => {
    const result = prompt();
    const input = panel.getElement().querySelector("lumine-text-editor[mini]");
    assert.equal(input.style.webkitTextSecurity, "none");
    input.getModel().setText("secret");
    assert.equal(input.style.webkitTextSecurity, "disc");
    input.getModel().setText("");
    assert.equal(input.style.webkitTextSecurity, "none");
    assert.equal(input.getAttribute("aria-label"), "Password:");
    assert.equal(panel.getElement().classList.contains("dialog-panel"), true);
    assert.deepEqual(
      [...panel.getElement().querySelectorAll(".dialog-actions button")].map(
        (button) => button.textContent,
      ),
      ["Cancel", "OK"],
    );

    const cancelled = assert.rejects(
      result,
      (error) => error instanceof Error && error.message === "Git credential prompt was cancelled",
    );
    panel.getElement().querySelector(".dialog-actions .btn:not(.btn-primary)").click();
    await cancelled;
  });

  it("leaves usernames visible and confirms through the primary button", async () => {
    const result = promptForGitCredential({ prompt: "Username:" });
    panel = lumine.workspace.getModalPanels().find((candidate) => candidate.isVisible());
    const input = panel.getElement().querySelector("lumine-text-editor[mini]");
    assert.equal(input.style.webkitTextSecurity, "");
    input.getModel().setText("maintainer");

    panel.getElement().querySelector(".btn-primary").click();

    await assert.deepEqual(await result, { password: "maintainer" });
  });

  it("closes the prompt when the Git operation is aborted", async () => {
    const controller = new AbortController();
    const result = prompt({ signal: controller.signal });
    const failure = new Error("Git operation cancelled");
    const cancelled = assert.rejects(
      result,
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );
    controller.abort(failure);
    await cancelled;
    assert.equal(panel.destroyed, true);
  });

  it("does not open a dialog for an already cancelled operation", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Git operation cancelled"));
    const result = prompt({ signal: controller.signal });
    await assert.rejects(
      result,
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(controller.signal.reason),
    );
    assert.equal(panel, undefined);
  });
});
