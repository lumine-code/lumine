# Package resources

The editor loads `lumine-app://editor/static/index.html`. This secure, standard origin serves only `static/` and `resources/app-icons/` from the selected checkout or application archive. Each workspace registers its own native sources before navigation, including when switching to development mode. Never mount package or project directories on this origin.

Packaged builds disable Electron's [extra file protocol privileges](https://www.electronjs.org/docs/latest/tutorial/fuses#grantfileprotocolextraprivileges). Development uses the unmodified Electron executable. Its `file:` documents have special privileges, so keep untrusted content out of them. The separate PDF print window runs with scripts and Node disabled.

The editor sends [Document Isolation Policy](https://developer.chrome.com/blog/document-isolation-policy) with `isolate-and-credentialless`. Isolated documents and their blob workers can share memory. Cross-origin subresource requests in `no-cors` mode omit credentials. Keep notebook output in its opaque sandbox and exchange data through its private message port. Document isolation is independent of Electron's Node integration and process sandbox.

Browser storage is scoped by both session and origin. The first launch on the new origin starts with fresh browser caches, including the window splash, native module checks and the updater's last check. Values kept in the old `file:` origin stay there. Use [package storage](package-storage.md) for user preferences and durable state. The workspace database and package stores retain their existing identities.

## Images and media

Use `lumine.application.getMediaURL(absolutePath)` to display an image, audio track or video from disk. This synchronous operation performs no filesystem access or IPC. It produces a URL scoped to that path and the current renderer generation. Recreate it from the path after reload. Keep filesystem paths or file URLs in documents, exports, editor identities, protocol messages and persisted state.

```js
const image = new Image();
image.crossOrigin = "anonymous";
image.src = lumine.application.getMediaURL(filePath);
await image.decode();
```

Set `crossOrigin` before assigning the URL when reading pixels back from a canvas. Resource requests for `lumine-media://local/` require both a valid path signature and the editor's exact native initiator origin. Only grant a URL to a file the caller intends to display. Sanitize user-supplied markup and validate paths before converting them. Never copy a session URL into exported HTML.

## Package and user assets

For an unscoped package, use `lumine://<package-name>/<relative-path>` to load a file belonging to its loaded generation. The hostname is the manifest's `name`, regardless of its install directory or development link name. The package manager selects development, installed and bundled copies in its normal priority order, publishes that selection before package bootstrap, and removes it when unloading starts. A missing file never falls back to a shadowed copy. Deactivating a package leaves its loaded generation available; unloading it removes its resource route. Scoped package manifests load normally and do not receive directory-name hostname aliases.

Each application window has its own Electron session, so safe, normal and development windows can load different copies independently. Desktop sessions retain browser storage under their persistent window identity. Tests, hidden windows and captures use temporary sessions. Renderer navigation starts a new resource generation. Late lifecycle messages from the previous renderer cannot change the new map. Safe mode permits bundled package roots only. Package routes accept GET and HEAD and reject paths outside their package root, including filesystem links that escape it. Only `lumine-app://editor` and browser-initiated requests can read package roots. Electron's native `initiatorOrigin` excludes file documents, remote pages and opaque sandbox previews. The package lookup is an in-memory map, with no synchronous filesystem probing or directory search on the request path.

Put personal images and fonts in `~/.lumine/assets` and address them with `lumine-assets://local/<relative-path>`. Only the `local` host is registered. File documents and opaque sandboxed previews cannot read this directory through the user asset protocol. Directory indexes are disabled.

The editor uses [`protocol.registerSource()`](https://www.electronjs.org/docs/latest/api/protocol) for public application files. The browser serves them without per-request JavaScript on the main thread. Native source snapshots stay fixed for the lifetime of a document, and response headers alone cannot enforce the initiator check. Both private directories and live package resources therefore use `protocol.handle()` with the same path and origin checks.

Small images up to 128 KiB can be read directly after authorization. The editor limits concurrent reads across windows to 32 and rechecks ownership before returning the bytes. Larger files, range requests and other resources use Electron's native response relay. See the [measurements](application-origin-performance-2026-12-29.md).
