const { describe, beforeEach, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const temp = require("@lumine-code/fs-temp").track();
const fs = require("@lumine-code/fs-plus");

describe("PackageManager", () => {
  describe("::enablePackage(id) and ::disablePackage(id)", () => {
    describe("with packages", () => {
      it("enables a disabled package", async () => {
        const packageName = "package-with-main";
        lumine.config.pushAtKeyPath("core.disabledPackages", packageName);
        lumine.packages.observeDisabledPackages();
        assert.equal(lumine.config.transactDepth, 0);
        assert.ok(lumine.config.get("core.disabledPackages").includes(packageName));

        const pack = await lumine.packages.enablePackage(packageName);

        assert.ok(lumine.packages.getLoadedPackages().includes(pack));
        assert.ok(lumine.packages.getActivePackages().includes(pack));
        assert.ok(!lumine.config.get("core.disabledPackages").includes(packageName));
      });

      it("disables an enabled package", async () => {
        const packageName = "package-with-main";
        const pack = await lumine.packages.activatePackage(packageName);

        lumine.packages.observeDisabledPackages();
        assert.ok(!lumine.config.get("core.disabledPackages").includes(packageName));
        await lumine.packages.disablePackage(packageName);

        assert.ok(!lumine.packages.getActivePackages().includes(pack));
        assert.ok(lumine.config.get("core.disabledPackages").includes(packageName));
      });

      it("returns null if the package cannot be loaded", async (t) => {
        t.mock.method(console, "warn", () => {});
        assert.equal(await lumine.packages.enablePackage("this-doesnt-exist"), null);
        assert.equal(console.warn.mock.callCount(), 1);
      });

      it("does not disable an already disabled package", async () => {
        const packageName = "package-with-main";
        lumine.config.pushAtKeyPath("core.disabledPackages", packageName);
        lumine.packages.observeDisabledPackages();
        assert.ok(lumine.config.get("core.disabledPackages").includes(packageName));

        await lumine.packages.disablePackage(packageName);
        const packagesDisabled = lumine.config
          .get("core.disabledPackages")
          .filter((pack) => pack === packageName);
        assert.deepEqual(packagesDisabled.length, 1);
      });
    });

    describe("with themes", () => {
      beforeEach(async () => {
        await lumine.themes.activateThemes();
      });
      afterEach(async () => {
        await lumine.themes.deactivateThemes();
      });

      it("enables and disables a theme", async () => {
        const packageName = "theme-with-package-file";
        assert.ok(!lumine.config.get(lumine.themes.getActiveThemesKeyPath()).includes(packageName));
        assert.ok(!lumine.config.get("core.disabledPackages").includes(packageName));

        const pack = await lumine.packages.enablePackage(packageName);
        assert.equal(lumine.packages.isPackageActive(packageName), true);
        assert.ok(lumine.config.get(lumine.themes.getActiveThemesKeyPath()).includes(packageName));
        assert.ok(!lumine.config.get("core.disabledPackages").includes(packageName));

        await lumine.packages.disablePackage(packageName);

        assert.ok(!lumine.packages.getActivePackages().includes(pack));
        assert.ok(!lumine.config.get(lumine.themes.getActiveThemesKeyPath()).includes(packageName));
        assert.ok(!lumine.config.get("core.disabledPackages").includes(packageName));
      });
    });
  });

  describe("::getAvailablePackageNames", () => {
    it("detects a symlinked package", () => {
      const packageSymLinkedSource = path.join(
        __dirname,
        "../../spec/fixtures",
        "packages",
        "folder",
        "package-symlinked",
      );
      const directory = fs.mkdtempSync(path.join(lumine.getConfigDirPath(), "package-link-"));
      const destination = path.join(directory, "package-symlinked");
      // The fixture must be a real directory: a junction to a missing target is
      // not enumerated, so without this the symptom is an unexplained empty
      // result rather than the missing fixture.
      assert.equal(
        fs.isDirectorySync(packageSymLinkedSource),
        true,
        `the ${path.basename(packageSymLinkedSource)} fixture is missing from the checkout`,
      );

      // A Windows junction needs no elevation or Developer Mode.
      fs.symlinkSync(packageSymLinkedSource, destination, "junction");
      const manager = lumine.packages;
      manager.packageDirPaths.unshift(directory);
      try {
        manager.refreshPackageIndex();
        const availablePackages = lumine.packages.getAvailablePackageNames();
        assert.equal(availablePackages.includes("package-symlinked"), true);
      } finally {
        manager.packageDirPaths.shift();
        // Unlink only the fixture reference, never its target.
        if (process.platform === "win32") fs.rmdirSync(destination);
        else fs.unlinkSync(destination);
        manager.refreshPackageIndex();
      }
      assert.equal(fs.isDirectorySync(packageSymLinkedSource), true);
    });
  });

  describe("package identity and shadowing", () => {
    let packagesDirPath;

    beforeEach(() => {
      packagesDirPath = fs.realpathSync(temp.mkdirSync("lumine-package-identity-"));
      // Ahead of every other directory, so these fixtures decide the outcome.
      lumine.packages.packageDirPaths.unshift(packagesDirPath);
      lumine.packages.refreshPackageIndex();
    });

    afterEach(() => {
      const index = lumine.packages.packageDirPaths.indexOf(packagesDirPath);
      if (index > -1) lumine.packages.packageDirPaths.splice(index, 1);
      lumine.packages.refreshPackageIndex();
      fs.removeSync(packagesDirPath);
    });

    function writePackage(dirname, metadata, directory = packagesDirPath) {
      const packagePath = path.join(directory, dirname);
      fs.makeTreeSync(packagePath);
      fs.writeFileSync(
        path.join(packagePath, "package.json"),
        `${JSON.stringify(metadata, null, 2)}\n`,
      );
      lumine.packages.refreshPackageIndex();
      return packagePath;
    }

    it("resolves an explicit cwd-relative package directory to an absolute loadable path", async () => {
      const cwd = fs.realpathSync(process.cwd());
      const directory = fs.mkdtempSync(path.join(cwd, "cwd-relative-package-"));
      const relative = path.basename(directory);
      fs.writeFileSync(
        path.join(directory, "package.json"),
        JSON.stringify({
          name: relative,
          version: "1.0.0",
          main: "main.js",
          engines: { lumine: "^1.0.0" },
        }),
      );
      fs.writeFileSync(path.join(directory, "main.js"), "module.exports = { value: 42 };");
      const removeFixture = () => {
        if (
          path.dirname(directory) !== cwd ||
          !path.basename(directory).startsWith("cwd-relative-package-")
        )
          throw new Error("Unexpected cwd-relative package fixture path");
        fs.removeSync(directory);
      };
      try {
        assert.equal(lumine.packages.resolvePackagePath(relative), directory);
        assert.equal(lumine.packages.inventory.describePackagePath(relative).path, directory);
        const pack = await lumine.packages.activatePackage(relative);
        assert.equal(pack.path, directory);
        assert.equal(pack.mainModule.value, 42);
      } finally {
        if (lumine.packages.getLoadedPackage(relative))
          await lumine.packages.unloadPackage(relative);
        removeFixture();
      }
    });

    it("identifies a package by its manifest name, not by its directory", async () => {
      const packagePath = writePackage("some-checkout", { name: "renamed-package" });

      assert.ok(lumine.packages.getAvailablePackageNames().includes("renamed-package"));
      assert.ok(!lumine.packages.getAvailablePackageNames().includes("some-checkout"));
      assert.equal(lumine.packages.resolvePackagePath("renamed-package"), packagePath);
      assert.equal(lumine.packages.resolvePackagePath("some-checkout"), null);

      const pack = lumine.packages.loadPackage("renamed-package");
      assert.equal(pack.name, "renamed-package");
      assert.equal(pack.path, packagePath);
      await lumine.packages.unloadPackage("renamed-package");
    });

    it("falls back to the directory name when the manifest declares none", () => {
      writePackage("nameless-package", { version: "1.0.0" });

      const available = lumine.packages.getAvailablePackage("nameless-package");
      assert.equal(available.name, "nameless-package");
      assert.equal(available.nameSource, "dirname");
    });

    it("loads only the first directory providing a name, and reports the rest", async (t) => {
      const winnerPath = writePackage("aaa-copy", { name: "duplicated-package" });
      const loserPath = writePackage("zzz-copy", { name: "duplicated-package" });
      const disabledName = "package-identity-disabled";
      writePackage(disabledName, { name: disabledName });
      const readRoot = t.mock.method(lumine.packages.inventory, "readPackageRootEntries");

      const winners = lumine.packages
        .getAvailablePackages()
        .filter((pack) => pack.name === "duplicated-package");
      assert.deepEqual(
        winners.map((pack) => pack.path),
        [winnerPath],
      );

      const everyCopy = lumine.packages
        .getAvailablePackages({ includeShadowed: true })
        .filter((pack) => pack.name === "duplicated-package");
      assert.deepEqual(
        everyCopy.map((pack) => pack.path),
        [winnerPath, loserPath],
      );
      assert.deepEqual(
        everyCopy.map((pack) => pack.isWinner),
        [true, false],
      );
      assert.equal(everyCopy[1].shadowedBy.path, winnerPath);
      assert.equal(readRoot.mock.callCount(), 0);

      const disabled = lumine.packages.getAvailablePackage(disabledName);
      assert.equal(lumine.packages.loadAvailablePackage(disabled, new Set([disabledName])), null);
      assert.equal(readRoot.mock.callCount(), 0);

      assert.equal(lumine.packages.loadPackage("duplicated-package").path, winnerPath);
      assert.deepEqual(globalThis.callArgs(readRoot), [[winnerPath, false]]);
      assert.deepEqual(everyCopy[1].packageRootEntries, new Set(["package.json"]));
      await lumine.packages.unloadPackage("duplicated-package");
    });

    it("shares discovery during a lookup batch and only invalidates the edited manifest", (t) => {
      const edited = writePackage("package-identity-edited", { version: "1.0.0" });
      writePackage("package-identity-stable", { version: "1.0.0" });
      const scan = t.mock.method(lumine.packages.inventory, "scanAvailablePackages");
      const index = lumine.packages.getAvailablePackageIndex();
      const stable = lumine.packages.getAvailablePackage("package-identity-stable");
      assert.ok(lumine.packages.getAvailablePackages().includes(stable));
      assert.equal(index.get("package-identity-stable"), stable);
      assert.equal(Object.isFrozen(stable), true);
      assert.equal(scan.mock.callCount(), 1);

      fs.writeFileSync(path.join(edited, "package.json"), JSON.stringify({ version: "2.0.0" }));
      lumine.packages.refreshPackageIndex(edited);
      assert.equal(
        lumine.packages.getAvailablePackage("package-identity-edited").metadata.version,
        "2.0.0",
      );
      assert.equal(
        lumine.packages.getAvailablePackage("package-identity-stable").metadata,
        stable.metadata,
      );
      assert.equal(index.get("package-identity-edited").metadata.version, "1.0.0");
      assert.equal(scan.mock.callCount(), 2);
    });

    it("picks up external directory changes after the current lookup batch", async () => {
      const name = "package-identity-external";
      assert.equal(lumine.packages.getAvailablePackage(name), undefined);
      const external = path.join(packagesDirPath, name);
      fs.makeTreeSync(external);
      fs.writeFileSync(path.join(external, "package.json"), JSON.stringify({ name }));
      await Promise.resolve();
      assert.equal(lumine.packages.getAvailablePackage(name).path, external);
    });

    it("retries background discovery when a package copy changes during the read", async (t) => {
      const oldPath = writePackage("package-identity-old", { name: "indexed-copy" });
      const staleEntries = fs.readdirSync(packagesDirPath, { withFileTypes: true });
      const reading = Promise.withResolvers();
      const release = Promise.withResolvers();
      const read = fs.promises.readdir.bind(fs.promises);
      let reads = 0;
      t.mock.method(fs.promises, "readdir", (directory, options) => {
        if (directory === packagesDirPath && ++reads === 1) {
          reading.resolve();
          return release.promise;
        }
        return read(directory, options);
      });
      const loading = lumine.packages.loadAvailablePackageIndex();
      try {
        await reading.promise;
        const newPath = path.join(packagesDirPath, "package-identity-new");
        fs.renameSync(oldPath, newPath);
        lumine.packages.refreshPackageIndex(oldPath);
        release.resolve(staleEntries);
        const index = await loading;
        assert.equal(index.get("indexed-copy").path, newPath);
        assert.equal(
          index.copies.some((pack) => pack.path === oldPath),
          false,
        );
        assert.equal(reads, 2);
      } finally {
        release.resolve(staleEntries);
        await loading;
      }
    });

    it("prefers a package directory that comes earlier in the search path", () => {
      const otherDirPath = fs.realpathSync(temp.mkdirSync("lumine-package-identity-lower-"));
      lumine.packages.packageDirPaths.push(otherDirPath);
      try {
        writePackage("zzz-higher-priority", { name: "tiered-package" });
        writePackage("aaa-lower-priority", { name: "tiered-package" }, otherDirPath);

        const winner = lumine.packages.getAvailablePackage("tiered-package");
        assert.equal(winner.dirname, "zzz-higher-priority");
      } finally {
        const index = lumine.packages.packageDirPaths.indexOf(otherDirPath);
        if (index > -1) lumine.packages.packageDirPaths.splice(index, 1);
        lumine.packages.refreshPackageIndex();
        fs.removeSync(otherDirPath);
      }
    });

    describe("::reconcilePackage(name)", () => {
      it("loads the copy that takes over when the loaded one is removed", async () => {
        const winnerPath = writePackage("aaa-copy", { name: "duplicated-package" });
        const loserPath = writePackage("zzz-copy", { name: "duplicated-package" });

        assert.equal(lumine.packages.loadPackage("duplicated-package").path, winnerPath);

        fs.removeSync(winnerPath);
        const pack = await lumine.packages.reconcilePackage("duplicated-package");

        assert.equal(pack.path, loserPath);
        assert.equal(lumine.packages.getLoadedPackage("duplicated-package").path, loserPath);
        await lumine.packages.unloadPackage("duplicated-package");
      });

      it("unloads the package when nothing on disk provides its name any more", async () => {
        const packagePath = writePackage("only-copy", { name: "solo-package" });
        assert.equal(lumine.packages.loadPackage("solo-package").path, packagePath);

        fs.removeSync(packagePath);
        assert.equal(await lumine.packages.reconcilePackage("solo-package"), null);
        assert.equal(lumine.packages.isPackageLoaded("solo-package"), false);
      });

      it("keeps the loaded package when it still owns the name", async () => {
        const packagePath = writePackage("only-copy", { name: "solo-package" });
        const loaded = lumine.packages.loadPackage("solo-package");

        assert.equal(await lumine.packages.reconcilePackage("solo-package"), loaded);
        assert.equal(lumine.packages.getLoadedPackage("solo-package").path, packagePath);
        await lumine.packages.unloadPackage("solo-package");
      });
    });
  });
});
