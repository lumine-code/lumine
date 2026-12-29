"use strict";

const CSON = require("@lumine-code/season");

function configureChromiumFeatures(commandLine, platform = process.platform) {
  const enabled = commandLine.getSwitchValue("enable-features");
  const disabled = commandLine.getSwitchValue("disable-features");
  // Match just the name, preserving Chromium's * prefix, trial and parameter
  // strings verbatim. An explicit choice on either list takes precedence.
  const configured = new Set(
    [...enabled.split(","), ...disabled.split(",")].map((entry) =>
      entry.split(/[<.:]/, 1)[0].trim().replace(/^\*/, ""),
    ),
  );

  function addDefault(name, value, feature) {
    if (configured.has(feature)) return;
    if (commandLine.hasSwitch(name)) commandLine.removeSwitch(name);
    commandLine.appendSwitch(name, value ? `${value},${feature}` : feature);
  }

  // Trusted Node-enabled renderers need shared buffers for worker messaging
  // even though their documents are not cross-origin isolated.
  addDefault("enable-features", enabled, "SharedArrayBuffer");
  if (platform === "win32") {
    // Keep the native pointer visible while typing into the editor's hidden input.
    addDefault("disable-features", disabled, "HideCursorWhileTyping");
  }
}

function configureColorProfile(commandLine, configFilePath) {
  if (!configFilePath || commandLine.hasSwitch("force-color-profile")) return;

  // Chromium needs this switch before ready. The normal asynchronous config
  // load still owns validation, diagnostics and watching for later changes.
  let settings;
  try {
    settings = CSON.readFileSync(configFilePath);
  } catch {
    return;
  }
  // Match Config._resetSettings for legacy and unscoped configuration files.
  const globalSettings = settings?.global ?? settings?.["*"] ?? settings;
  if (globalSettings?.core?.colorProfile === "srgb") {
    commandLine.appendSwitch("force-color-profile", "srgb");
  }
}

module.exports = { configureChromiumFeatures, configureColorProfile };
