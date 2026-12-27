# Pane items

A pane item is the complete model or view displayed in one workspace tab. An editor embedded inside another item belongs to that item; pane commands act on the containing tab.

## Identity and locations

One item instance belongs to at most one pane, and owns one view root for its lifetime. Moving transfers that instance and its live DOM, buffers, processes, observers and other resources. Copying creates a fresh item with a separate root. Multiple items may represent the same resource URI.

Items implement `getTitle()` and expose a DOM element through `getElement()`, their element identity, or a registered view provider. `getAllowedLocations()` restricts the item to `center`, `left`, `right` and/or `bottom`; its default is the location returned by `getDefaultLocation()`, which itself defaults to `center`.

`copy({ signal })` and `canCopy()` are optional. Implement `copy` when an item supports creating another view; omit it when copying is unsupported. An optional `canCopy()` returning false disables copying even when `copy` exists. Copy capability and resource uniqueness are independent: disabling copy does not impose one global instance of the item's type.

`getSingletonKey()` returns a namespaced non-empty string for a resource that has one item in this workspace, or null when uniqueness is not required. Workspace tools use a constant key; independent search results and command executions use different resource keys. Reopening an existing key activates its existing item without making a split. Changing the key emits `onDidChangeSingletonKey(callback)`, or `onDidChangeURI(callback)` when it follows the URI; subscriptions return a Disposable. Publish the change before awaiting rendering so the former resource slot is immediately available. Closing the item releases its key.

## Opening dock items

Use `workspace.showDockItem(item, { focus })` to select and reveal a dock item synchronously. Construct a lightweight item first, with its stable title, icon and view root. The workspace reuses its existing pane or chooses a dock from the window's remembered location and the item's allowed locations. The window snapshot keeps those choices for the next restore. Focus is opt-in. Use `workspace.toggleDockItem(item)` for a visibility toggle that preserves the item and its state.

If the initial content needs asynchronous work, show `views.createDockLoadingView({ icon, message })` inside the item and update the same root when the first complete result arrives. Schedule expensive synchronous renderer setup with `views.afterNextPaint(callback)` so the first loading frame can paint. Render cached content immediately when it is valid for the current context. Show loading, content, empty, error and user actions such as sign-in when their corresponding state is known. Keep post-load updates from taking focus, and reject results that arrive after the item closes or changes context.

A dock may reserve its saved layout while restoring. Check `dock.isContentVisible()` and use `dock.onDidChangeContentVisibility(callback)` when work should start only once the dock's content is revealed. For work owned by one item, subscribe to `workspace.observeDockItemVisibility(item, callback)`. It immediately reports whether the item is visible, then follows its selected tab, split, dock and document visibility. A split can stay visible when focus moves to another pane. Subscribe before opening, pause background refreshes when hidden and dispose the subscription with the item.

### Refreshing visible content

Keep the last complete view in place while preparing a replacement. Commit the new content, selection, scroll position and available actions together. A completed empty result and an error are final states too. Only the current request may publish. Cancel superseded work and release pending timers and retained content on disposal.

If the active document or repository changes, deactivate the old controls immediately. Mark retained content inert and guard command handlers, including keyboard actions and programmatic dispatch. Keep focus in the active pane. An inert previous frame is safe only when showing it cannot reveal information from a different access context.

The shared loading styles reserve space immediately, wait 200 ms, then ease in over 140 ms. Keep a single wait across replacements in one continuous operation. If the owner already waited before mounting the status, set `data-loading-ready` on the indicator to skip the second delay. Publish ready data immediately, even during the fade. A loading timer must never postpone a completed result.

When an operation keeps its last complete view on screen, give the positioned container an `aria-busy` attribute and keep an empty `<span class="dock-refresh-progress" aria-hidden="true"></span>` as its direct child. Set the attribute to `"true"` while loading and `"false"` when the replacement is usable. This indicator sits outside layout. It stays hidden for the first 200 ms. On completion the mark holds its current opacity for 160 ms and fades over 100 ms while the content is already available. Use a single indicator per operation.

## Tab connection

An active standard tab is open toward its item's content by default. Add `tab-content-separated` to the pane item's view root when the content should have a continuous boundary below the tabs, such as a terminal with its own palette or a table whose header has a different background. The class applies in the center and every dock; compact icon tabs keep their existing presentation. Packages may toggle the class as their view changes, without events or changes to the tab DOM.

```js
this.element.classList.add("tab-content-separated");
```

Core owns the boolean `data-active-pane-item` attribute on the selected view root in each pane. It follows item selection independently of pane focus, is removed from inactive or released roots, and remains correct when items move. Inactive roots can stay mounted, so themes must match the selected direct child of `.item-views` rather than any descendant carrying the class:

```css
lumine-pane:has(> .item-views > [data-active-pane-item].tab-content-separated)
  > .tab-bar:not(.icons-only)
  > .tab.active {
  /* Restore the theme's existing content-side edge without changing geometry. */
}
```

The theme owns the edge's color and rendering. The class does not change item backgrounds, add a toolbar or affect closing the item. Apply it to the root exposed through `getElement()` or the view provider, not an embedded editor, nested component or wrapper that is not the pane item's root. Packages own the class and must leave the active-view attribute to core.

Choose the class from the item's intended layout. Center document views normally leave it off because the built-in breadcrumb strip supplies their natural boundary. This is a layout convention rather than a runtime dependency: hiding or disabling breadcrumbs does not change tab connection, and themes inspect only the selected item's class.

## Metadata

A pane item can implement `getMetadata({ signal } = {})` and `onDidChangeMetadata(callback)` to expose its current document properties to an inspector. `getMetadata` returns an array of sections or a Promise for one; `onDidChangeMetadata` returns a Disposable and calls its callback without arguments when a previous snapshot becomes stale. Implement both methods for mutable metadata. Items without this capability can still expose ordinary file properties through `getPath()` and `getFileState()`.

```ts
interface MetadataSection {
  id: string;
  title: string;
  rows: Array<{
    id: string;
    label: string;
    value: string | number | boolean | null;
    format?: "bytes" | "date";
  }>;
}
```

Section IDs are stable and unique within an item snapshot; row IDs are stable and unique within their section. Return plain data, never HTML, DOM nodes or rendering callbacks. Omit unavailable rows or use `null` for an unknown value. A `bytes` value is a nonnegative finite number. A `date` value is an ISO 8601 string or an epoch-millisecond number. Consumers format these values for presentation and must not mutate snapshots. File-system size and timestamps describe the saved file and belong to the inspector's shared file section, rather than being repeated by every item.

Read the current document, including unsaved edits. A composite item decides which semantic sections describe it and can explicitly include its backing text editor's metadata; an inspector must not substitute an embedded editor or infer a type from a package name. Document properties can be cached on the shared document model, while item-specific properties remain with the item. Several items can have the same URI, so URI alone is not a metadata cache key.

Requests start only while an inspector is visible. Consumers subscribe before reading, cancel superseded requests on invalidation, document replacement, source destruction or inspector teardown, and guard result generations after every await. Implementations honor `signal`, avoid side effects and expensive synchronous work, and never construct a view just to obtain metadata. A late result from a replaced document must not be applied even when its path is unchanged. An invalidation carries no data and must not itself perform extraction. Dispose subscriptions when observation ends; the item continues to own its document resources.

## Moving and copying

Use the Workspace methods for item operations:

```js
const item = lumine.workspace.getCenter().getActivePaneItem();
const sourcePane = lumine.workspace.paneForItem(item);
const moved = await lumine.workspace.movePaneItem(item, {
  sourcePane,
  splitDirection: "right",
});
const copied = await lumine.workspace.copyPaneItem(moved.item, {
  targetPane: sourcePane,
});
```

Move resolves to `{ pane, item }`; copy resolves to that pair or null when `copy` is absent or `canCopy() === false`. Disabled copy and split-copy silently skip without notifications, provider calls, layout mutation, preview promotion or focus changes. Focus and move, including split-move, remain available. Supply a destination `targetPane` or a relative `splitDirection` (`up`, `down`, `left`, `right`), optionally an insertion `index`. `activatePane: false` suppresses activation. Copy also accepts an `AbortSignal`. Empty `pane.splitUp()`, `splitDown()`, `splitLeft()` and `splitRight()` calls manipulate geometry; item movement and duplication use the Workspace methods.

`workspace.focusPaneInDirection(direction, { sourcePane })` focuses the nearest visible pane, including panes in docks. Window focus commands use `window:focus-pane-up/down/left/right`; item transfer commands use `pane:move-active-item-up/down/left/right` and `pane:copy-active-item-up/down/left/right`. Split commands use `pane:split-<direction>-and-move-active-item` and `pane:split-<direction>-and-copy-active-item`. Core registers these commands once on the workspace and resolves their containing pane from the dispatch target.

## Temporary pane presentations

Use `editorWindow.getEditorContainer().presentPane(pane)` to present a live pane independently of its split geometry. It activates the requested pane and returns a handle with `element`, `slot`, `dispose()` and `onDidDispose(callback)`. The pane must be alive, connected and owned by that container. Calling it again for the same presented pane returns the existing handle; selecting another pane or changing the split tree ends the current presentation.

`element` is the original pane element with its tabs and live item subtree. Core moves it atomically into `slot`, which remains at its original layout position and preserves its flex weight and outer box. The caller owns any temporary positioning, appearance and input interception; core neither clones item views nor creates a backdrop. Register cleanup with `onDidDispose` so package styles, listeners and overlays also disappear when core ends the presentation. Disposal restores the original DOM position before calling every cleanup observer, then refreshes editor geometry. Cleanup failures are reported after all observers have been attempted. The handle is idempotent, and its observation returns a Disposable.

`container.getPresentedPane()` returns the represented pane or null. During presentation, `workspace.getVisiblePanes()` exposes only that pane from the container, and directional navigation uses the full container bounds. Thus navigation between the center and visible docks does not visit covered sibling panes. `workspace.getPanes()` and serialization retain the complete split tree and item identities. Activation inside another container, such as a dock, preserves the presentation. A layout change, transfer or container teardown releases it synchronously; do not start another presentation from an automatic cleanup callback while that mutation is in progress.

For an animated size transition, call `workspace.beginLayoutResize()` before changing geometry and dispose the returned handle after the final layout is restored or the animation settles. Retain that session across reversals and retargeting. Soft wrap uses the configured `editor.softWrapDebounceInterval` throughout continuous resizing and measures the final viewport before flushing when the last session ends. A session leaves native input and embedded-frame pointer events enabled; pointer resize handles use `workspace.beginLayoutDrag()` instead, which includes both a resize session and the gesture's pointer shielding. One-shot changes and transitions disabled by reduced motion can apply their final geometry directly.

When a view observes a size change, it can check `workspace.isLayoutResizeActive()` to decide whether to defer expensive work. The state covers pointer drags and animated resizes across the workspace. `workspace.onDidEndLayoutResize(callback)` calls the listener synchronously when the last overlapping session ends. Read the view's final dimensions there, since the browser may still have a pending resize notification. Dispose the subscription when the view no longer needs it.

## Presentation windows

`workspace.getCenter()` aggregates document panes in every physical window. Its item and editor enumerations and observers include windows created after an observer subscribes. Pane location remains `center`, `left`, `right` or `bottom`; an additional window is a presentation of the workspace center. Obtain local geometry and activity from `editorWindow.getEditorContainer()`. `workspace.getMainWindow()`, `getWindows()` and `observeWindows(callback)` expose current and future presentation windows; `workspace.getWindowForElement(element)` resolves the host of DOM content.

A command event's `context` captures its window, pane, pane item and editor at dispatch. Keep that captured context before awaiting preparation. Global center activity follows editing in any window, while bars and layout commands use their local container. Resolve a keystroke's or context menu's containing editor first; use the captured active editor for a palette or application-menu invocation.

`workspace.detachPane(pane)` and `detachItem(item)` prepare a destination before committing movement. `workspace.attachWindow(editorWindow)` returns its complete layout to main. Transfers preserve the pane/item identities and tab order, validate the source and destination, and restore source ownership if presentation mounting fails. Dock items stay in main. Do not reopen an item by URI or start a replacement terminal or kernel to implement a presentation transfer.

Ordinary DOM views are adopted into the destination document. Use `element.ownerDocument` and `ownerDocument.defaultView` for rendering, focus, coordinates, timers, observers and listeners; use document models for shared content. `didAttachToWindow({ window, document })` binds presentation listeners synchronously on initial mounting and after adoption. Dispose the previous document's subscriptions when changing hosts.

Animation-frame timestamps, `performance.now()` and input-event timestamps are relative to their window's time origin. Start and advance an animation on the same window's clock. Retain the original cancellation function for every pending frame or timer: adoption can change `ownerDocument` before cleanup runs. End pointer gestures before a transfer, and either resume pending presentation work on the destination or restart its animation with a new time origin while preserving the displayed state. A cancelled source callback must not resume work after the source window closes.

Use `lumine.views.updateDocument()` for coalesced document writes that must survive a presentation becoming hidden or closing. It moves pending work to a visible presentation and uses a shared runtime timer when every presentation is hidden. Shared model indexing and service initialization must not depend on a presentation's animation or idle queue; use bounded Node tasks for that work. Core keeps the main renderer's shared runtime unthrottled while auxiliary windows exist and restores its previous setting when the last one closes. Test transfers with different window time origins, pending callbacks, an occluded main window and a closing source host.

An iframe's browsing context is recreated across documents. A stateful item can implement `prepareWindowChange(context)` to return a state or Promise, `didChangeWindow({ sourceWindow, targetWindow, state, rollback })` to restore it, and `cancelWindowChange({ state })` to release an abandoned preparation. A returned state's optional `dispose()` is called after commit or rollback. Mounting may be asynchronous; core awaits it before releasing a source window. If a native host disappears unexpectedly, recovery sets `sourceUnavailable: true`: return the last captured display state without waiting for the lost frame, and rebuild presentation against the surviving shared document. Core returns those editors to main even when a presentation checkpoint fails. Reject preparation when a view cannot preserve its state so its source remains intact.

Embedded components register the same hooks through `lumine.views.addWindowParticipant(root, component)`, retaining the returned Disposable. Core prepares the item and registered components together, including components added after the item first mounts. `editorWindow.postMessageToFrame(frame, data, origin, ports)` sends from the physical parent realm, so an opaque sandbox can continue authenticating `event.source === window.parent`. Keep the nonce, origin, frame-source and transferred-port checks; do not weaken them because package code belongs to the shared main runtime.

## Saving shared documents

Persist each shared document once through its package's `serializeSessionState()` and serialize its stable identity from every pane item. View state holds independent cursors, selections, scrolling and layout. Core calls `restoreSessionState(state)` before pane deserializers run so views in separate windows resolve to the same retained document. Preserve unsaved content independently of the backing file; reopening a file cannot reconstruct dirty or untitled pixels or table data. Package preferences and histories use scoped storage instead of document recovery payloads.

A pane restored as a loading placeholder can be captured again before it finishes loading. Its `serialize()` returns the staged deserializer, document identity and view state until it can capture current state. Returning `null` or `undefined` omits the item from the snapshot. Prepare pending edits and encodings in `prepareToSerialize()`. Retain staged data for a pending read or decode so the workspace can save while the view loads.

Call `editor.setSaveConfirmation({ message, detail })` to flag a file whose original contents should only be overwritten deliberately, such as a packaged example. Core asks through a warning notification before writing that path, including Save All and saving while closing. The flag belongs to the shared text buffer and survives workspace restoration. Save As to a different path creates an ordinary editable copy and clears the flag after a successful save. Call `editor.setSaveConfirmation(null)` to remove it explicitly.

The warning offers "Yes, remember", "Yes" and "No". "Yes, remember" allows saving this buffer for the rest of its session, including automatic saves; "Yes" approves only the current save, and "No" cancels it. Shared editor views use the same choice. Session approval is not serialized, so restoring the buffer asks again. `editor.canSaveAutomatically()` and `buffer.canSaveAutomatically()` let background writers skip flagged buffers until session approval without opening a notification.

After those checks, a background writer can pass `{ autoSave: true }` to `editor.save()`, `buffer.save()` or their `saveAs(path, options)` methods. For a text editor in a pane, `pane.saveItem(editor, undefined, { autoSave: true })` preserves the pane's usual save handling. A successful save emits `onDidSave` with `path` and, when marked as automatic, `autoSave: true`. Coalesced saves report the flag from the request that created the pending save. The flag is event metadata. Existing checks and confirmation still apply.

A package with asynchronous snapshot work implements `prepareToSerialize(options)`. Core awaits this hook before synchronous `serializeSessionState()` when saving the workspace, switching projects or capturing document recovery before package unload. Prepare pending edits, file writes and encodings there; `serializeSessionState()` returns JSON-compatible state immediately and propagates failures. If content changes after preparation, throw an error with `code: "STATE_SNAPSHOT_CHANGED"` to request a fresh capture. A failed durable capture keeps the closing window open.

## Implementing copy

The optional `copy({ signal })` method returns a fresh item or a Promise for one. Capture the displayed document and presentation state before asynchronous work. The result must be alive, detached, unowned and allowed at the destination. Construction and state restoration must not activate a pane or take focus; core decides activation when the operation commits.

Document editors share a retained document, including mutable contents, undo history, save state and backing-file observation. Their views keep independent selections, cursors, scrolling and layouts. Read-only result or patch views can clone their displayed snapshot and keep independent mutable buffers and markers. A terminal copy intentionally starts a separate process with the captured shell and working directory.

Check `signal.aborted` before and after awaiting. Core cancels when the source or destination closes, the source changes resource, or the provider disappears. An optional `getPaneItemRevision()` returns a monotonic document generation so replacement at the same URI is also detectable. Expose `onDidChangeURI(callback)` when the represented URI changes; do not reset its generation when navigating back to a previous resource.

The workspace stages a copy before creating its destination split. Disabled copying, a malformed copy or a cancelled operation leaves no empty pane. Source and destination observers receive the final active item after a synchronous commit. A user who navigates elsewhere while a copy prepares keeps their focus and selected tab.

## Lifecycle and focus

Expose `onDidDestroy(callback)` with a disposable subscription and make `destroy()` idempotent. Close one view by releasing its subscriptions and document retain; release shared document resources after its last view closes. Track prepared copies as well as mounted items so package deactivation also destroys copies that never entered the workspace. An aborted preparation must release workers, markers, observers and retained documents.

The item's view root must accept focus or redirect it to a useful remembered descendant. Composite views preserve their active region, such as the selected comparison column, and use a safe root fallback while loading. Delayed document loading can restore state without taking focus again.

Core uses connected DOM moves to preserve iframe runtimes and focused descendants during movement within one document and pane restructuring. Across documents, use the explicit presentation state hooks above. Custom elements in item subtrees implement `connectedMoveCallback()` to preserve their attachment resources; it may update measurements or ancestor-dependent state, but must not perform teardown or recreate the view. Reserve `disconnectedCallback()` for real removal. See the [HTML custom-element move lifecycle](https://html.spec.whatwg.org/dev/custom-elements.html#preserving-custom-element-state-when-moved).

Core routes the twenty directional pane and focus commands from focused iframe documents, including sandboxed notebook results and remote content. Bindings use the parent iframe element's workspace scope. Ordinary input remains in the child document; unsuccessful chords restore the suppressed keys there, and moving preserves the focused descendant.

The workspace registers live pane item frames automatically. A composite view that retains frames after its host retires also owns `lumine.keymaps.registerFrameHost(root)`, which returns a Disposable. Dispose that registration before moving a retired frame into a cache or destroying its host. Child scripts send no keyboard messages or command names to the workspace. Custom keystroke resolver functions disable native frame routing because they cannot cross processes.

For a trusted same-origin viewer that forwards other keyboard events itself, `lumine.keymaps.shouldContinuePendingKeyboardEvent(event, { target: host })` reports whether a plain input event continues that host's pending chord or expected keyup. Forward matching suffixes, including wrong suffixes that end the chord, and keyup events; leave ordinary editable input native.

## Verification

Test the real pane item through `workspace.movePaneItem` and `workspace.copyPaneItem`, including loading, cancellation, pending preview replacement, sibling closure and provider unload. Assert a stable model/root during move, a fresh root during copy, retained shared documents where appropriate, and unchanged focus/layout after rejection. Reacquire package constructors and helpers after unload before testing the next generation. `lem pane-items` detects obsolete command names and removed split options across the active fleet.
