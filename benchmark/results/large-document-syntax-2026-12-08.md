# Large JavaScript document baseline — 2026-12-08

The [syntax benchmark](../large-document-benchmark.md#tree-sitter-on-a-large-javascript-file) ran three times per mode in fresh normal Electron processes with isolated profiles. All six runs opened the same UTF-8 file of 46,315,940 bytes (44.17 MiB) and 88,001 lines. The file SHA-256 was `82fba0c523f0fbfa2d5d89992f311715ee8e43fc45054b64d18277dd5ab94622`. Each run verified the exact decoded text against the file and restored the original snapshot after edits.

The baseline used the clean source snapshot of `7914b963ec9acc215ee0eb42048ac41f377b8aa0`, before the change to syntax admission. Its recorded source SHA-256 was `fbaf304660c898773e75d5b077795ca7e755379c4e2edab6e99cc92fe30285e4`. At that revision `auto` reached the 40 MiB limit and selected None. `enabled` set the limit to zero in its isolated profile. Its worker reported an error-free, full-length syntax tree and used `source.js` and `source.regexp`. The two bundled grammar pins were `language-javascript@7d3b7470ce6ee19b5192bb7345eae5d67e558ede` and `language-regex@cc82a13a86bc256949f1da8db3f6bb87b9ad75e3`. Both modes used 55 active packages.

Windows 11 Pro x64 build 26300, Intel Core i9-10900K with 20 logical processors and 63.92 GiB RAM. Host Node 24.22.1, Electron 45.6.1, Chromium 156.0.8078.129 and renderer Node 24.23.0. The native window target was 1280 × 900. Editor viewports were 910 × 802 CSS pixels for None and 910 × 774 for Tree-sitter at DPR 1. Both used the default 14 px Fira Code font stack, no soft wrap and large-document projection. The operating-system file cache was left in place.

## Opening

| Milestone from open            |    None median (range) | JavaScript worker median (range) |
| ------------------------------ | ---------------------: | -------------------------------: |
| First visible text             | 483.2 ms (460.7–514.9) |           453.7 ms (428.1–509.5) |
| First visible JavaScript color |                      — |     5,386.5 ms (5,277.8–7,910.8) |
| Grammar settlement             |                      — |     5,396.2 ms (5,286.8–7,925.5) |
| Renderer long task             |       331 ms (309–351) |                 314 ms (289–327) |

Each opening had one long task. The first frame showed text several seconds before the worker delivered useful colors. The first-text ranges overlap across the modes.

## Editing and folds

The benchmark ran three edits at each of the beginning, middle and end of the file in each process. Edit timings pool 27 samples per mode. Each fold operation pools nine samples per mode. Values are median / nearest-rank p95 in milliseconds.

| Visible result                     |        None | JavaScript worker |
| ---------------------------------- | ----------: | ----------------: |
| Edited text                        |  9.0 / 11.1 |     727.4 / 872.7 |
| Current syntax color after edit    |           — | 1,464.8 / 1,800.8 |
| Worker settled after edit          |           — | 1,458.2 / 1,794.2 |
| Inner fold                         | 11.1 / 20.8 |       18.9 / 25.9 |
| Outer fold                         |  8.9 / 16.9 |       15.4 / 26.9 |
| Unfold outer, leaving inner folded |  8.5 / 22.3 |       10.4 / 17.0 |
| Unfold inner                       |  8.0 / 12.1 |       10.0 / 17.4 |

With the worker enabled, inserting the second slash took a median of 745.0 ms to visible text and 1,499.0 ms to the comment color. Backspace took 8.3 ms to visible text and 750.7 ms to restored numeric color. The worker-mode median dispatch time pooled across edits was 1.8 ms and the median time to change the buffer was 723.4 ms. Long-task monitoring observed no entries during the edit or fold samples in either mode.

## Memory

| Median checkpoint                                         |      None | JavaScript worker |
| --------------------------------------------------------- | --------: | ----------------: |
| Renderer process RSS before open                          | 233.1 MiB |         232.8 MiB |
| Renderer process RSS after each mode's opening milestones | 401.2 MiB |         568.8 MiB |
| Renderer process RSS after the edit and fold sequences    | 335.8 MiB |         555.4 MiB |
| Worker isolate heap used after the sequences              |         — |          74.7 MiB |
| Peak allocated worker WASM capacity                       |         — |          55.4 MiB |

RSS values are checkpoint samples of the renderer process. WASM capacity is shared allocated capacity. The timings apply to this generated JavaScript shape with repeated nested blocks and sparse regex injections. The edit samples wait for each prior result before issuing the next input. The first visible frame observes the expected DOM state.
