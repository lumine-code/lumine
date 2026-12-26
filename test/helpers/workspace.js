"use strict";
const { beforeEach, afterEach } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const temporaryDirectory = require("./temp-directory");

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

function temporaryFile(t) {
  const file = path.join(temporaryDirectory(t, "workspace-"), "sample.txt");
  fs.writeFileSync(file, "");
  return file;
}
module.exports = { openFixtureDirectory, useStoredLocations, temporaryDirectory, temporaryFile };
