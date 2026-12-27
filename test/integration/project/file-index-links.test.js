const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

describe("Project file index link updates", { timeout: 60000 }, () => {
  let root, outside;
  const projectPath = (...parts) => path.join(root, ...parts);
  const directoryLink = (target, link) =>
    fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  const indexed = (file) => lumine.project.hasFilePath(file);

  beforeEach(() => {
    const fixture = fs.realpathSync.native(globalThis.createTempDirectory("index-links-"));
    root = path.join(fixture, "project");
    outside = path.join(fixture, "outside");
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    fs.writeFileSync(projectPath("ordinary.txt"), "");
    lumine.config.set("core.followSymlinks", true);
  });

  afterEach(async () => {
    lumine.project.setPaths([]);
    await lumine.fileWatchClient.disposeAll();
  });

  async function start(t) {
    lumine.project.setPaths([root]);
    await lumine.project.getWatcherPromise(root);
    await conditionPromise(() => !lumine.project.isIndexing(), "the initial file listing");
    const index = lumine.project.fileIndex;
    await index.whenIdle();
    assert.ok(indexed(projectPath("ordinary.txt")));
    return t.mock.method(index, "startCrawl");
  }

  function fileLink(t, target, link) {
    try {
      fs.symlinkSync(target, link, "file");
      return true;
    } catch (error) {
      if (process.platform !== "win32" || error.code !== "EPERM") throw error;
      t.skip("File symlinks require Developer Mode or elevation");
      return false;
    }
  }

  it("observes the first file in an empty linked directory beside a root cycle", async (t) => {
    const alias = projectPath("linked");
    const child = path.join(alias, "first.txt");
    const target = path.join(outside, "first.txt");
    directoryLink(outside, alias);
    directoryLink(root, projectPath("loop"));
    const crawl = await start(t);
    assert.deepEqual(lumine.project.getFilePaths(), [projectPath("ordinary.txt")]);

    fs.writeFileSync(target, "");
    await conditionPromise(() => indexed(child), "the first linked child");
    fs.unlinkSync(target);
    await conditionPromise(() => !indexed(child), "the linked directory to empty");
    await lumine.project.fileIndex.whenIdle();
    fs.writeFileSync(target, "");
    await conditionPromise(() => indexed(child), "a new file after the linked directory emptied");
    assert.deepEqual(
      new Set(lumine.project.getFilePaths()),
      new Set([projectPath("ordinary.txt"), child]),
    );
    assert.equal(crawl.mock.callCount(), 0);
  });

  it("updates existing and newly added file aliases without a new root crawl", async (t) => {
    const target = path.join(outside, "source.txt");
    const existing = projectPath("existing.link");
    const added = projectPath("added.link");
    fs.writeFileSync(target, "");
    if (!fileLink(t, target, existing)) return;
    const crawl = await start(t);
    assert.ok(indexed(existing));

    fs.symlinkSync(target, added, "file");
    await conditionPromise(() => indexed(added), "a new file alias");
    await lumine.project.fileIndex.whenIdle();
    fs.unlinkSync(target);
    await conditionPromise(
      () => !indexed(existing) && !indexed(added),
      "both aliases to disappear",
    );
    assert.ok(indexed(projectPath("ordinary.txt")));
    fs.writeFileSync(target, "");
    await conditionPromise(() => indexed(existing) && indexed(added), "both aliases to return");
    fs.unlinkSync(added);
    await conditionPromise(() => !indexed(added), "a removed alias to leave the index");
    assert.ok(indexed(existing));
    assert.equal(crawl.mock.callCount(), 0);
  });

  it("keeps ignored aliases and ignored ancestors out when a dangling target returns", async (t) => {
    const target = path.join(outside, "restored.txt");
    const visible = projectPath("visible.link");
    if (!fileLink(t, target, visible)) return;
    fs.cpSync(
      path.join(__dirname, "../../../spec", "fixtures", "git", "working-dir", "git.git"),
      projectPath(".git"),
      { recursive: true },
    );
    lumine.config.set("core.excludeVcsIgnoredPaths", true);
    lumine.config.set("core.ignoredNames", ["core.link", "core-dir"]);
    const excluded = new Set();
    for (const [prefix, rule] of [
      ["core", null],
      ["git", ".gitignore"],
      ["local", ".ignore"],
      ["rg", ".rgignore"],
    ]) {
      if (rule) fs.writeFileSync(projectPath(rule), `${prefix}.link\n${prefix}-dir/\n`);
      fs.mkdirSync(projectPath(`${prefix}-dir`));
      excluded.add(projectPath(`${prefix}.link`));
      excluded.add(projectPath(`${prefix}-dir`, "nested.link"));
    }
    for (const file of excluded) fs.symlinkSync(target, file, "file");
    await start(t);
    const observed = [];
    const sub = lumine.project.observeFilePaths(({ added }) => observed.push(...added));
    t.after(() => sub.dispose());

    fs.writeFileSync(target, "");
    await conditionPromise(() => indexed(visible), "the eligible alias to appear");
    fs.unlinkSync(target);
    await conditionPromise(() => !indexed(visible), "the eligible alias to disappear");
    fs.writeFileSync(target, "");
    await conditionPromise(() => indexed(visible), "the eligible alias to recover");
    await lumine.project.fileIndex.whenIdle();
    assert.deepEqual(
      observed.filter((file) => excluded.has(file)),
      [],
    );
    for (const file of excluded) assert.equal(indexed(file), false, file);
  });

  it("cancels a scoped update when a new full listing takes ownership", async (t) => {
    const alias = projectPath("linked");
    const ghost = path.join(alias, "stale.txt");
    directoryLink(outside, alias);
    await start(t);
    const index = lumine.project.fileIndex;
    const entry = index.entries.get(root);
    const original = lumine.project.crawl.bind(lumine.project);
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    pending.promise.cancel = t.mock.fn();
    t.mock.method(lumine.project, "crawl", (options) => {
      if (!options.linkScan?.scopes) return original(options);
      started.resolve(options);
      return pending.promise;
    });
    index.queueLinkChange(entry, alias);
    const obsolete = await started.promise;
    try {
      await lumine.project.refreshFilePaths();
      assert.equal(pending.promise.cancel.mock.callCount(), 1);
      obsolete.didFindPaths([ghost]);
    } finally {
      pending.resolve();
    }
    await index.whenIdle();
    assert.ok(!indexed(ghost));
    assert.ok(indexed(projectPath("ordinary.txt")));
  });

  it("uses the same brace rules for the initial scan and newly created files", async (t) => {
    fs.mkdirSync(projectPath(".git"));
    fs.writeFileSync(projectPath(".gitignore"), "*.{js,py}\n!ok.js\n");
    fs.writeFileSync(projectPath("existing.py"), "");
    const crawl = await start(t);
    assert.ok(!indexed(projectPath("existing.py")));
    const seen = new Set();
    const sub = lumine.project.observeFilePaths(({ added }) => {
      for (const file of added) seen.add(file);
    });
    t.after(() => sub.dispose());
    fs.writeFileSync(projectPath("hidden.js"), "");
    fs.writeFileSync(projectPath("ok.js"), "");
    await conditionPromise(() => seen.has(projectPath("ok.js")), "the included filename");
    await lumine.project.fileIndex.whenIdle();
    assert.ok(!seen.has(projectPath("hidden.js")));
    assert.ok(!indexed(projectPath("hidden.js")));
    assert.equal(crawl.mock.callCount(), 0);
  });

  it("does not resurrect a path deleted while a scoped check was running", async (t) => {
    await start(t);
    const index = lumine.project.fileIndex;
    const entry = index.entries.get(root);
    const stale = projectPath("obsolete.txt");
    const pending = Promise.withResolvers();
    pending.promise.cancel = pending.resolve;
    const began = Promise.withResolvers();
    t.mock.method(lumine.project, "crawl", (options) => {
      began.resolve(options);
      return pending.promise;
    });
    index.queueLinkChange(entry, stale);
    const scan = await began.promise;
    index.handleFileEvents([{ action: "deleted", path: stale }]);
    scan.didFindPaths([stale]);
    pending.resolve();
    await index.whenIdle();
    assert.ok(!indexed(stale));
    assert.equal(entry.suppressed, null);
  });
});
