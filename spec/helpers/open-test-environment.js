const fs = require("@lumine-code/fs-plus");

module.exports = function openTestEnvironment(buildEnvironment) {
  // Build the Lumine environment.
  const { lumineHome, applicationDelegate } = require("./build-environment");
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
  require("../../src/app/renderer/profiling");
  require("./async-spec-helpers");
  for (const target of new Set([window, global])) {
    Object.assign(target, require("./mock-assertions"), require("./grammar-fixtures"));
  }
  require("./normalize-comments");
  require("./document-title");
  require("./load-test-stylesheet");
  require("./fixture-packages");
  return cleanupSpecHome;
};
