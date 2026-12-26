const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const temp = require("@lumine-code/fs-temp");
const { configureProfile } = require("../../src/lumine-paths");

describe("Lumine profile paths", () => {
  let root, appDirectory, legacyHome, portableHome, normalHome, defaultUserData, app, options;
  let originalLumineHome;

  beforeEach(() => {
    originalLumineHome = process.env.LUMINE_HOME;
    delete process.env.LUMINE_HOME;

    root = temp.mkdirSync("lumine-profile-spec");
    appDirectory = path.join(root, "app");
    fs.mkdirSync(appDirectory);
    legacyHome = path.join(root, ".lumine");
    portableHome = path.join(appDirectory, ".lumine");
    const userHome = path.join(root, "user");
    normalHome = path.join(userHome, ".lumine");
    defaultUserData = path.join(userHome, "app-data");
    const paths = { home: userHome, userData: defaultUserData, sessionData: defaultUserData };
    app = {
      getPath: (name) => paths[name],
      setPath: (name, value) => (paths[name] = value),
    };
    const resourcePath = path.join(root, "resources");
    const template = path.join(resourcePath, "dot-lumine");
    fs.mkdirSync(path.join(template, "packages"), { recursive: true });
    fs.writeFileSync(path.join(template, "init.js"), "// defaults");
    fs.writeFileSync(path.join(template, "packages", "README.md"), "Package defaults");
    options = { resourcePath };
  });

  afterEach(() => {
    if (originalLumineHome === undefined) delete process.env.LUMINE_HOME;
    else process.env.LUMINE_HOME = originalLumineHome;
    fs.rmSync(root, { recursive: true });
  });

  function expectProfile(home, userData = path.join(home, "electronUserData")) {
    assert.equal(process.env.LUMINE_HOME, home);
    assert.equal(app.getPath("userData"), userData);
    assert.equal(app.getPath("sessionData"), userData);
  }

  function markPortable() {
    fs.writeFileSync(path.join(appDirectory, ".lumine-portable"), "");
  }

  it("creates and seeds a portable profile on the first launch from a marked archive", () => {
    markPortable();
    assert.equal(configureProfile(app, options, appDirectory), true);
    expectProfile(portableHome);
    assert.deepEqual(fs.readdirSync(portableHome).sort(), [
      "electronUserData",
      "init.js",
      "packages",
    ]);
    assert.equal(fs.readFileSync(path.join(portableHome, "init.js"), "utf8"), "// defaults");
    assert.equal(fs.existsSync(normalHome), false);
  });

  it("selects portable paths for package CLI before any window is created", () => {
    markPortable();
    configureProfile(app, { ...options, packageCommand: { name: "list" } }, appDirectory);
    expectProfile(portableHome);
    assert.equal(fs.existsSync(path.join(portableHome, "packages", "README.md")), true);
  });

  it("preserves existing probe names and user files in a manual portable profile", () => {
    const userData = path.join(legacyHome, "electronUserData");
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(path.join(legacyHome, "write.test"), "user file");
    fs.writeFileSync(path.join(userData, "write.test"), "Electron file");
    fs.writeFileSync(path.join(legacyHome, "init.js"), "// user config");

    configureProfile(app, options, appDirectory);
    expectProfile(legacyHome, userData);
    assert.equal(fs.readFileSync(path.join(legacyHome, "write.test"), "utf8"), "user file");
    assert.equal(fs.readFileSync(path.join(userData, "write.test"), "utf8"), "Electron file");
    assert.equal(fs.readFileSync(path.join(legacyHome, "init.js"), "utf8"), "// user config");
    assert.deepEqual(fs.readdirSync(legacyHome).sort(), [
      "electronUserData",
      "init.js",
      "write.test",
    ]);
    assert.deepEqual(fs.readdirSync(userData), ["write.test"]);
  });

  it("leaves unmarked installs on the normal profile", () => {
    configureProfile(app, options, appDirectory);
    expectProfile(normalHome, defaultUserData);
    assert.equal(fs.existsSync(portableHome), false);
  });

  it("keeps using an existing local Electron directory under the normal home", () => {
    fs.mkdirSync(path.join(normalHome, "electronUserData"), { recursive: true });
    configureProfile(app, options, appDirectory);
    expectProfile(normalHome);
  });

  it("keeps a normal profile when the app sits directly under the user's home", () => {
    fs.mkdirSync(normalHome, { recursive: true });
    const installedApp = path.join(app.getPath("home"), "lumine");
    fs.mkdirSync(installedApp);
    configureProfile(app, options, installedApp);
    expectProfile(normalHome, defaultUserData);
    assert.deepEqual(fs.readdirSync(normalHome), []);
  });

  it("falls back with both paths if an Electron directory blocks the portable profile", () => {
    markPortable();
    fs.mkdirSync(portableHome);
    const collision = path.join(portableHome, "electronUserData");
    fs.writeFileSync(collision, "keep");
    assert.equal(configureProfile(app, options, appDirectory), false);
    expectProfile(normalHome, defaultUserData);
    assert.deepEqual(fs.readdirSync(portableHome), ["electronUserData"]);
    assert.equal(fs.readFileSync(collision, "utf8"), "keep");
  });

  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    it("falls back with both paths when the portable home is read-only", () => {
      markPortable();
      fs.mkdirSync(portableHome, { mode: 0o555 });
      try {
        configureProfile(app, options, appDirectory);
        expectProfile(normalHome, defaultUserData);
        assert.deepEqual(fs.readdirSync(portableHome), []);
      } finally {
        fs.chmodSync(portableHome, 0o755);
      }
    });
  }

  it("uses an explicit Lumine home and creates its own Electron profile", () => {
    markPortable();
    const home = path.join(root, "explicit");
    process.env.LUMINE_HOME = home;
    assert.equal(configureProfile(app, options, appDirectory), false);
    expectProfile(home);
    assert.equal(fs.existsSync(path.join(home, "init.js")), true);
    assert.equal(fs.existsSync(portableHome), false);
  });

  it("recognizes the portable home inherited by a relaunched process", () => {
    markPortable();
    process.env.LUMINE_HOME = portableHome;
    assert.equal(configureProfile(app, options, appDirectory), true);
    expectProfile(portableHome);
  });

  it("honors an explicit Electron override alongside a portable Lumine home", () => {
    markPortable();
    const userDataDir = path.join(root, "explicit-electron");
    configureProfile(app, { ...options, userDataDir }, appDirectory);
    expectProfile(portableHome, userDataDir);
    assert.equal(fs.statSync(userDataDir).isDirectory(), true);
    assert.equal(fs.existsSync(path.join(portableHome, "electronUserData")), false);
  });

  it("honors both explicit paths without activating a marked portable profile", () => {
    markPortable();
    const home = path.join(root, "explicit");
    const userDataDir = path.join(home, "browser-profile");
    process.env.LUMINE_HOME = home;
    configureProfile(app, { ...options, userDataDir }, appDirectory);
    expectProfile(home, userDataDir);
    assert.equal(fs.existsSync(path.join(home, "init.js")), true);
    assert.equal(fs.existsSync(path.join(home, "electronUserData")), false);
    assert.equal(fs.existsSync(portableHome), false);
  });
});
