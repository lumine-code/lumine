const TextBuffer = require("../src/text-buffer");
const { Point, Range } = TextBuffer;
const { Emitter, Disposable, CompositeDisposable } = require("@lumine-code/event-kit");
const BufferedNodeProcess = require("../src/buffered-node-process");
const BufferedProcess = require("../src/buffered-process");
const GitRepository = require("../src/git-repository");
const GitOperationError = require("../src/git-operation-error");
const { GitError, LargeRepoError } = require("../src/git-error");
const { parseGitRemote } = require("../src/git-remote");
const { filterPatch } = require("../src/patch-filter");
const Notification = require("../src/notification");
const { watchDirectory, watchFile } = require("../src/file-watch");
const { Icon } = require("../src/icon-descriptor");
const { isSaveCancellationError } = require("../src/save-errors");
const { updateRecentItemIds } = require("../src/select-list-recents");
const { terminateOwnedProcess, terminateWindowsProcessTree } = require("../src/process-tree");
const ServiceSelection = require("../src/service-selection");
const waitWithSignal = require("../src/wait-with-signal");

const lumineExport = {
  BufferedNodeProcess,
  BufferedProcess,
  GitRepository,
  GitOperationError,
  GitError,
  LargeRepoError,
  parseGitRemote,
  filterPatch,
  Notification,
  TextBuffer,
  Point,
  Range,
  Emitter,
  Disposable,
  CompositeDisposable,
  ServiceSelection,
  isSaveCancellationError,
  updateRecentItemIds,
  terminateOwnedProcess,
  terminateWindowsProcessTree,
  waitWithSignal,
  watchDirectory,
  watchFile,
  // The factories an `icons.provider` builds its answers with. `Icon.none()` in
  // particular has no hand-written equivalent a provider would guess at: it is
  // the difference between "no icon here" and "not mine, ask the next one".
  Icon,
};

// Absolute path to the bundled ripgrep binary, for packages that spawn their
// own searches or crawlers. Resolved lazily to stay snapshot-safe.
Object.defineProperty(lumineExport, "ripgrepPath", {
  enumerable: true,
  get() {
    return require("../src/ripgrep").rgPath;
  },
});

// Shell integration is required by both Squirrel and Settings-View
if (process.platform === "win32") {
  Object.defineProperty(lumineExport, "WinShell", {
    enumerable: true,
    get() {
      return require("../src/win-shell");
    },
  });
}

// The following classes can't be used from a Task handler and should therefore
// only be exported when not running as a child node process
if (process.type === "renderer") {
  lumineExport.AnimationFrame = require("../src/animation-frame");
  lumineExport.ListGeometry = require("../src/list-geometry");
  lumineExport.ListViewport = require("../src/list-viewport");
  lumineExport.EditorViewport = require("../src/editor-viewport");
  lumineExport.SourceRequest = require("../src/source-request");
  lumineExport.Task = require("../src/task");
  lumineExport.TextEditor = require("../src/text-editor");
  lumineExport.WindowContributionRegistry = require("../src/window-contribution-registry");
}

module.exports = lumineExport;
