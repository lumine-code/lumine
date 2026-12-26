const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Notification = require("../../../src/ui/notification");

describe("Notification", () => {
  it("throws an error when created with a non-string message", () => {
    assert.throws(() => new Notification("error", null));
    assert.throws(() => new Notification("error", 3));
    assert.throws(() => new Notification("error", {}));
    assert.throws(() => new Notification("error", false));
    assert.throws(() => new Notification("error", []));
  });

  it("throws an error when created with non-object options", () => {
    assert.throws(() => new Notification("error", "message", "foo"));
    assert.throws(() => new Notification("error", "message", 3));
    assert.throws(() => new Notification("error", "message", false));
    assert.throws(() => new Notification("error", "message", []));
  });

  describe("::getTimestamp()", () => {
    it("returns a Date object", () => {
      const notification = new Notification("error", "message!");
      assert.equal(notification.getTimestamp() instanceof Date, true);
    });
  });

  describe("::getIcon()", () => {
    it("returns a default when no icon specified", () => {
      const notification = new Notification("error", "message!");
      assert.equal(notification.getIcon(), "flame");
    });

    it("returns the icon specified", () => {
      const notification = new Notification("error", "message!", {
        icon: "my-icon",
      });
      assert.equal(notification.getIcon(), "my-icon");
    });

    it("returns a default for every type it knows", () => {
      const icons = {};
      for (const type of ["fatal", "error", "warning", "info", "success", "hint"]) {
        icons[type] = new Notification(type, "message!").getIcon();
      }
      assert.deepEqual(icons, {
        fatal: "bug",
        error: "flame",
        warning: "alert",
        info: "info",
        success: "check",
        hint: "light-bulb",
      });
    });
  });

  describe("::isEqual()", () => {
    it("keeps failures with the same summary and different path details distinct", () => {
      const sourcePath = "C:\\Projects\\[20260616]\\[f] sofi";
      const first = new Notification("warning", "Failed to copy", {
        detail: `Source: ${sourcePath}`,
      });
      const same = new Notification("warning", "Failed to copy", {
        detail: `Source: ${sourcePath}`,
      });
      const other = new Notification("warning", "Failed to copy", {
        detail: `Source: ${sourcePath} - test`,
      });

      assert.equal(first.isEqual(same), true);
      assert.equal(first.isEqual(other), false);
    });
  });

  describe("dismissing notifications", () => {
    describe("when the notfication is dismissable", () => {
      it("calls a callback when the notification is dismissed", (t) => {
        const dismissedSpy = t.mock.fn();
        const notification = new Notification("error", "message", {
          dismissable: true,
        });
        notification.onDidDismiss(dismissedSpy);

        assert.equal(notification.isDismissable(), true);
        assert.equal(notification.isDismissed(), false);

        notification.dismiss();

        assert.notEqual(dismissedSpy.mock.callCount(), 0);
        assert.equal(notification.isDismissed(), true);
      });
    });

    describe("when the notfication is not dismissable", () => {
      it("does nothing when ::dismiss() is called", (t) => {
        const dismissedSpy = t.mock.fn();
        const notification = new Notification("error", "message");
        notification.onDidDismiss(dismissedSpy);

        assert.equal(notification.isDismissable(), false);
        assert.equal(notification.isDismissed(), true);

        notification.dismiss();

        assert.equal(dismissedSpy.mock.callCount(), 0);
        assert.equal(notification.isDismissed(), true);
      });
    });
  });
});
