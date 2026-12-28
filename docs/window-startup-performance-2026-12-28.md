# JSON asset loading at startup on Windows, 2026-12-28

The [paired measurements](../benchmark/results/startup-json-2026-12-28.csv) compare Season `de43febbfbf70a0d1960afc502c4b7d4dd833ef7` with `3b8be8629575352f17bd0d37f5790a0a67e1b312` on core `4ee5796739a23e8ccd0695b110859110581dfbe2`. The updated reader tries native JSON parsing for ordinary files. The existing JSONC parser still handles comments, trailing commas, error locations, duplicate validation and inputs containing a literal `__proto__` or Unicode escapes. CSON parsing and caching are unchanged.

## Measurements

**Keep the current Season pin.** Native JSON reduced parser time consistently, but the window measurements did not establish a startup improvement. Across 81 measured launches per side, the number of package phases over 5 ms rose from 63 to 91. At least one package exceeded the limit in 16 launches before and 24 after. These counts describe the samples and do not establish that the reader caused the extra overruns. Local commit `ec9d4ba281e215e6bfad642ae8b3ad496b8bae5e` restored the exact tree of the installed revision. The experiment was never pinned.

| Scenario                | Discovery |   Loading |   Restore |      Window |    Launch to edit | Input to buffer | Loads over 5 ms | Activations over 5 ms |
| ----------------------- | --------: | --------: | --------: | ----------: | ----------------: | --------------: | --------------: | --------------------: |
| Restored project        | 160 → 160 | 478 → 483 | 517 → 518 | 1658 → 1639 | 2138.75 → 2124.63 |       7.6 → 7.2 |           1 → 4 |                4 → 10 |
| File in a fresh profile | 161 → 160 | 525 → 531 | 207 → 209 | 1365 → 1367 | 2182.66 → 2189.38 |       9.2 → 9.3 |         37 → 25 |                9 → 10 |
| Empty window            | 160 → 161 | 474 → 475 | 260 → 253 | 1313 → 1310 |                 — |               — |          4 → 18 |                8 → 24 |

Durations are medians in milliseconds, before → after. The last two columns count individual package overruns in 27 measured launches per version for each scenario. The CSV records each overrun as a package name and time in the appropriate column. Loading includes discovery. Restore overlaps asynchronous activation.

Project window time improved in 12 of 27 pairs. Although the group median fell, the median paired change was +4 ms. The median paired change in restore time was zero. One package can count twice if it exceeds the budget in both phases. Every affected package, phase, duration and launch number is in the CSV.

The main table includes all measured pairs. During the `reverse` series host CPU usage reached 77%. We repeated that complete series as `recheck`, but some launches then reached 100%. The cause of the spikes was not established. We added a final `control` run and defined a second comparison before that run. It includes a pair only if average CPU utilization was below 50% in both launches, regardless of timings. The same rule is applied to all four series. This is a sensitivity check, since the editor contributes to host CPU load.

| Below 50% CPU           | Pairs |   Discovery |       Loading |       Restore |        Window |    Launch to edit | Input to buffer | Loads over 5 ms | Activations over 5 ms |
| ----------------------- | ----: | ----------: | ------------: | ------------: | ------------: | ----------------: | --------------: | --------------: | --------------------: |
| Restored project        |    21 |   160 → 158 |     471 → 473 |     509 → 512 |   1645 → 1624 | 2124.11 → 2084.25 |       7.3 → 7.2 |           0 → 1 |                 2 → 5 |
| File in a fresh profile |    22 | 160 → 159.5 | 523.5 → 527.5 | 203.5 → 206.5 | 1358.5 → 1359 | 2174.49 → 2145.06 |       8.8 → 8.9 |           3 → 4 |                 1 → 2 |
| Empty window            |    19 |   158 → 157 |     469 → 472 |     256 → 251 |   1298 → 1299 |                 — |               — |           0 → 1 |                 0 → 1 |

The CPU rule retained 62 of 81 pairs. Six package phases exceeded 5 ms before and 14 after, across five and ten affected launches respectively. In the 21 retained project pairs, window time improved in nine. The median paired change remained +4 ms for the window and zero for restore.

## Isolating parser work

In five separate pairs of project launches (`timed`), timers inside the renderer measured only the reader's parsing function, including its lazy imports. Each launch parsed 125 menu files, 93 keymaps, 121 grammar definitions and 77 settings files. The combined time fell in all five pairs, with a median paired reduction of 6.2 ms. Menu and settings reads accounted for most of the saving. Keymaps still request duplicate checking. Lazy JSONC initialization can fall on a different file when earlier files use native parsing.

| Median time in ms |         Menus |       Keymaps |     Grammars |    Settings |         Total |
| ----------------- | ------------: | ------------: | -----------: | ----------: | ------------: |
| Renderer parsing  |     9.7 → 3.6 |   13.1 → 15.5 |    2.7 → 3.5 |   4.8 → 1.4 |     30 → 22.7 |
| Asset read        | 24.46 → 11.05 | 10.75 → 18.39 | 12.04 → 11.6 | 9.37 → 6.25 | 56.94 → 48.03 |

The `assets` rows measure synchronous reading and parsing in fresh Node.js 24.24 processes, with the same four kinds of resource in the same order. This corpus covers 123 menus, 91 keymaps, 121 grammar definitions and 77 settings files from the package snapshots. The renderer also reads two core menus and two core keymaps. All 412 returned equivalent results. Total read time fell in all 12 pairs, with a median paired reduction of 9.28 ms. Group medians need not sum to the median total.

## Scope and controls

Each side ran Electron 45.8.2 in development mode with an isolated home, 251 frozen development packages, 250 non-theme packages loaded and 252 active entries including themes. The profile disabled `ide-texlab`, `ide-tailwindcss` and `ide-cmake`. The project restored four saved tabs from its folder. A fresh file trial used a new home each time. The empty window and project reused a separate profile per side and series. The edit probe inserted a character through Chromium, checked the text and undid the edit. Pair zero prepared each scenario and is excluded from all summaries. The host utilization column uses rounded CPU counter deltas across the launch and shutdown of each process. The first three series (`verified`, `reverse` and `recheck`) used seven measured pairs per scenario and `control` used six. The order alternated between pairs. All ran in exclusive measurement slots. The `timed` series measured the parser separately and is excluded from window comparisons.

Only the isolated core copies selected the experimental reader. Both used the same temporary resolution rule for the renderer entry and local npm links under the source and test roots. The runner verified the actual dependency of `inventory.js` in every measured window. An initial probe failed to verify the selected copy. Those trials were excluded. The renderer test suite also needed its imports to resolve to the same module as the grammar registry. After that correction all 419 integration tests and an additional identity check passed. Independent package imports such as Snippets and Project List kept their own installed dependencies. These results do not assume that changing a sibling library updates the editor or its packages without installing new pins.

## Repeating a startup check

The standard runner now includes per-launch host CPU utilization in the text output and in `samples[].hostCpuPercent` for JSON and recorded baselines. It takes the counters just before launch and after collecting the window measurements, excluding shutdown. Unavailable or inconsistent counters yield `null` in JSON and `n/a` in text. This field is diagnostic only. It never removes a sample or changes the existing regression limits.

```powershell
node script/drive.js benchmark --dev --packages-dev "$HOME/.lumine/packages-dev" --scenario project --runs 8 --disable-package ide-texlab --disable-package ide-tailwindcss --disable-package ide-cmake --package-threshold 5
```

This command checks the installed reader in one checkout. Reproducing the experiment also requires separate installations with the two library revisions listed above.
