# Scrolling and virtual lists

A scrollport has one wheel owner. For an ordinary scrollable DOM list, set `data-scroll-wheel` on the element with `overflow: auto`. The document scrollbar manager attaches and retires the controller. A view that already binds navigation passes `wheel: true` to `bindNavigation` or `createPageScroller` instead. Use `bindGrid` for CanvasGrid. The editor and DOM scrollports share input classification, animation timing and the Alt boost. Lists and panels use the normalized input distance directly. Only text editors apply `editor.wheelScrollMultiplier`.

## Rendering a large collection

`ListViewport` owns the children of a dedicated body. The scrolling element can also be the body. Constrain its height in layout. Give the controller a flat sequence in visual order, excluding filtered entries and descendants of collapsed branches. Keep commands, selection, search, hierarchy, drag payloads and accessibility state in the owning view.

```js
const { CompositeDisposable, ListViewport } = require("lumine");
const rows = new ListViewport(port, body, {
  estimate: 24,
  key: (item) => item.id,
  mount(item) {
    const element = body.ownerDocument.createElement("div");
    element.textContent = item.label;
    return element;
  },
});
const navigation = lumine.scrollbars.bindNavigation(port, {
  wheel: true,
  onScroll: rows.refresh,
});
const subscriptions = new CompositeDisposable(navigation, rows);
rows.setItems(results);
```

Dispose the subscriptions when the view is destroyed. Keep the viewport's DOM children out of the parent Etch tree. For a row with icons, observers or a child component, return `{element, destroy}` from `mount`. Add `rebind(item, index)` if a refreshed record with the same key can safely retain its DOM and input handlers. Rebinding must release all references to the previous record. Row teardown is synchronous.

`setItems` expects a stable array of unique keys until the next publication. It preserves the first visible row and its offset when that key survives. Pass `{preserve: false}` to start at the top. When switching documents, pass a finite `scrollTop` in CSS pixels to mount the new rows directly at that offset. This overrides `preserve` for that update. `ResizeObserver` measures row border boxes. Include spacing in the row box. Use a custom `spacer` factory in a table. `afterRender(indices)` receives the sorted mounted indices, which can include noncontiguous pinned rows.

Use `ensure(index)` to materialize a row without moving the viewport. For keyboard navigation call `navigation.interrupt()` then `rows.reveal(index)`. The `pinned` callback returns keys for active descendants or other targets that must survive scrolling. The viewport also retains focused, dragged, hovered and context-menu rows. A specialized automatic follower can use `onAnchorChange(delta)` to translate its destination when measurements change above the viewport.

## Geometry

`ListGeometry` uses CSS pixels and half-open row intervals. A uniform estimate permits direct arithmetic. On the first distinct measurement it allocates a Fenwick tree of size corrections. Offset lookup, index lookup and single-size updates then take logarithmic time. Views with complete prefix sums can call `ListGeometry.indexAtOffset(offsets, y)` directly. It returns the row count at or beyond the end.

## Regression measurements

Run `npm run benchmark:lists` in the editor checkout. The deterministic probe exercises 60, 120 and 144 Hz timelines with precise input, coalesced detents, reversal and a simulated 48 ms pause. It reports synchronous renderer work in milliseconds. Heap deltas sample V8 immediately around mounting and can be affected by garbage collection. They exclude the input array, native allocations and GPU memory.

The frame probe uses real animation callbacks with mixed heights, synthetic wheel events and one deliberate 48 ms main-thread stall. It checks row coverage at three positions. Physical display timing and device feel require separate hardware validation. Compare runs using the same build, window dimensions and workload.
