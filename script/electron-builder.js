const Path = require("path");
const FS = require("fs/promises");
const { existsSync } = require("fs");
const { execFile } = require("node:child_process");
const { createRequire } = require("node:module");
const { tmpdir } = require("node:os");
const { parseArgs, promisify } = require("node:util");
const generateMetadata = require("./generate-metadata-for-builder");
const macBundleDocumentTypes = require("./mac-bundle-document-types.js");
const { prepareWindowsNsis } = require("./windows-nsis-toolset.js");

const builder = require("electron-builder");

const displayName = "Lumine";
const baseName = "lumine";
const iconName = "lumine";
const appId = `io.github.lumine-code.${baseName}`;
const newWindowAction = "new-window";
const execFileAsync = promisify(execFile);

async function runArchiveTool(args, cwd) {
  // Use the same 7-Zip resolved by the pinned electron-builder version.
  const requireBuilder = createRequire(require.resolve("electron-builder"));
  const builderDir = Path.dirname(requireBuilder.resolve("app-builder-lib"));
  const { getPath7za } = requireBuilder(Path.join(builderDir, "toolsets", "7zip.js"));
  await execFileAsync(await getPath7za(), args, { cwd, windowsHide: true });
}

async function addPortableZipMarker({ file, packager, target }, run7zip = runArchiveTool) {
  if (packager.platform !== builder.Platform.WINDOWS || target?.name !== "zip") return;

  // ZIP and NSIS share the unpacked executable tree. Update the completed ZIP
  // from a separate staging directory so the installer never sees the marker.
  const marker = ".lumine-portable";
  const stage = await FS.mkdtemp(Path.join(tmpdir(), "lumine-portable-"));
  try {
    await FS.writeFile(Path.join(stage, marker), "", { flag: "wx" });
    await run7zip(["a", "-bd", "-tzip", "-mx=0", Path.resolve(file), marker], stage);
  } finally {
    await FS.rm(stage, { recursive: true, force: true });
  }
}

function desktopActions(launcher) {
  return {
    [newWindowAction]: { Name: "New Window", Exec: `${launcher} --new-window` },
  };
}

const ICONS = {
  ico: `resources/app-icons/${iconName}.ico`,
  svg: `resources/app-icons/${iconName}.svg`,
  icns: `resources/app-icons/${iconName}.icns`,
};

let options = {
  appId,
  // The trusted application has its own origin. Local HTML used for printing
  // has no reason to inherit Electron's extended file: permissions.
  electronFuses: { grantFileProtocolExtraPrivileges: false },
  // extraResources excludes its source from app.asar. Keep the editor's
  // scalable logo in the archive and also supply it to Linux packagers.
  async afterPack({ electronPlatformName, appOutDir, packager }) {
    if (electronPlatformName !== "linux") return;
    await FS.copyFile(
      Path.join(packager.projectDir, ICONS.svg),
      Path.join(packager.getResourcesDir(appOutDir), `${baseName}.svg`),
    );
  },
  nativeModules: { npmRebuild: false },
  publish: null,
  artifactBuildCompleted: addPortableZipMarker,
  removePackageScripts: false,
  removePackageKeywords: false,
  fileOptions: {
    files: [
      // --- Inclusions ---
      // Core Repo Inclusions
      "package.json",
      "dot-lumine/**/*",
      "exports/**/*",
      "resources/**/*",
      "src/**/*",
      "static/**/*",
      "vendor/**/*",
      "node_modules/**/*",

      // Core Repo Test Inclusions
      "spec/main-process/node-test-runner.js",
      "spec/helpers/**/*",
      "spec/runners/**/*",

      // --- Exclusions ---
      // Core Repo Exclusions
      "!docs/",
      "!keymaps/",
      "!menus/",
      "!script/",
      "!hooks/",
      // Windows packaging inputs only: the tile manifest and its PNGs ship via
      // win.extraFiles (Windows must read them from disk next to Lumine.exe), the
      // .ico/.cmd/.sh via win.extraResources, and the .nsh files are compiled into
      // the NSIS installer. Nothing reads resources/win/ at runtime, so keep it
      // out of app.asar on every platform. resources/app-icons/ must stay -- that
      // one IS read from inside the asar, by src/app/main/lumine-window.js.
      // Listing an icon in extraResources also excludes its source from app.asar,
      // so keep the runtime PNGs only in this files set.
      "!resources/win/",
      // The shared CLI runs in the embedded Node runtime beside app.asar.
      // Its extraResources mapping must not leave a second copy in the archive.
      "!resources/lumine.js",
      // The raw SVG is runtime art: the empty editor pane uses it as a mask. Its
      // PNG sibling and the square badges are alternate-format brand assets that
      // nothing in the editor loads, so they have no business riding along in
      // every shipped build. They live beside lumine.svg because that is where
      // script/generate-branding.js derives them from and where anyone looking
      // for the logo will look. lumine-safe.png/lumine-dev.png are NOT excluded
      // here -- those are real runtime app art, read by src/app/main/lumine-window.js.
      "!resources/app-icons/lumine-raw.png",
      "!resources/app-icons/lumine-square*.*",
      // resources/brand/ is README/marketing art (wallpaper, banner, install
      // loader) -- nothing in the editor loads any of it at runtime, so it has
      // no business riding along in every shipped build either.
      "!resources/brand/",

      // Git Related Exclusions
      "!**/{.git,.gitignore,.gitattributes,.git-keep,.github}",
      "!**/{.eslintignore,PULL_REQUEST_TEMPLATE.md,ISSUE_TEMPLATE.md,CONTRIBUTING.md,SECURITY.md}",

      // Development Tools Exclusions
      "!**/{npm-debug.log,package-lock.json,yarn.lock,.yarn-integrity,.yarn-metadata.json,.npmignore}",
      "!**/npm/{doc,html,man}",
      "!.editorconfig",
      "!**/{appveyor.yml,.travis.yml,circle.yml}",
      "!**/{__pycache__,thumbs.db,.flowconfig,.idea,.vs,.nyc_output}",
      "!**/*.{iml,o,hprof,orig,pyc,pyo,rbc,swp,csproj,sln,xproj}",
      "!**/{.jshintrc,.pairs,.lint,.lintignore,.eslintrc,.jshintignore}",
      "!**/{.coffeelintignore,.editorconfig,.nycrc,.coffeelint.json,.vscode,coffeelint.json}",

      // Common File Exclusions
      "!**/{.DS_Store,.hg,.svn,CVS,RCS,SCCS}",

      // Build Chain Exclusions
      "!**/*.{cc,h}", // Ignore *.cc and *.h files from native modules
      "!**/*.js.map",
      "!**/{Makefile}",
      "!**/build/{binding.Makefile,config.gypi,gyp-mac-tool,Makefile}",
      "!**/build/Release/{obj.target,obj,.deps}",

      // Test Exclusions
      "!**/node_modules/*/{test,__tests__,tests,powered-test,example,examples}",
      "!**/node_modules/babel-core/lib/transformation/transforers/spec", // Ignore babel-core spec
      // Every bundled package ships its spec directory in its git tarball;
      // none of them is needed at runtime. The editor's own top-level spec
      // inclusions (the runner and its helpers) are unaffected.
      "!**/node_modules/*/spec",
      "!**/node_modules/@*/*/spec",

      // The math worker imports the ESM TeX and SVG modules directly. Keep
      // their package manifests and the complete mjs/svg/dynamic font tree
      // for glyphs requested after startup. Omit alternate builds and fonts.
      "!**/node_modules/@mathjax/src/{bundle,cjs,components,ts,tsconfig}/**",
      "!**/node_modules/@mathjax/src/mjs/{input/asciimath,input/mathml,output/chtml}{.js,/**}",
      "!**/node_modules/@mathjax/{src,mathjax-newcm-font}/tsconfig.json",
      "!**/node_modules/@mathjax/mathjax-newcm-font/{cjs,def,examples,tsconfig,chtml,svg,mjs/chtml}/**",
      "!**/node_modules/@mathjax/mathjax-newcm-font/{chtml.js,svg.js,tex-mml-*.js,mjs/chtml.js}",
      // Only the optional MathJax browser UI and speech extensions import
      // these dependencies. The worker uses neither extension.
      "!**/node_modules/{mj-context-menu,speech-rule-engine}/**",

      // Other Exclusions
      "!**/._*",
      "!**/node_modules/*.d.ts",
      "!**/node_modules/.bin",
      "!**/node_modules/native-mate",
      "!**/node_modules/@lumine-code/native-spelling/vendor/hunspell/.*",
      "!**/get-parameter-names/node_modules/testla",
      "!**/get-parameter-names/node_modules/.bin/testla",
      // Exclusions borrowed from `node-prune`
      // - Files
      "!**/{Jenkinsfile}",
      "!**/{Gulpfile.js}",
      "!**/{Gruntfile.js}",
      "!**/{gulpfile.js}",
      "!**/{.tern-project}",
      "!**/{.eslintrc.js}",
      "!**/{.eslintrc.json}",
      "!**/{.eslintrc.yml}",
      "!**/{eslint.config.js,eslint.config.mjs,eslint.config.cjs}",
      "!**/{.stylelintrc}",
      "!**/{stylelint.config.js}",
      "!**/{stylelintrc.json}",
      "!**/{stylelintrc.yaml}",
      "!**/{stylelintrc.yml}",
      "!**/{stylelintrc.js}",
      "!**/{.htmllintrc}",
      "!**/{htmllint.js}",
      "!**/{.npmrc}",
      "!**/{.documentup.json}",
      "!**/{.gitlab-ci.yml}",
      "!**/{.coveralls.yml}",
      "!**/{CHANGES}",
      "!**/{changelog}",
      "!**/{.yarnclean}",
      "!**/{_config.yml}",
      "!**/{.babelrc}",
      "!**/{.yo-rc.json}",
      "!**/{jest.config.js}",
      "!**/{karma.conf.js}",
      "!**/{wallaby.js}",
      "!**/{wallaby.conf.js}",
      "!**/{.prettierrc}",
      "!**/{.prettierrc.yml}",
      "!**/{.prettierrc.toml}",
      "!**/{.prettierrc.js}",
      "!**/{.prettierrc.json}",
      "!**/{.prettier.config.js}",
      "!**/{.appveyor.yml}",
      "!**/{tsconfig.json}",
      "!**/{tslint.json}",
      // - Directories
      "!**/docs",
      "!**/doc",
      "!**/website",
      "!**/images",
      "!**/example",
      "!**/examples",
      "!**/coverage",
      "!**/.circleci",
      "!**/.github",
      // - Extensions
      // Preserve dependency license and notice documents while pruning prose.
      // The dependency matcher only carries exclusions, so a later inclusion
      // cannot restore a legal file removed by a blanket Markdown exclusion.
      "!**/!([Ll][Ii][Cc][Ee][Nn][SsCc][Ee]*|[Cc][Oo][Pp][Yy][Ii][Nn][Gg]*|[Nn][Oo][Tt][Ii][Cc][Ee]*|[Cc][Oo][Pp][Yy][Rr][Ii][Gg][Hh][Tt]*|[Tt][Hh][Ii][Rr][Dd]*).{markdown,md,mkd}",
      "!**/*.{ts,jst,tgz,swp}",
    ],

    extraResources: [
      { from: "LICENSE", to: "LICENSE" },
      { from: "THIRD_PARTY_NOTICES", to: "THIRD_PARTY_NOTICES" },
      { from: "resources/lumine.js", to: `${baseName}.js` },
    ],
  },
  compression: "normal",
  deb: {
    afterInstall: "script/post-install.sh",
    afterRemove: "script/post-uninstall.sh",
    packageName: baseName,
    fpm: ["--verbose"],
  },
  rpm: {
    afterInstall: "script/post-install.sh",
    afterRemove: "script/post-uninstall-rpm.sh",
    compression: "xz",
    fpm: ["--verbose", "--rpm-digest", "sha256", "--rpm-rpmbuild-define=_build_id_links none"],
  },
  appImage: {
    desktop: { desktopActions: desktopActions("AppRun") },
  },

  linux: {
    executableName: baseName,
    // deb/rpm need a maintainer email, which the manifest's plain
    // `author: "lumine-code"` does not carry.
    maintainer: "lumine-code <lumine-code@users.noreply.github.com>",
    // Giving a single PNG icon to electron-builder prevents the correct
    // construction of the icon path, so we have to specify a folder containing
    // multiple icons named each with its size.
    icon: "resources/icons",
    category: "Utility;TextEditor;Development",
    mimeTypes: [
      "application/javascript",
      "application/json",
      "application/x-httpd-eruby",
      "application/x-httpd-php",
      "application/x-httpd-php3",
      "application/x-httpd-php4",
      "application/x-httpd-php5",
      "application/x-ruby",
      "application/x-bash",
      "application/x-csh",
      "application/x-sh",
      "application/x-zsh",
      "application/x-shellscript",
      "application/x-sql",
      "application/x-tcl",
      "application/xhtml+xml",
      "application/xml",
      "application/xml-dtd",
      "application/x-zerosize",
      "application/xslt+xml",
      "text/coffeescript",
      "text/css",
      "text/html",
      "text/plain",
      "text/xml",
      "text/xml-dtd",
      "text/x-bash",
      "text/x-c++",
      "text/x-c++hdr",
      "text/x-c++src",
      "text/x-c",
      "text/x-chdr",
      "text/x-csh",
      "text/x-csrc",
      "text/x-dsrc",
      "text/x-diff",
      "text/x-go",
      "text/x-java",
      "text/x-java-source",
      "text/x-makefile",
      "text/x-markdown",
      "text/x-objc",
      "text/x-perl",
      "text/x-php",
      "text/x-python",
      "text/x-ruby",
      "text/x-sh",
      "text/x-zsh",
      "text/yaml",
      "inode/directory",
    ],
    desktop: {
      entry: {
        GenericName: "Text Editor",
        StartupNotify: "true",
        Actions: `${newWindowAction};`,
      },
      // Use the same sandbox-capable launcher for both desktop entry points.
      // /usr/bin/lumine is the CLI and sets --no-sandbox on Linux.
      desktopActions: desktopActions(`/opt/${displayName}/${baseName}-launcher`),
    },
    synopsis: "A community-led hyper-hackable text editor",
    target: [{ target: "appimage" }, { target: "deb" }, { target: "rpm" }, { target: "tar.gz" }],
    fileOptions: {
      // winattr's fswin dependency ships Windows-only prebuilds without os metadata.
      // Keep its JS and legal files, but omit inactive PE binaries on Unix.
      files: ["!**/node_modules/fswin/**/*.node"],
      extraResources: [{ from: "lumine.sh", to: `${baseName}.sh` }],
    },
  },

  mac: {
    icon: ICONS.icns,
    category: "public.app-category.developer-tools",
    // Match Electron's Node headers and the native dependencies' deployment target.
    minimumSystemVersion: "13.5",
    sign: {
      hardenedRuntime: true,
      // Now that we're on a recent Electron, we no longer have to hide the
      // `allow-jit` entitlement from Intel Macs in order to work around a
      // `libuv` bug.
      entitlements: "resources/mac/entitlements.plist",
      entitlementsInherit: "resources/mac/entitlements.plist",
    },
    notarize: false,
    extendInfo: {
      // Extra values that will be inserted into the app's plist.
      CFBundleExecutable: displayName,
      NSAppleScriptEnabled: "YES",
      NSMainNibFile: "MainMenu",
      NSRequiresAquaSystemAppearance: "NO",
      CFBundleDocumentTypes: macBundleDocumentTypes.create(),
      CFBundleURLTypes: [
        {
          CFBundleURLSchemes: ["lumine"],
          CFBundleURLName: "Lumine Shared Session Protocol",
        },
      ],
    },
    fileOptions: {
      // fswin only loads its native binary on Windows.
      files: ["!**/node_modules/fswin/**/*.node"],
      extraResources: [{ from: "lumine.sh", to: `${baseName}.sh` }],
    },
  },

  dmg: {
    sign: false,
    writeUpdateInfo: false,
  },

  // Earliest supported version of Windows is Windows 10. Electron 23 dropped
  // support for 7/8/8.1.
  win: {
    icon: ICONS.ico,
    sign: false,
    fileOptions: {
      extraResources: [
        // Unpacked so the Windows shell integration (src/platform/os/win-shell.js) can point
        // a registry DefaultIcon at a real path; files inside app.asar can't.
        { from: "resources/win/file.ico", to: "file.ico" },
        { from: "resources/win/lumine.cmd", to: `${baseName}.cmd` },
        { from: "resources/win/lumine.sh", to: `${baseName}.sh` },
        { from: "resources/win/NSIS_Licenses.txt", to: "NSIS_Licenses.txt" },
      ],
      // Unlike extraResources (which targets <root>/resources), extraFiles
      // targets the app root. The Start-menu tile manifest has to sit next to
      // Lumine.exe and be named after it -- Windows never looks inside app.asar,
      // and a manifest whose stem does not match the executable is ignored in
      // silence. Deriving the name from `displayName` keeps the two in step.
      extraFiles: [
        {
          from: "resources/win/lumine.visualElementsManifest.xml",
          to: `${displayName}.VisualElementsManifest.xml`,
        },
        // Literal base names only. Scale-qualified variants (Logo.scale-200.png)
        // resolve solely through MRM, which needs a Resources.pri built by the
        // Windows SDK's makepri.exe -- an SDK dependency this 3-OS matrix should
        // not grow. These are rendered at the 200% plateau so Windows, which
        // scales tile art to fit, only ever scales them down.
        {
          from: "resources/win/visualElements/Square150x150Logo.png",
          to: "visualElements/Square150x150Logo.png",
        },
        {
          from: "resources/win/visualElements/Square70x70Logo.png",
          to: "visualElements/Square70x70Logo.png",
        },
      ],
    },
    target: [{ target: "nsis" }, { target: "zip" }],
  },

  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    uninstallDisplayName: displayName,
    runAfterFinish: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    // Branding for the assisted installer's pages. Both keys are required:
    // directories.buildResources defaults to build/, which this repo has no
    // such directory for, so without them NSIS falls back to its own stock
    // nsis3-metro sidebar and draws no header at all. Regenerate the bitmaps
    // with `npm run generate:branding -- --installer-only`. uninstallerSidebar is deliberately
    // unset -- electron-builder reuses installerSidebar for the uninstaller's
    // MUI_UNWELCOMEFINISHPAGE_BITMAP.
    installerSidebar: "resources/win/installerSidebar.bmp",
    installerHeader: "resources/win/installerHeader.bmp",
    // GUID is omitted so electron-builder derives it from the appId.
    include: "resources/win/installer.nsh",
    warningsAsErrors: false,
    differentialPackage: false,
  },

  // Electron and the Linux targets derive the window and launcher ID from this.
  extraMetadata: { desktopName: `${appId}.desktop` },

  asar: {
    unpack: [
      "node_modules/github/bin/*",
      "node_modules/github/lib/*", // Resolves error in console
      "**/node_modules/@lumine-code/native-spelling/**", // Includes native bindings and dictionaries
      "**/node_modules/@vscode/ripgrep*/**", // rg binary must be spawnable outside asar
    ],
  },
};

const PLATFORMS = {
  darwin: "mac",
  win32: "win",
  linux: "linux",
};

function whatToBuild(targets) {
  const platform = PLATFORMS[process.platform];
  if (!platform) throw new Error(`Unrecognized platform: ${process.platform}`);
  if (!targets) return options;
  return {
    ...options,
    [platform]: { ...options[platform], target: targets.split(",").map((target) => ({ target })) },
  };
}

async function main() {
  let nsisDirectory;

  try {
    const argv = process.argv
      .slice(2)
      .map((arg) => (arg.startsWith("-t=") ? `--target=${arg.slice(3)}` : arg));
    const { values } = parseArgs({
      args: argv,
      options: {
        target: { type: "string", short: "t" },
        help: { type: "boolean" },
        version: { type: "boolean" },
      },
    });
    if (values.help) {
      console.log(
        "Options:\n" +
          "  -t, --target <targets>  Build only the comma-separated targets for the current platform.\n" +
          "      --help              Show help\n" +
          "      --version           Show version number",
      );
      return;
    }
    if (values.version) {
      console.log(require("../package.json").version);
      return;
    }

    const parsedPackageJson = JSON.parse(await FS.readFile("package.json", "utf-8"));
    const options = whatToBuild(values.target);
    const installedElectronVersion = require("electron/package.json").version;
    if (installedElectronVersion !== parsedPackageJson.electronVersion) {
      throw new Error(
        `Expected Electron ${parsedPackageJson.electronVersion}, found ${installedElectronVersion} in node_modules. Reinstall the pinned Electron package before packaging.`,
      );
    }
    options.extraMetadata = { ...options.extraMetadata, ...generateMetadata(parsedPackageJson) };
    if (
      process.platform === "win32" &&
      options.win.target.some(({ target }) => ["nsis", "nsis-web", "portable"].includes(target))
    ) {
      nsisDirectory = await FS.mkdtemp(Path.join(tmpdir(), "lumine-nsis-"));
      options.toolsets = { ...options.toolsets, nsis: await prepareWindowsNsis(nsisDirectory) };
    }
    let result = await builder.build({ config: options });
    if (!existsSync("binaries")) {
      await FS.mkdir("binaries");
    }
    let promises = result.map((r) => {
      let destination = Path.join("binaries", Path.basename(r));
      return FS.copyFile(r, destination);
    });
    await Promise.all(promises);
  } catch (error) {
    console.error(`Error building Lumine:`);
    console.error(error);

    process.exitCode = 1;
  } finally {
    if (nsisDirectory) await FS.rm(nsisDirectory, { recursive: true, force: true });
  }
}

if (require.main === module) main();

module.exports = { whatToBuild };
