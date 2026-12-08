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
        expect(await findPaths({ pathScope: scope(path.join("nested", name)) })).toEqual([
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
    expect(glob).toEqual([selected, other].sort());
    expect(negatedGlob).toEqual([selected, other].sort());
    expect(scopedRoot).toEqual([selected, path.join(projectRoot, "excluded.txt")].sort());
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

    expect(paths).toEqual([first, second].sort());
  });

  it("reports overlapping literal results once and includes explicitly selected ignored children", async () => {
    const parent = writeMatch(projectRoot, path.join("parent", "match.txt"));
    const child = writeMatch(projectRoot, path.join("parent", "child", "match.txt"));
    const ignored = writeMatch(projectRoot, path.join("parent", "ignored", "match.txt"));
    fs.writeFileSync(path.join(projectRoot, ".ignore"), "parent/ignored/\n");
    const progress = [];

    expect(await findPaths({ pathScope: scope("parent") })).toEqual([parent, child].sort());
    expect(
      await findPaths({
        pathScopes: [
          scope("parent"),
          scope(path.join("parent", "child")),
          scope(path.join("parent", ".", "child")),
          scope(path.join("parent", "ignored")),
        ],
        onPathsSearched: (count) => progress.push(count),
      }),
    ).toEqual([parent, child, ignored].sort());
    expect(progress).toEqual([1, 2, 3]);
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

    expect(await findPaths({ pathScopes: [], paths: ["**/*.txt"] })).toEqual([]);
    expect(await findPaths({ pathScopes: invalid, paths: ["**/*.txt"] })).toEqual([]);
    expect(
      await findPaths({ pathScopes: [...invalid, { ...scope("valid"), rootPath: otherRoot }] }),
    ).toEqual([selected]);
  });

  it("returns no matches when the directory or root is gone", async () => {
    writeMatch(projectRoot, "elsewhere.txt");
    writeMatch(otherRoot, "elsewhere.txt");
    const file = writeMatch(projectRoot, path.join("moving", "match.txt"));
    fs.renameSync(path.dirname(file), path.join(projectRoot, "moved"));

    expect(await findPaths({ pathScope: scope("moving") })).toEqual([]);
    writeMatch(projectRoot, "moving");
    expect(await findPaths({ pathScope: scope("moving") })).toEqual([]);
    expect(await findPaths({ pathScope: scope(path.join("..", "elsewhere.txt")) })).toEqual([]);

    lumine.project.removePath(projectRoot);
    expect(await findPaths({ pathScope: scope("") })).toEqual([]);
  });

  it("honors configured exclusions inside the scope and on its ancestors", async () => {
    const selected = writeMatch(projectRoot, path.join("selected", "match.txt"));
    writeMatch(projectRoot, path.join("selected", "excluded", "match.txt"));
    writeMatch(projectRoot, path.join("selected", "ignored.txt"));
    writeMatch(projectRoot, path.join(".git", "nested", "match.txt"));
    fs.writeFileSync(path.join(projectRoot, ".ignore"), "selected/ignored.txt\n");
    lumine.config.set("core.ignoredNames", ["/selected/excluded"]);

    expect(await findPaths({ pathScope: scope("selected") })).toEqual([selected]);
    expect(await findPaths({ pathScope: scope(path.join("selected", "excluded")) })).toEqual([]);
    expect(await findPaths({ pathScope: scope(path.join(".git", "nested")) })).toEqual([]);
  });

  it("follows a linked ancestor only when enabled", async () => {
    const link = path.join(projectRoot, "linked");
    writeMatch(otherRoot, path.join("nested", "match.txt"));
    fs.symlinkSync(otherRoot, link, process.platform === "win32" ? "junction" : "dir");
    const pathScope = scope(path.join("linked", "nested"));

    lumine.config.set("core.followSymlinks", false);
    expect(await findPaths({ pathScope })).toEqual([]);
    lumine.config.set("core.followSymlinks", true);
    expect(await findPaths({ pathScope })).toEqual([path.join(link, "nested", "match.txt")]);
  });

  it("cancels the scope check before delivering results", async () => {
    writeMatch(projectRoot, path.join("selected", "match.txt"));
    const didMatch = jasmine.createSpy("didMatch");
    const scan = lumine.workspace.scan(/word/, { pathScope: scope("selected") }, didMatch);
    scan.cancel();
    expect(await scan).toBe("cancelled");
    expect(didMatch).not.toHaveBeenCalled();
  });

  it("cancels active and queued literal scopes before delivering results", async () => {
    const folders = Array.from({ length: 6 }, (_value, index) => `folder-${index}`);
    for (const folder of folders) writeMatch(projectRoot, path.join(folder, "match.txt"));
    const didMatch = jasmine.createSpy("didMatch");
    const scan = lumine.workspace.scan(/word/, { pathScopes: folders.map(scope) }, didMatch);
    scan.cancel();
    expect(await scan).toBe("cancelled");
    expect(didMatch).not.toHaveBeenCalled();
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
    expect(results.map((result) => result.filePath)).toEqual([selected]);
    expect(results[0].previewReplacement(0, "<$1>")).toBe("<word>");

    const replaced = [];
    await lumine.workspace.replaceSearchResults("<$1>", results, (result, error) => {
      if (error) throw error;
      replaced.push(result);
    });
    expect(replaced).toEqual([{ filePath: selected, replacements: 1 }]);
    expect(fs.readFileSync(selected, "utf8")).toBe("find this <word>\n");
    expect(fs.readFileSync(outsideScope, "utf8")).toBe(original);
    expect(fs.readFileSync(outsideRoot, "utf8")).toBe(original);
  });
});
