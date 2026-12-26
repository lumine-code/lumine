const { test } = require("node:test");
const assert = require("node:assert/strict");

test("installation clients share the editor's source, validation and repository helpers", () => {
  const tools = lumine.packages.getInstallationTools();
  assert.ok(Object.isFrozen(tools));
  assert.equal(lumine.packages.getInstallationTools(), tools);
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
