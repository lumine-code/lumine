let windowLoadSettings = null;
let pendingUserSettings = null;

module.exports = () => {
  if (!windowLoadSettings) throw new Error("Window load settings have not been bootstrapped");
  return windowLoadSettings;
};

module.exports.set = (settings) => {
  if (!settings || typeof settings !== "object") {
    throw new TypeError("Window load settings must be an object");
  }
  windowLoadSettings = settings;
  if (pendingUserSettings) {
    const { settings: userSettings, revision } = pendingUserSettings;
    pendingUserSettings = null;
    module.exports.updateUserSettings(userSettings, revision);
  }
};

module.exports.updateUserSettings = (settings, revision) => {
  const previousRevision =
    (windowLoadSettings
      ? windowLoadSettings.userSettingsRevision
      : pendingUserSettings?.revision) ?? -1;
  // A dev-mode renderer can reload while the main process still sends unversioned settings.
  revision ??= previousRevision + 1;
  if (revision <= previousRevision) return false;
  if (windowLoadSettings) {
    windowLoadSettings.userSettings = settings;
    windowLoadSettings.userSettingsRevision = revision;
  } else {
    pendingUserSettings = { settings, revision };
  }
  return true;
};

module.exports.reset = () => {
  windowLoadSettings = null;
  pendingUserSettings = null;
};
