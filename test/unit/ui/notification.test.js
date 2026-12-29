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

  for (const persistent of [false, true]) {
    it(`dismisses a ${persistent ? "persistent" : "temporary"} notification exactly once`, (t) => {
      const notification = new Notification("info", "message", { persistent });
      const dismissed = t.mock.fn();
      notification.onDidDismiss(dismissed);
      assert.equal(notification.isPersistent(), persistent);
      assert.equal(notification.isDismissed(), false);
      notification.dismiss();
      notification.dismiss();
      assert.equal(notification.isDismissed(), true);
      assert.equal(dismissed.mock.callCount(), 1);
      assert.equal(dismissed.mock.calls[0].arguments[0], notification);
    });
  }

  it("keeps the original timeout option working for installed packages", () => {
    const options = { dismissable: true };
    assert.equal(new Notification("info", "old", options).isPersistent(), true);
    assert.equal(
      new Notification("info", "new", { ...options, persistent: false }).isPersistent(),
      false,
    );
  });

  it("keeps a pinned notification independent of shared options", () => {
    const options = Object.freeze({});
    const first = new Notification("info", "first", options);
    const second = new Notification("info", "second", options);
    first.makePersistent();
    assert.equal(first.isPersistent(), true);
    assert.equal(second.isPersistent(), false);
  });
});
