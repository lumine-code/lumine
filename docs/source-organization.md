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

## Dependency boundaries

Use relative imports within core. Packages use `require("lumine")`, the global environment or a versioned service. Importing the package facade from core would load unrelated constructors and can introduce cycles.

- `base` may depend on Node built-ins and other base modules. `platform` may use base primitives and its own adapters.
- `text/model/text-model.js` is the production entry to the [document model](javascript-document-core.md). Keep constructor identities shared across the buffer, editor and parser. Use `text/point.js` and `text/range.js` directly for coordinates.
- Keep buffer and syntax code independent of editor views, workspace and application startup. `buffer/display` maps document positions to screen positions. `editor/view` measures and renders DOM nodes.
- Keep renderer dependencies out of worker imports. Resolving a worker entry point with `require.resolve` selects a file to start in another context. Loading it with `require` executes it in the caller.

## Moving a module

Run `npm run check:architecture` to validate literal imports, check for cycles and verify worker dependencies. The checker recognizes the existing lazy construction paths between the editor, its view and its prepared-edit draft. A new import that closes a cycle needs a change to the dependency direction.

Also inspect runtime paths assembled from strings, resource loading, launcher scripts, worker entry points, benchmark fingerprints and test fixtures. Use `platform/resource-root.js` for assets belonging to the current copy of core. Use the explicitly selected resource path when starting another checkout.

Run `npm test`, `npm run check:api-docs` and the affected package tests. When moving startup files or assets, verify the packaged application with `node script/check-built-app.js <path-to-dist>` and exercise a real launch. Regenerate the website API reference if a documented source location changed.
