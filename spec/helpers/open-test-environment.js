const fs = require("@lumine-code/fs-plus");

module.exports = function openTestEnvironment(buildEnvironment) {
  // Build the Lumine environment.
  const { lumineHome, applicationDelegate } = require("../helpers/build-environment");
  const cleanupSpecHome = () => {
    try {
      fs.removeSync(lumineHome);
    } catch (error) {
      console.warn("Unable to remove the spec window's temporary home", error);
    }
  };
  window.addEventListener("unload", cleanupSpecHome, { once: true });
  window.lumine = buildEnvironment({
    applicationDelegate,
    window,
    document,
    configDirPath: lumineHome,
    enablePersistence: false,
    syntaxExecution: process.env.LUMINE_SYNTAX_EXECUTION || "inline",
  });

  // Load general helpers
  require("../../src/window");
  require("../helpers/async-spec-helpers");
  require("../helpers/normalize-comments");
  require("../helpers/document-title");
  require("../helpers/load-jasmine-stylesheet");
  require("../helpers/fixture-packages");
  return cleanupSpecHome;
};
