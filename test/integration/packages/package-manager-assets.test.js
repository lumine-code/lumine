const { describe, beforeEach, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const fs = require("@lumine-code/fs-plus");
const { buildKeydownEvent } = require("../../../src/commands/keymaps/keymap-extensions");

describe("PackageManager", () => {
  function createTestElement(className) {
    const element = document.createElement("div");
    element.className = className;
    return element;
  }

  function bindingsFor(target) {
    return lumine.keymaps.findKeyBindings({ keystrokes: "ctrl-z", target });
  }
  describe("::activatePackage(id)", () => {
    describe("keymap loading", () => {
      describe("when the metadata does not contain a 'keymaps' manifest", () => {
        it("loads all supported object files in the keymaps directory", async () => {
          const element1 = createTestElement("test-1");
          const element2 = createTestElement("test-2");
          const element3 = createTestElement("test-3");
          assert.equal(bindingsFor(element1).length, 0);
          assert.equal(bindingsFor(element2).length, 0);
          assert.equal(bindingsFor(element3).length, 0);

          await lumine.packages.activatePackage("package-with-keymaps");
          assert.equal(bindingsFor(element1)[0].command, "test-1");
          assert.equal(bindingsFor(element2)[0].command, "test-2");
          assert.equal(bindingsFor(element3).length, 0);
        });
      });

      describe("when the metadata contains a 'keymaps' manifest", () => {
        it("loads only the keymaps specified by the manifest, in the specified order", async () => {
          const element1 = createTestElement("test-1");
          const element3 = createTestElement("test-3");
          assert.equal(bindingsFor(element1).length, 0);

          await lumine.packages.activatePackage("package-with-keymaps-manifest");
          assert.equal(bindingsFor(element1)[0].command, "keymap-1");
          assert.equal(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-n",
              target: element1,
            })[0].command,
            "keymap-2",
          );
          assert.equal(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-y",
              target: element3,
            }).length,
            0,
          );
        });
      });

      describe("when the keymap file is empty", () => {
        it("does not throw an error on activation", async () => {
          await lumine.packages.activatePackage("package-with-empty-keymap");
          assert.equal(lumine.packages.isPackageActive("package-with-empty-keymap"), true);
        });
      });

      describe("when the package's keymaps have been disabled", () => {
        it("does not add the keymaps", async () => {
          const element1 = createTestElement("test-1");
          assert.equal(bindingsFor(element1).length, 0);

          lumine.config.set("core.packagesWithKeymapsDisabled", ["package-with-keymaps-manifest"]);
          await lumine.packages.activatePackage("package-with-keymaps-manifest");
          assert.equal(bindingsFor(element1).length, 0);
        });
      });

      describe("when setting core.packagesWithKeymapsDisabled", () => {
        it("ignores package names in the array that aren't loaded", () => {
          lumine.packages.observePackagesWithKeymapsDisabled();

          assert.doesNotThrow(() =>
            lumine.config.set("core.packagesWithKeymapsDisabled", ["package-does-not-exist"]),
          );
          assert.doesNotThrow(() => lumine.config.set("core.packagesWithKeymapsDisabled", []));
        });
      });

      describe("when the package's keymaps are disabled and re-enabled after it is activated", () => {
        it("removes and re-adds the keymaps", async (t) => {
          const element1 = createTestElement("test-1");
          lumine.config.set("core.packagesWithKeymapsDisabled", []);
          lumine.packages.observePackagesWithKeymapsDisabled();
          assert.equal(lumine.config.transactDepth, 0);

          const pack = await lumine.packages.activatePackage("package-with-keymaps-manifest");
          t.mock.method(pack, "deactivateKeymaps");

          lumine.config.set("core.packagesWithKeymapsDisabled", ["package-with-keymaps-manifest"]);
          assert.notEqual(pack.deactivateKeymaps.mock.callCount(), 0);
          assert.equal(bindingsFor(element1).length, 0);

          lumine.config.set("core.packagesWithKeymapsDisabled", []);
          assert.equal(bindingsFor(element1)[0].command, "keymap-1");
        });
      });

      describe("when the package is de-activated and re-activated", () => {
        let element, events, userKeymapPath;

        beforeEach((t) => {
          userKeymapPath = path.join(
            globalThis.createTempDirectory("keymaps-"),
            "user-keymaps.json",
          );
          t.mock.method(lumine.keymaps, "getUserKeymapPath", () => userKeymapPath);

          element = createTestElement("test-1");
          globalThis.attachToDOM(element);

          events = [];
          element.addEventListener("user-command", (e) => events.push(e));
          element.addEventListener("test-1", (e) => events.push(e));
        });

        afterEach(() => {
          element.remove();

          // Avoid leaking user keymap subscription
          lumine.keymaps.watchSubscriptions[userKeymapPath].dispose();
          delete lumine.keymaps.watchSubscriptions[userKeymapPath];
        });

        it("doesn't override user-defined keymaps", async () => {
          fs.writeFileSync(userKeymapPath, `{ ".test-1": { "ctrl-z": "user-command" } }`);
          lumine.keymaps.loadUserKeymap();

          await lumine.packages.activatePackage("package-with-keymaps");
          lumine.keymaps.handleKeyboardEvent(
            buildKeydownEvent("z", { ctrl: true, target: element }),
          );
          assert.equal(events.length, 1);
          assert.equal(events[0].type, "user-command");

          await lumine.packages.deactivatePackage("package-with-keymaps");
          await lumine.packages.activatePackage("package-with-keymaps");
          lumine.keymaps.handleKeyboardEvent(
            buildKeydownEvent("z", { ctrl: true, target: element }),
          );
          assert.equal(events.length, 2);
          assert.equal(events[1].type, "user-command");
        });
      });
    });

    describe("menu loading", () => {
      beforeEach(() => {
        lumine.contextMenu.definitions = [];
        lumine.menu.template = [];
      });

      describe("when the metadata does not contain a 'menus' manifest", () => {
        it("loads all supported object files in the menus directory", async () => {
          const element = createTestElement("test-1");
          assert.deepEqual(lumine.contextMenu.templateForElement(element), []);

          await lumine.packages.activatePackage("package-with-menus");
          assert.equal(lumine.menu.template.length, 2);
          assert.equal(lumine.menu.template[0].label, "Second to Last");
          assert.equal(lumine.menu.template[1].label, "Last");
          assert.equal(lumine.contextMenu.templateForElement(element)[0].label, "Menu item 1");
          assert.equal(lumine.contextMenu.templateForElement(element)[1].label, "Menu item 2");
          assert.equal(lumine.contextMenu.templateForElement(element)[2].label, "Menu item 3");
        });
      });

      describe("when the metadata contains a 'menus' manifest", () => {
        it("loads only the menus specified by the manifest, in the specified order", async () => {
          const element = createTestElement("test-1");
          assert.deepEqual(lumine.contextMenu.templateForElement(element), []);

          await lumine.packages.activatePackage("package-with-menus-manifest");
          assert.equal(lumine.menu.template[0].label, "Second to Last");
          assert.equal(lumine.menu.template[1].label, "Last");
          assert.equal(lumine.contextMenu.templateForElement(element)[0].label, "Menu item 2");
          assert.equal(lumine.contextMenu.templateForElement(element)[1].label, "Menu item 1");
          assert.equal(lumine.contextMenu.templateForElement(element)[2], undefined);
        });
      });

      describe("when the menu file is empty", () => {
        it("does not throw an error on activation", async () => {
          await lumine.packages.activatePackage("package-with-empty-menu");
          assert.equal(lumine.packages.isPackageActive("package-with-empty-menu"), true);
        });
      });
    });

    describe("stylesheet loading", () => {
      describe("when the metadata contains a 'styleSheets' manifest", () => {
        it("loads style sheets from the styles directory as specified by the manifest", async () => {
          const one =
            require.resolve("../../../spec/fixtures/packages/package-with-style-sheets-manifest/styles/1.css");
          const two =
            require.resolve("../../../spec/fixtures/packages/package-with-style-sheets-manifest/styles/2.css");
          const three =
            require.resolve("../../../spec/fixtures/packages/package-with-style-sheets-manifest/styles/3.css");

          assert.equal(lumine.themes.stylesheetElementForId(one), null);
          assert.equal(lumine.themes.stylesheetElementForId(two), null);
          assert.equal(lumine.themes.stylesheetElementForId(three), null);

          await lumine.packages.activatePackage("package-with-style-sheets-manifest");
          assert.notEqual(lumine.themes.stylesheetElementForId(one), null);
          assert.notEqual(lumine.themes.stylesheetElementForId(two), null);
          assert.equal(lumine.themes.stylesheetElementForId(three), null);
          assert.equal(getComputedStyle(document.querySelector("#test-content")).fontSize, "1px");
        });
      });

      describe("when the metadata does not contain a 'styleSheets' manifest", () => {
        it("loads all style sheets from the styles directory", async () => {
          const one =
            require.resolve("../../../spec/fixtures/packages/package-with-styles/styles/1.css");
          const two =
            require.resolve("../../../spec/fixtures/packages/package-with-styles/styles/2.css");
          const three =
            require.resolve("../../../spec/fixtures/packages/package-with-styles/styles/3.test-context.css");
          const four =
            require.resolve("../../../spec/fixtures/packages/package-with-styles/styles/4.css");

          assert.equal(lumine.themes.stylesheetElementForId(one), null);
          assert.equal(lumine.themes.stylesheetElementForId(two), null);
          assert.equal(lumine.themes.stylesheetElementForId(three), null);
          assert.equal(lumine.themes.stylesheetElementForId(four), null);

          await lumine.packages.activatePackage("package-with-styles");
          assert.notEqual(lumine.themes.stylesheetElementForId(one), null);
          assert.notEqual(lumine.themes.stylesheetElementForId(two), null);
          assert.notEqual(lumine.themes.stylesheetElementForId(three), null);
          assert.notEqual(lumine.themes.stylesheetElementForId(four), null);
          assert.equal(getComputedStyle(document.querySelector("#test-content")).fontSize, "3px");
        });
      });

      it("assigns the stylesheet's context based on the filename", async () => {
        await lumine.packages.activatePackage("package-with-styles");

        let count = 0;
        for (let styleElement of lumine.styles.getStyleElements()) {
          if (styleElement.sourcePath.match(/1.css/)) {
            assert.equal(styleElement.context, undefined);
            count++;
          }

          if (styleElement.sourcePath.match(/2.css/)) {
            assert.equal(styleElement.context, undefined);
            count++;
          }

          if (styleElement.sourcePath.match(/3.test-context.css/)) {
            assert.equal(styleElement.context, "test-context");
            count++;
          }

          if (styleElement.sourcePath.match(/4.css/)) {
            assert.equal(styleElement.context, undefined);
            count++;
          }
        }

        assert.equal(count, 4);
      });
    });

    describe("grammar loading", () => {
      it("loads the package's grammars", async () => {
        const pack = await lumine.packages.activatePackage("package-with-grammars");
        await pack.grammarsPromise;
        assert.equal(lumine.grammars.selectGrammar("a.alot").name, "Alot");
        assert.equal(lumine.grammars.selectGrammar("a.alittle").name, "Alittle");
      });

      it("loads any tree-sitter grammars defined in the package", async () => {
        const pack = await lumine.packages.activatePackage("package-with-tree-sitter-grammar");
        await pack.grammarsPromise;
        const grammar = lumine.grammars.selectGrammar("test.somelang");
        assert.equal(grammar.name, "Some Language");
        await grammar.getQuery("highlightsQuery");
        assert.equal(grammar.highlightsQuery.includes("(empty)"), true);
      });
    });

    describe("scoped-property loading", () => {
      it("loads the scoped properties", async () => {
        const pack = await lumine.packages.activatePackage("package-with-settings");
        await pack.settingsPromise;
        assert.equal(
          lumine.config.get("editor.commentStart", {
            scope: [".source.omg"],
          }),
          "//",
        );
        assert.equal(
          lumine.config.get("editor.commentEnd", {
            scope: [".source.omg"],
          }),
          "*/",
        );
        assert.equal(
          lumine.config.get("editor.commentStart", {
            scope: [".source.wow"],
          }),
          "//",
        );
      });
    });

    describe("URI handler registration", () => {
      it("registers the package's specified URI handler", async (t) => {
        const uri = "lumine://package-with-uri-handler/some/url?with=args";
        const mod = require("../../../spec/fixtures/packages/package-with-uri-handler");
        t.mock.method(mod, "handleURI", () => {});
        t.mock.method(lumine.packages, "hasLoadedInitialPackages", () => true);
        await lumine.packages.startPackage("package-with-uri-handler");
        await lumine.uriHandlers.handleURI(uri);
        assert.ok(
          mod.handleURI.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [
              {
                protocol: "lumine:",
                slashes: true,
                auth: null,
                host: "package-with-uri-handler",
                port: null,
                hostname: "package-with-uri-handler",
                hash: null,
                search: "?with=args",
                // Like legacy `url.parse(uri, true)`, `query` has a null prototype.
                query: Object.assign(Object.create(null), { with: "args" }),
                pathname: "/some/url",
                path: "/some/url?with=args",
                href: uri,
              },
              uri,
            ]),
          ),
        );
      });

      it("re-registers the URI proxy after deactivate and direct reactivation", async (t) => {
        const uri = "lumine://package-with-uri-handler/again";
        const mod = require("../../../spec/fixtures/packages/package-with-uri-handler");
        t.mock.method(mod, "handleURI", () => {});

        await lumine.packages.startPackage("package-with-uri-handler");
        await lumine.uriHandlers.handleURI(uri);
        await lumine.packages.deactivatePackage("package-with-uri-handler");
        assert.equal(lumine.uriHandlers.registrations.has("package-with-uri-handler"), false);

        await lumine.packages.startPackage("package-with-uri-handler");
        assert.equal(lumine.uriHandlers.registrations.has("package-with-uri-handler"), true);
        await lumine.uriHandlers.handleURI(uri);
        assert.equal(mod.handleURI.mock.callCount(), 2);
      });
    });
  });
});
