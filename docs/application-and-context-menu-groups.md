# Application and context menu groups

Menu groups place related commands together and derive separators from the commands currently available. Packages keep their full command surface under `Packages > <Name>` and add selected headline commands to the appropriate core menus.

## Layout metadata

A submenu owner declares its layout on the parent item. A context-menu owner declares its layout on the descriptor for that surface's selector. Contributors classify their immediate child items without redefining the owner's policy.

| Field        | Declared on                                     | Meaning                                                                                              |
| ------------ | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `groupOrder` | A submenu parent or context selector descriptor | An array of group names in display order.                                                            |
| `group`      | An item inside a grouped menu                   | The group that contains this item.                                                                   |
| `order`      | An item                                         | A finite number that places it within its group or an alphabetical list. Lower numbers appear first. |
| `sortBy`     | A submenu parent or context selector descriptor | Set to `"label"` for an alphabetical list of surfaces.                                               |

Groups appear in `groupOrder` order. Within each group, items with a finite `order` appear before items without one; equal or omitted orders sort by label, ignoring mnemonic `&` markers. Use spaced numbers such as `10`, `20` and `30` so another contribution can fit between existing items.

An unknown or omitted group joins `extensions`. Declare that slot where additional commands belong; core's `File` places it before `close`, and `App` before `quit`. If an owner omits the `extensions` slot, it is appended after the declared groups.

Empty groups disappear, and exactly one separator appears between the remaining groups. Hidden items and empty submenus do not leave empty groups behind. `groupOrder`, `sortBy`, `group` and `order` describe layout and are removed from the rendered menu.

A submenu without `groupOrder` or `sortBy` preserves its authored action sequence. `order` does not reorder such a sequence. Package-owned command menus can therefore retain their existing order and separators. An alphabetical parent such as `View > Open or Focus View` uses `sortBy: "label"`; a finite item `order` takes precedence over the label when supplied.

## Application-menu contributions

Declare contributions under `menu` in `menus/main.json`, or pass the same array to `lumine.menu.add()`. Shared parent items merge by `id`, which defaults to their normalized label. Keep the core parent names and classify only the rows your package contributes. Core retains the layout and position of its own paths, including its Settings and preference-file entries; a package cannot replace that policy by redeclaring the parent.

Set `mnemonic` to an ASCII letter from an application-menu item's base label to mark its first occurrence on Windows and Linux. For example, `"label": "Find Next", "mnemonic": "x"` renders as `Find Ne&xt` on those platforms and as `Find Next` on macOS. The base label still determines the default identity and sort order. Use either `mnemonic` or an explicit `&` marker in the label.

This is the `fuzzy-files` menu: the headline action joins the `Go` group `files`, while the package keeps both commands under `Packages`.

```json
{
  "menu": [
    {
      "label": "Go",
      "submenu": [
        {
          "label": "Find Project File…",
          "command": "fuzzy-files:toggle",
          "group": "files",
          "order": 10
        }
      ]
    },
    {
      "label": "Packages",
      "submenu": [
        {
          "label": "Fuzzy Files",
          "submenu": [
            { "label": "Toggle", "command": "fuzzy-files:toggle" },
            { "label": "Clear Recent Files", "command": "fuzzy-files:clear-recent" }
          ]
        }
      ]
    }
  ]
}
```

Contributions to core menus use `group` and `order` instead of written separators. Choose a group in the immediate parent, rather than a group from another menu with a similar purpose. The platform definitions in `menus/win32.json`, `menus/linux.json` and `menus/darwin.json` contain the current policies.

| Core parent                 | Groups in display order                                                                                               |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `App`                       | `windows`, `configuration`, `management`, `updates`, `information`, `integration`, `system`, `extensions`, `quit`     |
| `App > Configuration Files` | `editor`, `packages`, `extensions`                                                                                    |
| `App > Legal Information`   | `documents`, `extensions`                                                                                             |
| `File`                      | `new`, `open`, `projects`, `save`, `tools`, `history`, `extensions`, `close`                                          |
| `File > Browse`             | `sources`, `extensions`                                                                                               |
| `File > Projects`           | `folders`, `saved`, `extensions`                                                                                      |
| `File > Recent Projects`    | `recent`, `picker`, `extensions`, `history`                                                                           |
| `File > File Properties`    | `format`, `extensions`                                                                                                |
| `File > External`           | `actions`, `extensions`                                                                                               |
| `Edit`                      | `history`, `clipboard`, `editing`, `insert`, `format`, `refactor`, `diagnostics`, `annotations`, `mode`, `extensions` |
| `Edit > Text`               | `case`, `transform`, `whitespace`, `insert`, `delete`, `extensions`                                                   |
| `View`                      | `commands`, `window`, `panels`, `zoom`, `appearance`, `extensions`                                                    |
| `View > Appearance`         | `theme`, `mode`, `chrome`, `extensions`                                                                               |
| `View > Toggle View`        | `panels`, `docks`, `extensions`                                                                                       |
| `View > Jupyter`            | `reveal`, `toggle`, `extensions`                                                                                      |
| `View > Editor`             | `grammar`, `appearance`, `structure`, `intelligence`, `editing`, `version-control`, `extensions`                      |
| `View > Panes`              | `layout`, `items`, `focus`, `transfer`, `extensions`, `close`                                                         |
| `Selection`                 | `cursors`, `occurrences`, `units`, `ranges`, `document`, `structure`, `leaders`, `extensions`                         |
| `Go`                        | `files`, `navigation`, `symbols`, `bookmarks`, `changes`, `matches`, `diagnostics`, `extensions`                      |
| `Search`                    | `buffer`, `project`, `results`, `extensions`, `history`                                                               |
| `Git`                       | `repository`, `branches`, `changes`, `history`, `remote`, `extensions`                                                |
| `Developer`                 | `tools`, `authoring`, `services`, `diagnostics`, `inspection`, `windows`, `extensions`                                |
| `Help`                      | `documentation`, `references`, `examples`, `issues`, `extensions`                                                     |

The first menu uses the canonical `App` path on every platform. Its flat `windows` group comes first: new and detached windows. Tab transfer remains in the Tabs package menu and context menus. Settings, configuration files, package management, updates and application information follow. Native macOS services and visibility actions remain in App. Close Window and Exit or Quit share the final `quit` group, with Close Window immediately above Exit or Quit. `File` owns document and project operations.

Windows and Linux display the title App. [macOS always displays the application's name for the first native menu](https://github.com/electron/electron/blob/v44.9.0/docs/tutorial/application-menu.md#building-application-menus), so its visible title remains Lumine while contributions still use the canonical `App` path.

A package with an existing command that opens its persistent configuration file contributes a descriptive row to `App > Configuration Files` on every platform, with `group: "packages"` and `order: 10`. The submenu starts with Config, Init Script, Keymap, Snippets and Stylesheet in the `editor` group, followed by alphabetical package entries. Keep the command in the package's own submenu too. Configuration panels, bibliography content, project folders and other ordinary documents are not configuration-file contributions.

`File > New Text File` creates a text document directly; `New Content…` opens the Launcher creation picker for the available content types. `Open File…` uses the Launcher's file-opening workflow. `Open Folder` uses the native folder picker and opens the selected directory as a project immediately, without passing it to Launcher. Its label deliberately omits the ellipsis. System terminal commands remain in their package menu and context menus.

`File > Browse` collects configured-file and archived-version browsers. `Projects` contains adding a folder to the current project and opening saved projects. `File Properties` contains encoding and line endings, and `External` contains opening externally and revealing the file's directory. The direct File rows retain the common create, open, save, reopen and close actions.

`Go` owns file and symbol navigation, cursor history, bookmarks, changes and diagnostics. `Search` owns text search and replacement. `Git` exposes the repository workflow, with branch selection before changing files and staging and stash operations nested under their subject. `Developer` puts Developer Tools and reload actions first, followed by New Package and Run Package Specs together in `authoring`, then services and inspection; its flat `windows` group puts dev-mode window actions at the end. Keep everyday package actions first and administrative or configuration actions last; preserve the full package surface under `Packages`.

Restart Window in Developer Mode uses `application:restart-window-in-developer-mode` to replace the current window with a developer-mode window after saving its state and confirming unload. A window already in developer mode reloads. Open in Developer Mode instead chooses a file or folder for a new developer-mode window.

`Help` starts with the editor's Documentation and API Reference, then groups Symbol Documentation and SOFiSTiK Documentation together in `references`. Example browsers follow in `examples`, before issue reporting and search.

`View > Toggle View` contains view and dock visibility switches. `View > Open or Focus View` opens or focuses persistent surfaces. Jupyter surfaces share `View > Jupyter`; its reveal group opens or switches focus, while its toggle group changes visibility. Color picking belongs in Edit, marker-layer configuration in View > Editor, keyboard inspection in Developer, and file-diff selection in Git. Window chrome switches belong in View > Appearance.

`View > Panes` keeps the four Split directions directly visible. Its Focus Pane submenu contains next and previous pane navigation followed by the four directions. Detach and attach actions stay together before closing actions.

`File > Recent Projects` preserves recent-project history order with explicit item orders in the `recent` group, followed by the all-recent-projects picker and Clear Project History last in `history`. Empty history contributes no separator. The dynamic entries keep the `application:reopen-project` command and its project paths unchanged.

A command registers on the scope that actually handles it. An editor-local command may appear in the application menu: the menu preserves the focus from before it opened, checks the registered handlers against that target and disables an unavailable row. Do not move a command to `lumine-workspace` just to expose it in a menu. A workspace command may deliberately resolve the center document and guard its own operation while another surface has focus. A menu alias uses the same command as the package submenu; group metadata changes placement without changing dispatch or keymap scope.

An optional row `scope` adds a CSS selector constraint on the command target or its ancestors. For example, a particular alias of a command registered in several surfaces may be restricted to `lumine-text-editor:not([mini])`. This is an additional context constraint, not a registration selector to compare as text or a selector for finding a different target. The same constraint applies when preparing the row and before executing it. Omit it when the registered command scope already expresses the row's contract.

## Context-menu policies and contributions

A context-menu selector accepts either an item array or an object with `items`, optional `groupOrder`, `sortBy` and `commandTarget`. Use the object form to declare the layout or command target of a surface you own. A package contributing to the editor's existing layout can keep the array form and classify its rows.

The following excerpt shows the object form with real core editor commands and groups:

```json
{
  "context-menu": {
    "lumine-text-editor": {
      "groupOrder": ["history", "clipboard", "extensions"],
      "items": [
        { "label": "Undo", "command": "core:undo", "group": "history", "order": 10 },
        { "label": "Redo", "command": "core:redo", "group": "history", "order": 20 },
        { "label": "Cut", "command": "core:cut", "group": "clipboard", "order": 10 },
        { "label": "Copy", "command": "core:copy", "group": "clipboard", "order": 20 },
        { "label": "Paste", "command": "core:paste", "group": "clipboard", "order": 30 }
      ]
    }
  }
}
```

Core's complete editor policy declares `history`, `clipboard`, `selection`, `editing`, `insert`, `format`, `refactor`, `navigation`, `annotations`, `diagnostics`, `views`, `layout`, `extensions` and `close`, in that order. An editor contribution selects one of those groups; it does not replace the core selector descriptor. Use `:not([mini])` when the action should not appear in find fields or other mini editors.

Center-pane content and empty panes declare `views`, `layout`, `extensions` and `close`. New and Open actions come first, the four Split actions stay together, additional package actions follow, and Close Pane stays last. Empty center panes group Detach Pane with Close Pane after the split directions. Empty dock panes declare `visibility`, `extensions` and `close`, placing Hide Dock before Close Pane where both apply. These policies preserve the same order when a package's contribution comes from a deeper element and remove empty groups after package disposal.

Policy selection follows the clicked element and its ancestors. The nearest element with a matching policy supplies the layout; if several policies match that element, the most specific selector wins, with the latest registration breaking a tie. A `data-context-menu-boundary` stops inheritance of both menu items and policies, so an embedded surface can own its menu independently of its host.

Grouped definitions and classified contributions need no separator fences. Existing array definitions remain supported, including their fences and `before`, `after`, `beforeGroupContaining` and `afterGroupContaining` references. Unclassified rows retain their authored separator blocks and relative-position rules in the selected policy's `extensions` slot. Relative-position rules also remain available within a named group. Keep existing fences when adding metadata to a legacy contribution; unrelated selectors and embedded surfaces need no conversion.

Declare nested groups on the submenu item that owns them. A submenu does not inherit its parent's `groupOrder`. Its children retain their authored sequence unless that submenu declares its own layout.

## Command targets

A context menu dispatches to its clicked element by default (`commandTarget: "context"`). Preserve that target for menus on tabs, tree entries and Jupyter results: the clicked object may differ from the active tab, editor or cursor result. A status or title control whose menu acts on the previously focused surface declares `commandTarget: "focus"` on its selector descriptor. The focus is captured before the menu takes it; opening the menu does not activate an editor or search for another target when the focused surface has no matching command handler.

```json
{
  "context-menu": {
    ".overtype-mode-icon": {
      "commandTarget": "focus",
      "items": [
        { "label": "Overtype for All Editors", "command": "overtype-mode:toggle-global" },
        { "label": "Overtype for This Editor", "command": "overtype-mode:toggle-editor" }
      ]
    }
  }
}
```

A row can override its descriptor's `commandTarget` with `"context"` or `"focus"`. The selected target is reused for availability, default shortcut lookup and execution. Selector matching and ownership callbacks (`shouldDisplay` and `created`) retain the original clicked event, so a status menu can still identify its own tile. Optional `scope` constrains the selected target without changing it.

## Command availability

The registered scope says which surface handles a command. An optional `isAvailable({target, currentTarget, detail, context})` predicate on its command descriptor says whether the operation makes sense in the current state. It returns only `true` or `false`, synchronously and without side effects or I/O; for example, repository actions can require an existing repository. Omit the predicate when the scope alone is sufficient. `this` and `currentTarget` identify the matching registration node, while `target` remains the saved dispatch target and `context` is the same captured workspace context supplied to the handler.

`commands.canDispatch(target, name, detail)` checks scope first and returns true when any matching handler is enabled. Menu rows and command-palette presentations use this Boolean to gray unavailable commands without adding a reason or removing them from the palette's existing scoped catalogue. The predicate is evaluated again before each handler executes. A declined keyboard command can fall through to another binding; an enabled ancestor handler retains normal bubbling semantics.

Availability predicates read current state on every query. Call `commands.invalidateAvailability()` when their underlying state changes so live presentations, including the native application menu and an open command palette, refresh. Runtime guards still handle state changing during asynchronous operations.

## Contextual keyboard shortcuts

Shortcut labels resolve from the selected command target by default. A focus-targeted status menu therefore checks the previously focused surface rather than borrowing a shortcut from an editor in the center. Command availability and shortcut availability are independent: a workspace command may be enabled while its editor-only binding does not apply to the saved focus. Menu and tooltip labels share the same resolver and select the highest-precedence matching binding, including user overrides.

A runtime row may provide `keyBindingTarget` for a contextual wrapper whose captured parameters perform the same operation on another explicit object. It accepts an element or a function called with the original invoking element as `this` and its first argument; return that object's element, or `null` when its shortcut does not apply. This changes only the displayed shortcut, never the command target. Ordinary status controls use `commandTarget: "focus"` instead of a callback projecting the active editor.

Rows with `commandDetail` do not automatically borrow the command's shortcut, because keyboard dispatch supplies no such parameters. If a contextual wrapper performs exactly the same operation as a public keyboard command, name that command in `keyBindingCommand`. A combined or behavior-changing variant needs its own command and binding; it must not advertise a standalone action's shortcut. Labels are resolved from current user keymaps each time the menu opens, and lookup-only targets and callbacks are removed from the prepared context-menu template.

## Visibility and lifecycle

An open context menu retains the source's hover feedback without selecting it. Core marks the original target and its ancestor path with `data-context-menu-hover` for the popup's lifetime, then removes its ownership on action, dismissal, replacement or failure. List and table components match `:is(:hover, [data-context-menu-hover])` in their hover rules so their existing theme colors and selected/current states remain intact. Packages must not remember a global context row merely to paint this state; commands still resolve their saved target and verify that its domain object remains available.

Register runtime contributions during synchronous package activation and dispose their registrations during deactivation. `lumine.menu.add()` and `lumine.contextMenu.add()` return disposables; menu files are managed by the package lifecycle. Runtime context items can retain `shouldDisplay` and `created` callbacks, so event-specific visibility, labels and command details are resolved for each deployment before layout.

Context callbacks receive `(event, context)`: the original clicked event remains available for ownership checks, while `context.commandTarget` resolves the row's saved dispatch target. `context.contextTarget` is the clicked element and `context.focusTarget` is the captured focus. Compute an action's checked and enabled state from its command target so a focus-targeted status menu describes the same surface it will operate on.

A submenu is disabled when it contains no visible, enabled action. This applies recursively to both HTML menus and the native application menu; native roles such as Services remain available for the operating system to populate.

The native application menu and HTML application-menu bars receive the same prepared layout. Context menus use the same group and separator rules after their selector and event filtering. Disabling, unloading or reactivating a package therefore recalculates groups from the remaining contributions, removes empty groups and restores commands to their declared positions. Core-owned submenu paths stay registered even while their rendered contents are empty.
