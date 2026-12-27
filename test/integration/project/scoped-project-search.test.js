const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("Workspace.scan with a literal directory scope", () => {
  const original = "find this word\n";
  let directory;
  let projectRoot;
  let otherRoot;
  let watchers;

  beforeEach(async () => {
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "scoped-project-search-")),
    );
    // Both roots have the same basename. The identity of the selected root matters.
    projectRoot = path.join(directory, "selected", "project folder");
    otherRoot = path.join(directory, "other", "project folder");
    fs.mkdirSync(projectRoot, { recursive: true });
    fs.mkdirSync(otherRoot, { recursive: true });
    lumine.project.setPaths([otherRoot, projectRoot]);
    watchers = await Promise.all(
      [projectRoot, otherRoot].map((root) => lumine.project.getWatcherPromise(root)),
    );
  });

  afterEach(async () => {
    lumine.project.setPaths([]);
    await Promise.all(watchers.map((watcher) => watcher.closed));
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function writeMatch(root, relativePath) {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, original);
    return filePath;
  }

  function scope(relativePath) {
    return { kind: "literal-directory", rootPath: projectRoot, relativePath };
  }

  async function findPaths(options) {
    const paths = [];
    await lumine.workspace.scan(/word/, options, (result) => paths.push(result.filePath));
    return paths.sort();
  }

  it("searches only the literal subfolder in the selected root", async () => {
    const names = ["has,comma", "{curly}", "!exclamation", "[brackets]", "folder with spaces", "-"];
    if (process.platform !== "win32") names.push("back\\slash");
    for (const name of names) {
      const file = path.join("nested", name, "results", "match.txt");
      writeMatch(projectRoot, file);
      writeMatch(otherRoot, file);
      writeMatch(projectRoot, path.join(name, "match.txt"));
    }

    await Promise.all(
      names.map(async (name) => {
        assert.deepEqual(await findPaths({ pathScope: scope(path.join("nested", name)) }), [
          path.join(projectRoot, "nested", name, "results", "match.txt"),
        ]);
      }),
    );
  });

  it("selects just one root with an empty relative path and keeps manual globs available", async () => {
    const selected = writeMatch(projectRoot, "match.txt");
    const other = writeMatch(otherRoot, "match.txt");
    writeMatch(projectRoot, "excluded.txt");
    writeMatch(otherRoot, "excluded.txt");

    const [glob, negatedGlob, scopedRoot] = await Promise.all([
      findPaths({ paths: ["match*"] }),
      findPaths({ paths: ["*.txt", "!excluded*"] }),
      findPaths({ pathScope: scope(""), paths: ["!**"] }),
    ]);
    assert.deepEqual(glob, [selected, other].sort());
    assert.deepEqual(negatedGlob, [selected, other].sort());
    assert.deepEqual(scopedRoot, [selected, path.join(projectRoot, "excluded.txt")].sort());
  });

  it("filters literal folders independently across roots with the same basename", async () => {
    const first = writeMatch(projectRoot, path.join("first, [folder]", "nested", "match.js"));
    const second = writeMatch(otherRoot, path.join("!second", "match.js"));
    writeMatch(projectRoot, path.join("first, [folder]", "unwanted.txt"));
    writeMatch(otherRoot, path.join("!second", "skip.js"));
    writeMatch(projectRoot, path.join("!second", "match.js"));
    writeMatch(otherRoot, path.join("first, [folder]", "match.js"));
    writeMatch(otherRoot, "outside.js");

    const paths = await findPaths({
      pathScopes: [scope("first, [folder]"), { ...scope("!second"), rootPath: otherRoot }],
      paths: ["**/*.js", "!**/skip.js"],
    });

    assert.deepEqual(paths, [first, second].sort());
  });

  it("reports overlapping literal results once and includes explicitly selected ignored children", async () => {
    const parent = writeMatch(projectRoot, path.join("parent", "match.txt"));
    const child = writeMatch(projectRoot, path.join("parent", "child", "match.txt"));
    const ignored = writeMatch(projectRoot, path.join("parent", "ignored", "match.txt"));
    fs.writeFileSync(path.join(projectRoot, ".ignore"), "parent/ignored/\n");
    const progress = [];

    assert.deepEqual(await findPaths({ pathScope: scope("parent") }), [parent, child].sort());
    assert.deepEqual(
      await findPaths({
        pathScopes: [
          scope("parent"),
          scope(path.join("parent", "child")),
          scope(path.join("parent", ".", "child")),
          scope(path.join("parent", "ignored")),
        ],
        onPathsSearched: (count) => progress.push(count),
      }),
      [parent, child, ignored].sort(),
    );
    assert.deepEqual(progress, [1, 2, 3]);
  });

  it("does not search outside the requested folders when literal scopes are empty or invalid", async () => {
    writeMatch(projectRoot, "outside.txt");
    const selected = writeMatch(otherRoot, path.join("valid", "match.txt"));
    const invalid = [
      scope(path.join("..", "..", "other", path.basename(otherRoot))),
      scope("missing"),
      scope("outside.txt"),
      null,
      { ...scope("valid"), rootPath: path.dirname(otherRoot) },
    ];

    assert.deepEqual(await findPaths({ pathScopes: [], paths: ["**/*.txt"] }), []);
    assert.deepEqual(await findPaths({ pathScopes: invalid, paths: ["**/*.txt"] }), []);
    assert.deepEqual(
      await findPaths({ pathScopes: [...invalid, { ...scope("valid"), rootPath: otherRoot }] }),
      [selected],
    );
  });

  it("returns no matches when the directory or root is gone", async () => {
    writeMatch(projectRoot, "elsewhere.txt");
    writeMatch(otherRoot, "elsewhere.txt");
    const file = writeMatch(projectRoot, path.join("moving", "match.txt"));
    fs.renameSync(path.dirname(file), path.join(projectRoot, "moved"));

    assert.deepEqual(await findPaths({ pathScope: scope("moving") }), []);
    writeMatch(projectRoot, "moving");
    assert.deepEqual(await findPaths({ pathScope: scope("moving") }), []);
    assert.deepEqual(await findPaths({ pathScope: scope(path.join("..", "elsewhere.txt")) }), []);

    lumine.project.removePath(projectRoot);
    assert.deepEqual(await findPaths({ pathScope: scope("") }), []);
  });

  it("honors configured exclusions inside the scope and on its ancestors", async () => {
    const selected = writeMatch(projectRoot, path.join("selected", "match.txt"));
    writeMatch(projectRoot, path.join("selected", "excluded", "match.txt"));
    writeMatch(projectRoot, path.join("selected", "ignored.txt"));
    writeMatch(projectRoot, path.join(".git", "nested", "match.txt"));
    fs.writeFileSync(path.join(projectRoot, ".ignore"), "selected/ignored.txt\n");
    lumine.config.set("core.ignoredNames", ["/selected/excluded"]);

    assert.deepEqual(await findPaths({ pathScope: scope("selected") }), [selected]);
    assert.deepEqual(await findPaths({ pathScope: scope(path.join("selected", "excluded")) }), []);
    assert.deepEqual(await findPaths({ pathScope: scope(path.join(".git", "nested")) }), []);
  });

  it("follows a linked ancestor only when enabled", async () => {
    const link = path.join(projectRoot, "linked");
    writeMatch(otherRoot, path.join("nested", "match.txt"));
    fs.symlinkSync(otherRoot, link, process.platform === "win32" ? "junction" : "dir");
    const pathScope = scope(path.join("linked", "nested"));

    lumine.config.set("core.followSymlinks", false);
    assert.deepEqual(await findPaths({ pathScope }), []);
    lumine.config.set("core.followSymlinks", true);
    assert.deepEqual(await findPaths({ pathScope }), [path.join(link, "nested", "match.txt")]);
  });

  it("keeps matches across roots when following a broken link outside the file glob", async () => {
    const first = writeMatch(projectRoot, "first.ipy");
    const second = writeMatch(otherRoot, "second.ipy");
    writeMatch(projectRoot, "other.py");
    const target = path.join(directory, "removed");
    fs.mkdirSync(target);
    fs.symlinkSync(
      target,
      path.join(projectRoot, "broken.cdb.link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    fs.rmdirSync(target);
    const options = { paths: ["**/*.ipy"], prepareReplacement: true };
    const matches = [];
    const errors = [];
    const collect = (result, error) => {
      if (error) {
        assert.equal(result, null);
        errors.push(error);
      } else matches.push(result.filePath);
    };

    lumine.config.set("core.followSymlinks", true);
    await lumine.workspace.scan(/word/, options, collect);
    assert.deepEqual(matches.sort(), [first, second].sort());
    assert.equal(errors.length, 1);
    assert.ok(errors[0].message.includes(projectRoot));
    assert.match(errors[0].message, /broken\.cdb\.link/);

    errors.length = matches.length = 0;
    await lumine.workspace.scan(/absent/, options, collect);
    assert.deepEqual(matches, []);
    assert.equal(errors.length, 1);

    lumine.config.set("core.followSymlinks", false);
    assert.deepEqual(await findPaths(options), [first, second].sort());
  });

  it("rejects invalid ripgrep globs instead of reporting a partial scan", async (t) => {
    const collect = t.mock.fn();
    await assert.rejects(lumine.workspace.scan(/word/, { paths: ["[z-a]"] }, collect), /glob/);
    assert.equal(collect.mock.callCount(), 0);
  });

  it("cancels the scope check before delivering results", async (t) => {
    writeMatch(projectRoot, path.join("selected", "match.txt"));
    const didMatch = t.mock.fn();
    const scan = lumine.workspace.scan(/word/, { pathScope: scope("selected") }, didMatch);
    scan.cancel();
    assert.equal(await scan, "cancelled");
    assert.equal(didMatch.mock.callCount(), 0);
  });

  it("cancels active and queued literal scopes before delivering results", async (t) => {
    const folders = Array.from({ length: 6 }, (_value, index) => `folder-${index}`);
    for (const folder of folders) writeMatch(projectRoot, path.join(folder, "match.txt"));
    const didMatch = t.mock.fn();
    const scan = lumine.workspace.scan(/word/, { pathScopes: folders.map(scope) }, didMatch);
    scan.cancel();
    assert.equal(await scan, "cancelled");
    assert.equal(didMatch.mock.callCount(), 0);
  });

  it("keeps capture groups and raw byte positions across slices of a dense line", async () => {
    const file = writeMatch(projectRoot, "dense/items.txt");
    const text = Array.from({ length: 4097 }, (_, i) => "🧩 ż item-" + i).join(" ") + "\r\n";
    fs.writeFileSync(file, text);
    const results = [];
    await lumine.workspace.scan(
      /item-(\d+)/g,
      { pathScope: scope("dense"), prepareReplacement: true },
      (result) => results.push(result),
    );
    assert.equal(results.length, 1);
    assert.equal(results[0].matches.length, 4097);
    for (const i of [0, 511, 512, 2048, 4096]) {
      assert.equal(results[0].previewReplacement(i, "fix-$1"), "fix-" + i);
      assert.equal(results[0].matches[i].range[0][1], text.indexOf("item-" + i));
    }

    const replacements = [];
    await lumine.workspace.replaceSearchResults("fix-$1", results, (result, error) => {
      if (error) throw error;
      replacements.push(result);
    });
    assert.deepEqual(replacements, [{ filePath: file, replacements: 4097 }]);
    assert.ok(fs.readFileSync(file, "utf8") === text.replaceAll("item-", "fix-"));
  });

  it("prepares exact replacements only within the literal scope", async () => {
    const file = path.join("!folder [one], {two}", "match.txt");
    const selected = writeMatch(projectRoot, file);
    const outsideScope = writeMatch(projectRoot, "match.txt");
    const outsideRoot = writeMatch(otherRoot, file);
    const results = [];
    await lumine.workspace.scan(
      /(word)/,
      { pathScope: scope(path.dirname(file)), prepareReplacement: true },
      (result) => results.push(result),
    );
    assert.deepEqual(
      results.map((result) => result.filePath),
      [selected],
    );
    assert.equal(results[0].previewReplacement(0, "<$1>"), "<word>");

    const replaced = [];
    await lumine.workspace.replaceSearchResults("<$1>", results, (result, error) => {
      if (error) throw error;
      replaced.push(result);
    });
    assert.deepEqual(replaced, [{ filePath: selected, replacements: 1 }]);
    assert.equal(fs.readFileSync(selected, "utf8"), "find this <word>\n");
    assert.equal(fs.readFileSync(outsideScope, "utf8"), original);
    assert.equal(fs.readFileSync(outsideRoot, "utf8"), original);
  });
});
