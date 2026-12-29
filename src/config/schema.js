// Build separate descriptors so grammar overrides can only affect text editors.
function scrollSettings(editor) {
  const settings = {
    smoothScrolling: {
      title: "Smooth Scrolling",
      description: editor
        ? "Animate wheel and scroll commands in text editors. Hold Up or Down at a scroll margin to move the text under the cursor. Hold Alt+Page Up or Alt+Page Down to scroll without moving the cursor."
        : "Animate wheel and scroll commands in lists and panels. Precision gestures and system momentum move directly.",
      type: "boolean",
      default: true,
    },
    wheelScrollMultiplier: {
      title: "Wheel Scroll Multiplier",
      description: editor
        ? "Scale wheel distance in text editors. 1 keeps the supplied distance and 0.5 halves it."
        : "Scale wheel distance in lists and panels. 1 keeps native scrolling with the default wheel duration. Other values use the list animator.",
      type: "number",
      minimum: 0.1,
      maximum: 10,
      default: 1,
    },
    wheelScrollDuration: {
      title: "Wheel Scroll Duration (ms)",
      description:
        "Maximum duration of a new wheel animation, in milliseconds. Large movements finish sooner. Set 0 to skip interpolation. System momentum is not reanimated.",
      type: "integer",
      minimum: 0,
      maximum: 1000,
      default: 120,
    },
    altWheelScrollMultiplier: {
      title: "Alt Wheel Scroll Multiplier",
      description:
        "Multiply wheel scroll distance while holding Alt. 1 disables the boost. Animation timing follows the ordinary wheel profile.",
      type: "number",
      minimum: 1,
      maximum: 100,
      default: 8,
    },
    commandScrollDuration: {
      title: "Scroll Step Duration (ms)",
      description:
        "Time for one normal or precise step. Hold the shortcut to continue at the same speed. Set 0 for immediate steps with system key repeat.",
      type: "integer",
      minimum: 0,
      maximum: 5000,
      default: 150,
    },
    commandScrollDistance: {
      title: editor
        ? "Scroll Step Distance (Editor Heights)"
        : "Scroll Step Distance (View Heights)",
      description: editor
        ? "Alt+Page Up or Alt+Page Down scrolls this fraction of the editor height. Add Shift for a precise step with one quarter of the distance and speed."
        : "Alt+Page Up or Alt+Page Down scrolls this fraction of the visible view height. Add Shift for a precise step with one quarter of the distance and speed.",
      type: "number",
      minimum: 0.015625,
      maximum: 64,
      default: 0.25,
    },
  };
  if (editor) {
    for (const setting of Object.values(settings)) {
      setting.scopeResolution = "grammar";
      setting.description += " Inherits the Core setting until overridden.";
    }
  }
  return settings;
}

const editorScrollSettings = scrollSettings(true);
const configSchema = {
  core: {
    type: "object",
    properties: {
      ignoredNames: {
        title: "Ignored Names",
        description:
          "Shared list of [glob patterns](https://en.wikipedia.org/wiki/Glob_%28programming%29) excluded from project-file discovery. A name without a slash matches at any depth; a path containing a slash is relative to a project root. Packages may add their own ignored names, while explicitly opened files remain usable.",
        type: "array",
        items: {
          type: "string",
        },
        default: [
          ".git",
          ".hg",
          ".svn",
          ".DS_Store",
          "._*",
          "Thumbs.db",
          "desktop.ini",
          "__pycache__",
          "*.pyc",
        ],
      },
      excludeVcsIgnoredPaths: {
        title: "Exclude VCS Ignored Paths",
        description:
          "Exclude paths ignored by the project's VCS from project-file discovery, including the shared file index, crawls, and project search. For Git this follows .gitignore and normally includes dependency and build-output directories such as node_modules. Explicitly opened files remain usable, and packages may provide a narrower override for their own project operations.",
        type: "boolean",
        default: true,
      },
      followSymlinks: {
        title: "Follow Symlinks",
        description:
          "Follow symbolic links when searching files and when opening files with the fuzzy finder.",
        type: "boolean",
        default: true,
      },
      disabledPackages: {
        title: "Disabled Packages",
        description: "List of names of installed packages which are not loaded at startup.",
        type: "array",
        items: {
          type: "string",
        },
        default: [],
      },
      customFileTypes: {
        title: "Custom File Types",
        description:
          'Associates scope names (e.g. `"source.js"`) with arrays of file extensions and file names (e.g. `["Somefile", ".js2"]`)',
        type: "object",
        additionalProperties: {
          type: "array",
          items: {
            type: "string",
          },
        },
        default: {},
      },
      uriHandlerRegistration: {
        title: "URI Handler Registration",
        description: "When should Lumine register itself as the default handler for lumine:// URIs",
        type: "string",
        enum: [
          {
            value: "prompt",
            description: "Prompt to register Lumine as the default lumine:// URI handler",
          },
          {
            value: "always",
            description: "Always become the default lumine:// URI handler automatically",
          },
          {
            value: "never",
            description: "Never become the default lumine:// URI handler",
          },
        ],
        default: "prompt",
      },
      reopenProjectMenuCount: {
        title: "Recent Projects Menu Count",
        description: "How many recent projects to show in the Recent Projects menu.",
        type: "integer",
        default: 15,
      },
      destroyEmptyPanes: {
        title: "Remove Empty Center Panes",
        description:
          "When the last tab of a pane in the workspace center is closed, remove that pane as well. Empty panes in docks are always removed.",
        type: "boolean",
        default: true,
      },
      closeEmptyWindows: {
        title: "Close Empty Windows",
        description:
          "When a window with no open tabs or panes is given the 'Close Tab' command, close that window.",
        type: "boolean",
        default: false,
      },
      closeEmptyDetachedWindows: {
        title: "Close Empty Detached Windows",
        description:
          "Close an empty detached window when it receives the Close Tab command. This is independent of Close Empty Windows for the main window.",
        type: "boolean",
        default: false,
      },
      promptOnSaveConflictedFile: {
        title: "Prompt on Conflict",
        description:
          "Prompt before saving a file in a conflicted state, as happens when a file’s contents on disk are changed by another program while edits are pending.",
        type: "boolean",
        default: false,
      },
      closeDeletedFileTabs: {
        title: "Close Deleted File Tabs",
        description: "Close corresponding file-backed pane items when a file is deleted.",
        type: "boolean",
        default: false,
      },
      promptOnCloseDirtyBuffer: {
        title: "Prompt on Close Dirty Buffer",
        description:
          "Prompt before closing a saveable item whose file state is modified, conflicted, or removed.",
        type: "boolean",
        default: true,
      },
      openEmptyEditorOnStart: {
        title: "Open Empty Editor On Start",
        description:
          'When checked opens an untitled editor when loading a blank environment (such as with _File > New Window_ or when "Restore Previous Windows On Start" is unchecked); otherwise no editor is opened when loading a blank environment. This setting has no effect when restoring a previous state.',
        type: "boolean",
        default: true,
      },
      showEmptyPaneLogo: {
        title: "Show Empty Pane Logo",
        description: "Show the large background logo in empty editor panes.",
        type: "boolean",
        default: true,
      },
      restorePreviousState: {
        title: "Restore Previous Windows On Start",
        description:
          "When selected 'no', a blank environment is loaded. When selected 'yes' and Lumine is started from the icon or `lumine` by itself from the command line, restores the last state of all Lumine windows; otherwise a blank environment is loaded. When selected 'always', restores the last state of all Lumine windows always, no matter how Lumine is started.",
        type: "string",
        allowLocal: false,
        enum: ["no", "yes", "always"],
        default: "yes",
      },
      allowPendingPaneItems: {
        title: "Allow Pending Pane Items",
        description:
          "Allow items to be previewed without adding them to a pane permanently, such as when single clicking files in the tree view.",
        type: "boolean",
        default: true,
      },
      reuseOpenFilesAcrossPanes: {
        title: "Reuse Open Files Across Panes",
        description:
          "When opening a file from Launcher or Tree View, prefer an existing tab in any pane. Explicit window and split destinations still open where requested.",
        type: "boolean",
        default: false,
      },
      warnOnLargeFileLimit: {
        title: "Warn On Large File Limit",
        description: "Warn before opening files larger than this number of megabytes.",
        type: "number",
        default: 40,
      },
      grammarLoadLimit: {
        title: "Syntax Analysis Size Limit",
        description:
          "Pause syntax analysis when a document's UTF-16 text reaches this size in MiB. Keep the selected grammar and resume analysis below the limit. Set to 0 to disable the limit.",
        type: "number",
        minimum: 0,
        default: 40,
      },
      maxTextEditors: {
        title: "Maximum Open Editors",
        description:
          "The most editors the workspace will hold at once. Opening a file past the limit is refused and reported, with a button to open it anyway; dropping a selection of files opens as many as fit and leaves the rest unopened, rather than opening and closing them again. Only editors count, so views such as the settings or a diff always open, and reopening a file already open is never refused. Set to 0 for no limit.",
        type: "integer",
        minimum: 0,
        default: 50,
      },
      zoomFactor: {
        title: "Zoom Factor",
        description:
          "Default scale for all windows, including the interface and editor text. A value of 1 means 100%, and 1.2 means 120%. Zoom commands change the current window's factor by 0.05. Changing this setting updates open windows, and Reset Zoom restores this default.",
        type: "number",
        allowLocal: false,
        minimum: 0.25,
        maximum: 5,
        default: 1,
      },
      colorProfile: {
        title: "Color Profile",
        description:
          "Specify whether Lumine should use the operating system's color profile (recommended) or an alternative color profile.<br>Changing this setting will require a relaunch of Lumine to take effect.",
        type: "string",
        allowLocal: false,
        enum: [
          {
            value: "default",
            description: "Use color profile configured in the operating system",
          },
          {
            value: "srgb",
            description: "Use sRGB color profile",
          },
        ],
        default: "default",
      },
      ...scrollSettings(false),
      allowWindowTransparency: {
        title: "Allow Window Transparency",
        description: "Allow transparent native windows when the application creates them.",
        type: "any",
        hidden: true,
        allowLocal: false,
      },
    },
  },
  theme: {
    type: "object",
    properties: {
      mode: {
        title: "Mode",
        description:
          "Which theme pair to use: follow the operating system's light/dark preference, or force one.",
        type: "string",
        default: "system",
        enum: [
          { value: "system", description: "Follow system" },
          { value: "light", description: "Light" },
          { value: "dark", description: "Dark" },
        ],
      },
      light: {
        title: "Light Themes",
        description: "Names of the UI and syntax themes used when the light mode is in effect.",
        type: "array",
        items: {
          type: "string",
        },
        default: ["one-day-ui", "one-day-syntax"],
      },
      dark: {
        title: "Dark Themes",
        description: "Names of the UI and syntax themes used when the dark mode is in effect.",
        type: "array",
        items: {
          type: "string",
        },
        default: ["one-night-ui", "one-night-syntax"],
      },
      accentSource: {
        title: "Accent Source",
        description:
          "Where the accent color comes from — the one used for focus rings, checkboxes, progress bars and tooltips. <code>system</code> follows the operating system's accent color, and falls back to the theme's own on a platform that reports none.",
        type: "string",
        enum: [
          { value: "theme", description: "The active theme's accent color" },
          { value: "system", description: "The operating system's accent color" },
        ],
        default: "theme",
      },
    },
  },
  editor: {
    type: "object",
    coreDefaults: Object.keys(editorScrollSettings),
    properties: {
      fileEncoding: {
        scopeResolution: "grammar",
        title: "File Encoding",
        description: "Default character set encoding to use when reading and writing files.",
        type: "string",
        enum: [
          {
            value: "iso88596",
            description: "Arabic (ISO 8859-6)",
          },
          {
            value: "windows1256",
            description: "Arabic (Windows 1256)",
          },
          {
            value: "iso88594",
            description: "Baltic (ISO 8859-4)",
          },
          {
            value: "windows1257",
            description: "Baltic (Windows 1257)",
          },
          {
            value: "iso885914",
            description: "Celtic (ISO 8859-14)",
          },
          {
            value: "iso88592",
            description: "Central European (ISO 8859-2)",
          },
          {
            value: "windows1250",
            description: "Central European (Windows 1250)",
          },
          {
            value: "gb18030",
            description: "Chinese (GB18030)",
          },
          {
            value: "gbk",
            description: "Chinese (GBK)",
          },
          {
            value: "cp950",
            description: "Traditional Chinese (Big5)",
          },
          {
            value: "big5hkscs",
            description: "Traditional Chinese (Big5-HKSCS)",
          },
          {
            value: "cp866",
            description: "Cyrillic (CP 866)",
          },
          {
            value: "iso88595",
            description: "Cyrillic (ISO 8859-5)",
          },
          {
            value: "koi8r",
            description: "Cyrillic (KOI8-R)",
          },
          {
            value: "koi8u",
            description: "Cyrillic (KOI8-U)",
          },
          {
            value: "windows1251",
            description: "Cyrillic (Windows 1251)",
          },
          {
            value: "cp437",
            description: "DOS (CP 437)",
          },
          {
            value: "cp850",
            description: "DOS (CP 850)",
          },
          {
            value: "iso885913",
            description: "Estonian (ISO 8859-13)",
          },
          {
            value: "iso88597",
            description: "Greek (ISO 8859-7)",
          },
          {
            value: "windows1253",
            description: "Greek (Windows 1253)",
          },
          {
            value: "iso88598",
            description: "Hebrew (ISO 8859-8)",
          },
          {
            value: "windows1255",
            description: "Hebrew (Windows 1255)",
          },
          {
            value: "cp932",
            description: "Japanese (CP 932)",
          },
          {
            value: "eucjp",
            description: "Japanese (EUC-JP)",
          },
          {
            value: "shiftjis",
            description: "Japanese (Shift JIS)",
          },
          {
            value: "euckr",
            description: "Korean (EUC-KR)",
          },
          {
            value: "iso885910",
            description: "Nordic (ISO 8859-10)",
          },
          {
            value: "iso885916",
            description: "Romanian (ISO 8859-16)",
          },
          {
            value: "iso88599",
            description: "Turkish (ISO 8859-9)",
          },
          {
            value: "windows1254",
            description: "Turkish (Windows 1254)",
          },
          {
            value: "utf8",
            description: "Unicode (UTF-8)",
          },
          {
            value: "utf16le",
            description: "Unicode (UTF-16 LE)",
          },
          {
            value: "utf16be",
            description: "Unicode (UTF-16 BE)",
          },
          {
            value: "windows1258",
            description: "Vietnamese (Windows 1258)",
          },
          {
            value: "iso88591",
            description: "Western (ISO 8859-1)",
          },
          {
            value: "iso88593",
            description: "Western (ISO 8859-3)",
          },
          {
            value: "iso885915",
            description: "Western (ISO 8859-15)",
          },
          {
            value: "macroman",
            description: "Western (Mac Roman)",
          },
          {
            value: "windows1252",
            description: "Western (Windows 1252)",
          },
        ],
        default: "utf8",
      },
      fontFamily: {
        title: "Font Family",
        description: "The name of the font family used for editor text.",
        type: "string",
        default: "Fira Code, Menlo, DejaVu Sans Mono, Consolas, monospace",
      },
      fontSize: {
        title: "Font Size",
        description: "Height in pixels of editor text.",
        type: "integer",
        minimum: 1,
        maximum: 100,
        default: 14,
      },
      lineHeight: {
        title: "Line Height",
        description: "Height of editor lines, as a multiplier of font size.",
        type: ["string", "number"],
        default: 1.5,
      },
      tabLength: {
        scopeResolution: "grammar",
        title: "Tab Length",
        description: "Number of spaces used to represent a tab.",
        type: "integer",
        minimum: 1,
        default: 2,
      },
      tabType: {
        scopeResolution: "grammar",
        title: "Tab Type",
        description:
          'Determine character inserted when Tab key is pressed. Possible values: "auto", "soft" and "hard". When set to "soft" or "hard", soft tabs (spaces) or hard tabs (tab characters) are used. When set to "auto", the editor auto-detects the tab type based on the contents of the buffer (it uses the first leading whitespace on a non-comment line), or uses the value of the Soft Tabs config setting if auto-detection fails.',
        type: "string",
        enum: ["auto", "soft", "hard"],
        default: "auto",
      },
      softTabs: {
        scopeResolution: "grammar",
        title: "Soft Tabs",
        description:
          'If the `Tab Type` config setting is set to "auto" and autodetection of tab type from buffer content fails, then this config setting determines whether a soft tab or a hard tab will be inserted when the Tab key is pressed.',
        type: "boolean",
        default: true,
      },
      atomicSoftTabs: {
        scopeResolution: "grammar",
        title: "Atomic Soft Tabs",
        description: "Skip over tab-length runs of leading whitespace when moving the cursor.",
        type: "boolean",
        default: true,
      },
      autoIndent: {
        scopeResolution: "grammar",
        title: "Auto Indent",
        description: "Automatically indent the cursor when inserting a newline.",
        type: "boolean",
        default: true,
      },
      autoIndentOnPaste: {
        scopeResolution: "grammar",
        title: "Auto Indent On Paste",
        description:
          "Automatically indent pasted text based on the indentation of the previous line.",
        type: "boolean",
        default: true,
      },
      softWrap: {
        scopeResolution: "grammar",
        title: "Soft Wrap",
        description:
          "Wrap lines to the editor's width, bounded by Soft Wrap Minimum Column and Soft Wrap Maximum Column when set. Wrapped lines can scroll horizontally when the minimum exceeds the editor's width.",
        type: "boolean",
        default: true,
      },
      softWrapMinColumn: {
        scopeResolution: "grammar",
        title: "Soft Wrap Minimum Column",
        description:
          "Minimum visual column for soft wrapping. Narrower editors scroll horizontally. Set to 0 for no minimum. Soft Wrap Maximum Column takes precedence if it is smaller.",
        type: "integer",
        minimum: 0,
        default: 0,
      },
      softWrapMaxColumn: {
        scopeResolution: "grammar",
        title: "Soft Wrap Maximum Column",
        description:
          "Maximum visual column for soft wrapping. Set to 0 for no maximum. Set both soft wrap column limits to the same value to wrap at a fixed width.",
        type: "integer",
        minimum: 0,
        default: 0,
      },
      preferredLineLength: {
        scopeResolution: "grammar",
        title: "Preferred Line Length",
        description:
          "Preferred line length for formatting and wrap guides, in columns. Soft wrapping uses its own minimum and maximum column settings.",
        type: "integer",
        minimum: 1,
        default: 80,
      },
      softWrapHangingIndent: {
        scopeResolution: "grammar",
        title: "Soft Wrap Hanging Indent",
        description:
          "When soft wrap is enabled, defines length of additional indentation applied to wrapped lines, in number of characters.",
        type: "integer",
        minimum: 0,
        default: 0,
      },
      showInvisibles: {
        scopeResolution: "grammar",
        title: "Show Invisibles",
        description:
          "Render placeholders for invisible characters, such as tabs, spaces and newlines.",
        type: "boolean",
        default: false,
      },
      showLineNumbers: {
        scopeResolution: "grammar",
        title: "Show Line Numbers",
        description: "Show line numbers in the editor's gutter.",
        type: "boolean",
        default: true,
      },
      unwrappedLineLengthLimit: {
        scopeResolution: "grammar",
        title: "Unwrapped Line Length Limit",
        description:
          "Safety limit for displayed line width when soft wrap is disabled, in columns. Larger documents use a separate unwrapped projection.",
        type: "integer",
        minimum: 500,
        default: 500,
      },
      largeFileOptimizations: {
        title: "Optimize Large Document Views",
        description:
          "Open documents with at least 32 Mi characters or 300,000 lines without wrapping. Toggle Soft Wrap explicitly to enable wrapping in an individual document.",
        type: "boolean",
        default: true,
      },
      softWrapDebounceInterval: {
        scopeResolution: "grammar",
        title: "Soft Wrap Debounce Interval",
        description:
          "During continuous layout resizing, including pane and dock drags or animated pane transitions, soft-wrapped text re-wraps once the width has held still for this many milliseconds and when resizing ends. One-shot width changes re-wrap immediately. `0` re-wraps on every change. Higher values reduce CPU usage while resizing large files, at the cost of showing stale wrapping until resizing settles.",
        type: "integer",
        minimum: 0,
        maximum: 1000,
        default: 100,
      },
      multiCursorOnClick: {
        title: "Multi Cursor On Click",
        description:
          "Add multiple cursors when pressing the Ctrl key (Command key on macOS) and clicking the editor.",
        type: "boolean",
        default: true,
      },
      ...editorScrollSettings,
      middleClickScroll: {
        title: "Middle Click Scrolling",
        description:
          "Allow native autoscroll when you press the middle mouse button in an editor. Turn this off to use the button for package gestures.",
        type: "boolean",
        default: true,
      },
      ctrlWheelScrollsAllPanes: {
        title: "Ctrl Wheel Scrolls All Panes",
        description:
          "Holding `ctrl` while wheel scrolling over a text editor scrolls every visible center pane editor together.",
        type: "boolean",
        default: true,
      },
      scrollZone: {
        title: "Scroll Zone",
        description:
          "Where navigation lands between the vertical scroll margins, from 0 to 100 percent. One value fixes the position. Two values define a band: an ordered pair lands on the crossed edge, and an inverted pair lands on the opposite edge. Scrolling in nearest or center mode ignores this setting.",
        type: "array",
        scopeResolution: "grammar",
        items: { type: "number", minimum: 0, maximum: 100 },
        minItems: 1,
        maxItems: 2,
        default: [0, 50],
      },
      scrollPastEnd: {
        title: "Scroll Past End",
        description: "Allow the editor to be scrolled past the end of the last line.",
        type: "boolean",
        scopeResolution: "grammar",
        default: true,
      },
      undoGroupingInterval: {
        scopeResolution: "grammar",
        title: "Undo Grouping Interval",
        description:
          "Time interval in milliseconds within which text editing operations will be grouped together in the undo history.",
        type: "integer",
        minimum: 0,
        default: 300,
      },
      nonWordCharacters: {
        scopeResolution: "syntax",
        title: "Non Word Characters",
        description: "A string of non-word characters to define word boundaries.",
        type: "string",
        default: "/\\()\"':,.;<>~!@#$%^&*|+=[]{}`?-…",
      },
      commentStart: {
        scopeResolution: "syntax",
        title: "Comment Start",
        description:
          "Scope-specific string that begins a line comment. Set by language packages; not intended to be configured directly.",
        type: ["string", "null"],
        hidden: true,
      },
      commentEnd: {
        scopeResolution: "syntax",
        title: "Comment End",
        description:
          "Scope-specific string that ends a block comment. Set by language packages; not intended to be configured directly.",
        type: ["string", "null"],
        hidden: true,
      },
      commentDelimiters: {
        scopeResolution: "syntax",
        title: "Comment Delimiters",
        description: "Scope-specific line and block comment delimiters supplied by grammars.",
        type: "object",
        hidden: true,
      },
      completions: {
        scopeResolution: "syntax",
        title: "Completions",
        description: "Legacy scope-specific completion words supplied by grammars.",
        type: "array",
        items: { type: "string" },
        hidden: true,
      },
      invisibles: {
        scopeResolution: "grammar",
        title: "Invisibles",
        description:
          "A hash of characters Lumine will use to render whitespace characters. Keys are whitespace character types, values are rendered characters (use value false to turn off individual whitespace character types).",
        type: "object",
        properties: {
          eol: {
            title: "End of Line",
            description:
              "Character used to render newline characters (\\n) when the `Show Invisibles` setting is enabled. ",
            type: ["boolean", "string"],
            maximumLength: 1,
            default: "¬",
          },
          space: {
            title: "Space",
            description:
              "Character used to render leading and trailing space characters when the `Show Invisibles` setting is enabled.",
            type: ["boolean", "string"],
            maximumLength: 1,
            default: "·",
          },
          tab: {
            title: "Tab",
            description:
              "Character used to render hard tab characters (\\t) when the `Show Invisibles` setting is enabled.",
            type: ["boolean", "string"],
            maximumLength: 1,
            default: "»",
          },
          cr: {
            title: "Carriage Return",
            description:
              "Character used to render carriage return characters (for Microsoft-style line endings) when the `Show Invisibles` setting is enabled.",
            type: ["boolean", "string"],
            maximumLength: 1,
            default: "¤",
          },
        },
      },
    },
  },
  git: {
    type: "object",
    properties: {
      path: {
        title: "Git Path",
        description:
          "Absolute path to the `git` executable Lumine should run. Leave empty to use the `git` found on your PATH.",
        type: "string",
        default: "",
      },
      diffAlgorithm: {
        title: "Diff Algorithm",
        description:
          "Choose how Git matches lines in patches and editor gutters. Auto uses Git's diff.algorithm when configured and patience otherwise. Default leaves the choice to Git.",
        type: "string",
        enum: ["auto", "default", "myers", "minimal", "patience", "histogram"],
        default: "auto",
      },
      scanDepth: {
        title: "Repository Scan Depth",
        description:
          "Automatically scan this many directory levels below each project root for nested Git repositories. Repositories containing a project root and repositories resolved from open files are always detected.",
        type: "integer",
        minimum: 0,
        maximum: 10,
        default: 1,
      },
      watchDiscovery: {
        title: "Watch For Repositories",
        description:
          "Detect Git repositories created or removed below project roots, so initializing or deleting one reaches the tree view and the Git panel without a reload. Disable this on very large directory trees and use the repository update command instead.",
        type: "boolean",
        default: true,
      },
      watchDepth: {
        title: "Repository Watch Depth",
        description:
          "Process repository discovery events at this many directory levels below each project root when repository watching is enabled.",
        type: "integer",
        minimum: 0,
        maximum: 10,
        default: 1,
      },
      maxCount: {
        title: "Maximum Repository Count",
        description:
          "Maximum number of repositories that automatic project scanning may add to a window. Set to 0 for no limit. Manually opened repositories are not rejected by this limit.",
        type: "integer",
        minimum: 0,
        maximum: 1000,
        default: 100,
      },
      excludedDirectories: {
        title: "Repository Scan Exclusions",
        description:
          "Directory names to skip while scanning project roots for nested Git repositories. The .git and node_modules directories are always skipped.",
        type: "array",
        items: {
          type: "string",
        },
        default: [],
      },
      confirmCheckoutHeadRevision: {
        title: "Confirm Checkout HEAD Revision",
        description:
          "Show confirmation dialog when checking out the HEAD revision and discarding changes to current file since last commit.",
        type: "boolean",
        default: true,
      },
      protectedBranches: {
        title: "Protected Branches",
        description: "Branch names guarded by the shared commit and push policies.",
        type: "array",
        items: { type: "string" },
        default: ["main", "master"],
      },
      protectCommits: {
        title: "Protect Commits",
        description: "Block commits on protected branches from every Git interface.",
        type: "boolean",
        default: false,
      },
      protectPushes: {
        title: "Protect Pushes",
        description: "Block pushes on protected branches from every Git interface.",
        type: "boolean",
        default: false,
      },
      confirmForcePush: {
        title: "Confirm Force Push",
        description: "Ask before replacing a remote branch from any Git interface.",
        type: "boolean",
        default: true,
      },
      pullRebase: {
        title: "Rebase When Pulling",
        description: "Rebase local commits when pulling without an explicit merge strategy.",
        type: "boolean",
        default: false,
      },
      promptForGpgPassphrase: {
        title: "Prompt For GPG Signing Passphrase",
        description:
          "When a commit or merge is GPG-signed and the signing key needs a passphrase, ask for it in an editor dialog instead of relying on a running gpg-agent. Enable this if signing fails silently because no agent or pinentry program is reachable. When disabled, signing relies on gpg-agent as usual.",
        type: "boolean",
        default: false,
      },
    },
  },
};

if (process.platform === "darwin") {
  configSchema.core.properties.simpleFullScreenWindows = {
    title: "Simple Full Screen Windows",
    description:
      "Use pre-Lion fullscreen on macOS. This does not create a new desktop space for Lumine on fullscreen mode.",
    type: "boolean",
    allowLocal: false,
    default: false,
  };
}

if (process.platform === "linux") {
  configSchema.editor.properties.selectionClipboard = {
    title: "Selection Clipboard",
    description:
      "Paste the primary selection on middle click in editable text. This takes precedence over middle click scrolling.",
    type: "boolean",
    default: true,
  };
}

module.exports = configSchema;
