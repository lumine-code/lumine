# Window startup

`lumine.window.getStartupPhase()` reports the current phase of this window. Subscribe through `lumine.hooks.on(name, callback)` and dispose the returned subscription on deactivation. Each hook fires once per window generation. A late subscriber receives a replay on a microtask unless it has already disposed the subscription.

| Phase       | Hook                    | Work                                                                                                                                                            |
| ----------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bootstrap` |                         | Load the editor entry, install package hooks, discover manifests and initialize the enabled packages.                                                           |
| `restoring` | `core:window-restoring` | Attach the workspace, activate packages, prepare the themed shell and restore documents.                                                                        |
| `restored`  | `core:window-restored`  | The editor startup operation has completed successfully. Initial package resources may still be pending.                                                        |
| `idle`      | `core:window-idle`      | The window has reported its load time and the initial activation batch has settled. The browser has offered an idle turn or the one-second timeout has elapsed. |

Keep command registration synchronous in `activate()`. A command that needs an expensive implementation can call the package's own lazy initializer on first use. Optional observers can call the same initializer from the idle hook. Handle both orders, cancel pending callbacks when the package is disabled and split long background work across turns. Idle callbacks share the renderer thread with typing and painting.

The window does not wait for promises returned by these observers. Use the existing package readiness contract for resources required by deserialization. `lumine.window.whenLoaded()` remains the boundary for reading the completed window time.

## Measurements

`lumine.window.getStartupTimings()` returns elapsed milliseconds or `null` for pending or unavailable measurements. `coreLoad` spans renderer setup up to the call to initialize the environment. `packageLoad` includes the storage switch, manifest discovery, loading and initialization. `packageDiscovery` includes the asynchronous inventory and initial directory reads. `packageActivationSync` covers the synchronous activation call. `packageActivation` includes that call and the wait for themes and package resources. `restore` measures the joint wait for the themed shell and saved state. These intervals overlap and should not be added together.

During discovery the editor resolves the module roots of enabled external packages and reads conventional keymaps, menus and stylesheets in bounded batches. It keeps the original package paths for asset identity. Explicit asset lists and root stylesheets retain their own resolution rules. Failed reads go through the normal package loader so errors stay local to the package. Subsequent reloads read current files.

Timecop displays both the loading interval and a sum of the rounded measurements of individual packages. The latter excludes themes, discovery and shared work. Use the complete loading interval when comparing revisions that move I/O into discovery. `lumine.runtime.getModuleCacheStats()` reports syntax analysis cache hits and misses separately from transpilation. V8 exposes whether its bytecode cache is enabled. That flag does not reveal the number of bytecode hits.

## Check for startup regressions

Run the first command on the reference revision and the second on the candidate. Keep the same machine, power mode, Electron version and project paths. Use an existing scratch directory for the reports and a new empty home for each benchmark. Omitting `--home` creates an isolated profile in the system temporary directory.

```sh
npm run benchmark:startup -- --runs 8 --record /path/to/reference.json
npm run benchmark:startup -- --runs 8 --baseline /path/to/reference.json
```

For development runs add `--dev --packages-dev /path/to/packages-dev` to both commands. Each link is recreated directly in the isolated profile. To measure a built application use `--executable /path/to/Lumine` instead. A run against a fresh profile warms its caches and is recorded separately. It does not imply a cold operating system cache.

The check requires at least three subsequent launches. It verifies the launch scenario and the loaded package names, then compares warm medians for window load, renderer core, package load, full activation, display request and editor readiness. It returns a nonzero exit status if a measurement is missing, the scenarios differ or any median exceeds its reference by more than both 10% and 20 ms. Use `--regression-percent` and `--regression-ms` to adjust the two allowances. A reference is never overwritten. Use `--json` for the individual samples and comparison rows. Keep reports local because they contain absolute paths.

## Reproducible editing workloads

Use `--scenario empty` for an empty window, `--scenario file` to open a single text document or `--scenario project` to restore a folder with text, Markdown, JSON and JavaScript tabs. The project fixture opens the four files on its first launch. Each later launch receives only the folder and must restore all four tabs with the same active document. The project scenario requires at least two runs and cannot use `--fresh`. A generated scenario cannot take launch paths. Repeat `--disable-package <id>` to reproduce a particular disabled list. The scenario and disabled list must match between the reference and candidate.

```sh
npm run benchmark:startup -- --scenario project --dev --packages-dev /path/to/packages-dev --runs 21 --record /path/to/project.json
npm run benchmark:startup -- --scenario project --dev --packages-dev /path/to/packages-dev --runs 21 --baseline /path/to/project.json
```

In the file and restored project scenarios the driver waits for the window and the expected active document, focuses its editor, inserts a character through Chromium and verifies the resulting text. It then undoes the edit and verifies both the original text and the unmodified state. `firstEditWall` measures process launch through confirmation of that edit. `firstEditLatency` measures the input request through confirmation. Both include driver communication and give upper bounds for accepting input. Neither measures pixels reaching the display. They are compared on warm runs. No probe runs on user-supplied paths, in the empty window or while seeding a project.

The summary reports the median, nearest-rank P95, minimum and maximum. With 21 launches it includes 20 warm samples. Package rows also report the number and percentage of measured runs strictly over the limit (5 ms by default), with the original run numbers and times. Missing values are excluded from the denominator. `slowPackages` includes even a single overrun. Use `packageBootstrap` and `packageActivation` for Timecop comparisons. The individual load, main module and initialization rows break down the same bootstrap work.

`packageLimit` counts loading and activation overruns separately. Its `packageRuns` counts a package that exceeded both limits in one launch only once. `cleanRuns` counts launches without either kind of overrun.

`firstEditBuffer` measures the renderer interval from the browser's `beforeinput` event to the buffer's first text change notification. It excludes the confirmation round trip, is unavailable when the browser omits the event and is diagnostic only. The regression check continues to use the verified wall and input times.
