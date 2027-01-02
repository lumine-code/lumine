# icons.provider

Answers what icon a thing should have. The thing may be a file path, a semantic name, a symbol kind, or a pane item, and the descriptor may render glyph classes, an image, inline SVG, or a letter.

|             |                                          |
| ----------- | ---------------------------------------- |
| Version     | `1.0.0`                                  |
| Provided by | `provideIcons()` returning one provider  |
| Consumed by | core, in `src/ui/icons/icon-registry.js` |
| Owner       | the editor itself                        |

`IconRegistry` consults providers for `lumine.icons.iconFor()` and `lumine.icons.applyTo()`. Providers can share responsibility for different targets. The default name provider supports [all built-in icons](../icons.md). Direct calls to `lumine.icons.create()` and `lumine.icons.getData()` always use the built-in catalog.

## Registration

In your `package.json`:

```json
{
  "providedServices": {
    "icons.provider": {
      "versions": { "1.0.0": "provideIcons" }
    }
  }
}
```

Core consumes this directly on the service hub, so there is no consumer package to install.

## Contract

```ts
type IconsProvider = {
  iconFor(target: Target): Descriptor | null;
  priority?: number;
  id?: string;
  handles?: Array<"path" | "name" | "kind">;
  usesContext?: boolean;
  async?: boolean;
  onDidChange?(callback: (scope?: Scope) => void): Disposable;
};

type Descriptor =
  | { render: "classes"; classes: string[]; color?: string; title?: string }
  | { render: "image"; source: string; title?: string }
  | {
      render: "svg";
      svg: string;
      viewBox?: string;
      color?: string;
      title?: string;
    }
  | { render: "letter"; letter: string; color?: string; title?: string }
  | { render: "none" };

// Every key is optional; each names part of the cache to drop. No key at all,
// or no scope, means everything.
type Scope = {
  types?: Array<"path" | "name" | "kind">;
  paths?: string[];
  pathPrefixes?: string[];
  names?: string[];
  kinds?: string[];
};

type Target = {
  type: "path" | "name" | "kind" | "none";
  path: string | null;
  name: string | null;
  kind: string | null;
  item: object | null;
  context: string | null;
  hints: {
    directory?: boolean;
    symlink?: boolean;
    submodule?: boolean;
    repositoryRoot?: boolean;
    expanded?: boolean;
    virtual?: boolean;
  };
};
```

`iconFor` is the only required member. Registering without it, or with a `priority` that is not a finite number, throws a `TypeError`.

| Member                  | Description                                                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `iconFor(target)`       | Return an icon descriptor, or **`null` to defer to the next provider**.                                                               |
| `priority`              | Higher is consulted first. Must be finite. Core's own providers sit at `-100` and `-90`, so any default-`0` provider outranks them.   |
| `id`                    | Names the provider in error messages. Defaults to a generated one.                                                                    |
| `handles`               | Restricts you to certain target types, so you are not called for the rest.                                                            |
| `usesContext`           | Declare `true` if your answer depends on `target.context`. See below — reading it is not enough.                                      |
| `async`                 | Declare `true` if answers resolve later. **Meaningless without `onDidChange`** — core warns and later answers never reach the screen. |
| `onDidChange(callback)` | Invoke the callback when previous answers have changed. Pass a `Scope` to drop only part of the cache; pass nothing to drop it all.   |

Build the return value with the `Icon` factories rather than by hand — `require("lumine")` exports them:

```js
const { Icon } = require("lumine");
```

`Icon.classes(names)`, `Icon.image(url)`, `Icon.svg(markup)`, `Icon.letter(char)`, and `Icon.none()`. Providers have one strict return shape; a bare class string or array is invalid.

**`null` and `Icon.none()` are different.** `null` means "not mine, ask the next provider"; `Icon.none()` means "the answer is: no icon", and stops the chain.

## Minimal example

```js
const { Emitter, Icon } = require("lumine");

module.exports = {
  provideIcons() {
    const emitter = new Emitter();
    return {
      id: "my-icons",
      priority: 10,
      handles: ["path"],
      iconFor(target) {
        if (target.hints.directory) return null;
        if (!target.path?.endsWith(".rs")) return null;
        return Icon.classes(["my-icon", "my-icon-rust"]);
      },
      onDidChange: (callback) => emitter.on("did-change", callback),
    };
  },
};
```

## Behavior

Providers are consulted highest `priority` first, and equal priorities keep registration order. The first non-`null` answer wins, so declining is the hot path — check the target and return `null` cheaply.

**A provider that throws costs only its own icon.** Core catches it, logs once per provider id, and moves to the next one, so one broken provider cannot blank every icon in the window.

Answers are cached per target, with paths in a bounded LRU and names and kinds in plain maps. Core invalidates on the `core.customFileTypes` setting, a grammar being added or updated, a project file being renamed or deleted, repository routing changing, and the active theme changing — that last one so a set with a light and a dark palette does not have to watch for it. Repository routing changes are coalesced and invalidate only paths below the changed prefixes; events with no changed prefix do no icon work. Anything else that changes your answers is yours to report through `onDidChange`.

`target.hints` carries facts the caller already knows. For local paths core derives the file type when `directory` is absent, and checks a known directory for a symlink when `directory: true` leaves `symlink` absent. `directory: false` is authoritative and performs no filesystem lookup; a known symlinked file therefore passes `symlink: true` explicitly. Core fills missing `repositoryRoot` and `submodule` values from the repository registry. Explicit hints win, while `virtual: true` disables all local enrichment. This gives every consumer the same folder semantics without repeated `lstat` or repository routing. `expanded` remains caller-owned; no consumer sets it today, so an open-versus-closed folder icon has nothing to branch on yet.

`target.context` names the call site — `"tree-view"`, `"tabs"`, `"search-panel"` and so on. To answer differently per call site you must declare `usesContext: true`; reading `target.context` without declaring it will not work, because the cache key omits the context until some provider opts in, so whichever call site asked first wins for every other. Declaring it multiplies cache entries by call site, so leave it alone unless you need it.

`lumine.icons.applyTo(element, {item})` is a live pane-item binding. It reads `getIconName()` first and falls back to `getPath()`/`getURI()`, then re-reads the item when `onDidChangeIcon` or `onDidChangePath` fires. Those subscriptions must return a `Disposable`. Other explicit target fields and hints are snapshots; a caller that changes one applies the target again.

Resetting the window clears every package-supplied provider and re-subscribes, so a provider is re-registered rather than surviving in name only.

The icon cache is shared across windows. For generated glyphs, call `lumine.styles.addDynamicStyleSheet("my-icons")` once and append each font or glyph with `sheet.insertRule(css)`. Core applies the rules to every open window and replays them when a window opens, even if a cached descriptor skips `iconFor`. Call `sheet.clear()` before rebuilding the set and `sheet.dispose()` on deactivation. A style inserted directly into `document.head` reaches only that document.

The editor gives provider icons a `--ui-icon-size` square aligned with `vertical-align: text-bottom`. The base stylesheet advertises this contract as `--icon-contract: box` on the document root. A provider can set `font-family`, `content`, color, a `font-size` relative to `--ui-icon-size` and a small `translate` adjustment. Probe the token if your package also supports older editors that require providers to supply their own geometry.

```js
const contract =
  getComputedStyle(document.documentElement).getPropertyValue("--icon-contract").trim() === "box";
```

## Teardown

Disposing the registration removes the provider, disposes its `onDidChange` subscription and invalidates cached provider answers. Core resolves live `applyTo` bindings again and repaints changed icons. Static bindings (`live: false`) and controls created with `lumine.icons.create()` keep their current drawings. Release any resources the provider allocated, such as a stylesheet or worker, on deactivation.

## Versioning

`1.0.0` provided, `^1.0.0` consumed. A change that breaks this shape gets a new service name rather than a new major version, and both sides move in the same release.
