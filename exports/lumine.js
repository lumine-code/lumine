const TextBuffer = require("../src/buffer/text-buffer");
const { Point, Range } = TextBuffer;
const { Emitter, Disposable, CompositeDisposable } = require("@lumine-code/event-kit");
const BufferedNodeProcess = require("../src/platform/process/buffered-node-process");
const BufferedProcess = require("../src/platform/process/buffered-process");
const GitRepository = require("../src/git/git-repository");
const GitOperationError = require("../src/git/operations/operation-error");
const { GitError, LargeRepoError } = require("../src/git/git-error");
const { parseGitRemote } = require("../src/git/remote");
const { filterPatch } = require("../src/git/diff/patch-filter");
const Notification = require("../src/ui/notification");
const { watchDirectory, watchFile } = require("../src/platform/file-watch/file-watch");
const { Icon } = require("../src/ui/icons/icon-descriptor");
const { isSaveCancellationError } = require("../src/buffer/file/save-errors");
const { updateRecentItemIds } = require("../src/ui/lists/select-list/recent-items");
const {
  terminateOwnedProcess,
  terminateWindowsProcessTree,
} = require("../src/platform/process/process-tree");
const ServiceSelection = require("../src/packages/service-selection");
const waitWithSignal = require("../src/base/wait-with-signal");
const ProjectPathIndex = require("../src/project/directories/project-path-index");
const classifyPaths = require("../src/project/directories/classify-paths");
const { formatKeystroke, formatPackageName } = require("../src/commands/presentation/labels");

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
  ProjectPathIndex,
  classifyPaths,
  formatKeystroke,
  formatPackageName,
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
    return require("../src/project/search/ripgrep").rgPath;
  },
});

// Shell integration is required by both Squirrel and Settings-View
if (process.platform === "win32") {
  Object.defineProperty(lumineExport, "WinShell", {
    enumerable: true,
    get() {
      return require("../src/platform/os/win-shell");
    },
  });
}

// The following classes can't be used from a Task handler and should therefore
// only be exported when not running as a child node process
if (process.type === "renderer") {
  lumineExport.AnimationFrame = require("../src/ui/animation-frame");
  lumineExport.ZoomMotion = require("../src/ui/zoom-motion");
  lumineExport.ListGeometry = require("../src/ui/lists/list-geometry");
  lumineExport.ListViewport = require("../src/ui/lists/list-viewport");
  lumineExport.EditorViewport = require("../src/editor/view/editor-viewport");
  lumineExport.SourceRequest = require("../src/ui/source-request");
  lumineExport.Task = require("../src/platform/process/task");
  lumineExport.TextEditor = require("../src/editor/text-editor");
  lumineExport.WindowContributionRegistry = require("../src/workspace/windows/window-contribution-registry");
}

module.exports = lumineExport;
