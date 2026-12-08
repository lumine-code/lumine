"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const fs = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { Arch, Platform, build } = require("electron-builder");
const { whatToBuild } = require("./electron-builder");
const { runNativeFixture } = require("./native-process-fixture");

const projectDir = path.resolve(__dirname, "..");
const desktopName = "io.github.lumine-code.lumine.desktop";
const packagedExecutable = "/opt/Lumine/lumine";
const packagedLauncher = "/opt/Lumine/lumine-launcher";
const shell =
  process.platform === "win32"
    ? path.join(process.env.ProgramFiles || "C:/Program Files", "Git/bin/bash.exe")
    : "/bin/sh";

function sourceForMapping(args, destination) {
  const suffix = `=${destination}`;
  const mappings = args.filter((arg) => arg.endsWith(suffix));
  assert.equal(mappings.length, 1, `Expected one package mapping for ${destination}`);
  return mappings[0].slice(0, -suffix.length);
}

// Use the public builder hook immediately before fpm or AppImage packaging.
// The real targets generate their entries even on hosts without Linux tools.
async function generateTarget(target, directory) {
  const prepackaged = path.join(directory, "unpacked app");
  await fs.mkdir(path.join(prepackaged, "resources"), { recursive: true });

  const options = whatToBuild();
  let generated;
  await build({
    projectDir,
    prepackaged,
    targets: Platform.LINUX.createTarget([target], Arch.x64),
    config: { ...options, directories: { ...options.directories, output: directory } },
    effectiveOptionComputed: async (resolved) => {
      assert.equal(generated, undefined, `Expected one invocation for ${target}`);
      if (target === "appimage") {
        assert.equal(resolved.desktopFileName, desktopName);
        generated = { desktop: resolved.desktop };
      } else {
        const [args, desktop] = resolved;
        const desktopSource = sourceForMapping(args, `/usr/share/applications/${desktopName}`);
        assert.equal(desktop, desktopSource);
        generated = {
          desktop: await fs.readFile(desktopSource, "utf8"),
          launcher: await fs.readFile(sourceForMapping(args, packagedLauncher), "utf8"),
        };
      }
      return true;
    },
  });
  assert.ok(generated, `Builder did not generate the ${target} desktop entry`);
  return generated;
}

function parseEntry(contents) {
  const groups = new Map();
  let group;
  for (const line of contents.trimEnd().split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      const name = line.slice(1, -1);
      assert.ok(!groups.has(name), `Duplicate desktop group ${name}`);
      group = new Map();
      groups.set(name, group);
    } else {
      const equals = line.indexOf("=");
      assert.ok(group && equals > 0, `Invalid desktop line ${line}`);
      const key = line.slice(0, equals);
      assert.ok(!group.has(key), `Duplicate desktop key ${key}`);
      group.set(key, line.slice(equals + 1));
    }
  }
  return groups;
}

async function validateWithFreedesktopTool(t, file, contents) {
  if (process.platform !== "linux") return;
  await fs.writeFile(file, contents);
  const result = spawnSync("desktop-file-validate", [file], { encoding: "utf8", timeout: 5000 });
  if (result.error?.code === "ENOENT") {
    t.diagnostic("desktop-file-validate is unavailable");
    return;
  }
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

async function verifyLauncher(t, directory, launcher) {
  assert.ok(launcher.includes(`'${packagedExecutable}'`));
  assert.ok(!launcher.includes("--no-sandbox"));
  if (!existsSync(shell)) {
    t.diagnostic("POSIX shell is unavailable for launcher execution");
    return;
  }

  // Rebase just the install path to run the generated script against a probe.
  const executable = "./Editor Apps/lumine";
  await fs.mkdir(path.join(directory, "Editor Apps"));
  await fs.writeFile(
    path.join(directory, executable),
    [
      "#!/bin/sh",
      "printf '%s\\000' \"${LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT-unset}\" \\",
      '  "$GIO_LAUNCHED_DESKTOP_FILE" "${ELECTRON_RUN_AS_NODE-unset}" "$@"',
      "exit 23",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  await fs.writeFile(
    path.join(directory, "lumine-launcher"),
    launcher.replace(`'${packagedExecutable}'`, `'${executable}'`),
  );

  const desktopPath = `/some profile/applications/${desktopName}`;
  const env = { ...process.env, GIO_LAUNCHED_DESKTOP_FILE: desktopPath };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT;
  const scenarios = [
    { value: "unset", args: ["/some project/first file.txt", "/some project/second file.js"] },
    { value: "false", args: ["--new-window"] },
    { value: "true", args: ["--new-window"] },
  ];
  for (const { value, args } of scenarios) {
    if (value !== "unset") env.LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT = value;
    const result = await runNativeFixture(shell, ["./lumine-launcher", ...args], {
      cwd: directory,
      env,
      timeout: 5000,
      signal: t.signal,
    });
    assert.equal(result.status, 23, result.stderr);
    assert.deepEqual(result.stdout.split("\0"), [value, desktopPath, "unset", ...args, ""]);
  }
}

for (const target of ["deb", "rpm", "appimage"]) {
  test(`${target} target generates Lumine desktop integration`, { timeout: 30000 }, async (t) => {
    const temporaryRoot = await fs.realpath(tmpdir());
    const directory = await fs.mkdtemp(path.join(temporaryRoot, "lumine desktop "));
    t.after(async () => {
      assert.equal(path.dirname(await fs.realpath(directory)), temporaryRoot);
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const { desktop, launcher } = await generateTarget(target, directory);
    const groups = parseEntry(desktop);
    assert.deepEqual([...groups.keys()], ["Desktop Entry", "Desktop Action new-window"]);
    const entry = groups.get("Desktop Entry");
    const executable = target === "appimage" ? "AppRun" : packagedLauncher;
    assert.equal(entry.get("Name"), "Lumine");
    assert.equal(entry.get("GenericName"), "Text Editor");
    assert.equal(entry.get("Type"), "Application");
    assert.equal(entry.get("Terminal"), "false");
    assert.equal(entry.get("Icon"), "lumine");
    assert.equal(entry.get("StartupNotify"), "true");
    assert.equal(entry.get("StartupWMClass"), desktopName.replace(/\.desktop$/, ""));
    assert.equal(entry.get("Categories"), "Utility;TextEditor;Development;");
    assert.equal(entry.get("Actions"), "new-window;");
    assert.equal(entry.get("Exec"), `${executable} %U`);
    const mimeTypes = entry.get("MimeType").split(";");
    assert.equal(mimeTypes.pop(), "");
    assert.equal(new Set(mimeTypes).size, 50);
    assert.deepEqual(mimeTypes, whatToBuild().linux.mimeTypes);
    for (const type of [
      "application/javascript",
      "application/json",
      "text/plain",
      "inode/directory",
    ]) {
      assert.ok(mimeTypes.includes(type), `Missing ${type} association`);
    }
    const action = groups.get("Desktop Action new-window");
    assert.equal(action.get("Name"), "New Window");
    assert.equal(action.get("Exec"), `${executable} --new-window`);
    if (target === "appimage") assert.ok(entry.has("X-AppImage-Version"));
    await validateWithFreedesktopTool(t, path.join(directory, desktopName), desktop);
    if (launcher !== undefined) await verifyLauncher(t, directory, launcher);
  });
}
