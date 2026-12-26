const Project = require("../../src/project/project");
const RepositoryRegistry = require("../../src/git/repository-registry");
const { afterEach } = require("node:test");
const completeCleanup = require("../../src/base/complete-cleanup");

// Release detached projects before the renderer checks its watcher handles.
function useProjectFactory() {
  const cleanups = [];
  afterEach(() => completeCleanup(cleanups.splice(0), "Unable to release detached projects"));
  return function buildProject(options = {}) {
    const repositoryRegistry = new RepositoryRegistry({
      config: lumine.config,
      notificationManager: lumine.notifications,
    });
    let project;
    cleanups.push(() => {
      try {
        if (project?.isAlive()) project.destroy();
      } finally {
        repositoryRegistry.destroy();
      }
    });
    project = new Project({
      notificationManager: lumine.notifications,
      packageManager: lumine.packages,
      grammarRegistry: lumine.grammars,
      ...options,
      repositoryRegistry,
    });
    return project;
  };
}

function useFixtureDirectory() {
  const directory = lumine.project.getDirectories()[0];
  lumine.project.setPaths(directory ? [directory.resolve("dir")] : []);
}

module.exports = { useProjectFactory, useFixtureDirectory };
