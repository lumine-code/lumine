# Writing specs

Use `node:test` with `node:assert/strict`. Keep tests close to the behavior they check. Start with a standalone test if the code can run without the editor.

## Where tests live

| Directory            | Environment                               | Command                                |
| -------------------- | ----------------------------------------- | -------------------------------------- |
| `test/unit/`         | Node.js                                   | `node --test "test/unit/**/*.test.js"` |
| `test/integration/`  | Lumine renderer with a real editor window | `lumine --test test/integration`       |
| `test/main-process/` | Electron main process in core             | `npm run test:main`                    |
| `test/system/`       | Native windows and restarts in core       | `npm run test:main`                    |

In the editor checkout, group unit and integration tests by the [source subsystem](source-organization.md) they exercise. For example, `test/unit/buffer/display/` covers display geometry and `test/integration/editor/view/` covers rendering. The main-process and system suites keep their own roots. To run one group, pass a directory to the renderer runner or a recursive glob to Node.

Name files `*.test.js`. Include the integration directory and all its fixtures in your package's `files` list. Declare peer packages used by the suite in `specPackages`. The test environment resolves the checkout being tested and provides the editor API.

Core CI installs exact peer revisions from `script/spec-packages.lock.json`. A local checkout may already contain a fix missing from those revisions. After verifying the provider's published `master`, run `node script/install-spec-packages.js --package . --lock script/spec-packages.lock.json --refresh <name>` from the editor repository. This updates one declared peer and preserves the other suites' pins. Review the diff, provision a fresh profile with `--home <directory>` in place of `--refresh <name>` and run the affected tests with `LUMINE_HOME` pointing to that directory.

Run a candidate with `node --test path/to/file.test.js` before moving it into `test/unit`. Check what it actually exercises. A browser timer, editor service, native watcher or window needs its original runtime even when an isolated import happens to work. A standalone suite must also pass in a clean checkout without the editor on its module search path. Include the unit command in `npm test` and the package checks.

Group cases by behavior. Keep the setup for each group small. Open a file or activate a grammar only in cases that need it. A helper can accept the test context and register `t.after` as soon as it acquires a resource. Use a suite's `afterEach` when cleanup must precede the outer editor reset. Keep helpers free of test declarations and include them in the package payload when integration tests import them.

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

## Assertions

For the identity of DOM elements, views or workspace models, use `assert.ok(document.activeElement === target, "Focus should stay in the active panel")`. When comparing two different nodes, a strict equality assertion can exhaust the renderer while formatting the object graphs for the diff. Compare individual attributes and small snapshots directly.

Prefer the result a user or caller observes. Check call counts, arguments or ordering when the interaction itself matters, for example to guard against duplicate writes. Use `assert.equal(actual, expected)` for scalar values and identity, and `assert.deepEqual` for structures. A table of inputs can generate a separate, named test for each case.

The renderer exposes two helpers for Node mocks. `globalThis.assertCalledWith(fn, ...args)` checks that at least one call matched the complete argument list by deep strict equality. `globalThis.callArgs(fn)` returns every argument list in order, preserving duplicates and empty calls. For example, `assert.deepEqual(globalThis.callArgs(save), [[path]])` requires exactly one call with one argument.

Prefer a direct callback for a constant return value, such as `t.mock.fn(() => 42)`. When the mock must capture an object, getter or promise during setup, pass `globalThis.mockResult.value(expression)` as the callback. The same object is returned on each invocation. Use `.resolve(value)` for `Promise.resolve`, `.async(value)` for an async function, `.reject(error)` for a rejected promise, `.throw(error)` for a synchronous exception or `.sequence(values)` to consume successive entries from the supplied array.

Keep network boundaries offline by default. Use a local fixture or a transport double and verify the request it receives. For IDE adapter tests that explicitly download or build a managed server, opt in with `LUMINE_TEST_MANAGED_INSTALL=1`. Existing installed runtimes and required CI checks keep their own selection rules.

## Grammar fixtures

In the renderer, `globalThis.grammarFixtures.open(t, packageName, scopeName)` opens an editor with the requested grammar. For query tests, `load(packageName)` returns the active package's Tree-sitter grammars and `compileQueries(grammars)` checks every declared query. Use `parse(t, descriptorPath, text)` for independent syntax trees. It returns the buffer, mode and grammar after parsing settles and tears down its private registry with the test.

## Waiting

Use `globalThis.createTempDirectory("example-")` for a renderer test's writable files. It returns a unique directory in the isolated test profile. The runner removes it after the editor resets. Release file handles and watchers in the suite's teardown before the reset. Pass a name prefix without path separators.

Await the operation under test. For a renderer update that has no completion promise, choose the helper that observes its result.

| Waiter                                                        | Use it for                                                              |
| ------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `flushMicrotasks(count)`                                      | a promise chain with no timer in it. Cheapest, and it cannot hang.      |
| `waitForFrames(condition, { frames })`                        | something that needs a paint: a rendered view, a measurement, a scroll. |
| `conditionPromise(condition, description, timeout, interval)` | Poll real I/O until the first truthy observation and return that value. |
| `emitterEventPromise(emitter, event, timeout)`                | the next event from a Node-style emitter, with a real-clock timeout.    |
| `timeoutPromise(ms)`                                          | a fixed pause on the real clock.                                        |

Subscribe before triggering an event. When polling is necessary, describe the expected state or pass a function that gathers diagnostics on timeout. The polling interval defaults to 100 ms. Reserve a fixed delay for tests where elapsed time is itself part of the behavior.

Node suites use real time by default. Use `t.mock.timers` for controlled clock tests and `t.mock.method` for test-local replacements. Attach views with `attachToDOM(element)`. Use `t.after` to release resources, including listeners and child processes. Reacquire modules after a package unload.

## Running tests

Run `npm test` in the repository. Packages with both kinds of tests offer `npm run test:unit` and `npm run test:integration`. From the editor, run `window:run-package-specs` to open the integration suite. For a single renderer file, use `lumine --test test/integration/example.test.js`. The launcher uses the source checkout named by `LUMINE_RESOURCE_PATH` or the installed build when unset. See [Install and launch](https://lumine-code.github.io/docs.html#getting-started/install-and-launch).

Leave `CI` unset for local runs. On Windows this keeps the spec window offscreen without throttling animation frames. Use `describeWithDocumentFocus` or `itWithDocumentFocus` for scenarios that require focus. A local window without focus skips these cases. Remote CI must run them.

Set `LUMINE_TEST_SEED` to an unsigned 32-bit integer to replay an editor test order and the seeded random fixtures. Keep regression seeds explicit. Node-only runs use `node --test --test-random-seed=12345 "test/unit/**/*.test.js"` for ordering. Set the environment variable as well when reproducing generated inputs.

Standalone tests, editor integration tests, and main-process tests run separately. Use the same Node assertions and per-test mocks in each environment. Use `npm run test:tooling` in the editor checkout to exercise build and launcher scripts.

## Tips

- Activate the package under test explicitly with `lumine.packages.activatePackage` rather than assuming it is loaded.
- Dispatch commands through `lumine.commands.dispatch` against the right view to test behavior the way a user triggers it.
- Keep specs isolated — undo any config or workspace changes, since specs share one editor environment.

## Performance diagnostics

Core benchmark procedures and recorded measurements live in [Editor performance diagnostics](editor-performance.md). They exercise the editor implementation rather than a package's feature specs.
