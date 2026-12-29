const { test } = require("node:test");
const assert = require("node:assert/strict");
const { waitForFrames } = require("../../../spec/helpers/async-spec-helpers");

function customProperties(element) {
  const style = getComputedStyle(element);
  return new Map(
    Array.from(style)
      .filter((name) => name.startsWith("--"))
      .map((name) => [name, style.getPropertyValue(name)]),
  );
}

test("opening a second side dock constrains both masks without changing inherited editor styles", async () => {
  const { workspace } = lumine;
  const root = workspace.getElement();
  root.style.cssText = "position: fixed; top: 0; left: 0; width: 1200px; height: 600px";
  globalThis.attachToDOM(root);
  const left = workspace.getLeftDock();
  const right = workspace.getRightDock();
  left.setState({ visible: true, size: 550 });
  right.setState({ visible: false, size: 540 });
  const editor = workspace.buildTextEditor();
  editor.setText("retain this line");
  editor.setSoftWrapped(false);
  workspace.getCenter().getActivePane().activateItem(editor);
  const element = editor.getElement();
  const component = element.component;
  const firstLine = () => component.lineComponentForRow(0)?.element;
  await waitForFrames(() => firstLine()?.isConnected && component.visible);
  const line = firstLine();
  const initialWidth = element.offsetWidth;
  const inherited = customProperties(root.verticalAxis);
  assert.ok(inherited.size > 0);
  assert.equal(root.verticalAxis.offsetWidth, 650);

  for (const [open, width, leftWidth] of [
    [true, 408, 396],
    [false, 650, 550],
  ]) {
    if (open) right.show();
    else right.hide();
    assert.equal(left.getElement().offsetWidth, leftWidth);
    assert.equal(left.refs.wrapperElement.offsetWidth, leftWidth);
    assert.equal(right.getElement().offsetWidth, open ? 396 : 0);
    if (open) assert.equal(right.refs.wrapperElement.offsetWidth, 396);
    assert.equal(root.verticalAxis.offsetWidth, width);
    assert.equal(element.offsetWidth, initialWidth + width - 650);
    await waitForFrames(
      () => component.getClientContainerWidth() === component.refs.clientContainer.offsetWidth,
    );
    assert.ok(firstLine() === line && line.isConnected);
    assert.equal(line.textContent, "retain this line");

    // A changed custom property on the workspace axis reaches every token,
    // even if the mask is the only box that uses it.
    const current = customProperties(root.verticalAxis);
    const names = new Set([...inherited.keys(), ...current.keys()]);
    assert.deepEqual(
      [...names].filter((name) => inherited.get(name) !== current.get(name)),
      [],
    );
  }
});
