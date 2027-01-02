# Built-in icons

Each built-in icon has one name. Use the same API for all three sets. For example, `search` draws a font glyph, `find` draws an SVG magnifier and `type-array` draws a symbol icon. Open **Styleguide → Icons** to filter each set, preview an icon and copy its code.

`lumine.icons.getNames()` returns a new alphabetical list. Pass `"svg"`, `"octicons"` or `"symbols"` to list one set. Check names supplied by adapters with `lumine.icons.has(name)`. Names are case-sensitive. Both `create` and `getData` throw a `TypeError` for unknown names.

## DOM

`create` returns a new detached element, either an SVG with one path or a span with the appropriate glyph classes. It defaults to the current document. Pass the control's document when a view can open in another window.

```js
button.type = "button";
button.setAttribute("aria-label", "Reload preview");
button.replaceChildren(lumine.icons.create("reload", { document: button.ownerDocument }));
```

Each icon is decorative (`aria-hidden="true"`). Label the control and keep its state on the control, for example with `aria-pressed`. Set the control's color for hover, selection and disabled states. Font glyphs follow `--ui-icon-size` and `--ui-icon-spacing`. SVGs use a 16 × 16 viewBox, no fill and rounded strokes in `currentColor`. The stroke width is 1.25 units, or 2 for the dots in `more`. Keep the native size for sharp edges on the pixel grid.

## Etch

`getData` returns the same read-only tag and attributes used by `create`. The path string `d` is null for a font glyph. Build a fresh virtual node at each use.

```js
const etch = require("@lumine-code/etch");
etch.setScheduler(lumine.views);
const { dom } = etch;

function icon(name) {
  const { tag, attributes, d } = lumine.icons.getData(name);
  return dom(tag, { attributes }, d ? dom.path({ d }) : null);
}
```

## Live bindings

Use `lumine.icons.applyTo` for file paths, pane items, symbol kinds and semantic names. The default name provider knows the same built-in names. [Icon providers](services/icons.provider.md) and `defineNames` can override the result, including for SVGs. A package can also supply its own CSS glyph. The static catalog remains unchanged.

```js
const binding = lumine.icons.applyTo(element, { name: "find" });
// When the view is destroyed:
binding.dispose();
```

## SVG names

| Purpose        | Names                                                                                                                                  |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Navigation     | `first`, `previous`, `next`, `last`, `left`, `right`, `up`, `down`, `to-top`, `to-bottom`                                              |
| Actions        | `minus`, `add`, `undo`, `redo`, `reload`, `trash`, `clear`, `clear-all`, `more`                                                        |
| Execution      | `run`, `run-next`, `run-all`, `playback-stop`, `power`, `console`, `source-code`                                                       |
| Windows        | `window`, `maximize`, `restore`, `fullscreen`, `split-pane`, `pane`, `columns-2`, `columns-3`, `columns-4`, `grid-2`, `grid-3`         |
| Docks          | `dock-left`, `dock-left-open`, `dock-right`, `dock-right-open`, `dock-bottom`, `dock-bottom-open`                                      |
| Search         | `find`, `regex`, `pcre2`, `match-case`, `selection`, `whole-word`, `context-before`, `context-after`, `visibility`, `filter`           |
| Editing        | `wrap`, `wrap-off`, `insert-above`, `insert-below`, `list-plus`, `list-minus`, `sort-ascending`, `sort-descending`                     |
| Collaboration  | `branch`, `padlock`, `unlock`, `user-plus`                                                                                             |
| Messages       | `information`, `lightbulb`, `important`, `warning`, `caution`, `debug`                                                                 |
| Data and tools | `contrast`, `cube`, `chart`, `table`, `document`, `ruler-plus`, `storage`, `database-export`, `signpost`, `sliders`, `print`, `export` |

Use `columns-2` alongside the other square pane layouts. The `split-pane` icon uses the wider proportions of `window`.

Use `up` and `down` for a plain direction. The `to-top` and `to-bottom` arrows point to a boundary, as in the search wrap indicator.
