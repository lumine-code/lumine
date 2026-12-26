# Ignored paths

Lumine applies ignore policy to project-file discovery, not to a file the user explicitly opened or selected. An ignored file can therefore be absent from the file finder and project search while its open editor, watcher, and file-scoped tools continue to work normally.

`core.ignoredNames` is the shared discovery baseline. A pattern without `/` matches a path component at any depth, a pattern containing `/` is relative to a project root, and matching a directory excludes its descendants. Paths and patterns accept either path separator and use the glob syntax shared by picomatch and ripgrep; shell extglobs such as `@(src|spec)` are treated literally. Packages compile that behavior with `lumine.project.compileIgnoredNames(additionalIgnoredNames, {useCoreIgnoredNames})`; the returned matcher is a snapshot and must be compiled again after relevant configuration changes.

The compiled matcher also exposes structured-cloneable `rules` (`{anchored, regex}` entries) and `caseInsensitive`, for background path preparation. Normalize relative paths to `/`, then test each component for an unanchored rule or each accumulated ancestor prefix for an anchored rule. Matching any rule excludes the path. Preserve RegExp objects through structured cloning or advanced Node IPC serialization, and replace the entire rule snapshot when configuration changes.

`core.excludeVcsIgnoredPaths` is the default VCS policy for the shared `FileIndex`, `project.crawl()`, and `workspace.scan()`. A caller can override it with `excludeVcsIgnoredPaths`; this is independent of `ignoredNames`. Disabling it commonly reveals dependency and build-output directories, including `node_modules` when the repository ignores it.

The Command Palette exposes `core:toggle-vcs-ignored-paths` to change that global policy and `core:toggle-local-vcs-ignored-paths` to override it only in the current window through `config.set()` with `local: true`. Local overrides are not saved and expire when the window reloads or closes; project settings retain their normal precedence. An existing file index observes the effective setting and re-crawls automatically, so neither toggle starts a second refresh; if no consumer has requested the index yet, it remains uninitialized. `core:refresh-file-index` forces a shared re-crawl when an external filesystem change escaped the watcher and initializes the index on demand. These commands have no default key bindings or menu items.

The shared `FileIndex` contains the core discovery population only. A package that needs a narrower view filters index snapshots and deltas with its own ignored names; a package that needs a different VCS population performs its own `project.crawl()` with explicit options.

`project.crawl()` and `workspace.scan()` treat `ignoredNames` as additions to the core list and accept `useCoreIgnoredNames: false` to omit that list. VCS metadata directories `.git`, `.hg`, and `.svn` remain technical exclusions from bulk discovery regardless of these options.

`watchFile()`, `watchDirectory()` and `project.onDidChangeFiles()` remain raw event sources. They report changes under ignored names, VCS-ignored paths, and VCS metadata so open buffers, repository state, ignore-rule changes, and consumers with different policies stay correct; filtering belongs to the index or the operation consuming those events.

## Large selections and multiple project folders

Use `ProjectPathIndex` from `require("lumine")` for repeated lexical lookups in a snapshot of local folders. It preserves the spelling of registered paths, compares whole components and folds case on Windows. The default chooses the longest registered spelling, with project order breaking ties. Pass `{ first: true }` when an operation belongs to the first containing project, including when a parent precedes a nested project. `matches(paths)` checks whether a previously built index still has the same roots in the same order.

```js
const { ProjectPathIndex, classifyPaths } = require("lumine");
const roots = new ProjectPathIndex(lumine.project.getPaths(), { first: true });
const groups = await roots.group(selectedPaths, { signal });
for (const { projectPath, targetPaths } of groups) {
  const kinds = await classifyPaths(targetPaths, { signal });
  // kinds[i] describes targetPaths[i] in the original selection order.
}
```

`rootFor(path)` and `overlaps(folder)` are synchronous and perform no I/O. Use them for availability checks on cached selections. Grouping omits paths outside the registered folders and repeated strings and yields between batches. These lexical decisions leave symlinks unresolved. Use the existing project directory APIs when real path aliases matter.

`classifyPaths` follows links and limits concurrent metadata reads. It returns `"file"`, `"directory"`, `"other"` or `null` for each input. A missing or unreadable path gives `null` by default. Pass `{ strict: true }` to reject on the first error. Cancellation stops scheduling further reads and ends the wait, including when a filesystem request is still in flight. A later write must still validate its own target.

File discovery and project text search have independent queues. Each starts at most one directory per event loop turn and runs up to four directory operations at once across requests. A cancelled request drops queued directories and partial batches. The renderer benchmark `node script/test-renderer.js benchmark/multi-root-search.test.js` records first results, total elapsed time and frame intervals during a scroll.
