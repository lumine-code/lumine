const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function assertWritable(directory) {
  const probe = path.join(directory, `.lumine-write-${randomUUID()}`);
  // An exclusive open must succeed before we can remove our probe.
  const fd = fs.openSync(probe, "wx", 0o600);
  try {
    fs.closeSync(fd);
  } finally {
    fs.unlinkSync(probe);
  }
}

function prepareDirectory(directory) {
  const created = fs.mkdirSync(directory, { recursive: true }) !== undefined;
  assertWritable(directory);
  return created;
}

function getAppDirectory() {
  if (process.platform === "darwin") {
    const app = process.execPath.match(/^.*?\.app(?=[/\\])/);
    if (app) return app[0];
  }
  return path.dirname(process.execPath);
}

function findPortableHome(appDirectory, normalHome) {
  const marked = fs.existsSync(path.join(appDirectory, ".lumine-portable"));
  const home = path.resolve(appDirectory, marked ? "." : "..", ".lumine");
  if (path.relative(normalHome, home) === "") return;
  if (marked || fs.existsSync(home)) return home;
}

function preparePortableProfile(home, userDataOverride) {
  const userData = userDataOverride ?? path.join(home, "electronUserData");
  try {
    const created = prepareDirectory(home);
    if (!userDataOverride) prepareDirectory(userData);
    return { home, userData, created };
  } catch (error) {
    console.warn(`Cannot use portable Lumine profile "${home}": ${error.message}`);
  }
}

function copyConfigDirectory(source, destination) {
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(to, { recursive: true });
      copyConfigDirectory(from, to);
    } else {
      try {
        fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
  }
}

function copyDefaultConfig(resourcePath, home) {
  const template = path.join(resourcePath, "dot-lumine");
  if (fs.existsSync(template)) copyConfigDirectory(template, home);
}

function seedUserConfig(resourcePath, home = process.env.LUMINE_HOME) {
  if (fs.mkdirSync(home, { recursive: true }) !== undefined) {
    copyDefaultConfig(resourcePath, home);
  }
}

function configureProfile(
  app,
  { resourcePath, userDataDir, packageCommand },
  appDirectory = getAppDirectory(),
) {
  const homeOverride = process.env.LUMINE_HOME;
  const userDataOverride = userDataDir == null ? undefined : path.resolve(userDataDir);
  const normalHome = path.join(app.getPath("home"), ".lumine");
  const portableHome = findPortableHome(appDirectory, normalHome);
  const portable =
    !homeOverride && portableHome
      ? preparePortableProfile(portableHome, userDataOverride)
      : undefined;
  const home = portable?.home ?? (homeOverride ? path.resolve(homeOverride) : normalHome);
  let userData = portable?.userData ?? userDataOverride;

  if (portable?.created || (homeOverride && prepareDirectory(home))) {
    copyDefaultConfig(resourcePath, home);
  } else if (!portable && !homeOverride && (!packageCommand || userDataOverride)) {
    seedUserConfig(resourcePath, home);
  }

  if (userDataOverride) {
    prepareDirectory(userDataOverride);
  } else if (!portable) {
    const localUserData = path.join(home, "electronUserData");
    if (homeOverride) {
      prepareDirectory(localUserData);
      userData = localUserData;
    } else if (fs.existsSync(localUserData)) {
      try {
        assertWritable(localUserData);
        userData = localUserData;
      } catch (error) {
        console.warn(`Cannot use Electron user data "${localUserData}": ${error.message}`);
      }
    }
  }

  if (userData) {
    app.setPath("userData", userData);
    app.setPath("sessionData", userData);
  }
  process.env.LUMINE_HOME = home;
  // Electron relaunch inherits the resolved home from the original process.
  return portableHome != null && path.relative(home, portableHome) === "";
}

module.exports = { configureProfile, seedUserConfig };
