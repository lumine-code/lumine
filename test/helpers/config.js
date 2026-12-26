const Config = require("../../src/config/config");

function createConfig(t, saveCallback) {
  const config = new Config({ mainSource: "user.json", saveCallback });
  t.after(() => config.requestSave.cancel());
  config.resetUserSettings({});
  return config;
}

module.exports = { createConfig };
