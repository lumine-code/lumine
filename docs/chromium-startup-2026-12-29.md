# Chromium startup and editor measurements on 2026-12-29

This Windows comparison covered the four startup changes in `49e19f3ccb`. Lumine stopped opting all windows into experimental web features, removed the obsolete Blink exclusions for `Auxclick` and `ObservableAPI`, preserved Chromium feature lists supplied by the caller and applied the configured sRGB profile before Electron became ready.

The changes fixed configuration handling. Private memory with a large document open was effectively unchanged. Median startup was 3–5% slower on the system profile, with overlapping ranges. Typing and tab switching showed no consistent direction across the paired runs.

## Setup

The two frozen copies shared Electron 45.8.2, Chromium 156.0.8078.159, Node 24.24.0 for the driver and the same installed dependencies. The runtime sources in B matched `bd640612e4`. A used the same sources with the three production file changes from `49e19f3ccb` reverted. Both included the same accessible layout CSS. This isolates the Chromium changes from other work in the checkout.

The main comparison used the system color profile and no extra feature selections. Separate launches checked the sRGB switch with JSONC, explicit color and feature overrides, parameterized trials and opting back into experimental features. These checks observe which switches reach Chromium before its ready event. They do not measure display calibration.

## Startup and private memory

Each pair of launches used a fresh home followed by a new process on the same home. The order was A B B A, then B A A B. The development window had 253 active packages, One Day themes, a 1024 × 1402 content area at scale and zoom 1, and worker syntax. The [startup driver](../script/drive.js) supplied the time between the main process start marker and the end of editor initialization. The first launch could still use the OS file cache.

Each cell shows the median and the full range over four launches. Electron [process metrics](https://www.electronjs.org/docs/latest/api/structures/memory-info) provided private memory for the main, renderer, GPU and network service processes. The values sum `privateBytes` in KiB and divide by 1024. Shared pages, separate language server processes and GPU device memory are outside this measure.

| Measurement                     | A                   | B                   |
| ------------------------------- | ------------------- | ------------------- |
| Fresh profile, ms               | 1680.5 (1657–1709)  | 1737 (1668–2005)    |
| Relaunch, ms                    | 1572.5 (1550–1616)  | 1649 (1570–1708)    |
| Fresh empty window, MiB         | 481.1 (480.5–483.2) | 484.9 (483.9–494.0) |
| Open JavaScript document, MiB   | 738.6 (728.5–747.2) | 738.4 (708.5–739.9) |
| After closing the document, MiB | 742.3 (731.1–748.3) | 738.3 (710.2–740.3) |
| Empty window on relaunch, MiB   | 491.7 (473.0–498.7) | 491.6 (488.1–492.7) |

The driver sampled the empty window 1.5 s after package activation and the startup snapshot. It opened a generated 12000-line JavaScript document with 3000 functions returning numbered objects and arrays, waited for grammar settlement and sampled 2 s later. A final sample followed 1.2 s after closing the editor. Garbage collection runs on its own schedule. The sample after closing the document cannot establish a leak.

The fresh empty window used about 4 MiB more in B. Memory with the document open and memory on relaunch were nearly unchanged. Startup medians were 56.5 and 76.5 ms longer respectively. The ranges overlap and host load varied, including one B launch at 56% total host CPU use. These are small samples on a shared machine.

### Explicit sRGB

A separate A B B A series at 165 Hz set `core.colorProfile` to `srgb` in every home. In A the setting never reached Chromium. In B, `--force-color-profile=srgb` was present on all four launches. Fresh startup times were 1608–1771 ms in A and 1630–1645 ms in B. Relaunch took 1559–1563 ms and 1596–1615 ms respectively. With the document open, private memory was 744.3–746.6 MiB in A and 745.8–758.6 MiB in B. This small comparison includes all four changes and cannot isolate the cost of color conversion.

## Input and scrolling

The [interaction benchmark](editor-interactions.md) checked keyboard input, reversals, selection, undo, edge dragging and held scroll commands. A local copy also recorded the individual intervals and input latencies used for the benchmark summaries. Each row compares processes with matching focus, measured idle cadence, viewport, wrapping, theme and package paths. One attempt lost focus before the first gesture. Its retry used the existing profile. The display changed from 165 to 120 Hz between pairs, so the two pairs are reported separately. Seven development packages received commits during the second pair. Their changed runtime files were already present before the first launch.

Development runs used 12000 lines and a 525 × 1276 editing area. The bundled control used 55 active packages, 480 lines and a 671 × 1276 editing area. All used soft wrapping and 21 px lines. Ordinary typing pooled 36 inputs per language in JavaScript and Python. The suggestions run pooled 24 per language in JavaScript, Python and IPython. Both give 72 inputs per cell. Each cell below shows median / p95 / maximum in milliseconds.

| Input to visible layout  | A                 | B                 |
| ------------------------ | ----------------- | ----------------- |
| Development, 165 Hz      | 6.7 / 11.5 / 43.6 | 9.1 / 14.0 / 45.7 |
| With suggestions, 165 Hz | 7.3 / 11.1 / 14.0 | 7.8 / 14.2 / 16.9 |
| Development, 120 Hz      | 6.9 / 11.2 / 32.7 | 6.3 / 10.0 / 28.9 |
| With suggestions, 120 Hz | 8.3 / 15.3 / 17.7 | 8.2 / 11.8 / 29.1 |
| Bundled, 165 Hz          | 3.7 / 6.9 / 12.4  | 4.0 / 7.1 / 12.6  |

Each wheel trial delivered 24 downward pulses and 12 upward pulses. Final displacement was 1200.5 CSS px in every trial. The cells show median / p95 / maximum animation callback intervals in milliseconds, followed by missed callback opportunities relative to idle cadence. These intervals measure scheduling in the renderer. They cannot establish when pixels reached the monitor.

| Wheel input         | A                             | B                             |
| ------------------- | ----------------------------- | ----------------------------- |
| Development, 165 Hz | 6.1 / 24.4 / 48.5, 104 missed | 6.1 / 30.3 / 42.4, 113 missed |
| Development, 120 Hz | 8.5 / 25.1 / 33.5, 54 missed  | 8.5 / 25.0 / 33.5, 54 missed  |
| Bundled, 165 Hz     | 6.1 / 12.1 / 12.3, 14 missed  | 6.1 / 12.1 / 24.3, 17 missed  |

The development runs at 165 Hz had 27% and 55% total host CPU use during the workload. At 120 Hz they had 20% and 21%. Each refresh rate has only one pair. The direction of the typing difference changed between pairs. A reliable estimate would require more runs under comparable load.

## Navigation and workspace lifetime

The [performance scenarios](editor-performance.md) ran separately in the Windows offscreen renderer. The `lem perf` runner used the frozen copies in A B B A order. With 524288 lines, the p95 frame interval was 16.8 ms in both A processes and 16.7 ms in both B processes. Five open and close cycles per process left zero extra tracked buffers, watchers, elements or processes in both variants.

Each navigation process switched among six editors of 60000 rows each, with up to 600 tabs and alternating docks. The table shows p95 milliseconds until the first frame with the expected active tab, editor rows and dock layout. Every process made 60 measured switches at 600 tabs. Values within a cell are individual runs in order.

| Process order                        | A          | B          | B with experimental features explicitly enabled |
| ------------------------------------ | ---------- | ---------- | ----------------------------------------------- |
| A B B A                              | 20.2, 22.0 | 28.0, 29.1 |                                                 |
| B A A B                              | 22.7, 22.9 | 21.5, 20.6 |                                                 |
| C B B C, where C enables experiments |            | 20.0, 20.3 | 19.6, 20.0                                      |

The slower B results from the first series did not repeat with the order reversed. The final control C changed only `--enable-experimental-web-platform-features` on B. All results stayed below the 34 ms target. The workspace lifecycle checks and this control do not establish a general performance gain.

The quick [display benchmark](editor-performance.md#display-performance-benchmarks) ran in A B B A order. Each process warmed up once and measured three samples per case. All 43 semantic checksums matched. Median scrolling time was 1.1 ms for plain text and 2.5 ms for Python in both versions. Small differences in the other microbenchmarks ran in both directions. For example, an insertion in a 250000-character line with tabs took 6.4 and 7.7 ms, while deletion took 5.9 and 5.6 ms.
