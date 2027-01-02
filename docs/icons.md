# Built-in icons

Use the same API for all three icon sets. Pass `set: "svg"`, `set: "octicons"` or `set: "atomicons"` when you need a specific drawing. Open **Styleguide → Icons** to filter each set. Click the icon or its label to copy just its name.

`lumine.icons.getNames()` returns a new alphabetical list of distinct names. Some names occur in multiple sets. Without an explicit set, a font glyph takes precedence over an SVG with the same name. Pass `"svg"`, `"octicons"` or `"atomicons"` to list one set. Check names supplied by adapters with `lumine.icons.has(name, { set })`. Names are case-sensitive. Both `create` and `getData` throw a `TypeError` for unknown names.

## DOM

`create` returns a new detached element, either an SVG with one path or a span with the appropriate glyph classes. It defaults to the current document. Pass the control's document when a view can open in another window.

```js
button.type = "button";
button.setAttribute("aria-label", "Reload preview");
button.replaceChildren(
  lumine.icons.create("reload", { set: "svg", document: button.ownerDocument }),
);

const searchGlyph = lumine.icons.create("search", { set: "octicons" });
const searchDrawing = lumine.icons.create("search", { set: "svg" });
const functionGlyph = lumine.icons.create("type-function", { set: "atomicons" });
```

Each icon is decorative (`aria-hidden="true"`). Label the control and keep its state on the control, for example with `aria-pressed`. Set the control's color for hover, selection and disabled states. Font glyphs follow `--ui-icon-size` and `--ui-icon-spacing`. SVGs use a 16 × 16 viewBox, no fill and rounded strokes in `currentColor`. The stroke width is 1.25 units, or 2 for the dots in `more`. Keep the native size for sharp edges on the pixel grid.

## Etch

`getData` returns the same read-only tag and attributes used by `create`. The path string `d` is null for a font glyph. Build a fresh virtual node at each use.

```js
const etch = require("@lumine-code/etch");
etch.setScheduler(lumine.views);
const { dom } = etch;

function icon(name, set) {
  const { tag, attributes, d } = lumine.icons.getData(name, { set });
  return dom(tag, { attributes }, d ? dom.path({ d }) : null);
}
```

## Existing controls and lists

For a control whose styling depends on a `::before` glyph, add the base `icon` class and one token from `classNameFor(name, { set })`. Keep the returned token to remove or replace it when the state changes. Core registers a mask for a requested SVG once and makes it available in every editor window. Custom CSS glyph names also work here.

```js
button.classList.add("btn", "icon", lumine.icons.classNameFor("gear"));
button.textContent = "Settings";
```

In a select list, pass a bare name such as `{ primary: "Search", icon: "search", iconSet: "svg" }` from `renderItem`. An array still accepts custom CSS classes.

## Live bindings

Use `lumine.icons.applyTo` for file paths, pane items, symbol kinds and semantic names. The default name provider knows the same built-in names. [Icon providers](services/icons.provider.md) and `defineNames` can override the result, including for SVGs. A package can also supply its own CSS glyph. Pass `{ name: "search", set: "svg" }` to pin a built-in drawing independently of providers. The static catalog remains unchanged.

```js
const binding = lumine.icons.applyTo(element, { name: "search", set: "svg" });
// When the view is destroyed:
binding.dispose();
```

## SVG names

| Purpose        | Names                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Navigation     | `first`, `previous`, `next`, `last`, `arrow-left`, `arrow-right`, `arrow-up`, `arrow-down`, `move-up`, `move-down`                         |
| Actions        | `minus`, `plus`, `undo`, `redo`, `reload`, `trash`, `clear`, `clear-all`, `more`                                                           |
| Execution      | `run`, `run-next`, `run-all`, `stop`, `power`, `terminal`, `code`                                                                          |
| Windows        | `window`, `maximize`, `restore`, `fullscreen`, `split`, `pane`, `columns-2`, `columns-3`, `columns-4`, `grid-2`, `grid-3`                  |
| Docks          | `dock-left`, `dock-left-open`, `dock-right`, `dock-right-open`, `dock-bottom`, `dock-bottom-open`                                          |
| Search         | `search`, `regex`, `pcre2`, `match-case`, `selection`, `whole-word`, `context-before`, `context-after`, `eye`, `filter`                    |
| Editing        | `wrap`, `wrap-off`, `insert-above`, `insert-below`, `list-plus`, `list-minus`, `sort-ascending`, `sort-descending`                         |
| Collaboration  | `git-branch`, `lock`, `unlock`, `user-plus`                                                                                                |
| Messages       | `info`, `lightbulb`, `important`, `warning`, `caution`, `bug`                                                                              |
| Data and tools | `contrast`, `cube`, `chart`, `table`, `file-text`, `ruler-plus`, `database`, `database-export`, `milestone`, `settings`, `print`, `export` |

Use `columns-2` alongside the other square pane layouts. The `split` icon uses the wider proportions of `window`.

Use `arrow-up` and `arrow-down` for a plain direction. The `move-up` and `move-down` arrows point to a boundary, as in the search wrap indicator.
