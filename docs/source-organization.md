# Source organization

Start at `src/main.js` for the Electron entry point and `src/start.js` for startup in the selected source tree. An installed application can load a development checkout via `LUMINE_RESOURCE_PATH`. Keep these two paths stable across versions. The package API lives in `exports/lumine.js` and the renderer assembles the global `lumine` object in `src/app/renderer/environment.js`.

## Where code belongs

| Directory under `src` | Responsibility                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------- |
| `app`                 | The main process, renderer bootstrap, window lifecycle, CLI and test entry points.        |
| `base`                | Small, domain-independent primitives such as cleanup, cancellation and bounded streaming. |
| `text`                | Immutable text storage, patches, coordinates, Unicode and row analysis.                   |
| `buffer`              | The live document, file I/O, history, markers, search and display coordinates.            |
| `editor`              | Cursor and selection state, editing operations and the DOM view of a text editor.         |
| `syntax`              | Grammar selection, scopes, analysis, Tree-sitter parsing and the syntax worker.           |
| `workspace`           | Panes, docks, panels, presentation windows, open items and drag and drop.                 |
| `project`             | Project directories, file indexes, crawling and cross-file search.                        |
| `git`                 | Repository discovery, snapshots, operations, Git processes and authentication.            |
| `session`             | Project state, persistence, recovery and stored text snapshots.                           |
| `platform`            | OS integration, processes, file watching, module loading and the compile cache.           |
| `packages`            | Package discovery, activation, installation, storage and service negotiation.             |
| `commands`            | Dispatch, availability, built-in commands, keymaps and menus.                             |
| `config`              | Configuration files, schema and validation.                                               |
| `ui`                  | Shared controls, dialogs, lists, icons, notifications, scrolling and themes.              |
| `tools`               | Matching, highlighting and Markdown operations exposed through `lumine.tools`.            |

Keep a worker, its protocol and its client with the subsystem that owns the operation. For example, `syntax/worker` owns the connection to the parser, while `platform/file-watch` owns the file watcher. The split between `app/main` and `app/renderer` applies to application wiring.

Use kebab-case. Keep class names recognizable in a file picker, such as `editor/text-editor.js` and `workspace/panes/pane-element.js`. For a private operation, let the directory supply the context, as in `editor/operations/join-lines.js`. Group related files when a subdirectory describes a distinct responsibility.

## Roles and names

Choose the name that describes the work a caller needs. A registry indexes objects by identity, such as `ItemRegistry`. A manager owns the lifecycle of related resources, such as `PackageManager`. A controller coordinates state transitions, such as `ProjectStateController`. A service exposes operations across a boundary, such as `WindowService`. A provider implements a replaceable capability, such as `GitRepositoryDiffProvider`. A single menu or calculation can use its own name, such as `RecentProjectsMenu` or `collectSyntaxBoundaries`.

## Following an operation

- In `config`, `value-resolution.js` combines defaults, user, local, project and scoped values. The syntax worker tracks reads through `Config.getRawValue()`. `transactions.js` batches changes for one configuration lifetime, `change-event.js` indexes affected paths and `observers.js` delivers changes in registration order. A reset retires the pending batch with its observers.
- `project/project.js` owns the current roots and document lifetime. `project-services.js` connects both provider services for one project lifetime. Under `project/buffers`, `buffer-load.js` shares reads between callers and `restore.js` adopts a set of restored documents only while the project remains current. `project/directories` owns path lookup, root watches and ignore rules. `project/index` manages incremental file membership and linked directories. `project/search` contains the shared crawling and search backends.
- `workspace/workspace.js` starts each open request and releases it after completion. Under `workspace/items`, `item-opening.js` tracks cancellation, `open-destination.js` chooses a pane and `present-item.js` handles activation, initial cursor placement and notification.
- Under `workspace/windows`, `window-registry.js` tracks physical presentations. `window-operations.js` coordinates tab transfers, focus recovery and unload. `window-restore.js` owns newly created hosts until they are shown. On failure it releases empty hosts, preserves live documents and reports teardown errors with the original error. `window-cleanup.js` drains operations before releasing additional windows.
- `Workspace.createItemForURI()` preserves the order of opener calls and asynchronous waits. `workspace/items/item-creation.js` chooses handlers, offers preview reuse and decides when a text editor may take over. `text-file-opening.js` owns size checks, buffer acquisition and preparation of the first frame. Keep synchronous pane claims ahead of the first necessary wait so cancellation can reclaim late results.
- `editor/text-editor.js` exposes the editing API. `text-editor-factory.js` constructs an editor and acquires grammar maintenance for its buffer. Under `editor/configuration`, `editor-settings.js` defines defaults, scoped keys and session fields, `editor-settings-update.js` validates an update before applying it and `scoped-settings.js` manages subscriptions.
- `editor/state/editor-state.js` restores sessions from reusable data. `view-state.js` captures selections and logical scroll positions without creating an element. `copy-editor.js` shares the document and gives each split independent display and selection layers.
- `editor/selections/selection-set.js` owns cursor and selection pairs, marker lookup, merge order and batched notifications. Keep the arrays stable across edits and undo. The marker layer reports changes while the selection set determines which selection survives a merge.
- `editor/input/input-queue.js` dispatches commands in order. `input-lifecycle.js` tracks each editor's pending input, preparation and indentation. `mutation-guard.js` checks the original document revision, selection intent and lifetime before a deferred operation publishes.
- `editor/operations/prepared-indent.js` owns draft lifetime. Under `editor/operations/indentation`, `paste.js` stages clipboard sources, `scan.js` computes indentation on the draft and `publication.js` maps the result back to live selections and folds. The buffer commits the changes together.
- The renderer and test window install `editor/view/text-editor-component.js` during startup. Under `editor/view/rendering`, `model-update.js` coordinates display resets with the next frame and `update-cycle.js` schedules painting and measurement. `input` handles keyboard, IME, clipboard and mouse events. `scrolling` owns scroll anchors and cursor reveal. `overlays` positions decorations.
- `editor/view/measurement/line-top-index.js` maps rows to pixel offsets around block decorations. Its iterator, nodes and logical positions are private to the adjacent `line-top-index/` directory.
- `buffer/text-buffer.js` owns the document lifecycle. In `buffer/file`, `file-operations.js` coordinates pending reads, writers, moves and deferred watch events. `load.js` checks the backing file and document revision around the reload observers, then publishes the store, history and markers synchronously.
- In `buffer/edits`, `independent-edits.js` plans and publishes compatible batches. `streaming-edits.js` prepares asynchronous work and commits it synchronously. `buffer/history` owns undo and redo entries, in-memory snapshots and session serialization. `buffer/display` keeps wrapped row layout, unwrapped metrics and tab mapping together.
- `syntax/tree-sitter/language-mode.js` coordinates a buffer. Each `LanguageLayer` owns a rooted or injected parse. Candidate discovery, reconciliation plans and combined injections have separate modules. `highlighting/syntax-boundaries.js` turns query captures into display boundaries.
- `syntax/scopes` contains scope descriptors, selector matching, the shared configuration cache and capture resolution. `syntax/painting` defines the paint windows, tile limits and retry policy shared by worker clients and hosts. `syntax/indentation` handles draft and plain-text indentation and filters typing queries before scheduling worker input.
- `syntax/tree-sitter/indent-resolver.js` computes the baseline from the comparison row and applies the current row's rules. The two rows can belong to different languages. Under `indentation`, `layers.js` selects the owning tree, `captures.js` evaluates query rules and `stream.js` tracks results across batches.
- `syntax/worker/host.js` routes requests. Under `host`, `sessions.js` owns document setup and speculative copies, `edits.js` assembles revision changes and `request.js` guards streamed replies. `query.js` coordinates grammar settlement, previews and the final reply.
- `session/project` owns project transitions, adoption and snapshot keys. `session/storage` manages the database and storage paths. `session/snapshots` stores large text and history records. In `session/recovery`, `snapshot-recovery.js` identifies state that could contain unsaved work before `state-retention.js` selects obsolete copies for cleanup.
- `git/repository-registry.js` owns registered repositories. In `git/registry`, `file-moves.js` tracks planned operations and their confirmed results. `move-ledger.js` correlates changes reported by watchers. `discovery-changes.js` checks whether a provider result predates a directory or Git metadata change. Path helpers keep cached lexical lookups separate from asynchronous filesystem checks.
- `app/main/window-entry.js` chooses the resource path and renderer script together. In the main process, `application-commands.js` handles commands, `application-events.js` observes settings and application lifetime, and `renderer-requests.js` registers listeners for the current application.
- `app/core-file-uri.js` decodes a core file target for both processes. `app/main/window-selection.js` checks development and safe modes when selecting a window for paths or URIs. `app/renderer/core-uri-handlers.js` opens the file at the requested position.
- `commands/defaults/register.js` installs built-in commands synchronously in dispatch order. It combines pane navigation, application actions and workspace handlers on the workspace selector. `editor.js` includes mini editors, while `document-editor.js` handles full editors. Both use `editor-listeners.js` to preserve command metadata when wrapping dispatch.
- In `commands/keymaps`, `binding-resolver.js` screens candidates, orders selectors and handles keymap directives. `key-sequence.js` owns the event queue, replay, timeout and pending releases. Removing a registration must retire its partial matches and releases, including during synchronous command dispatch. The embedded pane broker supplies its own selector matching and command transport.
- `app/renderer/environment.js` builds the package API in ordered, synchronous steps. Keep property documentation beside each assignment. The API extractor follows direct calls to synchronous private initializers from the constructor. `open-locations.js` handles command-line paths and wait sessions. `window-errors.js` owns the window error and rejection handlers.
- Under `app/renderer/lifecycle`, `initialize.js` binds the services to a document and `window-startup.js` coordinates shell visibility, document restoration and idle work. `window-session.js` tracks state changes, the active save scheduler and durable snapshots. `window-unload.js` separates cancellable close preparation from cleanup after native confirmation. `teardown.js` owns reusable resets and final destruction.
- `ui/scroll/overlay-scrollbar.js` assembles the same controls, controller and manager in an editor window and in an isolated output frame. Pass dependencies through the factories in `ui/scroll/overlay`. An isolated frame has no Node module loader.
- `ui/lists` contains shared geometry and viewport logic. Under `ui/lists/select-list`, the model and query controller own the search results, `select-list-window.js` selects visible rows and `list-item-view.js` owns the mounted row's listeners and custom renderer. Keep the dialog factory's list imports lazy.
- Under `ui/lists/select-list`, `select-list-model.js` owns records and selection. `select-list-matching.js` prepares candidates and ranks them. `select-list-query-controller.js` cancels obsolete queries, tracks progress and publishes results before rendering. Keep rendering errors separate from matcher failures because a later query may already own the list.
- `tools/markdown.js` owns the public rendering and highlighting entry points. Keep renderer extensions, link resolution, front matter and strict rendering rules in `tools/markdown`.

## Dependency boundaries

Keep only `main.js` and `start.js` at the source root. Use relative imports within core. Packages use `require("lumine")`, the global environment or a versioned service. Importing the package facade from core would load unrelated constructors and can introduce cycles.

- `base` may depend on Node built-ins and other base modules. `platform` may use base primitives and its own adapters.
- `text/model/text-model.js` is the production entry to the [document model](javascript-document-core.md). Keep constructor identities shared across the buffer, editor and parser. Use `text/point.js` and `text/range.js` directly for coordinates.
- Keep buffer and syntax code independent of editor views, workspace and application startup. `buffer/display` maps document positions to screen positions. `editor/view` measures and renders DOM nodes.
- Keep renderer dependencies out of main-process and worker imports. Resolving an entry point with `require.resolve` selects a file to start in another context. Loading it with `require` executes it in the caller.
- The syntax worker host constructs its own buffer and configuration. The client sends configuration data through the protocol and never executes the host. Syntax rules in the editor must remain usable without loading a buffer, configuration service or UI.
- Each `GrammarRegistry` owns its scope configuration caches and receives callbacks for focus and mode changes from its environment. Pass the registry to parsers and use the owning mode's configuration for predicates. The syntax engine runs without a global `lumine` object.
- `commands/presentation` shares labels, shortcut resolution and availability checks with UI controls. Menu implementations can use UI controls. Command dispatch and key matching stay independent of those controls.
- The repository registry creates a separate discovery cache for each project. Project code uses the supplied registry. The workspace identifies document buffers retained outside the center so session persistence can compare checkpoints without interpreting pane items.

## Moving a module

Run `npm run check:architecture` to check imports, worker dependencies and cycles between files and between subsystems. The syntax worker host and command presentation helpers have separate boundaries within their owning subsystems. A subsystem cycle report includes one source import for each step. The editor model and its operations cannot import the view. When two modules need each other, pass the owning object or a callback to the operation, or move their shared calculation into a lower layer.

The checker follows deferred imports, constant string expressions and paths built with `path.join` or `path.resolve` from `__dirname` or a selected resource root followed by `src`. Use literal segments for these paths. Inspect values supplied at runtime, package entry points, launcher scripts, benchmark fingerprints and fixtures separately. Use `platform/resource-root.js` for assets belonging to the current copy of core.

Run `npm test`, `npm run check:api-docs` and the affected package tests. Regenerate the website API reference if a documented source location changed. In a clean build directory, ordinary CI runs `npm run dist -- --target=dir`, `node script/check-built-app.js dist` and `node script/smoke-built-app.js dist` before provisioning test packages. The launch checks activation of bundled entry points, JSON parsing, scrolling, project search and a clean exit. The release workflow checks the builds for the tagged revision.
