const { test } = require("node:test");
const assert = require("node:assert/strict");
const NotificationManager = require("../../../src/ui/notification-manager");

test("dismissing a step closes only its own prefix in publication order", (t) => {
  const manager = new NotificationManager();
  const sequence = Symbol("export");
  const first = manager.addInfo("Start", { sequence });
  const unrelated = manager.addInfo("Start");
  const parallel = manager.addInfo("Start", { sequence: Symbol("export") });
  const middle = manager.addHint("Progress", { sequence });
  const last = manager.addSuccess("Finished", { sequence });
  const history = manager.getNotifications();
  const dismissed = t.mock.fn();
  for (const step of history) {
    step.timestamp = first.timestamp;
    step.onDidDismiss(dismissed);
  }
  first.makePersistent();
  middle.dismiss();
  middle.dismiss();
  assert.deepEqual(
    history.map((step) => step.isDismissed()),
    [true, false, false, true, false],
  );
  last.dismiss();
  assert.equal(dismissed.mock.callCount(), 3);
  assert.deepEqual(manager.getNotifications(), history);
  assert.equal(first.isEqual(parallel), false);
  assert.equal(unrelated.isEqual(first), false);
});

test("steps participate before publication and only until their first dismissal", () => {
  const manager = new NotificationManager();
  const sequence = Symbol();
  const first = manager.addInfo("Start", { sequence });
  const second = manager.addWarning("Retry", { sequence });
  first.dismiss();
  first.setDisplayed(true);
  assert.equal(second.isDismissed(), false);
  const listener = manager.onDidAddNotification((step) => step.dismiss());
  manager.addError("Failed", { sequence });
  listener.dispose();
  assert.equal(first.isDismissed(), false);
  assert.equal(second.isDismissed(), true);
  const later = manager.addInfo("Restart", { sequence });
  second.setDisplayed(true);
  second.dismiss();
  assert.equal(later.isDismissed(), false);
});

test("dismissal callbacks can reopen steps, append new ones and clear history", () => {
  const manager = new NotificationManager();
  const sequence = Symbol();
  const first = manager.addInfo("Start", { sequence });
  const middle = manager.addInfo("Progress", { sequence });
  const last = manager.addSuccess("Done", { sequence });
  let next;
  first.onDidDismiss(() => {
    middle.dismiss();
    middle.setDisplayed(true);
    next = manager.addInfo("New", { sequence });
  });
  last.dismiss();
  assert.equal(middle.isDismissed(), false);
  assert.equal(next.isDismissed(), false);
  next.onDidDismiss(() => manager.addHint("After clear", { sequence }));
  manager.clear();
  const [remaining] = manager.getNotifications();
  assert.equal(remaining.getMessage(), "After clear");
  assert.equal(remaining.isDismissed(), false);
});

test("a long sequence closes once without recursive traversal", () => {
  const manager = new NotificationManager();
  const sequence = Symbol();
  let closed = 0;
  for (let i = 0; i < 5000; i++) {
    manager.addInfo("Progress", { sequence }).onDidDismiss(() => closed++);
  }
  manager.addFatalError("Stopped", { sequence }).dismiss();
  assert.equal(closed, 5000);
});
