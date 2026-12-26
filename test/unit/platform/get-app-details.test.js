const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const temporaryDirectory = require("../../helpers/temp-directory");
const { getConfigFilePath } = require("../../../src/platform/get-app-details");

describe("get-app-details", () => {
  beforeEach((t) => {
    const previous = process.env.LUMINE_HOME;
    t.after(() => {
      if (previous === undefined) delete process.env.LUMINE_HOME;
      else process.env.LUMINE_HOME = previous;
    });
    process.env.LUMINE_HOME = temporaryDirectory(t, "lumine-config-");
  });

  it("uses config.json as the default path", () => {
    assert.equal(getConfigFilePath(), null);
    assert.equal(
      getConfigFilePath({ returnPlaceholder: true }),
      path.join(process.env.LUMINE_HOME, "config.json"),
    );
  });

  it("prefers JSON over JSONC", () => {
    const jsoncPath = path.join(process.env.LUMINE_HOME, "config.jsonc");
    const jsonPath = path.join(process.env.LUMINE_HOME, "config.json");

    fs.writeFileSync(jsoncPath, "{ // comment\n}");
    assert.equal(getConfigFilePath(), jsoncPath);

    fs.writeFileSync(jsonPath, "{}");
    assert.equal(getConfigFilePath(), jsonPath);
  });
});
