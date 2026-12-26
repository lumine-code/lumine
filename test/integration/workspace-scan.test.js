const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");

const { isEqual } = require("@lumine-code/underscore-plus");
const path = require("node:path");
const platform = require("../../spec/helpers/platform");

const fs = require("@lumine-code/fs-plus");
const { openFixtureDirectory, temporaryDirectory, temporaryFile } = require("../helpers/workspace");

describe("Workspace", () => {
  beforeEach(openFixtureDirectory);

  describe("::scan(regex, options, callback)", () => {
    function scan(regex, options, iterator) {
      return lumine.workspace.scan(regex, { ...options, ripgrep: true }, iterator);
    }

    async function matchingPaths(regex, options = {}) {
      const paths = [];
      await scan(regex, options, ({ filePath }) => paths.push(filePath));
      return paths;
    }

    async function stopWatchingProject(projectPath) {
      const watcherPromise = lumine.project.getWatcherPromise(projectPath).catch(() => null);
      const buffers = lumine.project
        .getBuffers()
        .filter((buffer) => buffer.getPath()?.startsWith(projectPath + path.sep));

      for (const buffer of buffers) buffer.destroy();
      lumine.project.setPaths([]);

      const watcher = await watcherPromise;
      await Promise.all([
        watcher?.getStopPromise?.(),
        ...buffers.map((buffer) => buffer.fileWatcherTeardownPromise),
      ]);
    }

    describe("when called with a regex", () => {
      it("calls the callback with all regex results in all files in the project", async () => {
        const results = [];
        await scan(/(a)+/, { leadingContextLineCount: 1, trailingContextLineCount: 1 }, (result) =>
          results.push(result),
        );

        results.sort((a, b) => a.filePath.localeCompare(b.filePath));

        assert.ok(results.length > 0);
        assert.equal(results[0].filePath, lumine.project.getDirectories()[0].resolve("a"));
        assert.equal(results[0].matches.length, 3);
        assert.ok(
          isEqual(results[0].matches[0], {
            matchText: "aaa",
            lineText: "aaa bbb",
            lineTextOffset: 0,
            range: [
              [0, 0],
              [0, 3],
            ],
            leadingContextLines: [],
            trailingContextLines: ["cc aa cc"],
          }),
        );
      });

      it("works with with escaped literals (like $ and ^)", async () => {
        const results = [];
        await scan(/\$\w+/, { leadingContextLineCount: 1, trailingContextLineCount: 1 }, (result) =>
          results.push(result),
        );

        assert.equal(results.length, 1);
        const { filePath, matches } = results[0];
        assert.equal(filePath, lumine.project.getDirectories()[0].resolve("a"));
        assert.equal(matches.length, 1);
        assert.ok(
          isEqual(matches[0], {
            matchText: "$bill",
            lineText: "dollar$bill",
            lineTextOffset: 0,
            range: [
              [2, 6],
              [2, 11],
            ],
            leadingContextLines: ["cc aa cc"],
            trailingContextLines: [],
          }),
        );
      });

      it("works on evil filenames", async () => {
        lumine.config.set("core.excludeVcsIgnoredPaths", false);
        platform.generateEvilFiles();
        lumine.project.setPaths([path.resolve(__dirname, "../../spec/fixtures", "evil-files")]);
        const paths = [];
        let matches = [];

        await scan(/evil/, {}, (result) => {
          paths.push(result.filePath);
          matches = matches.concat(result.matches);
        });

        // Sort the paths to make the test deterministic.
        paths.sort();

        for (const match of matches) assert.equal(match.matchText, "evil");

        if (platform.isWindows()) {
          assert.equal(paths.length, 3);
          assert.match(paths[0], /a_file_with_utf8.txt$/);
          assert.match(paths[1], /file with spaces.txt$/);
          assert.equal(path.basename(paths[2]), "utfa\u0306.md");
        } else {
          assert.equal(paths.length, 5);
          assert.match(paths[0], /a_file_with_utf8.txt$/);
          assert.match(paths[1], /file with spaces.txt$/);
          assert.match(paths[2], /goddam\nnewlines$/m);
          assert.match(paths[3], /quote".txt$/m);
          assert.equal(path.basename(paths[4]), "utfa\u0306.md");
        }
      });

      it("ignores case if the regex includes the `i` flag", async () => {
        const results = [];
        await scan(/DOLLAR/i, {}, (result) => results.push(result));

        assert.equal(results.length, 1);
      });

      it("decodes multibyte matches split across ripgrep output chunks", async (t) => {
        // A single line far larger than the OS pipe buffer forces ripgrep's JSON
        // output to arrive in multiple stdout chunks; a 3-byte character guarantees a
        // ~64 KB read boundary lands mid-character, which a naive Buffer->string
        // concatenation would decode into U+FFFD.
        const euro = "€"; // 3 bytes in UTF-8
        const line = euro.repeat(100000);
        const dir = temporaryDirectory(t, "ripgrep-utf8-");
        fs.writeFileSync(path.join(dir, "big-utf8.txt"), line + "\n");
        lumine.project.setPaths([dir]);

        const results = [];
        await scan(new RegExp(euro + "+"), {}, (result) => results.push(result));

        assert.equal(results.length, 1);
        const { matches } = results[0];
        assert.equal(matches.length, 1);
        assert.ok(!matches[0].matchText.includes("�"));
        assert.ok(!matches[0].lineText.includes("�"));
        assert.equal(matches[0].matchText.length, line.length);
        assert.equal(matches[0].lineText.length, line.length);
      });

      it("matches end-anchored regexes on CRLF files without leaking `\\r`", async (t) => {
        const dir = temporaryDirectory(t, "ripgrep-crlf-");
        fs.writeFileSync(path.join(dir, "crlf.txt"), "alpha\r\naaa bbb\r\ngamma\r\n");
        lumine.project.setPaths([dir]);

        const results = [];
        // `$` only matches the CRLF line boundary when ripgrep runs with `--crlf`.
        await scan(/bbb$/, { leadingContextLineCount: 1, trailingContextLineCount: 1 }, (result) =>
          results.push(result),
        );

        assert.equal(results.length, 1);
        const { matches } = results[0];
        assert.equal(matches.length, 1);
        assert.equal(matches[0].matchText, "bbb");
        assert.equal(matches[0].lineText, "aaa bbb");
        assert.ok(isEqual(matches[0].leadingContextLines, ["alpha"]));
        assert.ok(isEqual(matches[0].trailingContextLines, ["gamma"]));
        for (const line of [
          matches[0].lineText,
          ...matches[0].leadingContextLines,
          ...matches[0].trailingContextLines,
        ]) {
          assert.ok(!line.includes("\r"));
        }
      });

      it("strips `\\r` from internal rows of multiline CRLF matches", async (t) => {
        const dir = temporaryDirectory(t, "ripgrep-crlf-multiline-");
        fs.writeFileSync(path.join(dir, "crlf-multi.txt"), "one\r\ntwo\r\nthree\r\n");
        lumine.project.setPaths([dir]);

        const results = [];
        await scan(/one\r?\ntwo/, {}, (result) => results.push(result));

        assert.equal(results.length, 1);
        const { matches } = results[0];
        assert.equal(matches.length, 1);
        assert.equal(matches[0].lineText, "one\ntwo");
        assert.ok(!matches[0].lineText.includes("\r"));
      });

      it("returns empty text matches", async () => {
        const results = [];
        await scan(
          /^\s{0}/,
          {
            paths: [`oh-git`],
          },
          (result) => results.push(result),
        );

        assert.equal(results.length, 1);
        const { filePath, matches } = results[0];
        assert.equal(
          filePath,
          lumine.project.getDirectories()[0].resolve(path.join("a-dir", "oh-git")),
        );
        assert.equal(matches.length, 1);
        assert.ok(
          isEqual(matches[0], {
            matchText: "",
            lineText: "bbb aaaa",
            lineTextOffset: 0,
            range: [
              [0, 0],
              [0, 0],
            ],
            leadingContextLines: [],
            trailingContextLines: [],
          }),
        );
      });

      describe("newlines on regexps", () => {
        it("returns multiline results from regexps", async () => {
          const results = [];

          await scan(/first\nsecond/, {}, (result) => results.push(result));

          assert.equal(results.length, 1);
          const { filePath, matches } = results[0];
          assert.equal(
            filePath,
            lumine.project.getDirectories()[0].resolve("file-with-newline-literal"),
          );
          assert.equal(matches.length, 1);
          assert.ok(
            isEqual(matches[0], {
              matchText: "first\nsecond",
              lineText: "first\nsecond\\nthird",
              lineTextOffset: 0,
              range: [
                [3, 0],
                [4, 6],
              ],
              leadingContextLines: [],
              trailingContextLines: [],
            }),
          );
        });

        it("returns correctly the context lines", async () => {
          const results = [];

          await scan(
            /first\nsecond/,
            {
              leadingContextLineCount: 2,
              trailingContextLineCount: 2,
            },
            (result) => results.push(result),
          );

          assert.equal(results.length, 1);
          const { filePath, matches } = results[0];
          assert.equal(
            filePath,
            lumine.project.getDirectories()[0].resolve("file-with-newline-literal"),
          );
          assert.equal(matches.length, 1);
          assert.ok(
            isEqual(matches[0], {
              matchText: "first\nsecond",
              lineText: "first\nsecond\\nthird",
              lineTextOffset: 0,
              range: [
                [3, 0],
                [4, 6],
              ],
              leadingContextLines: ["newline2", "newline3"],
              trailingContextLines: ["newline4", "newline5"],
            }),
          );
        });

        it("returns multiple results from the same line", async () => {
          const results = [];

          await scan(/line\d\nne/, {}, (result) => results.push(result));

          results.sort((a, b) => a.filePath.localeCompare(b.filePath));

          assert.equal(results.length, 1);

          const { filePath, matches } = results[0];
          assert.equal(
            filePath,
            lumine.project.getDirectories()[0].resolve("file-with-newline-literal"),
          );
          assert.equal(matches.length, 3);
          assert.ok(
            isEqual(matches[0], {
              matchText: "line1\nne",
              lineText: "newline1\nnewline2",
              lineTextOffset: 0,
              range: [
                [0, 3],
                [1, 2],
              ],
              leadingContextLines: [],
              trailingContextLines: [],
            }),
          );
          assert.ok(
            isEqual(matches[1], {
              matchText: "line2\nne",
              lineText: "newline2\nnewline3",
              lineTextOffset: 0,
              range: [
                [1, 3],
                [2, 2],
              ],
              leadingContextLines: [],
              trailingContextLines: [],
            }),
          );
          assert.ok(
            isEqual(matches[2], {
              matchText: "line4\nne",
              lineText: "newline4\nnewline5",
              lineTextOffset: 0,
              range: [
                [5, 3],
                [6, 2],
              ],
              leadingContextLines: [],
              trailingContextLines: [],
            }),
          );
        });

        it("works with escaped newlines", async () => {
          const results = [];

          await scan(/second\\nthird/, {}, (result) => results.push(result));
          assert.equal(results.length, 1);
          const { filePath, matches } = results[0];
          assert.equal(
            filePath,
            lumine.project.getDirectories()[0].resolve("file-with-newline-literal"),
          );
          assert.equal(matches.length, 1);
          assert.ok(
            isEqual(matches[0], {
              matchText: "second\\nthird",
              lineText: "second\\nthird",
              lineTextOffset: 0,
              range: [
                [4, 0],
                [4, 13],
              ],
              leadingContextLines: [],
              trailingContextLines: [],
            }),
          );
        });

        it("matches a regexp ending with a newline", async () => {
          const results = [];

          await scan(/newline3\n/, {}, (result) => results.push(result));
          assert.equal(results.length, 1);
          const { filePath, matches } = results[0];
          assert.equal(
            filePath,
            lumine.project.getDirectories()[0].resolve("file-with-newline-literal"),
          );
          assert.equal(matches.length, 1);
          assert.ok(
            isEqual(matches[0], {
              matchText: "newline3\n",
              lineText: "newline3",
              lineTextOffset: 0,
              range: [
                [2, 0],
                [3, 0],
              ],
              leadingContextLines: [],
              trailingContextLines: [],
            }),
          );
        });
      });
      describe("pcre2 enabled", () => {
        it("supports lookbehind searches", async () => {
          const results = [];

          await scan(/(?<!a)aa\b/, { PCRE2: true }, (result) => results.push(result));

          assert.equal(results.length, 1);
          const { filePath, matches } = results[0];
          assert.equal(filePath, lumine.project.getDirectories()[0].resolve("a"));
          assert.equal(matches.length, 1);
          assert.ok(
            isEqual(matches[0], {
              matchText: "aa",
              lineText: "cc aa cc",
              lineTextOffset: 0,
              range: [
                [1, 3],
                [1, 5],
              ],
              leadingContextLines: [],
              trailingContextLines: [],
            }),
          );
        });
      });

      it("returns results on lines with unicode strings", async () => {
        const results = [];

        await scan(/line with unico/, {}, (result) => results.push(result));
        assert.equal(results.length, 1);
        const { filePath, matches } = results[0];
        assert.equal(filePath, lumine.project.getDirectories()[0].resolve("file-with-unicode"));
        assert.equal(matches.length, 1);
        assert.ok(
          isEqual(matches[0], {
            matchText: "line with unico",
            lineText: "ДДДДДДДДДДДДДДДДДД line with unicode",
            lineTextOffset: 0,
            range: [
              [0, 19],
              [0, 34],
            ],
            leadingContextLines: [],
            trailingContextLines: [],
          }),
        );
      });

      it("returns results on files detected as binary", async () => {
        const results = [];

        await scan(
          /asciiProperty=Foo/,
          {
            trailingContextLineCount: 2,
          },
          (result) => results.push(result),
        );
        assert.equal(results.length, 1);
        const { filePath, matches } = results[0];
        assert.equal(
          filePath,
          lumine.project.getDirectories()[0].resolve("file-detected-as-binary"),
        );
        assert.equal(matches.length, 1);
        assert.ok(
          isEqual(matches[0], {
            matchText: "asciiProperty=Foo",
            lineText: "asciiProperty=Foo",
            lineTextOffset: 0,
            range: [
              [0, 0],
              [0, 17],
            ],
            leadingContextLines: [],
            trailingContextLines: ["utf8Property=Fòò", "latin1Property=F��"],
          }),
        );
      });

      describe("when the core.excludeVcsIgnoredPaths config is used", () => {
        let projectPath;
        let ignoredPath;

        beforeEach((t) => {
          const sourceProjectPath = path.resolve(
            __dirname,
            "../../spec/fixtures",
            "git",
            "working-dir",
          );
          projectPath = temporaryDirectory(t, "lumine");

          fs.cpSync(sourceProjectPath, projectPath, { recursive: true });

          fs.renameSync(path.join(projectPath, "git.git"), path.join(projectPath, ".git"));
          ignoredPath = path.join(projectPath, "ignored.txt");
          fs.writeFileSync(ignoredPath, "this match should not be included");
        });

        afterEach(() => stopWatchingProject(projectPath));

        for (const [title, configured, options, excluded] of [
          ["excludes ignored files when core.excludeVcsIgnoredPaths is true", true, {}, true],
          ["includes ignored files when core.excludeVcsIgnoredPaths is false", false, {}, false],
          [
            "includes ignored files when excludeVcsIgnoredPaths overrides the config",
            true,
            { excludeVcsIgnoredPaths: false },
            false,
          ],
        ]) {
          it(title, async () => {
            lumine.project.setPaths([projectPath]);
            lumine.config.set("core.excludeVcsIgnoredPaths", configured);
            const editor = await lumine.workspace.open(ignoredPath);
            editor.setText(
              excluded
                ? "modified match remains ignored"
                : "modified buffer without the search term",
            );
            const paths = await matchingPaths(/match/, options);
            assert.equal(editor.getFileState(), "modified");
            if (excluded) assert.deepEqual(paths, []);
            else assert.ok(paths.includes(ignoredPath));
          });
        }
        it("includes an explicitly selected ignored directory", async () => {
          const folder = path.join(projectPath, "poop");
          fs.mkdirSync(folder);
          const file = path.join(folder, "whatever.txt");
          fs.writeFileSync(file, "this match should be included");
          lumine.project.setPaths([projectPath]);
          lumine.config.set("core.excludeVcsIgnoredPaths", true);
          const paths = await matchingPaths(/match/, { paths: ["poop"] });
          assert.ok(paths.includes(file));
        });
      });

      describe("when the core.followSymlinks config is used", () => {
        let projectPath;

        beforeEach((t) => {
          const sourceProjectPath = path.resolve(__dirname, "../../spec/fixtures", "dir", "a-dir");
          projectPath = temporaryDirectory(t, "lumine");

          fs.cpSync(sourceProjectPath, projectPath, { recursive: true });

          fs.symlinkSync(
            path.resolve(__dirname, "../../spec/fixtures", "dir", "b"),
            path.join(projectPath, "symlink"),
          );
        });

        afterEach(() => stopWatchingProject(projectPath));

        for (const follow of [true, false]) {
          it(`respects core.followSymlinks = ${follow}`, async () => {
            lumine.project.setPaths([projectPath]);
            lumine.config.set("core.followSymlinks", follow);
            const paths = await matchingPaths(/ccc/);
            if (follow) assert.ok(paths.includes(path.join(projectPath, "symlink")));
            else assert.deepEqual(paths, []);
          });
        }
      });

      describe("when there are hidden files", () => {
        let projectPath;

        beforeEach((t) => {
          const sourceProjectPath = path.resolve(__dirname, "../../spec/fixtures", "dir", "a-dir");
          projectPath = temporaryDirectory(t, "lumine");

          fs.cpSync(sourceProjectPath, projectPath, { recursive: true });

          // This exercises a leading dot, independent of the Windows hidden attribute.
          fs.writeFileSync(path.join(projectPath, ".hidden"), "ccc");
        });
        afterEach(() => stopWatchingProject(projectPath));
        it("searches on hidden files", async () => {
          lumine.project.setPaths([projectPath]);
          const paths = await matchingPaths(/ccc/);
          assert.ok(paths.includes(path.join(projectPath, ".hidden")));
        });
      });

      it("includes only files when a directory filter is specified", async () => {
        const projectPath = path.resolve(__dirname, "../../spec/fixtures/dir");
        lumine.project.setPaths([projectPath]);

        const filePath = path.join(projectPath, "a-dir", "oh-git");

        const paths = [];
        let matches = [];

        await scan(/aaa/, { paths: [`a-dir${path.sep}`] }, (result) => {
          paths.push(result.filePath);
          matches = matches.concat(result.matches);
        });

        assert.equal(paths.length, 1);
        assert.equal(paths[0], filePath);
        assert.equal(matches.length, 1);
      });

      it("applies path globs only to files on disk when matching buffers are modified", async () => {
        const projectPath = path.resolve(__dirname, "../../spec/fixtures", "workspace-scan");
        lumine.project.setPaths([projectPath]);

        const aSample1Editor = await lumine.workspace.open(
          path.join(projectPath, "a-dir", "sample1.js"),
        );
        aSample1Editor.setText(`${aSample1Editor.getText()} smapdi`);
        const bSample1Editor = await lumine.workspace.open(
          path.join(projectPath, "b-dir", "sample1.js"),
        );
        bSample1Editor.setText(`${bSample1Editor.getText()} smapdi`);

        for (const pattern of ["b-dir", "b-dir/*.js", "b-dir/**/*.js"]) {
          for (const [glob, expected] of [
            [pattern, ["b-dir/sample2.js"]],
            ["!" + pattern, []],
          ]) {
            const paths = await matchingPaths(/\bsmapdi\b/, { paths: [glob] });
            assert.deepEqual(
              paths.map((file) => lumine.project.relativize(file).replace(/\\/g, "/")),
              expected,
              glob,
            );
          }
        }
      });

      it("includes files and folders that begin with a '.'", async (t) => {
        const projectPath = temporaryDirectory(t, "lumine-spec-workspace");
        const filePath = path.join(projectPath, ".text");
        fs.writeFileSync(filePath, "match this");
        lumine.project.setPaths([projectPath]);
        const paths = [];
        let matches = [];

        await scan(/match this/, {}, (result) => {
          paths.push(result.filePath);
          matches = matches.concat(result.matches);
        });

        assert.equal(paths.length, 1);
        assert.equal(paths[0], filePath);
        assert.equal(matches.length, 1);
      });

      it("excludes values in core.ignoredNames", async () => {
        const ignoredNames = lumine.config.get("core.ignoredNames");
        lumine.config.set("core.ignoredNames", [...ignoredNames, "a"]);
        const editor = await lumine.workspace.open("a");
        editor.setText("dollar in a modified ignored buffer");
        const paths = await matchingPaths(/dollar/);
        assert.equal(editor.getFileState(), "modified");
        assert.deepEqual(paths, []);
      });
      it("can bypass core.ignoredNames for one search", async () => {
        lumine.config.set("core.ignoredNames", ["a"]);
        const paths = await matchingPaths(/dollar/, { useCoreIgnoredNames: false });
        assert.ok(paths.length > 0);
      });
      it("adds options.ignoredNames to the core list", async () => {
        assert.deepEqual(await matchingPaths(/dollar/, { ignoredNames: ["a"] }), []);
      });

      it("uses the same ignored-name semantics for matching, crawling, and searching", async (t) => {
        const projectPath = temporaryDirectory(t, "ignored-names-differential");
        const relativePaths = [
          "visible.txt",
          "cache/hidden.txt",
          "build/output/bundle.txt",
          "a/build/output/other.txt",
          "node_modules/dep.txt",
        ];
        for (const relativePath of relativePaths) {
          const filePath = path.join(projectPath, relativePath);
          fs.makeTreeSync(path.dirname(filePath));
          fs.writeFileSync(filePath, "ignored names differential\n");
        }
        lumine.project.setPaths([projectPath]);
        lumine.config.set("core.ignoredNames", ["Cache"]);

        const options = {
          // A name equal to the project basename still refers to a component
          // below the root; it must not be treated like a UI path inclusion.
          ignoredNames: ["build/output", path.basename(projectPath)],
          excludeVcsIgnoredPaths: false,
        };
        const matcher = lumine.project.compileIgnoredNames(options.ignoredNames);
        const expected = relativePaths.filter((relativePath) => !matcher.matches(relativePath));

        const crawled = [];
        await lumine.project.crawl({
          ...options,
          didFindPaths: (paths) => crawled.push(...paths),
        });
        const searched = [];
        await scan(/ignored names differential/, options, ({ filePath }) =>
          searched.push(filePath),
        );
        const relative = (paths) =>
          paths.map((filePath) => path.relative(projectPath, filePath).replace(/\\/g, "/")).sort();

        assert.deepEqual(relative(crawled), expected.sort());
        assert.deepEqual(relative(searched), expected.sort());
      });

      it("searches the file on disk instead of its modified buffer", async () => {
        const results = [];
        const editor = await lumine.workspace.open("a");

        editor.setText("Elephant");

        await scan(/dollar|Elephant/, {}, (result) => results.push(result));

        const resultForA = results.find(({ filePath }) => path.basename(filePath) === "a");
        assert.equal(resultForA.matches.length, 1);
        assert.equal(resultForA.matches[0].matchText, "dollar");
        assert.equal(editor.getText(), "Elephant");
      });

      it("ignores buffers outside the project", async (t) => {
        const results = [];
        const editor = await lumine.workspace.open(temporaryFile(t));

        editor.setText("Elephant");

        await scan(/Elephant/, {}, (result) => results.push(result));

        assert.equal(results.length, 0);
      });

      describe("when the project has multiple root directories", () => {
        let dir1;
        let dir2;
        let file1;
        let file2;
        let extraRootBasename;

        beforeEach((t) => {
          dir1 = lumine.project.getPaths()[0];
          file1 = path.join(dir1, "a-dir", "oh-git");

          dir2 = temporaryDirectory(t, "a-second-dir");
          const aDir2 = path.join(dir2, "a-dir");
          file2 = path.join(aDir2, "a-file");
          fs.mkdirSync(aDir2);
          fs.writeFileSync(file2, "ccc aaaa");

          lumine.project.addPath(dir2);
          extraRootBasename = path.basename(dir2);
        });

        it("searches matching files in all of the project's root directories", async () => {
          const resultPaths = [];

          await scan(/aaaa/, {}, ({ filePath }) => resultPaths.push(filePath));

          assert.ok(isEqual(resultPaths.sort(), [file1, file2].sort()));
        });

        it("adds progress from roots handled by the same built-in searcher", async (t) => {
          const resultPaths = [];
          const onPathsSearched = t.mock.fn();

          await scan(/aaaa/, { onPathsSearched }, ({ filePath }) => resultPaths.push(filePath));

          assert.ok(isEqual(resultPaths.sort(), [file1, file2].sort()));
          assert.equal(onPathsSearched.mock.callCount(), 2);
          assert.ok(
            isEqual(
              globalThis.callArgs(onPathsSearched).map(([count]) => count),
              [1, 2],
            ),
          );
        });

        describe("when an inclusion path starts with the basename of a root directory", () => {
          it("interprets the inclusion path as starting from that directory", async () => {
            let resultPaths = [];
            await scan(/aaaa/, { paths: ["dir"] }, ({ filePath }) => {
              if (!resultPaths.includes(filePath)) {
                resultPaths.push(filePath);
              }
            });

            assert.ok(isEqual(resultPaths, [file1]));

            resultPaths = [];
            await scan(/aaaa/, { paths: [path.join("dir", "a-dir")] }, ({ filePath }) => {
              if (!resultPaths.includes(filePath)) {
                resultPaths.push(filePath);
              }
            });

            assert.ok(isEqual(resultPaths, [file1]));

            resultPaths = [];
            await scan(/aaaa/, { paths: [path.basename(dir2)] }, ({ filePath }) => {
              if (!resultPaths.includes(filePath)) {
                resultPaths.push(filePath);
              }
            });

            assert.ok(isEqual(resultPaths, [file2]));

            resultPaths = [];
            await scan(
              /aaaa/,
              { paths: [path.join(path.basename(dir2), "a-dir")] },
              ({ filePath }) => {
                if (!resultPaths.includes(filePath)) {
                  resultPaths.push(filePath);
                }
              },
            );

            assert.ok(isEqual(resultPaths, [file2]));
          });
        });

        describe("when an exclusion path starts with the basename of a root directory", () => {
          it("interprets the exclusion as applying only to that root", async () => {
            let resultPaths = [];
            await scan(/aaaa/, { paths: [`!${extraRootBasename}`] }, ({ filePath }) => {
              if (!resultPaths.includes(filePath)) {
                resultPaths.push(filePath);
              }
            });

            assert.ok(isEqual(resultPaths, [file1]));
          });
        });

        describe("when inclusion paths mix inclusions and exclusions", () => {
          it("filters out a wholesale exclusion of another root", async () => {
            let resultPaths = [];
            await scan(/aaaa/, { paths: ["dir", `!${extraRootBasename}`] }, ({ filePath }) => {
              if (!resultPaths.includes(filePath)) {
                resultPaths.push(filePath);
              }
            });

            assert.ok(isEqual(resultPaths, [file1]));
          });

          it("does not apply an exclusion that targets a different root", async () => {
            let resultPaths = [];
            await scan(/aaaa/, { paths: ["dir", `!${extraRootBasename}/**/*`] }, ({ filePath }) => {
              if (!resultPaths.includes(filePath)) {
                resultPaths.push(filePath);
              }
            });

            assert.ok(isEqual(resultPaths, [file1]));
          });
        });

        describe("when a custom directory searcher is registered", () => {
          let fakeSearch = null;
          let providerRegistration;
          // Function that is invoked once all of the fields on fakeSearch are set.
          let onFakeSearchCreated = null;

          class FakeSearch {
            constructor(options) {
              // Note that hoisting resolve and reject in this way is generally frowned upon.
              this.options = options;
              this.promise = new Promise((resolve, reject) => {
                this.hoistedResolve = resolve;
                this.hoistedReject = reject;
                if (typeof onFakeSearchCreated === "function") {
                  onFakeSearchCreated(this);
                }
              });
            }
            then(...args) {
              return this.promise.then.apply(this.promise, args);
            }
            cancel() {
              this.cancelled = true;
              // According to the spec for a DirectorySearcher, invoking `cancel()` should
              // resolve the thenable rather than reject it.
              this.hoistedResolve();
            }
          }

          beforeEach(() => {
            fakeSearch = null;
            onFakeSearchCreated = null;
            providerRegistration = lumine.packages.serviceHub.provide(
              "workspace.search-provider",
              "1.0.0",
              {
                canSearchDirectory(directory) {
                  return directory.getPath() === dir1;
                },
                search(directory, regex, options) {
                  fakeSearch = new FakeSearch(options);
                  return fakeSearch;
                },
              },
            );
          });

          afterEach(() => {
            return providerRegistration.dispose();
          });

          it("can override the built-in directory searcher on a per-directory basis", async (t) => {
            const foreignFilePath = "ssh://foreign-directory:8080/hello.txt";
            const numPathsSearchedInDir2 = 1;
            const numPathsToPretendToSearchInCustomDirectorySearcher = 10;
            const searchResult = {
              filePath: foreignFilePath,
              matches: [
                {
                  lineText: "Hello world",
                  lineTextOffset: 0,
                  matchText: "Hello",
                  range: [
                    [0, 0],
                    [0, 5],
                  ],
                },
              ],
            };
            onFakeSearchCreated = (fakeSearch) => {
              fakeSearch.options.didMatch(searchResult);
              fakeSearch.options.didSearchPaths(numPathsToPretendToSearchInCustomDirectorySearcher);
              fakeSearch.hoistedResolve();
            };

            const resultPaths = [];
            const onPathsSearched = t.mock.fn();

            await scan(/aaaa/, { onPathsSearched }, ({ filePath }) => resultPaths.push(filePath));

            assert.ok(isEqual(resultPaths.sort(), [foreignFilePath, file2].sort()));
            // onPathsSearched should be called once by each DirectorySearcher. The order is not
            // guaranteed, so we can only verify the total number of paths searched is correct
            // after the second call.
            assert.equal(onPathsSearched.mock.callCount(), 2);
            assert.equal(
              onPathsSearched.mock.calls.at(-1).arguments[0],
              numPathsToPretendToSearchInCustomDirectorySearcher + numPathsSearchedInDir2,
            );
          });

          it("can be cancelled when the object returned by scan() has its cancel() method invoked", async () => {
            const thenable = scan(/aaaa/, {}, () => {});
            let resultOfPromiseSearch;

            assert.equal(fakeSearch.cancelled, undefined);
            thenable.cancel();
            assert.equal(fakeSearch.cancelled, true);

            resultOfPromiseSearch = await thenable;

            assert.equal(resultOfPromiseSearch, "cancelled");
          });

          it("uses the earlier same-directory provider once the most recent one is removed", async (t) => {
            onFakeSearchCreated = (search) => search.hoistedResolve();
            const search = t.mock.fn((_dirs, _regex, options) => new FakeSearch(options));
            const preferred = lumine.packages.serviceHub.provide(
              "workspace.search-provider",
              "1.0.0",
              {
                canSearchDirectory: (directory) => directory.getPath() === dir1,
                search,
              },
            );
            try {
              await scan(/aaaa/, {}, () => {});
              assert.equal(search.mock.callCount(), 1);
              assert.equal(fakeSearch, null);
            } finally {
              preferred.dispose();
            }

            await scan(/aaaa/, {}, () => {});
            assert.equal(search.mock.callCount(), 1);
            assert.notEqual(fakeSearch, null);
          });

          it("will have the side-effect of failing the overall search if it fails", async (t) => {
            // This provider's search should be cancelled when the first provider fails
            let cancelableSearch;
            let fakeSearch2 = null;
            lumine.packages.serviceHub.provide("workspace.search-provider", "1.0.0", {
              canSearchDirectory(directory) {
                return directory.getPath() === dir2;
              },
              search(directory, regex, options) {
                fakeSearch2 = new FakeSearch(options);
                return fakeSearch2;
              },
            });

            let cancelableSearchCatchSpy = t.mock.fn();
            cancelableSearch = scan(/aaaa/, () => {});

            fakeSearch.hoistedReject();

            await cancelableSearch.catch(cancelableSearchCatchSpy);

            await new Promise((resolve) => {
              cancelableSearch.then(null, resolve);
            });

            assert.notEqual(cancelableSearchCatchSpy.mock.callCount(), 0);
            assert.equal(fakeSearch2.cancelled, true);
          });
        });
      });
    });

    describe("leadingContextLineCount and trailingContextLineCount options", () => {
      async function search({ leadingContextLineCount, trailingContextLineCount }) {
        const results = [];
        await scan(/result/, { leadingContextLineCount, trailingContextLineCount }, (result) =>
          results.push(result),
        );

        return {
          leadingContext: results[0].matches.map((result) => result.leadingContextLines),
          trailingContext: results[0].matches.map((result) => result.trailingContextLines),
        };
      }

      const expectedLeadingContext = [
        ["line 1", "line 2", "line 3", "line 4", "line 5"],
        ["line 6", "line 7", "line 8", "line 9", "line 10"],
        ["line 7", "line 8", "line 9", "line 10", "result 2"],
        ["line 10", "result 2", "result 3", "line 11", "line 12"],
      ];
      const expectedTrailingContext = [
        ["line 6", "line 7", "line 8", "line 9", "line 10"],
        ["result 3", "line 11", "line 12", "result 4", "line 13"],
        ["line 11", "line 12", "result 4", "line 13", "line 14"],
        ["line 13", "line 14", "line 15"],
      ];

      it("returns valid contexts no matter how many lines are requested", async () => {
        assert.ok(
          isEqual(await search({}), {
            leadingContext: [[], [], [], []],
            trailingContext: [[], [], [], []],
          }),
        );

        assert.ok(
          isEqual(
            await search({
              leadingContextLineCount: 1,
              trailingContextLineCount: 1,
            }),
            {
              leadingContext: expectedLeadingContext.map((result) => result.slice(-1)),
              trailingContext: expectedTrailingContext.map((result) => result.slice(0, 1)),
            },
          ),
        );

        assert.ok(
          isEqual(
            await search({
              leadingContextLineCount: 2,
              trailingContextLineCount: 2,
            }),
            {
              leadingContext: expectedLeadingContext.map((result) => result.slice(-2)),
              trailingContext: expectedTrailingContext.map((result) => result.slice(0, 2)),
            },
          ),
        );

        assert.ok(
          isEqual(
            await search({
              leadingContextLineCount: 5,
              trailingContextLineCount: 5,
            }),
            {
              leadingContext: expectedLeadingContext.map((result) => result.slice(-5)),
              trailingContext: expectedTrailingContext.map((result) => result.slice(0, 5)),
            },
          ),
        );

        assert.ok(
          isEqual(
            await search({
              leadingContextLineCount: 2,
              trailingContextLineCount: 3,
            }),
            {
              leadingContext: expectedLeadingContext.map((result) => result.slice(-2)),
              trailingContext: expectedTrailingContext.map((result) => result.slice(0, 3)),
            },
          ),
        );
      });
    });

    it("searches both project roots when no paths are given", async (t) => {
      const fixture = path.resolve(__dirname, "../../spec/fixtures/workspace-scan");
      const roots = [
        ["alpha", "a-dir"],
        ["beta", "b-dir"],
      ].map(([name, source]) => {
        const target = path.join(temporaryDirectory(t, "lumine-"), name);
        fs.cpSync(path.join(fixture, source), target, { recursive: true });
        return target;
      });
      lumine.project.setPaths(roots);
      const results = await matchingPaths(/ipsum/, {
        leadingContextLineCount: 1,
        trailingContextLineCount: 1,
      });
      const expected = roots.map((root) => path.join(root, "sample1.js"));
      assert.deepEqual(results.sort(), expected.sort());
    });
  });
});
