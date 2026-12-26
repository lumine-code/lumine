const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const path = require("path");

const {
  parseCommitRecords,
  parseNameStatusTokens,
  parseBlamePorcelain,
} = require("../../../src/git/repository-history");
const GitRepositoryOperationProvider = require("../../../src/git/providers/operation-provider");
const GitRepositoryHistoryProvider = require("../../../src/git/providers/history-provider");
const CoreGitRepository = require("../../../src/git/git-repository");
const { discoverRepositoryDescriptorAsync } = require("../../../src/git/git-repository-descriptor");

async function createGitRepository(filePath, options) {
  return new CoreGitRepository(await discoverRepositoryDescriptorAsync(filePath), options);
}

function logRecord({
  sha,
  parents = "",
  authorName = "Author",
  authorEmail = "author@example.com",
  authorDate = "2026-07-16T10:00:00+02:00",
  subject = "Subject",
  body = "",
}) {
  return [
    sha,
    parents,
    authorName,
    authorEmail,
    authorDate,
    "Committer",
    "committer@example.com",
    "2026-07-16T11:00:00+02:00",
    subject,
    body,
  ].join("\0");
}

async function runFixtureGit(provider, args, workingDirectory, options) {
  const result = await provider.executeGit(args, workingDirectory, options);
  if (result.exitCode !== 0) throw new Error(result.stderr || "Git fixture command failed");
  return result.stdout;
}

describe("repository history", () => {
  describe("parseCommitRecords", () => {
    it("parses records with parents, multiline bodies, and empty bodies", () => {
      const output =
        [
          logRecord({
            sha: "a".repeat(40),
            parents: `${"b".repeat(40)} ${"c".repeat(40)}`,
            subject: "Merge",
            body: "First paragraph.\n\nSecond paragraph.\n",
          }),
          logRecord({ sha: "b".repeat(40), parents: "", subject: "Root", body: "" }),
        ].join("\0") + "\0";

      const commits = parseCommitRecords(output);

      assert.equal(commits.length, 2);
      assert.deepEqual(commits[0].parents, ["b".repeat(40), "c".repeat(40)]);
      assert.equal(commits[0].body, "First paragraph.\n\nSecond paragraph.");
      assert.equal(commits[0].author.name, "Author");
      assert.equal(commits[0].author.date.toISOString(), "2026-07-16T08:00:00.000Z");
      assert.deepEqual(commits[1].parents, []);
      assert.equal(commits[1].body, "");
      assert.equal(Object.isFrozen(commits[0]), true);
      assert.deepEqual(parseCommitRecords(""), []);
    });

    it("rejects a token stream with broken arity", () => {
      assert.throws(() => parseCommitRecords("only\0three\0fields\0"));
    });
  });

  describe("parseNameStatusTokens", () => {
    it("parses NUL-separated and tab-joined records including renames", () => {
      const nulSeparated = [
        "M",
        "changed.txt",
        "R100",
        "old.txt",
        "new.txt",
        "A",
        "born.txt",
        "",
      ].join("\0");
      const tabJoined = ["M\tchanged.txt", "R100\told.txt", "new.txt", ""].join("\0");

      const nulFiles = parseNameStatusTokens(nulSeparated);
      assert.deepEqual(nulFiles, [
        { path: "changed.txt", originalPath: null, status: "modified", similarity: null },
        { path: "new.txt", originalPath: "old.txt", status: "renamed", similarity: 100 },
        { path: "born.txt", originalPath: null, status: "added", similarity: null },
      ]);

      const tabFiles = parseNameStatusTokens(tabJoined);
      assert.equal(tabFiles[0].status, "modified");
      assert.deepEqual(tabFiles[1], {
        path: "new.txt",
        originalPath: "old.txt",
        status: "renamed",
        similarity: 100,
      });
    });
  });

  describe("parseBlamePorcelain", () => {
    it("reuses commit metadata emitted only on first occurrence", () => {
      const sha1 = "1".repeat(40);
      const sha2 = "2".repeat(40);
      const output = [
        `${sha1} 1 1 2`,
        "author First Author",
        "author-mail <first@example.com>",
        "author-time 1752652800",
        "author-tz +0000",
        "summary first commit",
        "filename file.txt",
        "\tline one",
        `${sha1} 2 2`,
        "\tline two",
        `${sha2} 3 3 1`,
        "author Second Author",
        "author-mail <second@example.com>",
        "author-time 1752739200",
        "author-tz +0000",
        "summary second commit",
        "filename file.txt",
        "\tline three",
        "",
      ].join("\n");

      const lines = parseBlamePorcelain(output);

      assert.equal(lines.length, 3);
      assert.equal(lines[0].sha, sha1);
      assert.equal(lines[0].author.name, "First Author");
      assert.equal(lines[0].author.email, "first@example.com");
      assert.equal(lines[1].sha, sha1);
      assert.equal(lines[1].author.name, "First Author");
      assert.equal(lines[1].line, 2);
      assert.equal(lines[2].sha, sha2);
      assert.equal(lines[2].summary, "second commit");
    });

    it("accepts SHA-256 object ids", () => {
      const sha = "a".repeat(64);
      const lines = parseBlamePorcelain(
        [
          `${sha} 1 1 1`,
          "author SHA-256 Author",
          "author-mail <sha256@example.com>",
          "author-time 1752652800",
          "summary sha256 commit",
          "\tline one",
        ].join("\n"),
      );

      assert.equal(lines.length, 1);
      assert.equal(lines[0].sha, sha);
      assert.equal(lines[0].author.name, "SHA-256 Author");
    });
  });

  describe("GitRepository history APIs", () => {
    let repo, workingDirectory, operations, operationProvider;

    beforeEach(async () => {
      operationProvider = new GitRepositoryOperationProvider();
      workingDirectory = globalThis.createTempDirectory("repository-history-repo");
      await operationProvider.initializeRepository(workingDirectory, { initialBranch: "main" });
      repo = await createGitRepository(workingDirectory);
      operations = operationProvider.createRepositoryOperations({
        repository: repo,
        gitDirectory: repo.getPath(),
        workingDirectory,
      });
      await operations.setConfig("user.name", "Author One");
      await operations.setConfig("user.email", "one@example.com");

      fs.writeFileSync(path.join(workingDirectory, "file.txt"), "alpha\nbeta\n");
      await operations.stageFiles(["file.txt"]);
      await operations.commit("first");

      await operations.setConfig("user.name", "Author Two");
      await operations.setConfig("user.email", "two@example.com");
      fs.writeFileSync(path.join(workingDirectory, "file.txt"), "alpha\nBETA\n");
      await operations.stageFiles(["file.txt"]);
      await operations.commit("second\n\nBody line one.\n\nBody line two.");

      await runFixtureGit(operationProvider, ["mv", "file.txt", "moved.txt"], workingDirectory);
      fs.writeFileSync(path.join(workingDirectory, "bin.dat"), Buffer.from([0, 1, 2, 255]));
      await operations.stageFiles(["bin.dat"]);
      await operations.commit("rename");
    });

    afterEach(() => {
      if (repo && !repo.isDestroyed()) repo.destroy();
    });

    it("paginates commit history with a stable cursor", async () => {
      const firstPage = await repo.getCommits({ limit: 2 });
      assert.deepEqual(
        firstPage.commits.map((commit) => commit.subject),
        ["rename", "second"],
      );
      assert.equal(firstPage.hasMore, true);
      assert.deepEqual(firstPage.nextCursor, { revision: "HEAD", skip: 2 });
      assert.deepEqual(firstPage.commits[0].parents, [firstPage.commits[1].sha]);

      const secondPage = await repo.getCommits({ limit: 2, cursor: firstPage.nextCursor });
      assert.deepEqual(
        secondPage.commits.map((commit) => commit.subject),
        ["first"],
      );
      assert.equal(secondPage.hasMore, false);
      assert.equal(secondPage.nextCursor, null);
      assert.deepEqual(secondPage.commits[0].parents, []);
      assert.equal(secondPage.commits[0].author.name, "Author One");
    });

    it("returns UTF-8 commit metadata when Git config requests another output encoding", async () => {
      await operations.setConfig("user.name", "Żaneta Test");
      await operations.commit("Żółć message\n\nTreść wiadomości.", { allowEmpty: true });
      await operations.setConfig("i18n.logOutputEncoding", "ISO-8859-2");

      const page = await repo.getCommits({ limit: 1 });
      const commit = await repo.getCommit("HEAD");

      for (const result of [page.commits[0], commit]) {
        assert.equal(result.author.name, "Żaneta Test");
        assert.equal(result.subject, "Żółć message");
        assert.equal(result.body, "Treść wiadomości.");
      }
    });

    it("keeps signature verification diagnostics out of structured commit history", async () => {
      const tree = (
        await runFixtureGit(operationProvider, ["rev-parse", "HEAD^{tree}"], workingDirectory)
      ).trim();
      // A signature packet need not verify for Git's display setting to print
      // diagnostics before the formatted fields. Keep any GPG setup local.
      const rawCommit = [
        `tree ${tree}`,
        "author Test <test@example.com> 1760000000 +0000",
        "committer Test <test@example.com> 1760000000 +0000",
        "gpgsig -----BEGIN PGP SIGNATURE-----",
        " invalid",
        " -----END PGP SIGNATURE-----",
        "",
        "Signed commit",
        "",
      ].join("\n");
      const sha = (
        await runFixtureGit(
          operationProvider,
          ["hash-object", "-t", "commit", "-w", "--stdin"],
          workingDirectory,
          {
            stdin: rawCommit,
          },
        )
      ).trim();
      await operations.setConfig("log.showSignature", "true");
      const provider = new GitRepositoryHistoryProvider();
      const output = await provider.getLog(
        workingDirectory,
        { revision: sha, limit: 1 },
        { env: { GNUPGHOME: globalThis.createTempDirectory("repository-history-gpg") } },
      );
      const [commit] = parseCommitRecords(output);

      assert.equal(commit.sha, sha);
      assert.equal(commit.subject, "Signed commit");
    });

    it("follows renames for path-limited history", async () => {
      const history = await repo.getCommits({ path: path.join(workingDirectory, "moved.txt") });
      assert.deepEqual(
        history.commits.map((commit) => commit.subject),
        ["rename", "second", "first"],
      );
    });

    it("limits history to literal file names containing glob metacharacters", async () => {
      for (const name of ["file[1].txt", "file1.txt"]) {
        fs.writeFileSync(path.join(workingDirectory, name), `${name}\n`);
      }
      await operations.stageFiles(["file[1].txt", "file1.txt"]);
      await operations.commit("add ambiguous file names");
      fs.appendFileSync(path.join(workingDirectory, "file1.txt"), "different file\n");
      await operations.stageFiles(["file1.txt"]);
      await operations.commit("modify different file");

      const history = await repo.getCommits({ path: "file[1].txt" });
      assert.deepEqual(
        history.commits.map((commit) => commit.subject),
        ["add ambiguous file names"],
      );
      const missing = await repo.getCommits({ path: "file[12].txt" });
      assert.deepEqual(missing.commits, []);
    });

    it("walks all refs through a structured repository option", async () => {
      await runFixtureGit(operationProvider, ["checkout", "-b", "side"], workingDirectory);
      fs.writeFileSync(path.join(workingDirectory, "side.txt"), "side\n");
      await operations.stageFiles(["side.txt"]);
      await operations.commit("side only");
      await runFixtureGit(operationProvider, ["checkout", "main"], workingDirectory);

      const first = await repo.getCommits({ allRefs: true, limit: 1 });
      // Commits created within the same second have no defined relative order
      // in `git log --all`, so either branch tip may begin the first page.
      assert.ok(["side only", "rename"].includes(first.commits[0].subject));
      assert.deepEqual(first.nextCursor, { revision: "HEAD", allRefs: true, skip: 1 });
      const rest = await repo.getCommits({ limit: 10, cursor: first.nextCursor });
      const subjects = [first.commits[0], ...rest.commits].map((commit) => commit.subject);
      assert.ok(subjects.includes("side only"));
      assert.ok(subjects.includes("rename"));
    });

    it("reads a commit with its changed-file summary and multiline body", async () => {
      const { commits } = await repo.getCommits();
      const renameCommit = await repo.getCommit(commits[0].sha);
      const renamedFile = renameCommit.changedFiles.find((file) => file.status === "renamed");
      assert.deepEqual(renamedFile, {
        path: "moved.txt",
        originalPath: "file.txt",
        status: "renamed",
        similarity: 100,
      });
      assert.equal(
        renameCommit.changedFiles.find((file) => file.path === "bin.dat").status,
        "added",
      );

      const bodyCommit = await repo.getCommit(commits[1].sha);
      assert.equal(bodyCommit.subject, "second");
      assert.equal(bodyCommit.body, "Body line one.\n\nBody line two.");

      const rootCommit = await repo.getCommit(commits[2].sha);
      assert.deepEqual(rootCommit.parents, []);
      assert.deepEqual(rootCommit.changedFiles, [
        { path: "file.txt", originalPath: null, status: "added", similarity: null },
      ]);
    });

    it("compares merge commits with their first parent", async () => {
      await runFixtureGit(operationProvider, ["checkout", "-b", "feature"], workingDirectory);
      fs.writeFileSync(path.join(workingDirectory, "feature.txt"), "feature\n");
      await operations.stageFiles(["feature.txt"]);
      await operations.commit("feature");

      await runFixtureGit(operationProvider, ["checkout", "main"], workingDirectory);
      fs.writeFileSync(path.join(workingDirectory, "main.txt"), "main\n");
      await operations.stageFiles(["main.txt"]);
      await operations.commit("main");
      await runFixtureGit(
        operationProvider,
        ["merge", "--no-ff", "feature", "-m", "merge feature"],
        workingDirectory,
      );

      const merge = await repo.getCommit("HEAD");
      assert.equal(merge.parents.length, 2);
      assert.ok(
        merge.changedFiles.some((file) =>
          isDeepStrictEqual(file, {
            path: "feature.txt",
            originalPath: null,
            status: "added",
            similarity: null,
          }),
        ),
      );
      assert.equal(
        merge.changedFiles.some((file) => file.path === "main.txt"),
        false,
      );
    });

    it("returns empty results for unknown full object ids", async () => {
      assert.equal(await repo.getCommit("f".repeat(40)), null);
      assert.equal(await repo.getCommit("f".repeat(64)), null);
      assert.deepEqual((await repo.getCommits({ revision: "e".repeat(40) })).commits, []);
      assert.deepEqual((await repo.getCommits({ revision: "e".repeat(64) })).commits, []);
    });

    it("reads file contents at arbitrary revisions", async () => {
      assert.equal(await repo.getFileAtRevision("moved.txt", "HEAD"), "alpha\nBETA\n");
      assert.equal(await repo.getFileAtRevision("file.txt", "HEAD~2"), "alpha\nbeta\n");
      assert.equal(await repo.getFileAtRevision("missing.txt", "HEAD"), null);
      assert.equal(await repo.getFileAtRevision("moved.txt", "HEAD~2"), null);

      const buffer = await repo.getFileAtRevision("bin.dat", "HEAD", { encoding: "buffer" });
      assert.equal(Buffer.isBuffer(buffer), true);
      assert.equal(Buffer.compare(buffer, Buffer.from([0, 1, 2, 255])), 0);
    });

    // `git show <rev>:<path>` cannot resolve a path holding a glob
    // metacharacter that is absent at the revision: it decides the argument is
    // a pathspec, falls back to a revision-less `git show`, and answers with the
    // HEAD commit message at exit 0. A caller that believed it would show every
    // line of such a file as changed against that log text.
    it("reads paths containing glob metacharacters at a revision", async () => {
      const trackedPath = "[e] dir/f[1].txt";
      fs.mkdirSync(path.join(workingDirectory, "[e] dir"));
      fs.writeFileSync(path.join(workingDirectory, trackedPath), "one\ntwo\n");
      await operations.stageFiles([trackedPath]);
      await operations.commit("glob");

      assert.equal(await repo.getFileAtRevision(trackedPath, "HEAD"), "one\ntwo\n");
      assert.equal(await repo.getFileAtRevision(trackedPath, "HEAD~1"), null);
      assert.equal(await repo.getFileAtRevision("[e] dir/absent[1].log", "HEAD"), null);
      assert.equal(await repo.getFileAtRevision("plain*.log", "HEAD"), null);
    });

    it("reads blob contents by object id", async () => {
      const oid = (
        await runFixtureGit(operationProvider, ["rev-parse", "HEAD:moved.txt"], workingDirectory)
      ).trim();
      assert.equal(await repo.getBlob(oid), "alpha\nBETA\n");

      const binOid = (
        await runFixtureGit(operationProvider, ["rev-parse", "HEAD:bin.dat"], workingDirectory)
      ).trim();
      const blob = await repo.getBlob(binOid, { encoding: "buffer" });
      assert.equal(Buffer.isBuffer(blob), true);
      assert.equal(Buffer.compare(blob, Buffer.from([0, 1, 2, 255])), 0);

      assert.equal(await repo.getBlob("0000000000000000000000000000000000000000"), null);
    });

    it("exposes describe, branch-contains, index file mode, and submodule paths", async () => {
      const { commits } = await repo.getCommits({ limit: 1 });
      const head = commits[0].sha;

      assert.match(await repo.getDescription(), /\S/);
      assert.deepEqual(await repo.getBranchesContaining(head), ["refs/heads/main"]);
      assert.equal(await repo.getFileMode("moved.txt"), "100644");
      assert.equal(await repo.getFileMode("does-not-exist.txt"), null);
      assert.deepEqual(await repo.getSubmodulePaths(), []);

      fs.writeFileSync(
        path.join(workingDirectory, ".gitmodules"),
        '[submodule "spaced"]\n\tpath = vendor/dir with space/żółć\n\turl = ../module.git\n',
      );
      assert.deepEqual(await repo.getSubmodulePaths(), ["vendor/dir with space/żółć"]);
    });

    it("reads the index mode of literal paths containing glob metacharacters", async () => {
      fs.writeFileSync(path.join(workingDirectory, "file[1].txt"), "literal\n");
      fs.writeFileSync(path.join(workingDirectory, "file1.txt"), "executable\n");
      await operations.stageFiles(["file[1].txt", "file1.txt"]);
      await runFixtureGit(
        operationProvider,
        ["update-index", "--chmod=+x", "--", "file1.txt"],
        workingDirectory,
      );

      assert.equal(await repo.getFileMode("file1.txt"), "100755");
      assert.equal(await repo.getFileMode("file[1].txt"), "100644");
      assert.equal(await repo.getFileMode("file[12].txt"), null);
    });

    it("attributes blame lines to the right commits and authors", async () => {
      const blame = await repo.getBlame(path.join(workingDirectory, "moved.txt"));
      assert.equal(blame.lines.length, 2);
      assert.equal(blame.lines[0].line, 1);
      assert.equal(blame.lines[0].author.name, "Author One");
      assert.equal(blame.lines[0].summary, "first");
      assert.equal(blame.lines[1].line, 2);
      assert.equal(blame.lines[1].author.name, "Author Two");
      assert.equal(blame.lines[1].summary, "second");
      assert.notEqual(blame.lines[0].sha, blame.lines[1].sha);
    });

    it("looks past a whitespace-only change when asked to", async () => {
      await operations.setConfig("user.name", "Author Three");
      await operations.setConfig("user.email", "three@example.com");
      // Reindent the first line and nothing else.
      fs.writeFileSync(path.join(workingDirectory, "moved.txt"), "    alpha\nBETA\n");
      await operations.stageFiles(["moved.txt"]);
      await operations.commit("reindent");

      const filePath = path.join(workingDirectory, "moved.txt");
      const attributed = await repo.getBlame(filePath);
      assert.equal(attributed.lines[0].author.name, "Author Three");

      const ignoring = await repo.getBlame(filePath, { ignoreWhitespace: true });
      assert.equal(ignoring.lines[0].author.name, "Author One");
      assert.equal(ignoring.lines[1].author.name, "Author Two");
    });

    it("resolves an empty page for an unborn repository", async () => {
      const unbornDirectory = globalThis.createTempDirectory("repository-history-unborn");
      await operationProvider.initializeRepository(unbornDirectory, { initialBranch: "main" });
      const unbornRepo = await createGitRepository(unbornDirectory);

      try {
        assert.deepEqual(await unbornRepo.getCommits(), {
          commits: [],
          hasMore: false,
          nextCursor: null,
        });
      } finally {
        unbornRepo.destroy();
      }
    });
  });
});
