const { test } = require("node:test");
const assert = require("node:assert/strict");

test("installation clients share the editor's source, validation and repository helpers", () => {
  const tools = lumine.packages.getInstallationTools();
  assert.ok(Object.isFrozen(tools));
  assert.equal(lumine.packages.getInstallationTools(), tools);
  assert.ok(Object.isFrozen(tools.semver));
  assert.equal(tools.semver.valid("v3.2.1"), "3.2.1");
  assert.equal(tools.semver.valid("^3.2.1"), null);
  assert.ok(tools.semver.validRange("^0.5.0-alpha.6"));
  assert.equal(tools.semver.validRange("file:./example"), null);
  assert.equal(tools.source, require("../../../src/packages/install/source"));
  assert.equal(
    tools.validatePackageMetadata,
    require("../../../src/packages/install/validation").validatePackageMetadata,
  );
  assert.equal(
    tools.InstallationService,
    require("../../../src/packages/install/installation-service"),
  );
  assert.equal(tools.git, require("../../../src/git/host/git-executor"));
  assert.equal(
    tools.catalogCacheVersion,
    require("../../../src/platform/get-window-load-settings")().packageCatalogCacheVersion,
  );
});
