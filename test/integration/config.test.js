const { describe, beforeEach, it, afterEach } = require("node:test");

const assert = require("node:assert/strict");
describe("Config", () => {
  beforeEach((t) => {
    lumine.config.settingsLoaded = true;
    t.mock.method(lumine.config, "save", () => {});
  });
  afterEach(() => lumine.config.requestSave.cancel());
  it("makes reusing open files across panes an opt-in core setting", () => {
    assert.equal(lumine.config.get("core.reuseOpenFilesAcrossPanes"), false);
    lumine.config.set("core.reuseOpenFilesAcrossPanes", true);
    assert.equal(lumine.config.get("core.reuseOpenFilesAcrossPanes"), true);
    lumine.config.unset("core.reuseOpenFilesAcrossPanes");
    assert.equal(lumine.config.get("core.reuseOpenFilesAcrossPanes"), false);
  });

  describe("project configuration sources", () => {
    afterEach(() => lumine.project.replace(null));
    it(`ignores project-specific settings unless specified in the "sources" option`, () => {
      lumine.config.set("x.y", 1);
      lumine.config.set("u.v", 5);

      lumine.project.replace({
        originPath: "TEST",
        paths: lumine.project.getPaths(),
        config: {
          "*": {
            x: {
              y: 4,
            },
          },
        },
      });

      assert.equal(lumine.config.get("x.y", { sources: [lumine.config.mainSource] }), 1);
      assert.equal(
        lumine.config.get("x.y", {
          sources: [lumine.config.mainSource, lumine.config.projectFile],
        }),
        4,
      );

      assert.equal(lumine.config.get("x.y", { sources: [lumine.config.projectFile] }), 4);

      assert.equal(
        lumine.config.get("u.v", {
          sources: [lumine.config.projectFile],
          excludeSources: [lumine.config.mainSource],
        }),
        undefined,
      );
    });

    it("merges project-specific settings with other settings when the keypath is an object", () => {
      lumine.config.set("x.y", 1);
      lumine.config.set("x.z", "fibrinolysis");

      lumine.project.replace({
        originPath: "TEST",
        paths: lumine.project.getPaths(),
        config: {
          "*": {
            x: {
              y: 4,
            },
          },
        },
      });

      // Project-specific settings work fine, as the spec below shows, when
      // the value being retrieved is a primitive. But until recently, Lumine
      // didn't know what to do if the value being retrieved was an object.
      //
      // Imagine asking for _all_ config settings. The non-project-specific
      // lookup returns everything. The project-specific lookup returns only
      // a few overrides. Lumine needs to _blend_ these two objects, but was
      // previously choosing the project-specific lookup just because it
      // wasn't undefined.

      // Here we demonstrate that it now retrieves an object for the given
      // key path at the normal location and applies a project-specific
      // “patch…”
      assert.deepEqual(lumine.config.get("x"), { y: 4, z: "fibrinolysis" });

      // …without any general settings leaking into the project config.
      assert.equal(lumine.config.projectSettings.x.z, undefined);
    });

    it("ignores the project-specific source when 'excludeSources' tells it to", () => {
      lumine.config.set("x.y", 1);

      lumine.project.replace({
        originPath: "TEST",
        paths: lumine.project.getPaths(),
        config: {
          "*": {
            x: {
              y: 4,
            },
          },
        },
      });

      assert.equal(lumine.config.get("x.y"), 4);
      assert.equal(lumine.config.get("x.y", { excludeSources: [lumine.config.projectFile] }), 1);
    });
  });
});
