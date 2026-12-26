"use strict";
const { beforeEach, afterEach } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

function openFixtureDirectory() {
  lumine.project.setPaths([path.resolve(__dirname, "../../spec/fixtures/dir")]);
}

function useStoredLocations() {
  let previous;
  beforeEach(async () => {
    previous = lumine.workspace.enablePersistence;
    await lumine.workspace.itemLocationStore.clear();
    lumine.workspace.enablePersistence = true;
  });
  afterEach(async () => {
    lumine.workspace.enablePersistence = previous;
    await lumine.workspace.itemLocationStore.clear();
  });
}

function temporaryDirectory(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function temporaryFile(t) {
  const file = path.join(temporaryDirectory(t, "workspace-"), "sample.txt");
  fs.writeFileSync(file, "");
  return file;
}
module.exports = { openFixtureDirectory, useStoredLocations, temporaryDirectory, temporaryFile };
