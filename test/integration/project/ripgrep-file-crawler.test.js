const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const RipgrepFileCrawler = require("../../../src/project/search/ripgrep-file-crawler");

const UNICODE_NAME = "café-δ.txt";

// Built at runtime rather than committed, so a literal `.git`/`.gitignore`
// never lands in the repository.
function buildFixture() {
  const dir = fs.realpathSync.native(globalThis.createTempDirectory("file-crawler-"));
  fs.writeFileSync(path.join(dir, "visible.txt"), "hello\n");
  fs.writeFileSync(path.join(dir, "visible.md"), "hello\n");
  fs.mkdirSync(path.join(dir, "sub"));
  fs.writeFileSync(path.join(dir, "sub", "nested.txt"), "nested\n");
  fs.writeFileSync(path.join(dir, ".gitignore"), "ignored.txt\n");
  fs.writeFileSync(path.join(dir, "ignored.txt"), "secret\n");
  fs.mkdirSync(path.join(dir, ".git"));
  fs.writeFileSync(path.join(dir, ".git", "config"), "[core]\n");
  fs.mkdirSync(path.join(dir, ".svn"));
  fs.writeFileSync(path.join(dir, ".svn", "wc.db"), "metadata\n");
  fs.mkdirSync(path.join(dir, "node_modules"));
  fs.writeFileSync(path.join(dir, "node_modules", "dep.js"), "module.exports = 1;\n");
  fs.writeFileSync(path.join(dir, UNICODE_NAME), "unicode\n");
  return dir;
}

async function crawl(directoryPaths, options = {}) {
  const found = [];
  const crawler = new RipgrepFileCrawler();
  await crawler.crawl(directoryPaths, {
    ...options,
    didFindPaths: (paths) => found.push(...paths),
  });
  return found;
}

function relativize(dir, paths) {
  return new Set(paths.map((p) => path.relative(dir, p).split(path.sep).join("/")));
}

describe("RipgrepFileCrawler", () => {
  let dir;

  beforeEach(() => {
    dir = buildFixture();
  });

  it("lists files and hides VCS-ignored paths and VCS metadata by default", async () => {
    const rels = relativize(dir, await crawl([dir]));

    assert.equal(rels.has("visible.txt"), true);
    assert.equal(rels.has("sub/nested.txt"), true);
    assert.equal(rels.has("ignored.txt"), false);
    assert.equal(
      [...rels].some((rel) => rel.startsWith(".git/")),
      false,
    );
    assert.equal(
      [...rels].some((rel) => rel.startsWith(".svn/")),
      false,
    );
  });

  it("reveals VCS-ignored files but still never descends into VCS metadata", async () => {
    const rels = relativize(dir, await crawl([dir], { excludeVcsIgnoredPaths: false }));

    assert.equal(rels.has("ignored.txt"), true);
    assert.equal(
      [...rels].some((rel) => rel.startsWith(".git/")),
      false,
    );
    assert.equal(
      [...rels].some((rel) => rel.startsWith(".svn/")),
      false,
    );
  });

  it("excludes ignored names", async () => {
    const rels = relativize(dir, await crawl([dir], { ignoredNames: ["node_modules"] }));

    assert.equal(rels.has("visible.txt"), true);
    assert.equal(
      [...rels].some((rel) => rel.startsWith("node_modules/")),
      false,
    );
  });

  it("scopes the crawl to an inclusion glob", async () => {
    const rels = relativize(dir, await crawl([dir], { inclusion: "**/*.md" }));

    assert.equal(rels.has("visible.md"), true);
    assert.equal(rels.has("visible.txt"), false);
  });

  // A positive `--glob` overrides ripgrep's ignore files, so an unconditional
  // include would silently defeat `core.excludeVcsIgnoredPaths`.
  it("does not let an inclusion of ** defeat the VCS-ignore setting", async () => {
    const rels = relativize(dir, await crawl([dir], { inclusion: "**" }));

    assert.equal(rels.has("visible.txt"), true);
    assert.equal(rels.has("ignored.txt"), false);
  });

  it("returns multibyte filenames intact", async () => {
    const rels = relativize(dir, await crawl([dir]));

    assert.equal(rels.has(UNICODE_NAME), true);
    for (const rel of rels) {
      assert.ok(!rel.includes("�"));
    }
  });

  // POSIX only: Windows forbids these characters in a filename, so the fixture
  // cannot even be created there.
  if (process.platform !== "win32") {
    it("returns a filename containing a newline intact", async () => {
      const awkward = "two\nlines.txt";
      fs.writeFileSync(path.join(dir, awkward), "odd\n");
      const rels = relativize(dir, await crawl([dir]));

      assert.equal(rels.has(awkward), true);
    });
  }

  it("emits a path reachable through two roots only once", async () => {
    const found = await crawl([dir, path.join(dir, "sub")]);
    const nested = found.filter((p) => path.basename(p) === "nested.txt");

    assert.equal(nested.length, 1);
  });

  it("keeps the canonical spelling and order for equivalent roots and unusual filenames", async () => {
    const alias = dir + path.sep + "sub" + path.sep + ".." + path.sep;
    for (const name of ["..letters.txt", ".dotfile", "abc δ 😀.txt"]) {
      fs.writeFileSync(path.join(dir, "sub", name), "test");
    }
    const expected = await crawl([dir], { sort: true });
    assert.ok(expected.includes(path.join(dir, "sub", "..letters.txt")));
    assert.ok(expected.includes(path.join(dir, "sub", "abc δ 😀.txt")));
    assert.deepEqual(await crawl([alias], { sort: true }), expected);
    const overlap = await crawl([alias, path.join(dir, "sub")]);
    assert.deepEqual(overlap.toSorted(), expected.toSorted());
  });

  it("resolves when cancelled before the crawl finishes", async () => {
    const crawler = new RipgrepFileCrawler();
    const pending = crawler.crawl([dir], { didFindPaths: () => {} });
    pending.cancel();

    await pending;
  });

  it("resolves for a directory that does not exist", async () => {
    const found = await crawl([path.join(dir, "nope")]);

    assert.deepEqual(found, []);
  });

  it("reports a broken junction without dropping either root or the final batch", async () => {
    const other = fs.realpathSync.native(globalThis.createTempDirectory("crawler-other-"));
    const target = path.join(other, "target");
    const alias = path.join(dir, "linked");
    fs.mkdirSync(target);
    fs.symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
    fs.rmdirSync(target);
    fs.writeFileSync(path.join(other, "other.txt"), "");
    for (const sort of [false, true]) {
      const skipped = [];
      const found = await crawl([dir, other], {
        followSymlinks: true,
        sort,
        didSkipLink: (file) => skipped.push(file),
      });
      assert.deepEqual(skipped, [alias]);
      assert.ok(found.includes(path.join(dir, "visible.txt")));
      assert.ok(found.includes(path.join(other, "other.txt")));
      assert.ok(!found.includes(alias));
    }
  });

  it("rejects an invalid glob even with link following enabled", async () => {
    await assert.rejects(crawl([dir], { inclusion: "[z-a]", followSymlinks: true }), /glob/);
  });

  it("returns the same files as ripgrep with and without VCS exclusions", async () => {
    fs.writeFileSync(path.join(dir, ".ignore"), "local.txt\n");
    fs.writeFileSync(path.join(dir, ".rgignore"), "custom.txt\n");
    fs.writeFileSync(path.join(dir, "sub", ".gitignore"), "nested.txt\n");
    const names = ["local.txt", "custom.txt", ".dotfile", "..letters", "日本語😀.md"];
    if (process.platform !== "win32") names.push("two\nlines.txt", "back\\slash");
    for (const name of names) fs.writeFileSync(path.join(dir, "sub", name), "");
    for (const excludeVcsIgnoredPaths of [true, false]) {
      const options = {
        followSymlinks: true,
        excludeVcsIgnoredPaths,
        ignoredNames: ["NODE_modules", "/sub/*.md"],
      };
      const original = await crawl([dir], options);
      const links = new Map();
      const indexed = await crawl([dir], { ...options, linkScan: { links } });
      assert.deepEqual(indexed.sort(), original.sort());
      assert.equal(links.size, 0);
    }
  });

  it("uses the same rule priority for full and targeted Node listings as ripgrep", async () => {
    const sub = path.join(dir, "sub");
    fs.mkdirSync(path.join(dir, ".git", "info"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".git", "info", "exclude"), "*.local\n");
    fs.writeFileSync(path.join(dir, ".gitignore"), "*.txt\n");
    fs.writeFileSync(path.join(sub, ".gitignore"), "!keep.txt\n!drop.txt\n");
    fs.writeFileSync(path.join(dir, ".ignore"), "drop.txt\nallow.txt\n");
    fs.writeFileSync(path.join(dir, ".rgignore"), "!allow.txt\n");
    const names = ["keep.txt", "drop.txt", "allow.txt", "plain.txt", "hidden.local"];
    for (const name of names) fs.writeFileSync(path.join(sub, name), "");
    for (const excludeVcsIgnoredPaths of [true, false]) {
      const options = { followSymlinks: true, excludeVcsIgnoredPaths };
      const expected = await crawl([dir], options);
      for (const scopes of [undefined, ["sub"], names.map((name) => path.join("sub", name))]) {
        const files = await crawl([dir], { ...options, linkScan: { scopes, links: new Map() } });
        const select = (paths) => names.filter((name) => paths.includes(path.join(sub, name)));
        assert.deepEqual(select(files), select(expected));
      }
    }
  });

  it("rejects a failed Node worker without publishing an empty listing", async () => {
    await assert.rejects(
      crawl([dir], { followSymlinks: true, linkScan: { scopes: [".."], links: new Map() } }),
      /project-relative scope/,
    );
  });

  it("honors higher-priority directory exceptions without losing child exclusions", async () => {
    fs.writeFileSync(path.join(dir, ".gitignore"), "sub/\nsub/hidden.txt\n");
    fs.writeFileSync(path.join(dir, ".ignore"), "!sub/\n*.{js,py}\n!keep.js\n");
    const names = ["hidden.txt", "keep.js", "other.js", "other.py"];
    for (const name of names) fs.writeFileSync(path.join(dir, "sub", name), "");
    const expected = await crawl([dir], { followSymlinks: true });
    assert.ok(expected.includes(path.join(dir, "sub", "keep.js")));
    for (const scopes of [undefined, ["sub"]]) {
      const actual = await crawl([dir], {
        followSymlinks: true,
        linkScan: { scopes, links: new Map() },
      });
      assert.deepEqual(
        actual.sort(),
        expected.filter((file) => !scopes || path.dirname(file) === path.join(dir, "sub")).sort(),
      );
    }
  });

  it("limits a batched link refresh to literal subtrees without widening ignored ancestors", async () => {
    const literal = path.join(dir, "[demo]");
    fs.mkdirSync(literal);
    fs.writeFileSync(path.join(literal, "first.txt"), "");
    fs.writeFileSync(path.join(literal, "second.txt"), "");
    fs.writeFileSync(path.join(dir, ".ignore"), "sub/\n");
    const links = new Map();
    const files = await crawl([dir], {
      followSymlinks: true,
      linkScan: { scopes: ["[demo]", "visible.txt", "sub/nested.txt"], links },
    });
    assert.deepEqual(
      relativize(dir, files),
      new Set(["[demo]/first.txt", "[demo]/second.txt", "visible.txt"]),
    );
  });
});
