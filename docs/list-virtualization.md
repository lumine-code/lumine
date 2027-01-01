# Scrolling and virtual lists

A scrollport has one wheel owner. For an ordinary scrollable DOM list, set `data-scroll-wheel` on the element with `overflow: auto`. The document scrollbar manager attaches and retires the controller. A view that already binds navigation passes `wheel: true` to `bindNavigation` or `createPageScroller` instead. A sibling header can be supplied as `wheel.target` to handle its wheel separately. Use `bindGrid` for CanvasGrid.

Lists and panels read `core.smoothScrolling`, `core.wheelScrollDuration`, `core.wheelScrollMultiplier` and `core.altWheelScrollMultiplier`. With smooth scrolling enabled, the default duration of 120 ms and multiplier of 1 let Chromium handle ordinary wheel input including Shift+wheel. The horizontal and vertical thumbs follow the scrollport timelines. Custom timing, custom distance, Alt acceleration and forwarded events use the shared animator. Scroll commands use `core.commandScrollDistance` and `core.commandScrollDuration`. Editors inherit these six settings. Editor and language overrides apply only to text editors.

For a native document viewport with custom zoom or acceleration, use `lumine.scrollbars.bindWheelInput(viewport, (event, canCancel) => { … })`. Leave ordinary input to Chromium. Check `canCancel` before taking over a modified gesture or calling `preventDefault()`. A cancelable event may still be delivered to a passive listener. Dispose the binding on teardown and rebind it when moving the view to another window.

## Nested scrolling

The scrollbar controller publishes measured overflow as `data-lumine-scrollable` on its viewport. The value is a space-separated list of axes (`x`, `y` or `x y`). The attribute disappears when the content fits or the controller is disposed. Treat it as read-only. Keep outer wheel input passive over fitting results. A listener that can cancel a wheel event delays delivery even if its handler immediately returns.

When an embedded reading surface should retain vertical input at its edges, use `.result[data-lumine-scrollable~="y"] { overscroll-behavior-y: contain; }`. The selector releases the parent when the content shrinks. For a floating panel that owns both axes whenever it overflows, use `[data-lumine-scrollable]` on the specific scrolling surface. Stopping propagation alone cannot suppress Chromium's native scroll chaining. A button or resize control outside the scrollport can call the attached controller's `routeWheel(event)` from its own listener. Keep that listener local to the control and remove it when there is no inner scrolling.

Observe actual positions through `onScroll`. A pulse at a boundary can move a parent without moving the child. Interrupt the controller before changing its position programmatically. Check both axes after `finished` and after any outstanding compositor frames. See the [wheel input audit](wheel-input-audit-2026-12-29.md) for reproduction cases.

Use `lumine.scrollbars.interrupt(port)` immediately before a synchronous reveal on a DOM scrollport with `data-scroll-wheel`. This stops the wheel and any keyboard step bound to that same scrolling element. Other scrollports, including its parent, keep their own motion. An editor inside a scrolling cell can use this to reveal its caret as soon as the user types.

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

Call `rows.pauseObservation()` when a hidden tab retains its layout. This stops automatic scroll and resize updates while keeping the mounted rows. Defer data updates while the tab is hidden. On return call `rows.setItems(results)` for a new snapshot or `rows.update()` for an unchanged list. Either call resumes measurement in the current window. Continue to dispose the viewport on close.

`setItems` expects a stable array of unique keys until the next publication. It preserves the first visible row and its offset when that key survives. Pass `{preserve: false}` to start at the top. When switching documents, pass a finite `scrollTop` in CSS pixels to mount the new rows directly at that offset. This overrides `preserve` for that update. `ResizeObserver` measures row border boxes. Include spacing in the row box. Use a custom `spacer` factory in a table. `afterRender(indices)` receives the sorted mounted indices, which can include noncontiguous pinned rows.

Use `ensure(index)` to materialize a row without moving the viewport. For keyboard navigation call `navigation.interrupt()` then `rows.reveal(index)`. A reveal accounts for the horizontal overlay's end inset and can reuse the mounted rows without calling `afterRender` again. The `pinned` callback returns keys for active descendants or other targets that must survive scrolling. The viewport also retains focused, dragged, hovered and context-menu rows. A specialized automatic follower can use `onAnchorChange(delta)` to translate its destination when measurements change above the viewport.

Collapsing a dock or showing another tab can temporarily leave a list without a layout box. The viewport keeps the last measured window and applies a pending position when the port returns. Leave out `scrollTop` when refreshing a hidden list to preserve its keyed anchor. Reading the hidden DOM offset and passing it back as an explicit zero requests a jump to the beginning.

## Geometry

Views that own their row projection can use `ListViewport.scrollMargins(port, height, rowHeight, minimum)`. Pass the current viewport height and a representative row height in CSS pixels. Mount `margin` extra rows at each edge and replenish when fewer than `reserve` rows remain there. Both values are row counts. Keep an existing range when it still covers the viewport and reserve, including during short reversals.

The controller estimates the speed of a native gesture from the distance and timestamps of vertical wheel events. Sustained input above one viewport per 32 ms can expand the margin to four screens and start refilling with three screens left. The calculation caps each screen at 24 rows and respects a larger caller-supplied minimum. A single large event does not trigger this expansion.

On a short reversal, `ListViewport` can place the next window halfway between the two positions while keeping the reserve on both sides. A row outside the visible area can therefore remain mounted across several gestures. Use the viewport's scroll position and row geometry to determine visibility. The first and last mounted elements include spare and pinned rows.

`ListGeometry` uses CSS pixels and half-open row intervals. A uniform estimate permits direct arithmetic. On the first distinct measurement it allocates a Fenwick tree of size corrections. Offset lookup, index lookup and single-size updates then take logarithmic time. Views with complete prefix sums can call `ListGeometry.indexAtOffset(offsets, y)` directly. It returns the row count at or beyond the end.

## Regression measurements

Run `npm run benchmark:lists` in the editor checkout. The deterministic probe exercises 60, 120 and 144 Hz timelines with precise input, coalesced detents, reversal and a simulated 48 ms pause. It reports synchronous renderer work in milliseconds. Heap deltas sample V8 immediately around mounting and can be affected by garbage collection. They exclude the input array, native allocations and GPU memory.

The frame probe uses real animation callbacks with mixed heights, synthetic wheel events and one deliberate 48 ms main-thread stall. It checks row coverage at three positions. Physical display timing and device feel require separate hardware validation. Compare runs using the same build, window dimensions and workload.
