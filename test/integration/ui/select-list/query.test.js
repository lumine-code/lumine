const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const useSelectList = require("../../../helpers/select-list-fixture");

const fixture = useSelectList();
function openActionList(className) {
  const view = fixture.textItems({
    commands: {
      "spec:some-action": { description: "Do something.", didDispatch() {} },
    },
    actions: [
      {
        command: "spec:some-action",
        context: "item",
        disposition: "stay",
      },
    ],
  });
  fixture.addHost({ crumb: "Files", className }).show();
  return view;
}

describe("the query", () => {
  it("clears the query on every show, and remembers what it cleared", () => {
    const view = fixture.textItems();
    fixture.addHost().show();
    view.getQueryEditor().setText("tw");
    fixture.host.hide();

    fixture.host.show();
    assert.equal(view.getQuery(), "");

    assert.equal(fixture.host.restoreQuery(), true);
    assert.equal(view.getQuery(), "tw");
    // Selected, so the next keystroke replaces it rather than appending.
    assert.equal(view.getQueryEditor().getSelectedText(), "tw");
  });

  it("has nothing to restore before the first close", () => {
    const view = fixture.textItems();
    fixture.addHost().show();
    view.getQueryEditor().setText("tw");

    assert.equal(fixture.host.restoreQuery(), false);
    assert.equal(view.getQuery(), "tw");
  });

  it("clears before the fresh-open event", () => {
    const queries = [];
    const view = fixture.textItems();
    fixture.addHost().onDidOpen(() => queries.push(view.getQuery()));
    fixture.host.show();
    view.getQueryEditor().setText("tw");
    fixture.host.hide();
    fixture.host.show();

    assert.deepEqual(queries, ["", ""]);
  });

  it("keeps the query across a flow round trip rather than treating it as an open", async () => {
    const view = openActionList("spec-query");
    view.getQueryEditor().setText("tw");

    await fixture.host.showActions();
    assert.equal(fixture.host.isVisible(), false);
    lumine.workspace.popModal();

    // Returning from the actions list is a resume: the query the action was
    // chosen under is still there.
    assert.equal(fixture.host.isVisible(), true);
    assert.equal(view.getQuery(), "tw");
  });

  it("keeps selection across a modal-flow resume", async () => {
    const view = openActionList();
    await view.selectLast();

    await fixture.host.showActions();
    lumine.workspace.popModal();

    assert.equal(fixture.host.isVisible(), true);
    assert.equal(view.getSelectedItem(), "three");
  });

  it("does not carry an abandoned suspension into the next open", async () => {
    const view = openActionList("spec-query");
    view.getQueryEditor().setText("tw");

    // Shift-F10, then cancel the owner instead of returning through the
    // breadcrumb: the next show is a fresh open, not a resume.
    await fixture.host.showActions();
    fixture.host.cancel("action-picker");
    fixture.host.show();

    assert.equal(view.getQuery(), "");
  });
});
