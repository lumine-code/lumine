// Keep discovery and rendering cheap. Resolving a repository name must not
// initialize the archive loader, a Git process or window bootstrap state.
const { valid, validRange } = require("semver");

module.exports = Object.freeze({
  // The service hub already uses these parsers. Keep the rest of the
  // implementation private even when packages install their own dependencies.
  semver: Object.freeze({ valid, validRange }),
  get source() {
    return require("./source");
  },
  get validatePackageMetadata() {
    return require("./validation").validatePackageMetadata;
  },
  get InstallationService() {
    return require("./installation-service");
  },
  get git() {
    return require("../../git/host/git-executor");
  },
  get catalogCacheVersion() {
    return require("../../platform/get-window-load-settings")().packageCatalogCacheVersion;
  },
});
