const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("@lumine-code/fs-plus");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();
const { getConfigFilePath } = require("../../src/get-app-details");

describe("get-app-details", () => {
  let originalLumineHome;

  beforeEach(() => {
    originalLumineHome = process.env.LUMINE_HOME;
    process.env.LUMINE_HOME = temp.mkdirSync("lumine-config-");
  });

  afterEach(() => {
    if (originalLumineHome == null) {
      delete process.env.LUMINE_HOME;
    } else {
      process.env.LUMINE_HOME = originalLumineHome;
    }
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
