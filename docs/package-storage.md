# Package storage

Core gives each package a package-owned context through `initialize(context)` and `activate(context)`. The handles are ready before either synchronous bootstrap runs and remain shared across that package's module generation.

| Store                    | Ownership                                                                      | Examples                                                        |
| ------------------------ | ------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `context.globalState`    | The package and user profile, shared across windows and projects.              | Command history and recently visited settings.                  |
| `context.workspaceState` | The package and current project roots, shared by windows opening that project. | Recent files, search patterns and per-file display preferences. |

An empty project uses its window's persistent identity. Restoring that window restores its project store; opening a different empty window starts with a separate store. Auxiliary editor windows share their owner's package instance and stores.

## API

| Method                         | Contract                                                                                                             |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `get(key, defaultValue)`       | Read a detached JSON value synchronously from the loaded cache.                                                      |
| `keys()`                       | Return the stored keys in the package namespace.                                                                     |
| `scopeId()`                    | Compare the current scope by identity during project changes. Treat the returned string as opaque and session-local. |
| `update(key, value, options?)` | Store detached JSON data or delete the key for `undefined`. Resolve after commit.                                    |
| `mutate(key, updater)`         | Atomically transform the latest committed value with a synchronous updater.                                          |
| `observe(key, callback)`       | Deliver the current value immediately, then deliver committed values and project rebindings; return a disposable.    |
| `onDidChange(key, callback)`   | Deliver `{oldValue, newValue}` when the value changes; return a disposable.                                          |

Keys are opaque strings within the owning package. Values must be JSON data; they cannot contain cycles, functions, class instances or undefined members. Pass `undefined` to `update()` for deletion. Reading or mutating an object returned by `get()` cannot change the stored value. Storage failures reject writes; observer failures are reported without reversing a successful commit.

```js
module.exports = {
  activate(context) {
    this.context = context;
    context.subscriptions.add(
      context.globalState.observe("recentCommands", (commands) => {
        this.recentCommands = commands ?? [];
      }),
    );
  },

  recordCommand(name) {
    return this.context.globalState.mutate("recentCommands", (commands = []) =>
      [name, ...commands.filter((command) => command !== name)].slice(0, 10),
    );
  },
};
```

Package values keep their literal JSON shape across project changes and restarts. A field named `type` with the value `"Buffer"` or `"LumineTextSnapshot"` has no special meaning in package storage.

## Coalescing frequent position updates

For positions that change with every keystroke, call `workspaceState.update("position", point, { coalesce: true })`. Each call captures the scope and a detached value immediately. Consecutive replacements of the same key in the same package and scope share one promise. A timer starts with the first update and releases the latest value after 200 ms. Further updates in the group do not restart the timer. The wait holds no database lock.

An ordinary write, a deletion, a change to another key, a queued storage operation, a project switch, a flush or a close ends the group early. Synchronous reads still return the last committed value. After a successful commit, observers see the final change. All callers share any failure. A crash before commit can lose the most recent position.

The transaction checks whether another window changed the same key while the update was pending. A conflicting value or deletion wins and is reflected in the local cache when the promise resolves. Keep this option for replaceable snapshots. Use the default `update` when every write matters and `mutate` to combine changes from different windows.

## Concurrency and project changes

Use `mutate()` for read-modify-write operations such as an MRU list. Its updater receives the authoritative value inside the write transaction, so independent windows cannot silently lose each other's additions. Keep the updater synchronous and free of side effects. A separate `get()` followed by `update()` intentionally replaces a value and does not provide this concurrency guarantee.

If another window holds the write lock, the package queue yields between attempts to acquire it. Once the lock is available, Core reads the current value and calls the updater once in the same transaction. An expired wait rejects the write without calling the updater. A later write still runs in queue order. Replacing a value with an equal one leaves the stored record and its revision unchanged.

Core publishes committed changes to other windows, which refresh their caches and notify observers. Package code does not open the SQLite database, construct storage paths or publish cross-window messages itself.

The Windows renderer can commit a fixed value or a deletion in a worker. It first detaches the input, then builds a candidate from the latest stored record. Inside a transaction the worker compares the entire source record with the one in SQLite. A conflict rejects that candidate before any write, so Core can merge the fixed change again while protecting a newer value of a coalesced key. A `mutate()` callback always runs on the original connection under the write lock. Core never transfers or repeats that callback.

Both observation callbacks receive readonly `{scopeChanged}` metadata as their second argument. It is `false` for the initial `observe()` delivery and ordinary commits, and `true` when the workspace handle follows different project roots. `observe()` delivers a scope transition even when the stored values are equal; `onDidChange()` continues to report only value changes. A package that keeps optimistic edits while writes are pending must still apply a scope transition immediately, and must reconcile committed values when its current scope's pending writes finish.

Project changes rebind the project store and notify its observers while retaining the package instance. Outgoing pane teardown finishes before rebinding. A write captures its target project when submitted, so a queued operation cannot drift into a subsequently opened project. For asynchronous work that has not submitted a write yet, capture the intended project and respect the operation's cancellation signal before writing through the current project handle.

Use `lumine.project.onWillChangeState(callback)` to cancel project-bound asynchronous work before a confirmed session replacement tears down the outgoing center or rebinds workspace storage. Its synchronous callback receives readonly incoming paths while the outgoing paths and storage still agree; it cannot veto the transition, and a later failure may restore the outgoing project. Keep `onDidChangePaths()` subscriptions for refreshing against committed roots and handling direct root edits through `setPaths()`. Own both subscriptions through `context.subscriptions` or the package's disposable aggregate.

## Session recovery

Stores are independent of window snapshots and are never restored from an old snapshot. User-facing settings remain in `lumine.config`; sensitive strings remain in `lumine.secrets`. Unsaved document contents, shared document identities and view layouts use the session recovery contract in [Session state](session-state.md), not these preference stores.
