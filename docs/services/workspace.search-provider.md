# workspace.search-provider

Replaces the built-in project search for directories a package understands better than ripgrep can.

|             |                                                         |
| ----------- | ------------------------------------------------------- |
| Version     | `1.0.0`                                                 |
| Provided by | `provideWorkspaceSearchProvider()` returning a searcher |
| Consumed by | core, in `src/workspace/workspace-services.js`          |
| Owner       | the editor itself                                       |

A remote filesystem, a database-backed project or a package index can answer `lumine.workspace.scan` for its own directories while ripgrep handles the rest.

## Registration

In your `package.json`:

```json
{
  "providedServices": {
    "workspace.search-provider": {
      "versions": { "1.0.0": "provideWorkspaceSearchProvider" }
    }
  }
}
```

Core consumes this directly on the service hub rather than through a package, so there is no consumer package to install and nothing to check for.

## Contract

```ts
type DirectorySearcher = {
  canSearchDirectory(directory: Directory): boolean;
  search(
    directories: Directory[],
    regex: RegExp,
    options: SearchOptions,
  ): Promise<void> & {
    cancel(): void;
  };
};
```

| Member                                | Description                                                                               |
| ------------------------------------- | ----------------------------------------------------------------------------------------- |
| `canSearchDirectory(directory)`       | Whether you claim this directory. Called at most once per registration per eligible root. |
| `search(directories, regex, options)` | Runs the search. Returns a promise that resolves when finished and carries a `cancel()`.  |

`options` as core builds it:

| Option                                                | Description                                                                                |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `inclusions`                                          | Path globs to restrict to; `[]` means everything.                                          |
| `includeHidden`                                       | Always `true`.                                                                             |
| `excludeVcsIgnores`, `exclusions`, `follow`           | Resolved discovery policy for this scan; explicit scan options override the core defaults. |
| `leadingContextLineCount`, `trailingContextLineCount` | Context lines the caller asked for.                                                        |
| `PCRE2`                                               | Whether the caller wants PCRE2 semantics.                                                  |
| `didMatch(result)`                                    | Call with `{ filePath, matches }` for each file that matched.                              |
| `didError(error)`                                     | Report skipped paths while keeping completed results. Reject the search on fatal failure.  |
| `didSearchPaths(count)`                               | Call with a running count so the UI can show progress.                                     |

## Minimal example

Here `walk` is the package's own asynchronous iterator. It applies the supplied search options and yields files with a `path` and a `match(regex)` method.

```js
const walk = require("./walk");

module.exports = {
  provideWorkspaceSearchProvider() {
    return {
      canSearchDirectory: (directory) => directory.getPath().startsWith("myfs://"),
      search(directories, regex, options) {
        let cancelled = false;
        const promise = (async () => {
          let searched = 0;
          for (const directory of directories) {
            for await (const file of walk(directory, options)) {
              if (cancelled) return;
              const matches = this.match(file, regex);
              if (matches.length) options.didMatch({ filePath: file.path, matches });
              options.didSearchPaths(++searched);
            }
          }
        })();
        promise.cancel = () => (cancelled = true);
        return promise;
      },
    };
  },
};
```

## Behavior

Each scan takes a snapshot of provider registrations. For each eligible project root, core asks the most recent live provider first and uses the first one that accepts the directory and remains registered. New registrations participate in the next scan. Ripgrep handles unclaimed directories and all literal `pathScope` and `pathScopes` searches.

`search` is called **once per directory** because each root may carry different `inclusions`. Core starts searches in project order and combines their results.

`Workspace.scan` searches files on disk. It does not merge results from unsaved buffers.

`exclusions` already contains the normalized union of `scan`'s additional `ignoredNames`, the editor's always-on technical VCS-metadata exclusions, and `core.ignoredNames` unless the caller disables that core list. `excludeVcsIgnores` likewise contains the resolved value of `scan`'s `excludeVcsIgnoredPaths` option or its core default. A provider should apply these values as given rather than reading configuration itself.

The returned promise **must carry a `cancel()`**. Stop the underlying work and settle the promise when cancellation finishes. Core requests cancellation for all started searches when the caller cancels or a root fails, including when a provider throws while starting another root.

## Teardown

Withdrawing a provider or resetting the workspace retires its registration. A scan already in progress skips that registration for any remaining roots, even if the package immediately publishes the same object again. Keep each search already started usable until it settles or finishes cancellation. The package owns its provider resources.

## Versioning

`1.0.0` provided, `^1.0.0` consumed. A change that breaks this shape gets a new service name rather than a new major version, and both sides move in the same release.
