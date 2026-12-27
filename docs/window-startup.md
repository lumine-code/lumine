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

Timecop displays both the loading interval and a sum of the rounded measurements of individual packages. The latter excludes themes, discovery and shared work. `lumine.runtime.getModuleCacheStats()` reports syntax analysis cache hits and misses separately from transpilation. V8 exposes whether its bytecode cache is enabled. That flag does not reveal the number of bytecode hits.
