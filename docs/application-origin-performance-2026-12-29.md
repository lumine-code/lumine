# Editor origin measurements on 2026-12-29

Chromium reported `SharedArrayBufferIssue` and `SharedArrayBufferConstructedWithoutIsolation` on all four control launches. All four launches with the isolated document had zero DevTools issues, errors, broken images or failed fonts. The document reported `crossOriginIsolated === true`. A detached editor inherited isolation and a real worker wrote to memory shared with the renderer.

The reported location in Node's bootstrap matches [Electron issue 55804](https://github.com/electron/electron/issues/55804). [Pulsar](https://github.com/pulsar-edit/pulsar/blob/master/src/main-process/atom-window.js) loads its main HTML from a file URL. [VS Code](https://github.com/microsoft/vscode/blob/main/src/vs/platform/protocol/electron-main/protocolMainService.ts) serves local files through a dedicated protocol and sets isolation headers on selected responses. Lumine uses [Electron's native directory sources](https://www.electronjs.org/docs/latest/api/protocol) for the application and checks the request initiator separately for private resources. The document policy allows notebook frames to keep an opaque origin.

The [interaction data](../benchmark/results/application-origin-2026-12-29.csv) and [startup and resource samples](../benchmark/results/application-origin-2026-12-29.json) describe a Windows x64 machine running Electron 45.8.2, Chromium 156.0.8078.159 and Node 24.24.0. The columns use A for the original `file:` document and B for `lumine-app://editor` with [Document Isolation Policy](https://developer.chrome.com/blog/document-isolation-policy). B removes the process-wide shared memory feature override and the replacement for Node's `util.setTraceSigInt` getter. These local observations are sensitive to machine load and display cadence.

The JSON uses its top-level `order` for repeated measurements unless a section specifies its own order. `longMulticursor` lists median, p95 and maximum for pooled inputs and frames. `resourceMs` records the first protected implementation. `imageThresholds` gives median, p95 and maximum for each size limit. `imageReads` lists minimum, median, p95 and maximum for A and B on the final implementation. All timing values use milliseconds.

## Startup and memory

The source comparison froze the working tree at `49e19f3ccb` with the same in-progress editor CSS and math changes in both copies. Both used the same installed dependencies. The development runs used 251 frozen package directories, with only the resource migration applied to the eight affected packages in B. The loaded paths matched each expected copy. Including generated theme entries, 263 packages loaded and 253 activated. A second source comparison used only the already installed bundled dependencies, with 57 loaded and 55 active. The packaged comparison below exercises the updated bundled code.

Each A B B A block used one new profile for five launches. The [startup fixture](../script/startup-scenarios.js) verified that the workspace was empty. Cold means the first launch on that profile. Operating system disk caches were left intact. The four blocks gave two cold and eight warm samples per variant and package set. A preliminary run that overlapped unrelated tests is excluded. Times are minimum / median / maximum in milliseconds to `totalToEditorReady`.

| Source configuration |                    A |                    B |
| -------------------- | -------------------: | -------------------: |
| Development, cold    | 1572 / 1615.5 / 1659 |   1553 / 1560 / 1567 |
| Development, warm    |   1484 / 1490 / 1502 | 1461 / 1476.5 / 1499 |
| Bundled, cold        |     976 / 996 / 1016 |    987 / 988.5 / 990 |
| Bundled, warm        |     948 / 995 / 1050 |     935 / 981 / 1014 |

A separate A B B A series sampled the main renderer's private memory after activation and font readiness on two launches per block. A used 269.62 / 278.52 / 281.71 MiB and B used 265.04 / 266.45 / 280.09 MiB. The ranges overlap for warm launches and memory. Two cold observations per configuration are too few to establish a startup improvement.

### Packaged application

The Windows builds shared Core `e8dc50c249`, including the compatible media API. Each test archive used the same `lib/` and `styles/` from about `cc084d8`, title-bar `bff2524` and settings-view `c97d667`. All 84 files were compared to the Git snapshots after packing. Supplying these directories directly to the test builds kept the distribution pins unchanged. Both builds passed the packaged smoke test with 53 bundled packages and nine native binaries. A build that inadvertently baked in later keybindings was discarded and rebuilt against the matching source before timing.

The first packaged comparison used the protected response relay for all private resources. The benchmark ran four five-launch blocks in A B B A order. A separate set of four blocks used a project. Its first launch opened four generated files. Subsequent launches had to restore those exact files, accept an edit in the active JavaScript file and undo it. These runs used no development packages. Times are minimum / median / maximum in milliseconds.

| Measurement                         |                         A |                        B |
| ----------------------------------- | ------------------------: | -----------------------: |
| Empty, cold                         |         775 / 776.5 / 778 |        749 / 759.5 / 770 |
| Empty, warm                         |         715 / 726.5 / 770 |        683 / 693.5 / 748 |
| Project, warm                       |         852 / 860.5 / 888 |        827 / 839.5 / 880 |
| Launch through first accepted edit  | 963.10 / 976.37 / 1000.94 | 937.33 / 951.93 / 999.15 |
| Input dispatch through confirmation |     13.60 / 14.82 / 18.54 |    11.83 / 16.27 / 19.80 |

Another 44 project launches in B A A B order gave 20 measured restores per version after the four seeding launches. The median restore time changed from 863 to 833 ms. Dispatch through confirmation took 18.10 / 18.68 ms and 15.71 / 19.16 ms at the median / p95. The portion from `beforeinput` to buffer change took 4.85 / 5.10 ms and 5.01 / 5.13 ms. The two comparisons agree on faster project readiness, while first-edit dispatch varied by run.

The final archive added bounded reads for small images. The comparison repeated all 40 launches against the original control with new profiles. The final median was 3.8% lower for warm empty startup and 4.1% lower for restoring the project. The median time from dispatch through confirmation differed by 0.19 ms.

| Final packaged measurement          |                         A |                        B |
| ----------------------------------- | ------------------------: | -----------------------: |
| Empty, cold                         |           765 / 778 / 791 |          744 / 749 / 754 |
| Empty, warm                         |         715 / 722.5 / 730 |          687 / 695 / 705 |
| Project, warm                       |         849 / 872.5 / 896 |          821 / 837 / 847 |
| Launch through first accepted edit  | 962.47 / 990.99 / 1007.20 | 941.76 / 951.60 / 962.03 |
| Input dispatch through confirmation |     10.32 / 17.99 / 18.62 |    14.15 / 18.18 / 18.44 |
| Before input through buffer change  |        4.80 / 4.90 / 5.00 |       4.84 / 4.93 / 5.17 |

An independent A A B B A B sequence opened a project once and let the editor restore the same window on each subsequent launch. This kept the window identity stable across migration, rollback and another upgrade. Reopening the folder explicitly had allocated a fresh window identity even on consecutive A launches. The four tabs and both global and workspace package state survived every restart. Each origin retained its own browser storage.

## Interaction latency

The [interactive benchmark](editor-interactions.md) used a focused 1024 × 1402 window at scale 1, the One Day syntax and UI themes, wrapping, worker syntax and native scrolling. The window stayed at its natural refresh rate. Pairing required the same workload, active package names, focus, theme, scale, viewport, wrapping, screen rows, worker settings and a measured idle cadence within 0.25 ms. A separate development run at 120 Hz was excluded from the 165 Hz comparison.

The reference runs matched 102 development gestures and 36 bundled gestures. Each version recorded 1424 input events in development and 144 with bundled packages. Frame intervals measure animation callbacks. Input latency runs from input to the visible layout that includes the edit. The table shows medians of the per-gesture medians and p95s, the largest individual interval and total estimated missed callbacks. Input columns include only gestures with input samples. Values are in milliseconds. Displayed precision differs because isolation also changes timer resolution.

| Run           | Frame median / p95 / max | Missed | Input median / p95 / max |
| ------------- | -----------------------: | -----: | -----------------------: |
| Development A |     6.10 / 6.20 / 643.10 |   1981 |     5.75 / 8.45 / 639.20 |
| Development B |     6.07 / 6.18 / 606.67 |   2035 |     5.32 / 8.65 / 600.31 |
| Bundled A     |      6.10 / 6.20 / 24.30 |    344 |      3.65 / 6.80 / 11.40 |
| Bundled B     |      6.07 / 6.15 / 18.68 |    316 |      3.56 / 6.74 / 10.39 |

The largest gaps occurred during 128-cursor edits in both copies. Frame cadence by itself hides that cost. Moving the pointer while dragging accounted for 41 extra missed callbacks in B in the reference run. That run also showed a 78.89 ms maximum interval while typing in B, compared with 24.30 ms in A. The typing input maxima were 25.75 and 27.80 ms respectively.

### Repetition in opposite orders

The repeat runs used B A A B for standard gestures and completions, and A B B A for multicursor input. One earlier attempt ended before B could start because A still held the diagnostic port. The entire pair was discarded and repeated with an explicit wait for process exit. All 172 pairs in the repetitions matched the comparison criteria, with 2016 input events in each version. The CSV identifies paired repetitions by their order, `ab` or `ba`.

| Gesture                                  | A median / p95 / max | B median / p95 / max | A / B missed |
| ---------------------------------------- | -------------------: | -------------------: | -----------: |
| Typing, input to layout                  |  5.25 / 8.30 / 28.60 |  5.25 / 8.23 / 28.75 |      21 / 29 |
| Typing with suggestions, input to layout |  6.15 / 9.25 / 16.10 |  6.19 / 8.72 / 15.16 |    230 / 214 |
| Ordinary wheel, frame interval           | 6.10 / 18.25 / 66.70 | 6.09 / 18.22 / 54.65 |    437 / 417 |
| Moving while dragging, frame interval    | 6.10 / 18.30 / 30.50 | 6.11 / 24.25 / 30.39 |    553 / 570 |

Both versions moved 1200.08–1200.50 CSS pixels after reversing a 36-pulse wheel sequence with a net request of 1200 pixels. This range held across the ordinary wheel, a stationary press, one preceding move and continuous pointer movement. The long typing interval did not recur. A difference in the p95 frame interval persisted for the moving pointer. The two pairs gave 18.30 and 21.25 ms for A, and 21.29 and 24.26 ms for B.

### Multicursor input

The repetitions with 2, 16 and 128 cursors covered both insertion and replacement in JavaScript, Python, IPython and SOFiSTiK. For 128 cursors the median of the gesture p95s went from 272.85 to 237.81 ms. At 16 cursors it went from 11.05 to 12.50 ms. Eight additional launches testing just 16 cursors gave 11.40 and 14.57 ms. A gesture contains 25 input events, so the second slowest input determines its p95.

A separate A B B A comparison used the same updated development packages and Core base `e8dc50c249` on both origins, repeated every 16-cursor gesture five times and saved individual latencies. Pooling 2000 inputs per version gave median / p95 / maximum times of 7.90 / 11.90 / 50.10 ms in A and 7.86 / 11.77 / 51.26 ms in B. For the first iteration the pooled p95 was 14.90 and 14.88 ms, and for subsequent iterations it was 10.60 and 10.47 ms. Replacement in Python still had a higher warm p95 in B (11.20 to 14.64 ms) while JavaScript replacement moved in the opposite direction (12.40 to 9.42 ms).

### Presentation and renderer work

In a separate A B B A diagnostic the same trusted input drove 12000 JavaScript rows and 480 Python rows. Chromium tracing and CPU sampling ran separately. For every wheel and moving-pointer gesture, Chromium's `PresentedFrameInformation` reported a net vertical delta of −1200 and the editor moved down 1200.5 CSS pixels. The table gives both measured p95 intervals in milliseconds between `Display::FrameDisplayed` events during each gesture.

| Gesture                |            A |            B |
| ---------------------- | -----------: | -----------: |
| JavaScript wheel       |  18.18, 6.13 | 18.24, 18.20 |
| JavaScript moving drag | 18.20, 18.22 | 18.22, 18.20 |
| Python wheel           |   6.17, 6.15 |   6.14, 6.17 |
| Python moving drag     | 18.19, 12.21 | 18.20, 18.20 |

The elevated moving-pointer p95 in renderer callbacks did not repeat at the same magnitude in display events. The longest display gap during the JavaScript drag still reached 30.34 ms in B and 24.33 ms in A. The JavaScript drag spent 96.2–98.9 ms in layout in A and 98.1–100.9 ms in B. Style updates took 85.5–86.3 and 91.2–94.1 ms respectively. The main synchronous reads were in `foregroundColor`, `clientRectForRange` and `updateHoveredDock`. CPU sampling attributed the most package work in the moving drag to scrollmap in all four runs. A small number of diagnostic runs cannot separate changes in event coalescing from differences in work per event.

## Display benchmark

The [display benchmark](editor-performance.md) ran the same 43 cases with five warmups and 30 measured iterations per process in three A B B A blocks. All checksums matched across the 12 processes. The largest median increase across 173 timings was 0.28 ms, for the component update with tabs and 5000 uncached endpoints. A short preliminary run suggested a regression in the query with wrapping and 5000 uncached endpoints. The longer comparison gave medians of 3.10 and 3.02 ms for that query.

Three p95 increases exceeded both 0.5 ms and 5%. A second comparison rotated the order of the 5000-endpoint folding, wrapping and tab workloads across three more A B B A blocks. Ten warmups preceded 90 measured iterations per process. The checksums matched the original cases and the larger p95 differences did not recur.

| Metric                              | A / B p95, 30 iterations | A / B p95, 90 iterations |
| ----------------------------------- | -----------------------: | -----------------------: |
| Wrapping, uncached component update |            18.80 / 20.05 |            19.20 / 19.25 |
| Folding, cached batch translation   |              2.00 / 3.33 |              2.30 / 2.14 |
| Folding, cached component update    |            16.40 / 17.27 |            18.30 / 18.25 |

## Editor and package benchmarks

The ten standard `lem perf --all` scenarios ran on matched source snapshots in A B B A order. Each arm used the same benchmark sources and package workloads. All four runs met the existing upper bounds. The table gives both samples in milliseconds for every metric with a budget. Workspace teardown retained no watchers or buffers in any run.

| Metric                             |            A |            B | Limit |
| ---------------------------------- | -----------: | -----------: | ----: |
| 600 tabs, activation p95           |  10.10, 9.90 |   9.75, 9.71 |    16 |
| 600 tabs, frame p95                | 16.80, 16.80 | 16.67, 16.67 |    34 |
| 600 tabs, ready p95                | 20.60, 20.40 | 20.11, 19.62 |    34 |
| First panel ready                  | 42.80, 41.70 | 42.60, 41.80 |    50 |
| Second panel ready                 | 27.10, 30.60 | 27.10, 26.70 |    50 |
| Large document scroll, frame p95   | 16.70, 16.70 | 16.67, 16.67 |    20 |
| Multi-root search, first match     | 23.90, 22.90 | 23.94, 30.11 |   100 |
| Tree open, single-root maximum gap | 36.10, 34.60 | 34.47, 33.88 |    50 |
| Tree open, multi-root maximum gap  | 35.30, 26.00 | 32.40, 37.25 |    50 |

## Image loading

The first protected implementation used Electron's native response relay for every private resource. That kept large bodies out of the main JavaScript thread, but 32 tiny PNGs took a median 15.99 ms to decode through the signed media URLs, up from 7.20 ms on file URLs. A native user directory protected by a session request listener sped up personal assets at the expense of ordinary media. It also depended on [Electron's single listener for that event](https://www.electronjs.org/docs/latest/api/web-request). The final implementation keeps authorization in each request handler.

Direct image reads use at most 32 concurrent file handles and a 128 KiB threshold. One extra byte detects growth after the size check. The threshold comparison measured six launches per image size in 64, 128, 256, 256, 128, 64 KiB order. For a 123749-byte image, the median fell from 2.35 ms at 64 KiB to 1.70 ms at 128 KiB. At 256 KiB a batch of 32 larger 222514-byte images could use twice the read buffer capacity while its p95 went from 42.10 to 43.15 ms. The 128 KiB limit bounds in-flight read buffers to about 4 MiB across windows. Decoded pixels and response copies use additional memory.

The final A B B A series used 20 samples after three warmups per launch. Each sample decoded one image or a batch of 32 distinct local images with a new query string, then verified the pixels outside the timed interval. The table gives median / p95 milliseconds. The original personal asset route was readable from untrusted documents. The new route checks the native initiator and the canonical path on every request.

| PNG workload                     |             A |             B |
| -------------------------------- | ------------: | ------------: |
| 129 bytes, one media URL         |   0.90 / 1.00 |   0.93 / 1.16 |
| 129 bytes, 32 media URLs         |   7.20 / 7.60 |  9.66 / 11.04 |
| 28471 bytes, 32 media URLs       | 10.00 / 11.00 | 12.19 / 14.04 |
| 123749 bytes, 32 media URLs      | 20.80 / 22.10 | 23.58 / 29.79 |
| 129 bytes, 32 personal assets    |   5.30 / 5.70 |  9.70 / 11.94 |
| 28471 bytes, 32 personal assets  |   6.80 / 7.40 | 11.87 / 14.80 |
| 123749 bytes, 32 personal assets | 16.50 / 18.20 | 23.30 / 28.70 |

Private batches still cost more than the original unrestricted routes. The checks cover stale requests, replacement during an image read, saturation of the 32 read slots, large files, media seeking, byte ranges, HEAD requests, path escapes, ASAR resources and canvas pixel access. The packaged executable also rejected private requests from file documents and opaque sandboxed previews. The smoke check validated both a small SVG and a larger PNG in the archive.
