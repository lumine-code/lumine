"use strict";
const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os"),
  { pathToFileURL } = require("node:url");
const p = require("./install-headless-dependencies");
const source =
  "Types: deb\nURIs: mirror+file:/etc/apt/apt-mirrors.txt\nSuites: resolute resolute-updates resolute-backports resolute-security\nComponents: main restricted universe multiverse\nArchitectures: amd64v3\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n";
const mirrors =
  "http://azure.archive.ubuntu.com/ubuntu\tpriority:1\nhttps://archive.ubuntu.com/ubuntu\tpriority:2\nhttps://security.ubuntu.com/ubuntu\tpriority:3\n";
const files = [
  { name: "ubuntu.sources", text: source },
  {
    name: "microsoft.sources",
    text: "Types: deb\nURIs: https://packages.microsoft.com/ubuntu/26.04/prod\nSuites: resolute\nComponents: main\nSigned-By: /usr/share/keyrings/microsoft.gpg\n",
  },
];
test("provisions a window manager and readiness probe while preserving font/display dependencies", () => {
  assert.deepEqual(p.PACKAGES, [
    "xvfb",
    "openbox",
    "x11-utils",
    "libx11-dev",
    "libxkbfile-dev",
    "libsecret-1-dev",
    "fonts-noto-cjk",
  ]);
  assert(p.BUDGETS.update > 0 && p.BUDGETS.download > 0 && p.BUDGETS.install > 0);
});
test("preserves signed Ubuntu metadata fields while excluding unrelated third-party sources", () => {
  const actual = p.selectSources(files, "mirror+file:/tmp/owned/mirrors.txt");
  assert(actual.sources.includes("URIs: mirror+file:/tmp/owned/mirrors.txt"));
  for (const field of [
    "Types: deb",
    "Suites: resolute resolute-updates resolute-backports resolute-security",
    "Components: main restricted universe multiverse",
    "Architectures: amd64v3",
    "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
  ])
    assert(actual.sources.includes(field));
  assert(!actual.sources.includes("microsoft"));
});
test("fallback changes only official Ubuntu URIs, retaining every other stanza field", () => {
  const actual = p.selectSources(files, "unused", true);
  assert.equal(
    actual.sources,
    source.replace("mirror+file:/etc/apt/apt-mirrors.txt", "https://archive.ubuntu.com/ubuntu") +
      "\n",
  );
});
test("legacy signed-by options and security suite remain intact", () => {
  const text =
    "deb [arch=amd64 signed-by=/usr/share/keyrings/ubuntu.gpg] http://azure.archive.ubuntu.com/ubuntu resolute main universe\ndeb https://packages.example.test/foo stable main\n";
  assert.equal(
    p.selectSources([{ name: "ubuntu.list", text }], "unused", true).list,
    "deb [arch=amd64 signed-by=/usr/share/keyrings/ubuntu.gpg] https://archive.ubuntu.com/ubuntu resolute main universe\n",
  );
});
test("multiline URIs are rewritten without changing Signed-By", () => {
  const text = source.replace(
    "URIs: mirror+file:/etc/apt/apt-mirrors.txt",
    "URIs: http://azure.archive.ubuntu.com/ubuntu\n https://archive.ubuntu.com/ubuntu",
  );
  const actual = p.selectSources([{ name: "ubuntu.sources", text }], "unused", true);
  assert(
    actual.sources.includes(
      "URIs: https://archive.ubuntu.com/ubuntu https://archive.ubuntu.com/ubuntu\n",
    ),
  );
  assert(actual.sources.includes("Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg"));
});
test("embedded Signed-By armor stays byte-identical", () => {
  const armor =
    "Signed-By:\n -----BEGIN PGP PUBLIC KEY BLOCK-----\n .\n abcdefgh\n -----END PGP PUBLIC KEY BLOCK-----";
  const text = source.replace("Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg", armor);
  assert(
    p.selectSources([{ name: "ubuntu.sources", text }], "unused", true).sources.includes(armor),
  );
});
test("ports and security archives retain their official endpoints", () => {
  assert.equal(p.officialUri("http://ports.ubuntu.com/ubuntu-ports"), "ports");
  const text =
    "deb http://ports.ubuntu.com/ubuntu-ports resolute main\ndeb http://security.ubuntu.com/ubuntu resolute-security main";
  const actual = p.selectSources([{ name: "ubuntu.list", text }], "unused", true).list;
  assert(actual.includes("https://ports.ubuntu.com/ubuntu-ports"));
  assert(actual.includes("https://security.ubuntu.com/ubuntu"));
});
test("Canonical cloud mirrors retain signed sources and use their official archive fallback", () => {
  const cloudMirrors = [
    ["http://us-west-2.ec2.archive.ubuntu.com/ubuntu/", "archive", "ubuntu"],
    ["https://us-west-2a.clouds.archive.ubuntu.com/ubuntu", "archive", "ubuntu"],
    ["http://us-west-2.ec2.ports.ubuntu.com/ubuntu-ports/", "ports", "ubuntu-ports"],
    ["https://us-west-2a.clouds.ports.ubuntu.com/ubuntu-ports", "ports", "ubuntu-ports"],
  ];
  for (const [uri, kind, archivePath] of cloudMirrors) {
    const text = source.replace("mirror+file:/etc/apt/apt-mirrors.txt", uri);
    const input = [{ name: "ubuntu.sources", text }];
    assert.equal(p.officialUri(uri), kind);
    assert.equal(p.selectSources(input, "unused").sources, text + "\n");
    assert.equal(
      p.selectSources(input, "unused", true).sources,
      text.replace(uri, `https://${kind}.ubuntu.com/${archivePath}`) + "\n",
    );
    assert.throws(
      () => p.selectSources([{ name: "ubuntu.sources", text: text + "Trusted: yes\n" }], "unused"),
      /verification/,
    );
  }
  const mirrorFile = cloudMirrors.map(([uri], index) => `${uri}\tpriority:${index + 1}\n`).join("");
  assert.equal(p.mirrorList(mirrorFile), mirrorFile);
});
test("cloud mirror recognition refuses lookalikes, wrong paths and unsafe URI options", () => {
  for (const uri of [
    "https://us-west-2.ec2.archive.ubuntu.com.example.test/ubuntu",
    "https://nested.us-west-2.ec2.archive.ubuntu.com/ubuntu",
    "https://-us-west-2.ec2.archive.ubuntu.com/ubuntu",
    "https://us-west-2-.ec2.archive.ubuntu.com/ubuntu",
    "https://ec2.archive.ubuntu.com/ubuntu",
    "https://us-west-2.ec2.archive.ubuntu.com/ubuntu-ports",
    "https://us-west-2a.clouds.ports.ubuntu.com/ubuntu",
    "ftp://us-west-2.ec2.archive.ubuntu.com/ubuntu",
    "https://user:password@us-west-2.ec2.archive.ubuntu.com/ubuntu",
    "https://us-west-2.ec2.archive.ubuntu.com:8443/ubuntu",
    "https://us-west-2.ec2.archive.ubuntu.com/ubuntu?trusted=yes",
    "https://us-west-2.ec2.archive.ubuntu.com/ubuntu#archive",
  ]) {
    assert.equal(p.officialUri(uri), null, uri);
  }
});
test("refuses mixed official/unrelated stanzas instead of weakening their trust configuration", () =>
  assert.throws(
    () =>
      p.selectSources(
        [
          {
            name: "mixed.sources",
            text: source.replace(
              "URIs: mirror+file:/etc/apt/apt-mirrors.txt",
              "URIs: https://archive.ubuntu.com/ubuntu https://third.example.test/repo",
            ),
          },
        ],
        "unused",
      ),
    /Mixed/,
  ));
test("refuses explicitly unauthenticated source options", () => {
  for (const bad of [source + "Trusted: yes\n", source + "Allow-Insecure: yes\n"]) {
    assert.throws(
      () => p.selectSources([{ name: "ubuntu.sources", text: bad }], "unused"),
      /verification/,
    );
  }
  assert.throws(
    () =>
      p.selectSources(
        [
          {
            name: "ubuntu.list",
            text: "deb [trusted=yes] http://archive.ubuntu.com/ubuntu resolute main",
          },
        ],
        "unused",
      ),
    /verification/,
  );
});
const affectedRunner = {
  architecture: "x64",
  runnerEnvironment: "github-hosted",
  readRelease: () => 'ID=ubuntu\nVERSION_ID="26.04"\n',
};
test("requires an official Ubuntu source outside the affected hosted runner", (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-apt-test-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const thirdParty = [files[1]];
  assert.throws(
    () =>
      p.prepareSources(thirdParty, "", workspace, {
        ...affectedRunner,
        runnerEnvironment: "self-hosted",
      }),
    /No official/,
  );
});
test("recovers a missing or empty ubuntu.sources using isolated signed Ubuntu metadata", (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-apt-test-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const packages = ["xvfb", "libx11-dev", "libxkbfile-dev", "libsecret-1-dev"];
  for (const input of [[files[1]], [files[1], { name: "ubuntu.sources", text: "" }]]) {
    const [layout, ...remaining] = p.prepareSources(input, "", workspace, affectedRunner);
    assert.equal(layout.name, "missing-ubuntu-sources");
    assert.deepEqual(remaining, []);
    assert.equal(fs.readFileSync(layout.list, "utf8"), "");
    const sources = fs
      .readFileSync(path.join(layout.parts, "ubuntu.sources"), "utf8")
      .trim()
      .split("\n\n");
    assert.equal(sources.length, 2);
    assert(sources[0].includes("URIs: https://archive.ubuntu.com/ubuntu\n"));
    assert(sources[0].includes("Suites: resolute resolute-updates resolute-backports\n"));
    assert(sources[1].includes("URIs: https://security.ubuntu.com/ubuntu\n"));
    assert(sources[1].includes("Suites: resolute-security\n"));
    for (const stanza of sources) {
      assert.match(stanza, /Components: main restricted universe multiverse/);
      assert(stanza.endsWith("Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg"));
      assert.doesNotMatch(stanza, /Architectures:|Trusted:|microsoft/);
    }
    const e = execute([0, 0, 0], [layout], packages);
    assert.deepEqual(e.invoke(), { source: "missing-ubuntu-sources", packages });
    for (const { args } of e.calls) {
      assert(args.includes(`Dir::Etc::sourceparts=${layout.parts}`));
      assert(args.includes(`Dir::State::lists=${layout.lists}`));
      assert(args.includes("APT::Update::Error-Mode=any"));
      assert(args.includes("APT::Get::AllowUnauthenticated=false"));
    }
    assert(e.calls[0].args.includes("update"));
    assert(e.calls[1].args.includes("--download-only"));
    assert(e.calls[2].args.includes("--no-download"));
    for (const { args } of e.calls.slice(1))
      assert.deepEqual(args.slice(-packages.length), packages);
  }
});
test("does not recover other releases, architectures, or nonempty Ubuntu source files", (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-apt-test-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  for (const [input, overrides] of [
    [[files[1]], { readRelease: () => 'ID=ubuntu\nVERSION_ID="24.04"\n' }],
    [[files[1]], { readRelease: () => 'ID=debian\nVERSION_ID="26.04"\n' }],
    [[files[1]], { architecture: "arm64" }],
    [[{ ...files[1], name: "ubuntu.sources" }], {}],
  ])
    assert.throws(
      () => p.prepareSources(input, "", workspace, { ...affectedRunner, ...overrides }),
      /No official/,
    );
});
test("runner mirror list preserves priorities and refuses unrelated or nested transports", () => {
  assert.equal(p.mirrorList(mirrors), mirrors);
  for (const bad of ["https://untrusted.example.test/ubuntu", "mirror+file:/tmp/nested.list", ""])
    assert.throws(() => p.mirrorList(bad));
});
test("mixed runner mirrors retain official endpoints and exclude unrelated transports", () => {
  const mixed =
    "https://untrusted.example.test/ubuntu\tpriority:0\n" +
    mirrors +
    "mirror+file:/tmp/nested.list\n";
  assert.equal(p.mirrorList(mixed), mirrors);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-apt-test-"));
  const layouts = p.prepareSources(files, mixed, workspace);
  assert.equal(fs.readFileSync(path.join(workspace, "ubuntu-mirrors.txt"), "utf8"), mirrors);
  assert.equal(layouts.length, 2);
});
test("APT scratch avoids runner-only temp paths and sets sandbox permissions under umask 077", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-apt-test-")),
    runnerTemp = path.join(root, "runner-only"),
    workspace = path.join(root, "apt-workspace"),
    mirror = path.join(workspace, "ubuntu-mirrors.txt");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(runnerTemp, { mode: 0o700 });
  fs.mkdirSync(workspace, { mode: 0o700 });
  const mkdtemp = t.mock.method(fs, "mkdtempSync", () => workspace),
    chmod = t.mock.method(fs, "chmodSync");
  const previousTmpdir = process.env.TMPDIR,
    previousUmask = process.umask(0o077);
  process.env.TMPDIR = runnerTemp;
  let layouts;
  try {
    layouts = p.prepareSources(files, mirrors);
  } finally {
    process.umask(previousUmask);
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  }

  assert.deepEqual(
    mkdtemp.mock.calls.map((call) => call.arguments),
    [["/tmp/lumine-apt-"]],
  );
  const modes = new Map(chmod.mock.calls.map((call) => call.arguments));
  assert.equal(modes.get(mirror), 0o644);
  assert.equal(modes.get(workspace), 0o755);
  assert(!modes.has(runnerTemp));
  for (const layout of layouts) {
    assert.equal(modes.get(path.dirname(layout.list)), 0o755);
    assert.equal(modes.get(layout.parts), 0o755);
    assert.equal(modes.get(layout.lists), 0o755);
    assert(p.aptOptions(layout).includes(`Dir::State::lists=${layout.lists}`));
  }
  const configured = fs.readFileSync(path.join(layouts[0].parts, "ubuntu.sources"), "utf8");
  assert(configured.includes(`URIs: mirror+${pathToFileURL(mirror).href}\n`));
  if (process.platform !== "win32") {
    for (const [file, mode] of modes) assert.equal(fs.statSync(file).mode & 0o777, mode);
  }
});
test("private preparation changes no input source files or signing fields", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-apt-test-")),
    before = JSON.stringify(files);
  const layouts = p.prepareSources(files, mirrors, workspace);
  assert.equal(JSON.stringify(files), before);
  assert.equal(layouts.length, 2);
  assert(fs.readFileSync(path.join(workspace, "ubuntu-mirrors.txt"), "utf8") === mirrors);
  assert(
    fs
      .readFileSync(path.join(layouts[1].parts, "ubuntu.sources"), "utf8")
      .includes("Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg"),
  );
});
const layouts = [
  {
    name: "configured",
    list: "/owned/current.list",
    parts: "/owned/current.parts",
    lists: "/owned/current.lists",
    cache: "/owned/current.bin",
    sourceCache: "/owned/current-source.bin",
  },
  {
    name: "official-fallback",
    list: "/owned/fallback.list",
    parts: "/owned/fallback.parts",
    lists: "/owned/fallback.lists",
    cache: "/owned/fallback.bin",
    sourceCache: "/owned/fallback-source.bin",
  },
];
function execute(codes, sourceLayouts = layouts, packages) {
  const calls = [];
  let at = 0;
  const run = (args, budget) => {
    calls.push({ args, budget });
    return { code: codes[at++] ?? 0 };
  };
  return {
    calls,
    invoke: () => p.installHeadless(sourceLayouts, { run, log: () => {}, packages }),
  };
}
test("official mode starts on the signed archive without using runner mirrors", (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-apt-test-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const official = p.prepareSources(files, "", workspace, { officialOnly: true });
  assert.deepEqual(
    official.map((layout) => layout.name),
    ["official"],
  );
  const [layout] = official;
  assert(!fs.existsSync(path.join(workspace, "ubuntu-mirrors.txt")));
  assert.equal(fs.readFileSync(layout.list, "utf8"), "");
  assert.equal(
    fs.readFileSync(path.join(layout.parts, "ubuntu.sources"), "utf8"),
    source.replace("mirror+file:/etc/apt/apt-mirrors.txt", "https://archive.ubuntu.com/ubuntu") +
      "\n",
  );
  const packages = ["xvfb", "libx11-dev", "libxkbfile-dev", "libsecret-1-dev"];
  const success = execute([0, 0, 0], official, packages);
  assert.deepEqual(success.invoke(), { source: "official", packages });
  assert(success.calls[0].args.includes("update"));
  assert(success.calls[1].args.includes("--download-only"));
  assert(success.calls[2].args.includes("--no-download"));
  for (const { args } of success.calls) {
    assert(args.includes(`Dir::State::lists=${layout.lists}`));
    assert(args.includes("APT::Get::AllowUnauthenticated=false"));
  }
  for (const { args } of success.calls.slice(1))
    assert.deepEqual(args.slice(-packages.length), packages);
  const failed = execute([100], official, packages);
  assert.throws(failed.invoke, /APT download failed on official/);
  assert.equal(failed.calls.length, 1);
});
test("ordinary path authenticates metadata, downloads fully, then installs without network", () => {
  const e = execute([0, 0, 0]);
  assert.equal(e.invoke().source, "configured");
  assert.equal(e.calls.length, 3);
  assert(e.calls[0].args.includes("update"));
  assert(e.calls[1].args.includes("--download-only"));
  assert(e.calls[2].args.includes("--no-download"));
  for (const call of e.calls) {
    assert(call.args.includes("APT::Get::AllowUnauthenticated=false"));
    assert(call.args.includes("Acquire::AllowInsecureRepositories=false"));
    assert(call.args.includes("Acquire::AllowDowngradeToInsecureRepositories=false"));
    assert(call.args.includes("Acquire::Retries=0"));
    assert(!call.args.includes("--ignore-missing"));
    assert(!call.args.includes("--no-install-recommends"));
  }
});
test("a bounded primary download failure switches sources before dpkg can run", () => {
  const e = execute([0, 124, 0, 0, 0]);
  assert.equal(e.invoke().source, "official-fallback");
  assert.equal(e.calls.length, 5);
  assert(e.calls[1].args.includes("--download-only"));
  assert(e.calls[2].args.includes("Dir::Etc::sourcelist=/owned/fallback.list"));
  assert(e.calls[4].args.includes("--no-download"));
  assert.deepEqual(
    e.calls.map((c) => c.budget),
    [90, 180, 90, 180, 180],
  );
});
test("a metadata signature/network failure cannot use stale unverified lists", () => {
  const e = execute([100, 0, 0, 0]);
  assert.equal(e.invoke().source, "official-fallback");
  assert.equal(e.calls.length, 4);
  assert(e.calls[1].args.includes("Dir::State::lists=/owned/fallback.lists"));
});
test("both failed mirrors fail setup and never install", () => {
  const e = execute([0, 124, 0, 100]);
  assert.throws(e.invoke, /APT download failed/);
  assert(!e.calls.some((c) => c.args.includes("--no-download")));
});
test("a failed recovered source stops the run before dpkg", () => {
  const recovery = [{ ...layouts[1], name: "missing-ubuntu-sources" }];
  for (const [codes, calls] of [
    [[100], 1],
    [[0, 100], 2],
  ]) {
    const e = execute(codes, recovery);
    assert.throws(e.invoke, /APT download failed on missing-ubuntu-sources/);
    assert.equal(e.calls.length, calls);
    assert(!e.calls.some((c) => c.args.includes("--no-download")));
  }
});
test("installation failure is fatal and does not retry interrupted dpkg", () => {
  const e = execute([0, 0, 124]);
  assert.throws(e.invoke, /no installation retry/);
  assert.equal(e.calls.length, 3);
});
test("refuses apt flags and package action suffixes before running apt", () => {
  for (const packages of [[], ["--allow-unauthenticated"], ["xvfb-"], ["xvfb+"]]) {
    const e = execute([], layouts, packages);
    assert.throws(e.invoke, /APT package names/);
    assert.deepEqual(e.calls, []);
  }
});
test("every authenticated package name survives both download/install command plans", () => {
  const e = execute([0, 0, 0]);
  e.invoke();
  for (const c of e.calls.slice(1))
    assert.deepEqual(c.args.slice(-p.PACKAGES.length), [...p.PACKAGES]);
});
test("GNU timeout runs as root around apt with TERM and finite KILL grace", () => {
  const [command, args] = p.commandFor(["--download-only", "install", "-y", ...p.PACKAGES], 180);
  assert.equal(command, "sudo");
  assert.deepEqual(args.slice(0, 2), ["env", "DEBIAN_FRONTEND=noninteractive"]);
  assert.deepEqual(args.slice(2, 7), [
    "timeout",
    "--signal=TERM",
    "--kill-after=10s",
    "180s",
    "apt-get",
  ]);
  assert.throws(() => p.commandFor([], Infinity));
  assert.throws(() => p.commandFor([], 0));
});
test("maximum configured phase budget remains below outer15minute step", () =>
  assert(
    2 * (p.BUDGETS.update + p.BUDGETS.download) +
      p.BUDGETS.install +
      5 * (p.BUDGETS.killGrace + 5) <
      15 * 60,
  ));

test("comment lines before the first continued URI retain the configured mirror and signed fields", () => {
  const text = source.replace(
    "URIs: mirror+file:/etc/apt/apt-mirrors.txt",
    "URIs:\n# mirror selection\n mirror+file:/etc/apt/apt-mirrors.txt",
  );
  const actual = p.selectSources(
    [{ name: "ubuntu.sources", text }],
    "mirror+file:/tmp/owned/mirrors.txt",
  ).sources;
  assert(actual.includes("URIs: mirror+file:/tmp/owned/mirrors.txt\n"));
  assert(actual.includes("# mirror selection\n"));
  for (const line of source.split("\n"))
    if (line && !line.startsWith("URIs:")) assert(actual.includes(line));
});

test("fallback rewrites every URI across comments without leaving the stalled Azure mirror", () => {
  const text = source.replace(
    "URIs: mirror+file:/etc/apt/apt-mirrors.txt",
    "URIs: https://archive.ubuntu.com/ubuntu\n# secondary endpoint\n http://azure.archive.ubuntu.com/ubuntu",
  );
  const actual = p.selectSources([{ name: "ubuntu.sources", text }], "unused", true).sources;
  assert(!actual.includes("azure.archive.ubuntu.com"));
  assert(
    actual.includes("URIs: https://archive.ubuntu.com/ubuntu https://archive.ubuntu.com/ubuntu\n"),
  );
  assert(actual.includes("# secondary endpoint\n"));
  assert(actual.includes("Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg"));
});

test("comment-separated third-party continuations remain fatal instead of entering a trusted fallback", () => {
  const text = source.replace(
    "URIs: mirror+file:/etc/apt/apt-mirrors.txt",
    "URIs: https://archive.ubuntu.com/ubuntu\n# not an official endpoint\n https://third.example.test/ubuntu",
  );
  assert.throws(
    () => p.selectSources([{ name: "ubuntu.sources", text }], "unused", true),
    /Mixed Ubuntu and third-party/,
  );
});

test("all APT true aliases and numeric-one forms are refused in Deb822 and legacy trust overrides", () => {
  const trueValues = [
    "yes",
    "true",
    "with",
    "on",
    "enable",
    "1",
    "01",
    "0x1",
    "+1",
    "+01",
    "+0x1",
    "ON",
  ];
  for (const field of ["Trusted", "Allow-Insecure", "Allow-Weak", "Allow-Downgrade-To-Insecure"])
    for (const value of trueValues) {
      assert.throws(
        () =>
          p.selectSources(
            [{ name: "ubuntu.sources", text: source + `${field}: ${value}\n` }],
            "unused",
          ),
        /verification/,
        `${field}: ${value}`,
      );
      assert.throws(
        () =>
          p.selectSources(
            [
              {
                name: "ubuntu.list",
                text: `deb [${field.toLowerCase()}=${value}] https://archive.ubuntu.com/ubuntu resolute main`,
              },
            ],
            "unused",
          ),
        /verification/,
        `${field.toLowerCase()}=${value}`,
      );
    }
});

test("multiline trust values separated by comments cannot bypass authentication guards", () => {
  assert.throws(
    () =>
      p.selectSources(
        [
          {
            name: "ubuntu.sources",
            text: source + "Trusted:\n# deliberate trust override\n on\n",
          },
        ],
        "unused",
      ),
    /verification/,
  );
});

test("recognized false trust overrides are retained while unknown values fail closed", () => {
  for (const value of [
    "no",
    "false",
    "without",
    "off",
    "disable",
    "0",
    "00",
    "0x0",
    "+0",
    "-0",
    '"no"',
  ]) {
    const text = source + `Trusted: ${value}\n`;
    assert(
      p
        .selectSources([{ name: "ubuntu.sources", text }], "unused")
        .sources.includes(`Trusted: ${value}`),
    );
    assert(
      p
        .selectSources(
          [
            {
              name: "ubuntu.list",
              text: `deb [trusted=${value}] https://archive.ubuntu.com/ubuntu resolute main`,
            },
          ],
          "unused",
        )
        .list.includes(`trusted=${value}`),
    );
  }
  for (const value of ["unknown", "2", "0x2", '"on"'])
    assert.throws(
      () =>
        p.selectSources(
          [{ name: "ubuntu.sources", text: source + `Trusted: ${value}\n` }],
          "unused",
        ),
      /unsupported trust value/,
    );
});
