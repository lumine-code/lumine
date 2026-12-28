const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");

describe("TextEditor", () => {
  it("generates unique ids for each editor", (t) => {
    const editor = new TextEditor();
    t.after(() => editor.destroy());
    // Deserialized editors are initialized with the serialized id. We can
    // initialize an editor with what we expect to be the next id:
    const deserialized = new TextEditor({ id: editor.id + 1 });
    t.after(() => deserialized.destroy());
    assert.equal(deserialized.id, editor.id + 1);

    // The id generator should skip the id used up by the deserialized one:
    const fresh = new TextEditor();
    t.after(() => fresh.destroy());
    assert.notEqual(fresh.id, deserialized.id);
  });

  describe("scroll settings", () => {
    it("accepts distance multipliers and millisecond durations in constructor and update options", (t) => {
      const configured = new TextEditor({
        wheelScrollMultiplier: 0.75,
        wheelScrollDuration: 150,
        commandScrollDuration: 240,
        altWheelScrollMultiplier: 4,
        commandScrollDistance: 0.5,
      });
      t.after(() => configured.destroy());
      assert.equal(configured.getWheelScrollMultiplier(), 0.75);
      assert.equal(configured.getWheelScrollDuration(), 150);
      assert.equal(configured.getCommandScrollDuration(), 240);
      assert.equal(configured.getAltWheelScrollMultiplier(), 4);
      assert.equal(configured.getCommandScrollDistance(), 0.5);
      configured.update({
        wheelScrollMultiplier: 0.6,
        wheelScrollDuration: 0,
        commandScrollDuration: 100,
        altWheelScrollMultiplier: 6,
        commandScrollDistance: 2,
      });
      assert.equal(configured.getWheelScrollMultiplier(), 0.6);
      assert.equal(configured.getWheelScrollDuration(), 0);
      assert.equal(configured.getCommandScrollDuration(), 100);
      assert.equal(configured.getAltWheelScrollMultiplier(), 6);
      assert.equal(configured.getCommandScrollDistance(), 2);
    });

    it("follows global animation settings for unmanaged editors until explicitly overridden", (t) => {
      const embedded = new TextEditor();
      t.after(() => embedded.destroy());
      for (const key of [
        "core.wheelScrollMultiplier",
        "editor.wheelScrollDuration",
        "editor.commandScrollDuration",
        "editor.smoothScrolling",
      ]) {
        const { overrideValue } = lumine.config.inspect(key);
        t.after(() => lumine.config.set(key, overrideValue));
      }
      assert.equal(embedded.getWheelScrollMultiplier(), 1);
      lumine.config.set("core.wheelScrollMultiplier", 1.5);
      assert.equal(embedded.getWheelScrollMultiplier(), 1.5);
      assert.equal(embedded.getAltWheelScrollMultiplier(), 8);
      assert.equal(lumine.config.get("editor.commandScrollDistance"), 0.25);
      assert.equal(embedded.getCommandScrollDistance(), 0.25);
      lumine.config.set("editor.wheelScrollDuration", 140);
      lumine.config.set("editor.commandScrollDuration", 260);
      lumine.config.set("editor.smoothScrolling", false);
      assert.equal(embedded.getWheelScrollDuration(), 140);
      assert.equal(embedded.getCommandScrollDuration(), 260);
      assert.equal(embedded.getSmoothScrolling(), false);
      embedded.update({
        wheelScrollMultiplier: 0.5,
        wheelScrollDuration: 0,
        commandScrollDuration: 110,
        smoothScrolling: true,
      });
      lumine.config.set("core.wheelScrollMultiplier", 2);
      lumine.config.set("editor.wheelScrollDuration", 180);
      lumine.config.set("editor.commandScrollDuration", 320);
      assert.equal(embedded.getWheelScrollMultiplier(), 0.5);
      assert.equal(embedded.getWheelScrollDuration(), 0);
      assert.equal(embedded.getCommandScrollDuration(), 110);
      assert.equal(embedded.getSmoothScrolling(), true);
    });
  });
});
