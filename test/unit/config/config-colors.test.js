const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { createConfig } = require("../../helpers/config");

let config;
beforeEach((t) => {
  config = createConfig(t);
});

describe('when the value has a "color" type', () => {
  function rgba() {
    const { red, green, blue, alpha } = config.get("foo.bar.aColor");
    return { red, green, blue, alpha };
  }
  beforeEach(() => {
    const schema = {
      type: "color",
      default: "white",
    };
    config.setSchema("foo.bar.aColor", schema);
  });

  it("returns a Color object", () => {
    let color = config.get("foo.bar.aColor");
    assert.equal(color.toHexString(), "#ffffff");
    assert.equal(color.toRGBAString(), "rgba(255, 255, 255, 1)");

    color.red = 0;
    color.green = 0;
    color.blue = 0;
    color.alpha = 0;
    config.set("foo.bar.aColor", color);

    color = config.get("foo.bar.aColor");
    assert.equal(color.toHexString(), "#000000");
    assert.equal(color.toRGBAString(), "rgba(0, 0, 0, 0)");

    color.red = 300;
    color.green = -200;
    color.blue = -1;
    color.alpha = "not see through";
    config.set("foo.bar.aColor", color);

    color = config.get("foo.bar.aColor");
    assert.equal(color.toHexString(), "#ff0000");
    assert.equal(color.toRGBAString(), "rgba(255, 0, 0, 1)");

    color.red = 11;
    color.green = 11;
    color.blue = 124;
    color.alpha = 1;
    config.set("foo.bar.aColor", color);

    color = config.get("foo.bar.aColor");
    assert.equal(color.toHexString(), "#0b0b7c");
    assert.equal(color.toRGBAString(), "rgba(11, 11, 124, 1)");
  });

  it("coerces various types to a color object", () => {
    for (const [input, red, green, blue, alpha] of [
      ["red", 255, 0, 0, 1],
      ["#020", 0, 34, 0, 1],
      ["#abcdef", 171, 205, 239, 1],
      ["rgb(1,2,3)", 1, 2, 3, 1],
      ["rgba(4,5,6,.7)", 4, 5, 6, 0.7],
      ["hsl(120,100%,50%)", 0, 255, 0, 1],
      ["hsla(120,100%,50%,0.3)", 0, 255, 0, 0.3],
      [{ red: 100, green: 255, blue: 2, alpha: 0.5 }, 100, 255, 2, 0.5],
      [{ red: 255 }, 255, 0, 0, 1],
      [{ red: 1000 }, 255, 0, 0, 1],
      [{ red: "dark" }, 0, 0, 0, 1],
    ]) {
      config.set("foo.bar.aColor", input);
      assert.deepEqual(rgba(), { red, green, blue, alpha }, JSON.stringify(input));
    }
  });

  it("reverts back to the default value when undefined is passed to set", () => {
    config.set("foo.bar.aColor", undefined);
    assert.deepEqual(rgba(), {
      red: 255,
      green: 255,
      blue: 255,
      alpha: 1,
    });
  });

  it("will not set non-colors", () => {
    for (const invalid of [null, "nope", 30, false]) {
      config.set("foo.bar.aColor", invalid);
      assert.deepEqual(rgba(), { red: 255, green: 255, blue: 255, alpha: 1 });
    }
  });

  it("returns a clone of the Color when returned in a parent object", () => {
    const color1 = config.get("foo.bar").aColor;
    const color2 = config.get("foo.bar").aColor;
    assert.equal(color1.toRGBAString(), "rgba(255, 255, 255, 1)");
    assert.equal(color2.toRGBAString(), "rgba(255, 255, 255, 1)");
    assert.notEqual(color1, color2);
    assert.deepEqual(color1, color2);
  });
});
