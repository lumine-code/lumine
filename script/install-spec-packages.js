// Provisions the packages a spec suite activates but the editor no longer
// bundles.
//
//   node script/install-spec-packages.js --package <dir> --home <dir>
//                       [--ref master | --sha <name>=<full-sha> ... | --lock <json>]
//                       [--github-env <path>]
//   node script/install-spec-packages.js --package <dir> --lock <json> --refresh <name>
//
// A package names its spec-time neighbours in a top-level `specPackages` array
// in its manifest — packages its specs activate by name that are installed on
// demand rather than bundled. This clones each one into <home>/packages/<name>
// and installs its dependencies, so a spec run started with LUMINE_HOME=<home>
// and LUMINE_TEST_PACKAGES="<names>" finds them: the test bootstrap
// (spec/helpers/build-environment.js) links each named package from
// $LUMINE_HOME/packages into the scratch config dir it builds per run.
//
// Repeat --sha once per declared spec package, or use --lock with a JSON
// object mapping package names to full commit SHAs. A lock may cover multiple
// suites. Existing checkouts and links must already be clean and at the
// requested revisions. Missing packages are fetched from GitHub by SHA.
//
// A package without the field is a strict no-op, so any CI can run this
// unconditionally. With --github-env (a GITHUB_ENV-format file; the flag is
// not named --env-file because node consumes that option itself, wherever it
// appears in argv), LUMINE_HOME and LUMINE_TEST_PACKAGES are appended for the
// later spec step — only after every package provisioned, so a failure exports
// nothing.
//
// Native dependencies must support the editor's Electron runtime. This helper
// runs their ordinary install scripts; it does not force an Electron ABI rebuild.

require("../src/platform/electron-rm-sync-compatibility");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ATTEMPTS = 3;

// The name becomes a clone URL and a path segment, so nothing outside the
// ecosystem's package-name alphabet may pass.
const NAME = /^[a-z0-9][a-z0-9-]*$/;
const SHA = /^[a-f0-9]{40}$/i;

const FLAGS = {
  "--package": "package",
  "--home": "home",
  "--ref": "ref",
  "--lock": "lock",
  "--refresh": "refresh",
  "--github-env": "envFile",
};

function parseArguments(argv) {
  const options = { shas: new Map() };
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (value == null || value.startsWith("--")) {
      throw new Error(`missing value for ${flag}`);
    }
    if (flag === "--sha") {
      const [name, sha, extra] = value.split("=");
      if (!NAME.test(name) || !SHA.test(sha) || extra !== undefined) {
        throw new Error(`invalid --sha ${JSON.stringify(value)} (expected name=40-hex-commit)`);
      }
      if (options.shas.has(name)) throw new Error(`duplicate --sha for ${name}`);
      options.shas.set(name, sha.toLowerCase());
    } else if (Object.hasOwn(FLAGS, flag)) {
      if ((flag === "--lock" || flag === "--refresh") && options[FLAGS[flag]] !== undefined)
        throw new Error(`duplicate ${flag}`);
      options[FLAGS[flag]] = value;
    } else {
      throw new Error(`unknown argument ${flag}`);
    }
  }
  if (options.refresh !== undefined) {
    if (
      !options.package ||
      !options.lock ||
      options.home !== undefined ||
      options.envFile !== undefined
    )
      throw new Error("--refresh requires --package and --lock without --home or --github-env");
  } else if (!options.package || !options.home) {
    throw new Error("--package and --home are required");
  }
  if (options.lock !== undefined && (options.ref !== undefined || options.shas.size)) {
    throw new Error("--lock cannot be used with --ref or --sha");
  }
  if (options.shas.size && options.ref !== undefined) {
    throw new Error("use either --ref or --sha");
  }
  return options;
}

function validateShas(names, shas) {
  const missing = names.filter((name) => !shas.has(name));
  const unexpected = [...shas.keys()].filter((name) => !names.includes(name));
  const errors = [];
  if (missing.length) errors.push(`missing --sha for ${missing.join(", ")}`);
  if (unexpected.length)
    errors.push(`--sha supplied for undeclared packages: ${unexpected.join(", ")}`);
  if (errors.length) throw new Error(errors.join(". "));
}

function readLock(lockFile, names) {
  const file = path.resolve(lockFile);
  let pins;
  try {
    pins = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`read spec package lock ${file}: ${error.message}`, { cause: error });
  }
  if (pins === null || typeof pins !== "object" || Array.isArray(pins)) {
    throw new Error(
      "spec package lock must be an object mapping package names to full commit SHAs",
    );
  }

  const shas = new Map();
  for (const [name, sha] of Object.entries(pins)) {
    if (!NAME.test(name) || typeof sha !== "string" || !SHA.test(sha)) {
      throw new Error(`invalid spec package lock entry for ${JSON.stringify(name)}`);
    }
    shas.set(name, sha.toLowerCase());
  }
  const missing = names.filter((name) => !shas.has(name));
  if (missing.length) throw new Error(`spec package lock missing ${missing.join(", ")}`);
  return shas;
}

function withAttempts(label, action) {
  let failure = null;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    failure = action();
    if (failure == null) return null;
    if (attempt < ATTEMPTS)
      console.warn(`warning: ${label} failed (attempt ${attempt}): ${failure}`);
  }
  return failure;
}

function packageUrl(name) {
  return `https://github.com/lumine-code/${name}.git`;
}

// A local suite can pass against a newer sibling while CI provisions an old
// peer. Resolve only the requested published head. The lock also serves
// other suites, whose entries must survive a targeted refresh.
function refreshLock(lockFile, names, name) {
  if (!names.includes(name)) throw new Error(`undeclared spec package ${name}`);
  const file = path.resolve(lockFile);
  const pins = readLock(file, names);
  const ref = "refs/heads/master";
  const remote = git(
    path.dirname(file),
    "ls-remote",
    "--refs",
    "--exit-code",
    packageUrl(name),
    ref,
  );
  const [sha, branch] = remote.split("\t");
  if (!SHA.test(sha) || branch !== ref) throw new Error(`invalid published head for ${name}`);
  if (pins.get(name) === sha) return;
  pins.set(name, sha);
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(pins), null, 2) + "\n", {
    flag: "wx",
  });
  try {
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  console.log(`spec package ${name} pinned at ${sha}`);
}

function clone(name, ref, target) {
  return withAttempts(`clone ${name}`, () => {
    fs.rmSync(target, { recursive: true, force: true });
    const result = spawnSync(
      "git",
      ["clone", "--depth", "1", "--quiet", "--branch", ref, packageUrl(name), target],
      { stdio: "inherit" },
    );
    if (result.error) return result.error.message;
    return result.status === 0 ? null : `git exited ${result.status}`;
  });
}

function git(directory, ...args) {
  const result = spawnSync("git", ["--no-optional-locks", ...args], {
    cwd: directory,
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || `git ${args[0]} exited ${result.status}`);
  }
  return result.stdout.trimEnd();
}

function readManifest(directory) {
  return JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
}

function readSpecPackageManifest(name, directory) {
  const manifest = readManifest(directory);
  if (manifest.name !== name || typeof manifest.engines?.lumine !== "string") {
    throw new Error(`package.json must declare name ${name} and engines.lumine`);
  }
  return manifest;
}

function verifySpecPackage(name, sha, target) {
  try {
    // Git reports expanded Windows paths even when the profile was requested
    // through a short-name alias. Compare native paths on both sides.
    const checkout = fs.realpathSync.native(target);
    const root = fs.realpathSync.native(git(checkout, "rev-parse", "--show-toplevel"));
    if (path.relative(checkout, root)) throw new Error("expected a Git worktree root");

    const head = git(checkout, "rev-parse", "--verify", "HEAD");
    if (head !== sha) throw new Error(`expected ${sha}, found ${head}`);

    const changes = git(
      checkout,
      "status",
      "--porcelain=v1",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    );
    if (changes) throw new Error(`local changes in Git worktree\n${changes}`);
    readSpecPackageManifest(name, checkout);
  } catch (error) {
    throw new Error(`spec package ${name} at ${target}: ${error.message}`, { cause: error });
  }
}

// Not --ignore-scripts: the allow-scripts gate governs, and a git-pinned
// dependency may emit its entry point from its prepare script.
function install(name, directory, manifest) {
  if (Object.keys(manifest.dependencies || {}).length === 0) return;

  const lockfile = fs.existsSync(path.join(directory, "package-lock.json"));
  const args = lockfile
    ? ["ci", "--omit=dev", "--no-audit", "--no-fund", "--allow-git=all"]
    : ["install", "--omit=dev", "--no-audit", "--no-fund", "--no-package-lock", "--allow-git=all"];
  const failure = withAttempts(`install ${name}`, () => {
    // A single shell command string: shell mode is what makes the npm.cmd shim
    // spawnable on Windows, and the arguments are fixed flags with nothing to
    // quote.
    const result = spawnSync(["npm", ...args].join(" "), {
      cwd: directory,
      stdio: "inherit",
      shell: true,
    });
    if (result.error) return result.error.message;
    return result.status === 0 ? null : `npm exited ${result.status}`;
  });
  if (failure != null) throw new Error(`install ${name}: ${failure}`);
}

function fetchSpecPackage(name, sha, target) {
  // Keep failed checkouts and installs out of the profile so a retry cannot
  // mistake an incomplete install for a ready package.
  const staging = fs.mkdtempSync(path.join(path.dirname(target), `.${name}-`));
  try {
    git(staging, "init", "--quiet", "--object-format=sha1");
    const failure = withAttempts(`fetch ${name} at ${sha}`, () => {
      try {
        git(staging, "fetch", "--quiet", "--depth", "1", packageUrl(name), sha);
        return null;
      } catch (error) {
        return error.message;
      }
    });
    if (failure != null) throw new Error(failure);
    git(staging, "checkout", "--quiet", "--detach", sha);
    install(name, staging, readSpecPackageManifest(name, staging));
    verifySpecPackage(name, sha, staging);
    fs.renameSync(staging, target);
  } catch (error) {
    throw new Error(`provision ${name} at ${sha}: ${error.message}`, { cause: error });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function provisionExact(names, shas, packagesDirectory) {
  const missing = [];
  for (const name of names) {
    const target = path.join(packagesDirectory, name);
    if (fs.lstatSync(target, { throwIfNoEntry: false })) {
      verifySpecPackage(name, shas.get(name), target);
    } else {
      missing.push(name);
    }
  }
  if (missing.length === 0) return;

  for (const name of missing) {
    fetchSpecPackage(name, shas.get(name), path.join(packagesDirectory, name));
  }
  for (const name of names) {
    verifySpecPackage(name, shas.get(name), path.join(packagesDirectory, name));
  }
}

function provisionByRef(names, ref, packagesDirectory) {
  for (const name of names) {
    const target = path.join(packagesDirectory, name);
    if (fs.existsSync(target)) {
      console.log(`spec package ${name} already present`);
      continue;
    }

    const failure = clone(name, ref, target);
    if (failure != null) throw new Error(`clone ${name}: ${failure}`);
    install(name, target, readManifest(target));
  }
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  const packageDirectory = path.resolve(options.package);
  if (!fs.existsSync(path.join(packageDirectory, "package.json"))) {
    throw new Error(`no package.json in ${packageDirectory}`);
  }

  const names = readManifest(packageDirectory).specPackages ?? [];
  if (!Array.isArray(names)) throw new Error("specPackages must be an array of package names");
  for (const name of names) {
    if (typeof name !== "string" || !NAME.test(name)) {
      throw new Error(`invalid spec package name ${JSON.stringify(name)}`);
    }
  }
  const uniqueNames = [...new Set(names)];
  if (options.refresh !== undefined) return refreshLock(options.lock, uniqueNames, options.refresh);
  if (options.shas.size) validateShas(uniqueNames, options.shas);
  if (uniqueNames.length === 0) {
    console.log("no spec packages declared");
    return;
  }

  const shas = options.lock === undefined ? options.shas : readLock(options.lock, uniqueNames);
  const home = path.resolve(options.home);
  const packagesDirectory = path.join(home, "packages");
  fs.mkdirSync(packagesDirectory, { recursive: true });
  if (shas.size) {
    provisionExact(uniqueNames, shas, packagesDirectory);
  } else {
    provisionByRef(uniqueNames, options.ref ?? "master", packagesDirectory);
  }

  console.log(`spec packages: ${uniqueNames.join(" ")} -> ${packagesDirectory}`);
  if (options.envFile) {
    fs.appendFileSync(
      options.envFile,
      `LUMINE_HOME=${home}\nLUMINE_TEST_PACKAGES=${uniqueNames.join(" ")}\n`,
    );
  }
}

try {
  main();
} catch (error) {
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
}
