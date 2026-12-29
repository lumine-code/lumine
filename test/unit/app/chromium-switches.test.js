"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const temporaryDirectory = require("../../helpers/temp-directory");
const {
  configureChromiumFeatures,
  configureColorProfile,
} = require("../../../src/app/main/chromium-switches");

function commandLine(initial = {}) {
  const switches = new Map(Object.entries(initial));
  return {
    hasSwitch: (name) => switches.has(name),
    getSwitchValue: (name) => switches.get(name) ?? "",
    removeSwitch: (name) => switches.delete(name),
    appendSwitch: (name, value = "") => switches.set(name, value),
  };
}

test("startup enables shared memory and only overrides cursor hiding on Windows", () => {
  for (const platform of ["win32", "linux", "darwin"]) {
    const cli = commandLine();
    configureChromiumFeatures(cli, platform);
    assert.equal(cli.hasSwitch("enable-experimental-web-platform-features"), false);
    assert.equal(cli.getSwitchValue("enable-features"), "SharedArrayBuffer");
    if (platform === "win32") {
      assert.equal(cli.getSwitchValue("disable-features"), "HideCursorWhileTyping");
    } else {
      assert.equal(cli.hasSwitch("disable-features"), false);
    }
  }
});

test("startup preserves feature lists, trials and parameters without duplicating defaults", () => {
  const cli = commandLine({
    "enable-features": "Example<Trial.Group:mode/fast,Another",
    "disable-features": "First,HideCursorWhileTypingExtra",
  });
  configureChromiumFeatures(cli, "win32");
  configureChromiumFeatures(cli, "win32");
  assert.equal(
    cli.getSwitchValue("enable-features"),
    "Example<Trial.Group:mode/fast,Another,SharedArrayBuffer",
  );
  assert.equal(
    cli.getSwitchValue("disable-features"),
    "First,HideCursorWhileTypingExtra,HideCursorWhileTyping",
  );
});

test("explicit feature choices on either list take precedence over startup defaults", () => {
  for (const [enabled, disabled] of [
    ["SharedArrayBuffer<Trial", "HideCursorWhileTyping"],
    ["HideCursorWhileTyping:mode/fast", "SharedArrayBuffer"],
    ["Other,*SharedArrayBuffer<Trial.Group:mode/fast", "First,HideCursorWhileTyping"],
  ]) {
    const cli = commandLine({ "enable-features": enabled, "disable-features": disabled });
    configureChromiumFeatures(cli, "win32");
    assert.equal(cli.getSwitchValue("enable-features"), enabled);
    assert.equal(cli.getSwitchValue("disable-features"), disabled);
  }
});

test("the configured sRGB profile is available synchronously at startup", (t) => {
  const directory = temporaryDirectory(t);
  const settings = { core: { colorProfile: "srgb" } };
  for (const [name, contents] of [
    ["config.json", JSON.stringify({ "*": settings })],
    ["config.jsonc", "// Legacy settings\n" + JSON.stringify({ global: settings })],
    ["config.json", JSON.stringify(settings)],
  ]) {
    const file = path.join(directory, name);
    fs.writeFileSync(file, contents);
    const cli = commandLine();
    configureColorProfile(cli, file);
    assert.equal(cli.getSwitchValue("force-color-profile"), "srgb");
  }
});

test("missing, malformed and unsupported settings leave the system color profile intact", (t) => {
  const file = path.join(temporaryDirectory(t), "config.json");
  const cli = commandLine();
  configureColorProfile(cli, null);
  configureColorProfile(cli, file);
  for (const contents of [
    "",
    "{",
    '{"*":{"core":{"colorProfile":"default"}}}',
    '{"*":{"core":{"colorProfile":"unknown"}}}',
    '{"*":{},"core":{"colorProfile":"srgb"}}',
    '{".source.js":{"core":{"colorProfile":"srgb"}}}',
  ]) {
    fs.writeFileSync(file, contents);
    configureColorProfile(cli, file);
    assert.equal(cli.hasSwitch("force-color-profile"), false);
  }
});

test("an explicit Chromium color profile takes precedence over the editor setting", (t) => {
  const file = path.join(temporaryDirectory(t), "config.json");
  fs.writeFileSync(file, '{"*":{"core":{"colorProfile":"srgb"}}}');
  const cli = commandLine({ "force-color-profile": "display-p3-d65" });
  configureColorProfile(cli, file);
  assert.equal(cli.getSwitchValue("force-color-profile"), "display-p3-d65");
});
