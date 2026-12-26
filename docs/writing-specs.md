# Writing specs

Use `node:test` with `node:assert/strict`. Keep tests close to the behavior they check. Start with a standalone test if the code can run without the editor.

## Where tests live

| Directory            | Environment                               | Command                                |
| -------------------- | ----------------------------------------- | -------------------------------------- |
| `test/unit/`         | Node.js                                   | `node --test "test/unit/**/*.test.js"` |
| `test/integration/`  | Lumine renderer with a real editor window | `lumine --test test/integration`       |
| `test/main-process/` | Electron main process in core             | `npm run test:main`                    |
| `test/system/`       | Native windows and restarts in core       | `npm run test:main`                    |

Name files `*.test.js`. Include the integration directory and all its fixtures in your package's `files` list. Declare peer packages used by the suite in `specPackages`. The test environment resolves the checkout being tested and provides the editor API.

```js
const { test } = require("node:test");
const assert = require("node:assert/strict");

test("the greeting command posts a notification", async () => {
  await lumine.packages.activatePackage("my-package");
  const target = lumine.views.getView(lumine.workspace);
  const notifications = lumine.notifications;
  const before = notifications.getNotifications().length;
  lumine.commands.dispatch(target, "my-package:hello");
  assert.equal(notifications.getNotifications().length, before + 1);
});
```

## Waiting

Await the operation under test. For a renderer update that has no completion promise, choose the helper that observes its result.

| Waiter                                              | Use it for                                                              |
| --------------------------------------------------- | ----------------------------------------------------------------------- |
| `flushMicrotasks(count)`                            | a promise chain with no timer in it. Cheapest, and it cannot hang.      |
| `waitForFrames(condition, { frames })`              | something that needs a paint: a rendered view, a measurement, a scroll. |
| `conditionPromise(condition, description, timeout)` | real I/O — a subprocess, a file watcher, a network round trip.          |
| `emitterEventPromise(emitter, event, timeout)`      | the next event from a Node-style emitter, with a real-clock timeout.    |
| `timeoutPromise(ms)`                                | a fixed pause on the real clock.                                        |

Node suites use real time by default. Use `t.mock.timers` for controlled clock tests and `t.mock.method` for test-local replacements. Attach views with `attachToDOM(element)`. Use `t.after` to release resources, including listeners and child processes. Reacquire modules after a package unload.

## Running tests

Run `npm test` in the repository. Packages with both kinds of tests offer `npm run test:unit` and `npm run test:integration`. From the editor, run `window:run-package-specs` to open the integration suite. For a single renderer file, use `lumine --test test/integration/example.test.js`. The launcher uses the source checkout named by `LUMINE_RESOURCE_PATH` or the installed build when unset. See [Install and launch](https://lumine-code.github.io/docs.html#getting-started/install-and-launch).

Leave `CI` unset for local runs. On Windows this keeps the spec window offscreen without throttling animation frames. Use `describeWithDocumentFocus` or `itWithDocumentFocus` for scenarios that require focus. A local window without focus skips these cases. Remote CI must run them.

Standalone tests, editor integration tests, and main-process tests run separately. Use the same Node assertions and per-test mocks in each environment. Use `npm run test:tooling` in the editor checkout to exercise build and launcher scripts.

## Tips

- Activate the package under test explicitly with `lumine.packages.activatePackage` rather than assuming it is loaded.
- Dispatch commands through `lumine.commands.dispatch` against the right view to test behavior the way a user triggers it.
- Keep specs isolated — undo any config or workspace changes, since specs share one editor environment.

## Performance diagnostics

Core benchmark procedures and recorded measurements live in [Editor performance diagnostics](editor-performance.md). They exercise the editor implementation rather than a package's feature specs.
