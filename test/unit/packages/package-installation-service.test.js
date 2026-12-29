const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const https = require("node:https");
const { Readable } = require("node:stream");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const CSON = require("@lumine-code/season");
const tar = require("tar");
const PackageInstallationService = require("../../../src/packages/install/installation-service");

const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

describe("PackageInstallationService", function () {
  let root;
  let npmCalls;
  let manifest;
  let writeSourceFiles;
  let service;

  beforeEach(function () {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-installer-spec-"));
    npmCalls = 0;
    manifest = {
      name: "sample-package",
      version: "1.0.0",
      repository: "https://github.com/owner/repo.git",
      engines: { lumine: "*" },
    };
    // What the repository holds at the installed commit, written into whatever
    // directory the fetch puts it in — a staged checkout or an archive.
    writeSourceFiles = (directory) => {
      fs.writeFileSync(path.join(directory, "package.json"), `${JSON.stringify(manifest)}\n`);
    };
    service = new PackageInstallationService({
      packagesDirectory: root,
      gitCommand: "git",
      npmCommand: "npm",
      run: async (command, args, options) => {
        if (command === "git" && args[0] === "checkout") {
          writeSourceFiles(options.cwd);
          fs.mkdirSync(path.join(options.cwd, ".git"));
        }
        if (command === "npm") npmCalls++;
        return { stdout: "" };
      },
      capture: async () => ({ stdout: SHA }),
      resolveSource: async () => {
        throw new Error("moving refs must not be resolved for a hydrated card");
      },
      fetchUrl: async () => tarballResponse(),
      lumineVersion: "1.132.1",
    });
  });

  afterEach(function () {
    // Retries because Windows keeps a directory non-empty until the last handle on a child
    // closes, and `force` swallows only ENOENT.
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // A GitHub archive of the installed commit: one root directory holding the
  // repository's files, gzipped, served as a fetch response. `archivedSha`
  // states which commit the archive says it holds.
  async function tarballResponse({ archivedSha } = {}) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-installer-archive-"));
    const rootName = `repo-${SHA}`;
    fs.mkdirSync(path.join(scratch, rootName));
    writeSourceFiles(path.join(scratch, rootName));
    const archivePath = path.join(scratch, "archive.tar");
    await tar.c({ cwd: scratch, file: archivePath }, [rootName]);
    let body = fs.readFileSync(archivePath);
    if (archivedSha) body = Buffer.concat([paxGlobalHeader(archivedSha), body]);
    body = zlib.gzipSync(body);
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () =>
        body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    };
  }

  // The two blocks a `git archive` puts first: a header of type "g" and the
  // extended records it announces, of which only `comment` matters here.
  function paxGlobalHeader(sha) {
    let record = "";
    for (let length = 1; length < 512; length++) {
      const candidate = `${length} comment=${sha}\n`;
      if (candidate.length === length) {
        record = candidate;
        break;
      }
    }

    const header = Buffer.alloc(512, 0);
    header.write("pax_global_header", 0, "ascii");
    header.write("0000644\0", 100, "ascii"); // mode
    header.write("0000000\0", 108, "ascii"); // uid
    header.write("0000000\0", 116, "ascii"); // gid
    header.write(`${record.length.toString(8).padStart(11, "0")}\0`, 124, "ascii"); // size
    header.write("00000000000\0", 136, "ascii"); // mtime
    header.write("        ", 148, "ascii"); // checksum, blank while it is summed
    header.write("g", 156, "ascii"); // type
    header.write("ustar\0" + "00", 257, "ascii");
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");

    const payload = Buffer.alloc(512, 0);
    payload.write(record, 0, "ascii");
    return Buffer.concat([header, payload]);
  }

  function pack(overrides = {}) {
    return {
      name: "sample-package",
      repository: "owner/repo",
      installSource: "owner/repo",
      resolvedSha: SHA,
      selectedRef: { type: "latest", value: "v1.0.0" },
      updatePolicy: "latest-tag",
      ...overrides,
    };
  }

  it("installs the exact hydrated SHA and writes an origin receipt", async () => {
    const installed = await service.install(pack());
    const written = JSON.parse(fs.readFileSync(path.join(installed.target, "package.json")));
    assert.equal(npmCalls, 1);
    assert.equal(installed.resolvedSha, SHA);
    assert.partialDeepStrictEqual(written.apmInstallSource, {
      origin: "github.com/owner/repo",
      updatePolicy: "latest-tag",
      sha: SHA,
    });
    assert.equal(fs.existsSync(path.join(installed.target, ".git")), false);
  });

  it("allows transitive Git dependencies for validated older refs without a project npm policy", async () => {
    manifest.dependencies = {
      "pinned-library": `github:owner/pinned-library#${SHA}`,
    };
    const run = service.run;
    let npmInvocation;
    service.run = async (command, args, options) => {
      if (command === "npm") {
        assert.equal(fs.existsSync(path.join(options.cwd, ".npmrc")), false);
        npmInvocation = { args, cwd: options.cwd };
      }
      return run(command, args, options);
    };

    const installed = await service.install(pack());

    assert.deepEqual(npmInvocation.args, [
      "install",
      "--omit=dev",
      "--legacy-peer-deps",
      "--allow-git=all",
    ]);
    assert.equal(path.dirname(npmInvocation.cwd), root);
    assert.equal(fs.existsSync(path.join(installed.target, ".npmrc")), false);
  });

  it("keeps the hook-owned lifecycle state for afterSwap without using a returned replacement", async (t) => {
    let state;
    const snapshot = { lifecycleState: "loaded" };
    service.beforeSwap = async (_name, _target, lifecycleState) => {
      state = lifecycleState;
      lifecycleState.snapshot = snapshot;
      return { snapshot: { lifecycleState: "active" } };
    };
    service.afterSwap = t.mock.fn(async (_name, _metadata, current) => {
      assert.equal(current, state);
      assert.equal(current.snapshot, snapshot);
    });

    await service.install(pack());

    assert.equal(service.afterSwap.mock.callCount(), 1);
  });

  for (const rollbackFails of [false, true]) {
    it(`preserves a rejected beforeSwap snapshot and original files${rollbackFails ? " while reporting rollback failure" : ""}`, async (t) => {
      const target = path.join(root, "sample-package");
      fs.mkdirSync(target);
      const originalManifest = JSON.stringify({
        ...manifest,
        version: "0.9.0",
      });
      fs.writeFileSync(path.join(target, "package.json"), originalManifest);
      fs.writeFileSync(path.join(target, "old-marker"), "original files");
      const original = new Error("Unload observer failed after cleanup");
      const rollback = new Error("Lifecycle restoration failed");
      const snapshot = { lifecycleState: "active", packageState: { value: "original" } };
      let state;
      t.mock.method(service, "beforeSwap", async (_name, _target, current) => {
        state = current;
        current.snapshot = snapshot;
        throw original;
      });
      t.mock.method(service, "afterSwap");
      t.mock.method(service, "afterRollback", async (_name, current) => {
        assert.equal(current, state);
        assert.equal(current.snapshot, snapshot);
        if (rollbackFails) throw rollback;
      });
      t.mock.method(fs.promises, "rename");
      let failure;

      await service.install(pack()).catch((error) => (failure = error));

      if (rollbackFails) {
        assert.equal(failure instanceof AggregateError, true);
        assert.deepEqual(failure.errors, [original, rollback]);
        assert.equal(failure.cause, original);
      } else {
        assert.equal(failure, original);
      }
      assert.ok(
        service.beforeSwap.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, ["sample-package", target, state]),
        ),
      );
      assert.ok(
        service.afterRollback.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, ["sample-package", state]),
        ),
      );
      assert.equal(service.afterSwap.mock.callCount(), 0);
      assert.equal(fs.promises.rename.mock.callCount(), 0);
      assert.equal(fs.readFileSync(path.join(target, "package.json"), "utf8"), originalManifest);
      assert.equal(fs.readFileSync(path.join(target, "old-marker"), "utf8"), "original files");
      assert.deepEqual(fs.readdirSync(root), ["sample-package"]);
    });
  }

  it("uses a temporary package.json to install a JSONC manifest", async () => {
    writeSourceFiles = (directory) => {
      fs.writeFileSync(
        path.join(directory, "package.jsonc"),
        `// the manifest
${JSON.stringify(manifest, null, 2)}
`,
      );
    };
    const originalRun = service.run;
    service.run = async (command, args, options) => {
      const result = await originalRun(command, args, options);
      if (command === "npm") {
        assert.equal(fs.existsSync(path.join(options.cwd, "package.json")), true);
      }
      return result;
    };

    const installed = await service.install(pack());
    assert.equal(fs.existsSync(path.join(installed.target, "package.json")), false);
    const written = CSON.readFileSync(path.join(installed.target, "package.jsonc"));
    assert.equal(written.apmInstallSource.sha, SHA);
  });

  it("downloads a GitHub package as an archive of the resolved commit", async () => {
    const requested = [];
    service.fetchUrl = async (url) => {
      requested.push(url);
      return tarballResponse();
    };
    const gitCalls = [];
    const originalRun = service.run;
    service.run = async (command, args, options) => {
      gitCalls.push(command);
      return originalRun(command, args, options);
    };

    const installed = await service.install(pack());
    // The commit addresses the archive, never the tag that resolved to it.
    assert.deepEqual(requested, [`https://codeload.github.com/owner/repo/tar.gz/${SHA}`]);
    assert.deepEqual(gitCalls, ["npm"]);
    assert.equal(installed.resolvedSha, SHA);
    const written = JSON.parse(fs.readFileSync(path.join(installed.target, "package.json")));
    assert.equal(written.apmInstallSource.sha, SHA);
  });

  it("streams a pinned GitHub archive without using browser fetch", async (t) => {
    const bytes = Buffer.from(await (await tarballResponse({ archivedSha: SHA })).arrayBuffer());
    const target = `https://codeload.github.com/owner/repo/tar.gz/${SHA}`;
    const download = new PackageInstallationService({});
    const get = t.mock.method(https, "get", (url, options, reply) => {
      assert.equal(url.href, target);
      assert.ok(options.agent instanceof https.Agent);
      const body = Readable.from([bytes.subarray(0, 16), bytes.subarray(16)]);
      body.statusCode = 200;
      reply(body);
      return Object.assign(new EventEmitter(), { setTimeout() {} });
    });
    await download.fetchTarball(target, root, { sha: SHA }, "owner/repo");
    assert.equal(get.mock.callCount(), 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "package.json"))), manifest);
    assert.equal(fs.existsSync(path.join(root, ".lumine-archive.tar.gz")), false);
  });

  it("refuses other hosts, moving refs and redirects before extracting package contents", async (t) => {
    const target = `https://codeload.github.com/owner/repo/tar.gz/${SHA}`;
    const download = new PackageInstallationService({});
    const get = t.mock.method(https, "get", (url, _options, reply) => {
      assert.equal(url.href, target);
      const body = Readable.from([]);
      body.statusCode = 302;
      body.headers = { location: "https://example.invalid/elsewhere" };
      reply(body);
      return Object.assign(new EventEmitter(), { setTimeout() {} });
    });
    for (const url of [
      target.replace("https:", "http:"),
      target.replace("codeload.github.com", "example.invalid"),
      target.replace(SHA, "master"),
    ]) {
      await assert.rejects(
        download.fetchTarball(url, root, { sha: SHA }, "owner/repo"),
        /commit archive URL/,
      );
    }
    assert.equal(get.mock.callCount(), 0);
    await assert.rejects(download.fetchTarball(target, root, { sha: SHA }, "owner/repo"), /302/);
    assert.equal(get.mock.callCount(), 1);
    assert.deepEqual(fs.readdirSync(root), []);
  });

  it("cleans the stage and allows retry when the archive runtime cannot load", async (t) => {
    const load = t.mock.method(service, "loadArchive", async () => {
      throw new Error("Archive import unavailable");
    });
    await assert.rejects(service.install(pack()), { message: "Archive import unavailable" });
    assert.deepEqual(fs.readdirSync(root), []);
    assert.equal(npmCalls, 0);
    load.mock.restore();
    const installed = await service.install(pack());
    assert.equal(installed.resolvedSha, SHA);
    assert.equal(fs.existsSync(path.join(installed.target, "package.json")), true);
    assert.equal(npmCalls, 1);
  });

  it("fetches a package hosted anywhere else with git", async (t) => {
    const load = t.mock.method(service, "loadArchive");
    manifest.repository = "https://git.example.test/owner/repo.git";
    service.fetchUrl = async () => {
      throw new Error("a non-GitHub package has no archive to download");
    };
    const gitCalls = [];
    const originalRun = service.run;
    service.run = async (command, args, options) => {
      if (command === "git") gitCalls.push(args[0]);
      return originalRun(command, args, options);
    };

    const installed = await service.install(
      pack({
        repository: "https://git.example.test/owner/repo.git",
        installSource: "https://git.example.test/owner/repo.git#tag:v1.0.0",
        selectedRef: { type: "tag", value: "v1.0.0" },
      }),
    );
    assert.deepEqual(gitCalls, ["init", "remote", "fetch", "checkout"]);
    assert.equal(fs.existsSync(path.join(installed.target, ".git")), false);
    assert.equal(installed.metadata.apmInstallSource.origin, "git.example.test/owner/repo");
    assert.equal(load.mock.callCount(), 0);
  });

  it("rejects a mismatched manifest before npm runs", async () => {
    manifest.repository = "different/repository";
    await service.install(pack()).then(
      () => Promise.reject(new Error("expected rejection")),
      (error) => {
        assert.ok(error.message.includes("does not match install origin"));
        assert.equal(npmCalls, 0);
      },
    );
  });

  it("rejects a semantic tag whose manifest version differs", async () => {
    manifest.version = "2.0.0";
    await service.install(pack()).then(
      () => Promise.reject(new Error("expected rejection")),
      (error) => {
        assert.ok(error.message.includes("does not match package version"));
        assert.equal(npmCalls, 0);
      },
    );
  });

  it("blocks another community origin unless Replace is explicit", async () => {
    const target = path.join(root, "sample-package");
    fs.mkdirSync(target);
    fs.writeFileSync(
      path.join(target, "package.json"),
      JSON.stringify({
        name: "sample-package",
        repository: "other/repo",
        engines: { lumine: "*" },
      }),
    );
    await service.install(pack()).then(
      () => Promise.reject(new Error("expected rejection")),
      (error) => {
        assert.ok(error.message.includes("Use Replace"));
        assert.equal(npmCalls, 0);
      },
    );
  });

  it("treats a linked package directory as an occupied install slot", async () => {
    const linkedSource = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-linked-slot-"));
    fs.writeFileSync(
      path.join(linkedSource, "package.json"),
      JSON.stringify({
        name: "sample-package",
        repository: "other/repo",
        engines: { lumine: "*" },
      }),
    );
    fs.symlinkSync(
      linkedSource,
      path.join(root, "sample-package"),
      process.platform === "win32" ? "junction" : "dir",
    );

    await service
      .install(pack())
      .then(
        () => Promise.reject(new Error("expected rejection")),
        (error) => assert.ok(error.message.includes("Use Replace")),
      )
      .finally(() => {
        // Detach the test-owned alias while its synthetic target still exists.
        try {
          fs.unlinkSync(path.join(root, "sample-package"));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        fs.rmSync(linkedSource, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      });
  });

  it("requires uninstall when another ref of the same origin changes its package name", async () => {
    const oldSlot = path.join(root, "old-package-name");
    fs.mkdirSync(oldSlot);
    fs.writeFileSync(
      path.join(oldSlot, "package.json"),
      JSON.stringify({
        name: "old-package-name",
        repository: "owner/repo",
        engines: { lumine: "*" },
        apmInstallSource: { type: "git", origin: "github.com/owner/repo" },
      }),
    );

    await service.install(pack()).then(
      () => Promise.reject(new Error("expected rejection")),
      (error) => assert.ok(error.message.includes('already installed as "old-package-name"')),
    );
  });

  it("replaces the directory an installed package occupies, whatever it is called", async () => {
    const existing = path.join(root, "sample-package-checkout");
    fs.mkdirSync(existing);
    fs.writeFileSync(
      path.join(existing, "package.json"),
      JSON.stringify({
        name: "sample-package",
        version: "0.9.0",
        repository: "owner/repo",
        engines: { lumine: "*" },
        apmInstallSource: { type: "git", origin: "github.com/owner/repo", sha: "b".repeat(40) },
      }),
    );

    const installed = await service.install(pack());
    // Updating in place, rather than leaving the old directory next to a
    // new one that would shadow it.
    assert.equal(installed.target, existing);
    assert.equal(fs.existsSync(path.join(root, "sample-package")), false);
    const written = JSON.parse(fs.readFileSync(path.join(existing, "package.json")));
    assert.equal(written.version, "1.0.0");
    assert.equal(written.apmInstallSource.sha, SHA);
  });

  it("refuses an archive whose commit is not the one that was resolved", async () => {
    // GitHub states the commit an archive was made from in its pax global
    // header; a moved tag would deliver a different one.
    service.fetchUrl = async () => tarballResponse({ archivedSha: "c".repeat(40) });

    await service.install(pack()).then(
      () => Promise.reject(new Error("expected rejection")),
      (error) => {
        assert.ok(error.message.includes("Repository ref changed while installing"));
        assert.equal(npmCalls, 0);
      },
    );
  });

  describe("::removePath()", function () {
    // A linked package points at a working copy that belongs to the user.
    // Removing the package removes the link and nothing behind it.
    function linkedPackage(kind) {
      const source = path.join(root, `source-${kind}`);
      const link = path.join(root, `link-${kind}`);
      fs.mkdirSync(path.join(source, "lib"), { recursive: true });
      fs.writeFileSync(path.join(source, "package.json"), "{}");
      fs.writeFileSync(path.join(source, "lib", "main.js"), "module.exports = {};");
      fs.symlinkSync(source, link, kind);
      return { source, link };
    }

    it("removes a link without touching what it points at", async () => {
      // "junction" on Windows, a directory symlink everywhere else: both are
      // what `lumine --link` creates on their platform.
      const kind = process.platform === "win32" ? "junction" : "dir";
      const { source, link } = linkedPackage(kind);

      await PackageInstallationService.removePath(link);
      assert.equal(fs.existsSync(link), false);
      assert.deepEqual(fs.readdirSync(source).sort(), ["lib", "package.json"]);
      assert.equal(fs.existsSync(path.join(source, "lib", "main.js")), true);
    });

    it("removes a real package directory and everything in it", async () => {
      const packagePath = path.join(root, "a-package");
      fs.mkdirSync(path.join(packagePath, "lib"), { recursive: true });
      fs.writeFileSync(path.join(packagePath, "lib", "main.js"), "module.exports = {};");

      await PackageInstallationService.removePath(packagePath);
      assert.equal(fs.existsSync(packagePath), false);
    });

    it("does nothing for a path that is already gone", async () => {
      await PackageInstallationService.removePath(path.join(root, "nothing-here"));
    });
  });

  it("sweeps the directories an interrupted install left behind", async () => {
    const stage = path.join(root, ".lumine-stage-abc123");
    const backup = path.join(root, ".lumine-backup-sample-package-1-2");
    const keep = path.join(root, "sample-package");
    for (const directory of [stage, backup, keep]) fs.mkdirSync(directory);

    const swept = await PackageInstallationService.sweep(root);
    assert.deepEqual(swept.sort(), [backup, stage].sort());
    assert.equal(fs.existsSync(stage), false);
    assert.equal(fs.existsSync(backup), false);
    assert.equal(fs.existsSync(keep), true);
  });

  it("sweeps staging directories without reading installed manifests", async (t) => {
    const stage = path.join(root, ".lumine-stage-abc123");
    const installed = path.join(root, "sample-package");
    fs.mkdirSync(stage);
    fs.mkdirSync(installed);
    writeSourceFiles(installed);
    t.mock.method(CSON, "readFileSync");

    assert.deepEqual(await PackageInstallationService.sweep(root), [stage]);
    assert.equal(CSON.readFileSync.mock.callCount(), 0);
    assert.equal(fs.existsSync(installed), true);
  });

  it("sweeps an identified backup when its package is installed under another name", async () => {
    const backup = path.join(root, ".lumine-backup-sample-package-1-2");
    const installed = path.join(root, "local-directory-name");
    fs.mkdirSync(backup);
    fs.mkdirSync(installed);
    writeSourceFiles(backup);
    writeSourceFiles(installed);

    assert.deepEqual(await PackageInstallationService.sweep(root), [backup]);
    assert.equal(fs.existsSync(installed), true);
  });

  it("lets startup sweep a committed backup when install-time cleanup cannot remove it", async (t) => {
    const target = path.join(root, "sample-package");
    fs.mkdirSync(target);
    writeSourceFiles(target);
    const remove = service.remove.bind(service);
    let backup;
    t.mock.method(service, "remove", async (pathname) => {
      if (path.basename(pathname).startsWith(".lumine-backup-")) {
        backup = pathname;
        throw new Error("old package directory is locked until restart");
      }
      return remove(pathname);
    });

    await assert.doesNotReject(service.install(pack()));

    assert.notEqual(backup, undefined);
    assert.equal(fs.existsSync(backup), true);
    assert.deepEqual(await PackageInstallationService.sweep(root), [backup]);
    assert.equal(fs.existsSync(backup), false);
    assert.equal(fs.existsSync(target), true);
  });

  it("preserves an interrupted backup when no installed copy can replace it", async () => {
    const backup = path.join(root, ".lumine-backup-orphaned-package-1-2");
    fs.mkdirSync(backup);
    fs.writeFileSync(
      path.join(backup, "package.json"),
      JSON.stringify({ name: "orphaned-package", engines: { lumine: "*" } }),
    );

    assert.ok(!(await PackageInstallationService.sweep(root)).includes(backup));
    assert.equal(fs.existsSync(backup), true);
  });

  it("does not reload an existing package when preparation fails before unloading", async (t) => {
    const originalRun = service.run;
    service.run = async (command, args, options) => {
      if (command === "npm") throw new Error("npm failed");
      return originalRun(command, args, options);
    };
    t.mock.method(service, "beforeSwap");
    t.mock.method(service, "afterRollback");

    await service.install(pack()).then(
      () => Promise.reject(new Error("expected rejection")),
      (error) => {
        assert.ok(error.message.includes("npm failed"));
        assert.equal(service.beforeSwap.mock.callCount(), 0);
        assert.equal(service.afterRollback.mock.callCount(), 0);
      },
    );
  });

  it("restores the old directory when the atomic swap fails", async (t) => {
    const target = path.join(root, "sample-package");
    fs.mkdirSync(target);
    fs.writeFileSync(
      path.join(target, "package.json"),
      JSON.stringify({
        name: "sample-package",
        repository: "other/repo",
        engines: { lumine: "*" },
      }),
    );
    fs.writeFileSync(path.join(target, "old-marker"), "old");
    const originalRename = fs.promises.rename;
    let renameCalls = 0;
    t.mock.method(fs.promises, "rename", (from, to) => {
      renameCalls++;
      if (renameCalls === 2) return Promise.reject(new Error("swap failed"));
      return originalRename(from, to);
    });

    await service.install(pack(), { allowReplace: true }).then(
      () => Promise.reject(new Error("expected rejection")),
      (error) => {
        assert.ok(error.message.includes("swap failed"));
        assert.equal(fs.readFileSync(path.join(target, "old-marker"), "utf8"), "old");
      },
    );
  });

  it("reloads the previous package with its receipt intact after a failed update rolls back", async (t) => {
    // An update reinstalls the same origin at a new SHA. If the swap fails after
    // the active instance was unloaded, the rollback must both restore the old
    // directory (and its receipt) and reload the instance it unloaded.
    const target = path.join(root, "sample-package");
    fs.mkdirSync(target);
    fs.writeFileSync(
      path.join(target, "package.json"),
      JSON.stringify({
        name: "sample-package",
        version: "0.9.0",
        repository: "owner/repo",
        engines: { lumine: "*" },
        apmInstallSource: {
          type: "git",
          origin: "github.com/owner/repo",
          sha: "b".repeat(40),
        },
      }),
    );
    fs.writeFileSync(path.join(target, "old-marker"), "old");

    t.mock.method(service, "beforeSwap");
    t.mock.method(service, "afterSwap");
    t.mock.method(service, "afterRollback");

    const originalRename = fs.promises.rename;
    let renameCalls = 0;
    t.mock.method(fs.promises, "rename", (from, to) => {
      renameCalls++;
      if (renameCalls === 2) return Promise.reject(new Error("swap failed"));
      return originalRename(from, to);
    });

    await service.install(pack()).then(
      () => Promise.reject(new Error("expected rejection")),
      (error) => {
        assert.ok(error.message.includes("swap failed"));
        // The active instance was unloaded, so rollback must reload it and
        // must not run the success path.
        assert.equal(service.beforeSwap.mock.callCount(), 1);
        assert.deepEqual(service.beforeSwap.mock.calls[0].arguments.slice(0, 2), [
          "sample-package",
          target,
        ]);
        assert.notEqual(service.afterRollback.mock.callCount(), 0);
        assert.equal(service.afterRollback.mock.calls[0].arguments[0], "sample-package");
        assert.equal(
          service.afterRollback.mock.calls[0].arguments[1],
          service.beforeSwap.mock.calls[0].arguments[2],
        );
        assert.equal(service.afterSwap.mock.callCount(), 0);
        // The previous directory and its receipt are restored unchanged.
        assert.equal(fs.readFileSync(path.join(target, "old-marker"), "utf8"), "old");
        const restored = JSON.parse(fs.readFileSync(path.join(target, "package.json")));
        assert.equal(restored.version, "0.9.0");
        assert.equal(restored.apmInstallSource.sha, "b".repeat(40));
      },
    );
  });

  it("restores the original lifecycle when moving the old directory fails", async (t) => {
    const target = path.join(root, "sample-package");
    fs.mkdirSync(target);
    writeSourceFiles(target);
    const moveError = new Error("old package directory is locked");
    let state;
    service.beforeSwap = async (_name, _target, current) => {
      state = current;
      state.lifecycle = "active";
    };
    service.beforeRollback = t.mock.fn();
    service.afterRollback = t.mock.fn();
    t.mock.method(fs.promises, "rename", async () => {
      throw moveError;
    });

    await assert.rejects(service.install(pack()), (thrown) => thrown === moveError);

    assert.equal(service.beforeRollback.mock.callCount(), 0);
    assert.deepEqual(
      service.afterRollback.mock.calls.map((call) => call.arguments),
      [["sample-package", state]],
    );
    assert.deepEqual(fs.readdirSync(root), ["sample-package"]);
  });

  it("quiesces the candidate with its files still present and reconciles after restoring the old files", async () => {
    const target = path.join(root, "sample-package");
    fs.mkdirSync(target);
    writeSourceFiles(target);
    const oldMarker = path.join(target, "old-marker");
    fs.writeFileSync(oldMarker, "old");
    const activationError = new Error("candidate activation failed");
    const observerError = new Error("candidate stopped before an observer rejected");
    const restorationError = new Error("original lifecycle restoration failed");
    const phases = [];
    let state;
    service.afterSwap = async (_name, _metadata, current) => {
      state = current;
      phases.push("activate");
      throw activationError;
    };
    service.beforeRollback = async (name, current, packagePath) => {
      assert.equal(name, "sample-package");
      assert.equal(current, state);
      assert.equal(packagePath, target);
      assert.equal(fs.existsSync(path.join(target, "package.json")), true);
      assert.equal(fs.existsSync(oldMarker), false);
      phases.push("quiesce");
      return { errors: [observerError] };
    };
    service.afterRollback = async (_name, current) => {
      assert.equal(current, state);
      assert.equal(fs.readFileSync(oldMarker, "utf8"), "old");
      phases.push("restore");
      throw restorationError;
    };

    let failure;
    await service.install(pack()).catch((error) => (failure = error));

    assert.deepEqual(phases, ["activate", "quiesce", "restore"]);
    assert.equal(failure instanceof AggregateError, true);
    assert.equal(failure.cause, activationError);
    assert.deepEqual(failure.errors, [activationError, observerError, restorationError]);
    assert.deepEqual(fs.readdirSync(root), ["sample-package"]);
  });

  it("retains the candidate and a linked backup when quiescence cannot be confirmed", async (t) => {
    const checkout = path.join(root, "checkout");
    const installed = path.join(root, "installed");
    const target = path.join(installed, "sample-package");
    fs.mkdirSync(checkout);
    fs.mkdirSync(installed);
    writeSourceFiles(checkout);
    fs.writeFileSync(path.join(checkout, "old-marker"), "old");
    fs.symlinkSync(checkout, target, process.platform === "win32" ? "junction" : "dir");
    service.packagesDirectory = installed;
    const activationError = new Error("candidate activation failed");
    const quiescenceError = new Error("candidate is still using its files");
    service.afterSwap = async () => {
      throw activationError;
    };
    service.beforeRollback = async () => {
      throw quiescenceError;
    };
    service.afterRollback = t.mock.fn();

    let failure;
    await service.install(pack()).catch((error) => (failure = error));

    assert.equal(failure instanceof AggregateError, true);
    assert.equal(failure.cause, activationError);
    assert.deepEqual(failure.errors, [activationError, quiescenceError]);
    assert.equal(service.afterRollback.mock.callCount(), 0);
    assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
    assert.equal(fs.existsSync(path.join(target, "package.json")), true);
    const recoveryLink = fs
      .readdirSync(installed, { withFileTypes: true })
      .find((entry) => entry.isSymbolicLink());
    assert.notEqual(recoveryLink, undefined);
    const backup = path.join(installed, recoveryLink.name);
    assert.match(recoveryLink.name, /^\.lumine-recovery-/);
    assert.equal(fs.readFileSync(path.join(backup, "old-marker"), "utf8"), "old");
    assert.deepEqual(fs.readdirSync(checkout).sort(), ["old-marker", "package.json"]);
    assert.deepEqual(await PackageInstallationService.sweep(installed), []);
    assert.equal(fs.existsSync(backup), true);
  });

  it("does not restore package lifecycle after candidate directory removal fails", async (t) => {
    const activationError = new Error("candidate activation failed");
    const removalError = new Error("candidate directory is locked");
    const target = path.join(root, "sample-package");
    service.afterSwap = async () => {
      throw activationError;
    };
    service.beforeRollback = t.mock.fn();
    service.afterRollback = t.mock.fn();
    const remove = service.remove.bind(service);
    t.mock.method(service, "remove", async (file) => {
      if (file === target) throw removalError;
      return remove(file);
    });

    let failure;
    await service.install(pack()).catch((error) => (failure = error));

    assert.equal(failure instanceof AggregateError, true);
    assert.equal(failure.cause, activationError);
    assert.deepEqual(failure.errors, [activationError, removalError]);
    assert.deepEqual(
      service.beforeRollback.mock.calls.map((call) => call.arguments),
      [["sample-package", {}, target]],
    );
    assert.equal(service.afterRollback.mock.callCount(), 0);
    assert.equal(fs.existsSync(path.join(target, "package.json")), true);
  });

  it("preserves the backup and reports every failure when rollback cannot restore it", async (t) => {
    const target = path.join(root, "sample-package");
    fs.mkdirSync(target);
    fs.writeFileSync(
      path.join(target, "package.json"),
      JSON.stringify({
        name: "sample-package",
        version: "0.9.0",
        repository: "owner/repo",
        engines: { lumine: "*" },
      }),
    );
    fs.writeFileSync(path.join(target, "old-marker"), "old");
    service.afterSwap = async () => {
      throw new Error("new generation failed");
    };
    service.afterRollback = async () => {
      throw new Error("lifecycle restore failed");
    };
    t.mock.method(service, "afterRollback");

    const originalRename = fs.promises.rename;
    let renameCalls = 0;
    let backupPath;
    t.mock.method(fs.promises, "rename", (from, to) => {
      renameCalls++;
      if (renameCalls === 1) backupPath = to;
      if (renameCalls === 3) return Promise.reject(new Error("backup restore failed"));
      return originalRename(from, to);
    });

    let failure;
    try {
      await service.install(pack());
    } catch (error) {
      failure = error;
    }

    assert.equal(failure instanceof AggregateError, true);
    assert.deepEqual(
      failure.errors.map((error) => error.message),
      ["new generation failed", "backup restore failed"],
    );
    assert.equal(service.afterRollback.mock.callCount(), 0);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(backupPath), true);
    assert.equal(fs.readFileSync(path.join(backupPath, "old-marker"), "utf8"), "old");
    assert.ok(!(await PackageInstallationService.sweep(root)).includes(backupPath));
    assert.equal(fs.existsSync(backupPath), true);
  });

  it("reports a lifecycle restoration failure after the old files were restored", async () => {
    const target = path.join(root, "sample-package");
    fs.mkdirSync(target);
    fs.writeFileSync(
      path.join(target, "package.json"),
      JSON.stringify({
        name: "sample-package",
        version: "0.9.0",
        repository: "owner/repo",
        engines: { lumine: "*" },
      }),
    );
    fs.writeFileSync(path.join(target, "old-marker"), "old");
    service.afterSwap = async () => {
      throw new Error("new generation failed");
    };
    service.afterRollback = async () => {
      throw new Error("lifecycle restore failed");
    };

    let failure;
    try {
      await service.install(pack());
    } catch (error) {
      failure = error;
    }

    assert.equal(failure instanceof AggregateError, true);
    assert.deepEqual(
      failure.errors.map((error) => error.message),
      ["new generation failed", "lifecycle restore failed"],
    );
    assert.equal(fs.readFileSync(path.join(target, "old-marker"), "utf8"), "old");
  });
});
