const { describe, mock, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Pane item resource uniqueness", () => {
  let workspace;
  function view(uri, key) {
    const { Emitter } = require("@lumine-code/event-kit");
    const emitter = new Emitter();
    const item = {
      element: document.createElement("div"),
      getTitle: () => "Resource",
      getURI: () => uri,
      getSingletonKey: () => key,
      canCopy: () => false,
      onDidDestroy: (callback) => emitter.on("did-destroy", callback),
      destroy: mock.fn(() => {
        item.destroyed = true;
        emitter.emit("did-destroy");
        emitter.dispose();
      }),
    };
    return item;
  }

  beforeEach(() => {
    workspace = lumine.workspace;
    globalThis.attachToDOM(workspace.getElement());
  });

  it("reuses an existing key from an opener before creating a requested split", async () => {
    const source = view("test://tool/first", "test:tool");
    await workspace.open(source);
    const candidate = view("test://tool/second", "test:tool");
    const opener = workspace.addOpener((uri) =>
      uri === candidate.getURI() ? candidate : undefined,
    );
    try {
      const panes = workspace.getPanes();
      const result = await workspace.open(candidate.getURI(), { split: "right" });
      assert.equal(result, source);
      assert.deepEqual(workspace.getPanes(), panes);
      assert.equal(candidate.destroy.mock.callCount(), 1);
      assert.equal(source.destroy.mock.callCount(), 0);
    } finally {
      opener.dispose();
    }
  });

  it("allows different result keys to coexist and move with their exact views", async () => {
    const first = await workspace.open(view("test://results", "test:result-one"));
    const second = await workspace.open(view("test://results", "test:result-two"));
    assert.ok(workspace.getPaneItems().includes(first));
    assert.ok(workspace.getPaneItems().includes(second));
    const root = first.element;
    const moved = await workspace.movePaneItem(first, { splitDirection: "right" });
    assert.equal(moved.item, first);
    assert.equal(first.element, root);
    assert.ok(workspace.getPaneItems().includes(second));
  });

  it("rejects duplicate keys in a staged split before changing its geometry", () => {
    const pane = workspace.getActivePane();
    const panes = workspace.getPanes();
    assert.throws(
      () =>
        pane.splitRight({
          items: [view("test://one", "test:same"), view("test://two", "test:same")],
        }),
      { message: /singleton keys/ },
    );
    assert.deepEqual(workspace.getPanes(), panes);
  });
});
