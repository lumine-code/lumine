# Built-in SVG icons

Use `lumine.icons` for outline icons on buttons, toolbars and status messages. The catalog loads on the first request. Check names supplied by adapters with `lumine.icons.hasSvg(name)`. Names are case-sensitive. Both `createSvg` and `getSvgData` throw a `TypeError` for unknown names.

## DOM

`createSvg` returns a new detached SVG with its own path. It defaults to the current document. Pass the control's document when a view can open in another window.

```js
button.type = "button";
button.setAttribute("aria-label", "Reload preview");
button.replaceChildren(lumine.icons.createSvg("reload", { document: button.ownerDocument }));
```

Each icon is decorative (`aria-hidden="true"`). Label the control and keep its state on the control, for example with `aria-pressed`. The SVG uses a 16 × 16 viewBox, no fill and rounded strokes in `currentColor`. The stroke width is 1.25 units, or 2 for the dots in `more`. Set the control's color for hover, selection and disabled states. Adjust the SVG's width and height in local CSS when its slot differs from 16 × 16 pixels.

## Etch

`getSvgData` returns the same read-only SVG attributes and path data used by `createSvg`. Build a fresh virtual node at each use. Etch owns the rendered nodes.

```js
const etch = require("@lumine-code/etch");
etch.setScheduler(lumine.views);
const { dom } = etch;

function icon(name) {
  const { attributes, d } = lumine.icons.getSvgData(name);
  return dom.svg({ attributes }, dom.path({ d }));
}
```

For file paths, pane items, symbol kinds or semantic names supplied by a package, use `lumine.icons.applyTo`. These targets follow [icon providers](services/icons.provider.md). A name in that API can have a different drawing from the same name in the SVG catalog.

## Catalog

Open **Styleguide → Icons → SVG icons** to filter the current catalog and copy an example. Call `lumine.icons.getSvgNames()` for an alphabetical list in a package. Each call returns a fresh array.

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
