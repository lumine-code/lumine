const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const temp = require("@lumine-code/fs-temp").track();
const fs = require("node:fs");
const path = require("node:path");

describe("pending state", () => {
  const specClock = require("../../../spec/helpers/test-clock")();
  let editor1, pane, eventCount;

  beforeEach(async () => {
    const filePath = path.join(temp.mkdirSync({ prefix: "lumine-pending-" }), "sample.txt");
    fs.copyFileSync(path.resolve(__dirname, "../../../spec/fixtures/sample.txt"), filePath);
    editor1 = await lumine.workspace.open(filePath, { pending: true });
    pane = lumine.workspace.getActivePane();
    eventCount = 0;
    editor1.onDidTerminatePendingState(() => eventCount++);
  });

  it("does not open file in pending state by default", async () => {
    await lumine.workspace.open("sample.js");
    assert.equal(pane.getPendingItem(), null);
  });

  it("opens file in pending state if 'pending' option is true", () => {
    assert.deepEqual(pane.getPendingItem(), editor1);
  });

  it("terminates pending state if ::terminatePendingState is invoked", () => {
    editor1.terminatePendingState();

    assert.equal(pane.getPendingItem(), null);
    assert.equal(eventCount, 1);
  });

  it("terminates pending state when buffer is changed", () => {
    editor1.insertText("I'll be back!");
    specClock.tick(editor1.getBuffer().stoppedChangingDelay);

    assert.equal(pane.getPendingItem(), null);
    assert.equal(eventCount, 1);
  });

  it("only calls terminate handler once when text is modified twice", async () => {
    editor1.insertText("Some text");
    specClock.tick(editor1.getBuffer().stoppedChangingDelay);

    await editor1.save();

    editor1.insertText("More text");
    specClock.tick(editor1.getBuffer().stoppedChangingDelay);

    assert.equal(pane.getPendingItem(), null);
    assert.equal(eventCount, 1);
  });

  it("only calls clearPendingItem if there is a pending item to clear", (t) => {
    t.mock.method(pane, "clearPendingItem");

    editor1.terminatePendingState();
    editor1.terminatePendingState();

    assert.equal(pane.getPendingItem(), null);
    assert.equal(pane.clearPendingItem.mock.callCount(), 1);
  });
});
