const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const NotificationManager = require("../../../src/ui/notification-manager");

describe("NotificationManager", () => {
  let manager;

  beforeEach(() => {
    manager = new NotificationManager();
  });

  describe("the lumine global", () => {
    it("has a notifications instance", () => {
      assert.equal(lumine.notifications instanceof NotificationManager, true);
    });
  });

  describe("adding events", () => {
    let addSpy;

    beforeEach((t) => {
      addSpy = t.mock.fn();
      manager.onDidAddNotification(addSpy);
    });

    it("emits an event when a notification has been added", () => {
      manager.add("error", "Some error!", { icon: "someIcon" });
      assert.notEqual(addSpy.mock.callCount(), 0);

      const notification = addSpy.mock.calls.at(-1).arguments[0];
      assert.equal(notification.getType(), "error");
      assert.equal(notification.getMessage(), "Some error!");
      assert.equal(notification.getIcon(), "someIcon");
    });

    it("emits a fatal error when ::addFatalError has been called", () => {
      manager.addFatalError("Some error!", { icon: "someIcon" });
      assert.notEqual(addSpy.mock.callCount(), 0);
      const notification = addSpy.mock.calls.at(-1).arguments[0];
      assert.equal(notification.getType(), "fatal");
    });

    it("emits an error when ::addError has been called", () => {
      manager.addError("Some error!", { icon: "someIcon" });
      assert.notEqual(addSpy.mock.callCount(), 0);
      const notification = addSpy.mock.calls.at(-1).arguments[0];
      assert.equal(notification.getType(), "error");
    });

    it("emits a warning notification when ::addWarning has been called", () => {
      manager.addWarning("Something!", { icon: "someIcon" });
      assert.notEqual(addSpy.mock.callCount(), 0);
      const notification = addSpy.mock.calls.at(-1).arguments[0];
      assert.equal(notification.getType(), "warning");
    });

    it("emits an info notification when ::addInfo has been called", () => {
      manager.addInfo("Something!", { icon: "someIcon" });
      assert.notEqual(addSpy.mock.callCount(), 0);
      const notification = addSpy.mock.calls.at(-1).arguments[0];
      assert.equal(notification.getType(), "info");
    });

    it("emits a success notification when ::addSuccess has been called", () => {
      manager.addSuccess("Something!", { icon: "someIcon" });
      assert.notEqual(addSpy.mock.callCount(), 0);
      const notification = addSpy.mock.calls.at(-1).arguments[0];
      assert.equal(notification.getType(), "success");
    });

    it("emits a hint notification when ::addHint has been called", () => {
      manager.addHint("Something!");
      assert.notEqual(addSpy.mock.callCount(), 0);
      const notification = addSpy.mock.calls.at(-1).arguments[0];
      assert.equal(notification.getType(), "hint");
      assert.equal(notification.getIcon(), "light-bulb");
      assert.equal(notification.isPersistent(), false);
    });
  });

  describe("clearing notifications", () => {
    it("closes pending notifications only once and preserves new ones from callbacks", (t) => {
      const closed = manager.addInfo("Already closed");
      const dismissed = t.mock.fn();
      closed.onDidDismiss(dismissed);
      closed.dismiss();
      const pending = manager.addWarning("Pending", { persistent: true });
      pending.onDidDismiss(() => manager.addSuccess("Finished"));
      manager.clear();
      assert.equal(dismissed.mock.callCount(), 1);
      assert.equal(pending.isDismissed(), true);
      assert.deepEqual(
        manager.getNotifications().map((item) => item.getMessage()),
        ["Finished"],
      );
    });
    it("clears the notifications when ::clear has been called", () => {
      manager.addSuccess("success");
      assert.equal(manager.getNotifications().length, 1);
      manager.clear();
      assert.equal(manager.getNotifications().length, 0);
    });

    describe("adding events", () => {
      let clearSpy;

      beforeEach((t) => {
        clearSpy = t.mock.fn();
        manager.onDidClearNotifications(clearSpy);
      });

      it("emits an event when the notifications have been cleared", () => {
        manager.clear();
        assert.notEqual(clearSpy.mock.callCount(), 0);
      });
    });
  });
});
