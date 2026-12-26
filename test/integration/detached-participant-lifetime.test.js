const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Window participant registration lifetime", () => {
  let registrations, item, root, localRegistry;

  beforeEach(async () => {
    registrations = [];
    attachToDOM(lumine.workspace.getElement());
    root = document.createElement("div");
    item = { element: root, getTitle: () => "Participant lifetime" };
    await lumine.workspace.open(item);
  });

  afterEach(async () => {
    for (const registration of registrations) registration.dispose();
    localRegistry?.clear();
    localRegistry = null;
    await lumine.workspace.discardEditorWindows();
  });

  it("does not let a retired registration remove its replacement after registry reset", async (t) => {
    const ViewRegistry = require("../../src/view-registry");
    localRegistry = new ViewRegistry(lumine);
    const prepare = t.mock.fn();
    const participant = { prepareWindowChange: prepare };
    const first = localRegistry.addWindowParticipant(root, participant);
    registrations.push(first);
    localRegistry.clear();
    registrations.push(localRegistry.addWindowParticipant(root, participant));
    first.dispose();
    const state = await localRegistry.preparePaneItemWindowChange(item, {});
    state.dispose();
    assert.equal(prepare.mock.callCount(), 1);
  });

  it("binds a replacement in its current window and follows its return to the main window", async (t) => {
    const first = lumine.views.addWindowParticipant(root, {});
    registrations.push(first);
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    await lumine.workspace.movePaneItem(item, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    first.dispose();
    const attached = t.mock.fn();
    registrations.push(lumine.views.addWindowParticipant(root, { didAttachToWindow: attached }));
    assert.equal(attached.mock.calls.at(-1).arguments[0].window, extra);
    await lumine.workspace.attachWindow(extra);
    assert.equal(attached.mock.calls.at(-1).arguments[0].window, lumine.workspace.getMainWindow());
    assert.equal(attached.mock.callCount(), 2);
  });

  it("binds a replacement participant on the same live root", (t) => {
    const first = lumine.views.addWindowParticipant(root, { didAttachToWindow() {} });
    registrations.push(first);
    first.dispose();
    const attached = t.mock.fn();
    registrations.push(lumine.views.addWindowParticipant(root, { didAttachToWindow: attached }));
    assert.deepEqual(
      attached.mock.calls.map((call) => call.arguments),
      [
        [
          {
            window: lumine.workspace.getMainWindow(),
            document,
          },
        ],
      ],
    );
  });

  it("allows recovery when the initial presentation binding throws", (t) => {
    assert.throws(
      () =>
        lumine.views.addWindowParticipant(root, {
          didAttachToWindow() {
            throw new Error("Presentation failed");
          },
        }),
      { message: "Presentation failed" },
    );
    const attached = t.mock.fn();
    registrations.push(lumine.views.addWindowParticipant(root, { didAttachToWindow: attached }));
    assert.notEqual(attached.mock.callCount(), 0);
  });
});
