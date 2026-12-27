# Window startup on Windows, 2026-12-27

This test launched empty Lumine windows on Windows x64 with Electron 45.8.2, the source checkout in development mode and 251 direct development links. All stage runs reported the same loaded names, 250 non-theme packages, 252 active entries including themes and no error notifications. Each process used an isolated profile with window-state persistence, update checks, startup pages and URI association changes disabled. No personal project state or initialization script was loaded.

## Revisions

The comparison started from `45611f5f25` and applied only the startup changes below to disposable source snapshots. All snapshots shared the same installed editor dependencies. This excludes simultaneous edits to project discovery, the buffer, window selection and related code from the measured changes. The live package checkouts were shared except for the packages involved in the experiment. Timecop changed from `1243826` to `1a8420f` in step 1 and Dev Live Reload from `47c8a43` to `b18767f` in step 5.

| Step | Core revision              | Change                                                                                |
| ---- | -------------------------- | ------------------------------------------------------------------------------------- |
| 0    | `45611f5f25`               | Reference                                                                             |
| 1    | `b2a0064a4e`               | Shared timing definitions and diagnostics                                             |
| 2    | `48a2786b1a`               | Native CommonJS editor bootstrap with a short-lived dependency resolver               |
| 3    | `4e5899f0e3`               | Load inline syntax, dialogs, list hosts and Markdown on demand                        |
| 4    | `1a1a85afcd`               | Asynchronous package discovery, canonical paths and CommonJS syntax checks            |
| 5    | `4238520942`               | Readiness hooks, idle Git warmup and incremental developer stylesheet observation     |
| 6    | `c667a51e5b`, `3690efe01c` | Discovery cancellation, format and close recovery checks, plus the regression command |

## Interleaved measurements

Each row reports medians of seven warmed launches in milliseconds. There were seven rounds. The first round used steps 0, 1, 6, 2, 5, 3, 4 in that order. Each subsequent round added one to each step number modulo seven, so each step occupied each position once. The step 6 check used the same reference tree with the final startup changes, including the late cancellation and format fixes. The measurement harness waited for both the window and initial package activation. All durations come from the application. Browser automation polling time is excluded.

The window time is the Timecop window load measurement. Core includes the loader and editor entry. Loading includes discovery. Activation includes asynchronous readiness, which can overlap restore. The display request uses the main process startup clock and does not measure paint. A negative change indicates a shorter window time relative to the preceding row. Component medians cannot be added to reproduce the window median.

| Step | Window | Change | Core | Loading | Discovery | Sync activation | Activation | Restore | Display request |
| ---- | -----: | -----: | ---: | ------: | --------: | --------------: | ---------: | ------: | --------------: |
| 0    |   2042 |      — |  418 |     944 |         — |             190 |        426 |       — |             924 |
| 1    |   2258 |    216 |  462 |     981 |       148 |             206 |        472 |     371 |            1159 |
| 2    |   2024 |   -234 |  317 |     929 |       155 |             206 |        474 |     394 |             799 |
| 3    |   1911 |   -113 |  261 |     923 |       149 |             206 |        481 |     395 |             741 |
| 4    |   2052 |    141 |  278 |     863 |       129 |             219 |        541 |     443 |             810 |
| 5    |   1904 |   -148 |  269 |     834 |       124 |             212 |        531 |     371 |             770 |
| 6    |   1991 |     87 |  278 |     957 |       129 |             191 |        485 |     332 |             780 |

The window median fell by 51 ms (2.5%). The median for loading the renderer core fell by 140 ms (33.5%). The number of loaded modules under the editor's src directory at the observation point went from 441 to 413. Step 6 adds safeguards as well as a command that runs outside the editor process. The observed 87 ms difference between steps 5 and 6 cannot be isolated to the command.

### Individual window measurements

| Step | Round 1 | Round 2 | Round 3 | Round 4 | Round 5 | Round 6 | Round 7 |
| ---- | ------: | ------: | ------: | ------: | ------: | ------: | ------: |
| 0    |    1961 |    2001 |    2274 |    2365 |    2319 |    1954 |    2042 |
| 1    |    2258 |    2090 |    2352 |    2456 |    2065 |    2431 |    2208 |
| 2    |    2078 |    2026 |    1864 |    2411 |    1922 |    1836 |    2024 |
| 3    |    1906 |    1837 |    1825 |    2442 |    1911 |    2358 |    1938 |
| 4    |    1877 |    1834 |    2153 |    2267 |    2253 |    1846 |    2052 |
| 5    |    1724 |    1726 |    2087 |    2081 |    1904 |    2084 |    1811 |
| 6    |    2095 |    1734 |    2213 |    2075 |    1854 |    1787 |    1991 |

## Measurements during implementation

Each implementation step was also measured immediately after the change. The first four timing columns below are medians of seven sequential launches after a warmup. These groups ran at different times under changing system load. The last column is a separate six-round interleaved comparison made before the final fixes and benchmark command. All entries are milliseconds.

| Step | Window | Core | Loading | Activation | Earlier interleaved window |
| ---- | -----: | ---: | ------: | ---------: | -------------------------: |
| 0    |   3005 |  636 |    1396 |        675 |                     2722.5 |
| 1    |   3446 |  709 |    1559 |        793 |                     2636.5 |
| 2    |   2518 |  437 |    1185 |        601 |                     2275.5 |
| 3    |   2675 |  353 |    1196 |        599 |                     2269.5 |
| 4    |   1957 |  311 |     875 |        502 |                     2093.5 |
| 5    |   2972 |  445 |    1430 |        777 |                     2448.5 |
| 6    |   1868 |  271 |     886 |        491 |                          — |

## End-to-end regression check

The new command also ran with a fresh default profile per revision, direct links to the current development checkouts and the same benchmark driver on the reference and candidate snapshots. All 263 loaded entries matched. The default profile uses different startup settings from the controlled series above. Each run group contained one profile warmup and five subsequent launches.

| Measurement     | Reference (ms) | Final (ms) | Change (ms) |
| --------------- | -------------: | ---------: | ----------: |
| Window          |           2168 |       1871 |        -297 |
| Core            |            422 |        259 |        -163 |
| Loading         |            956 |        917 |         -39 |
| Activation      |            613 |        535 |         -78 |
| Display request |            874 |        668 |        -206 |
| Editor ready    |           2498 |       2161 |        -337 |

All six checks passed at the default allowances. Renderer core loading improved in both comparisons. The full activation interval moved in opposite directions between the two experiments. The data do not establish a repeatable reduction in activation time.

## Scope and interpretation

The first window in a profile, file cache state, concurrent builds and parallel test processes all affected elapsed time. The raw series preserve that variability. These measurements do not establish cold disk performance, input latency or the cost of restoring a project. Deferred observers still need to run. In a separate idle check, all 94 package stylesheet watchers started and the pending queue emptied. The startup changes keep the native and package module identities shared across the runtime, including packaged entry points, without introducing a second bundle of editor singletons.

The harness saw a native window cleanup warning after one step 2 sample and one step 5 profile warmup. The latter exceeded the diagnostic launcher's ten-second shutdown timeout. These happened after the window measurements. The profile warmup was excluded like the other warmups. No shutdown deadline in the application was changed.

See [Window startup](window-startup.md) for phase semantics and the commands for recording and checking a new baseline.

## Follow-up on the 5 ms package threshold

Seven pairs of warmed development launches alternated which version ran first. Both versions used the same 251 development links by name and 250 loaded non-theme packages. The reference used `d8c48b764b`. The candidate applied the startup changes from `5ae47cf4d7` to that reference and used GitHub Panel `dff7af8`, Tasks `1ad4c86`, IDE `d5a83df`, Git Panel `57eea18` and Jupyter View `32af2ad`. Each version had its own profile. The launcher excluded one initial warmup per profile. Both profiles used the same disabled-package list and Timecop kept its strict greater-than-5-ms rule.

| Median across launches                      | Reference | Candidate |
| ------------------------------------------- | --------: | --------: |
| Packages over 5 ms during loading           |        33 |         4 |
| Packages over 5 ms during activation        |         4 |         4 |
| Window load (ms)                            |      2166 |      1842 |
| Full package load including discovery (ms)  |      1060 |       744 |
| Discovery including prepared resources (ms) |       138 |       209 |
| Sum of per-package loading times (ms)       |       841 |       405 |
| Initial activation batch (ms)               |       588 |       551 |

GitHub Panel loading fell from 58 to 3 ms, Tasks from 11 to 5 ms and Git Panel from 8 to 4 ms. CSS adapter activation fell from 21 to 1 ms. The package totals include service callbacks invoked by other packages. For CSS the expensive operation was loading another copy of semver inside IDE. Activation still exceeded the threshold in some launches. IDE and Jupyter View both had a 6 ms activation median.

The package counts varied with machine load. In two separate groups of twelve launches from the shared working checkouts, median loading violations fell from 15.5 to 2.5 and median activation violations rose from 2 to 5. The corresponding window medians were 1776 and 1898.5 ms. Other editor changes and concurrent workloads varied between those groups. The paired comparison isolates the source changes more closely. Neither comparison establishes a hard per-launch time bound.

## Follow-up with editing and project restoration

The [per-launch measurements](../benchmark/results/window-startup-2026-12-27.csv) cover the incremental experiments and the final comparison. Windows x64, Electron 45.8.2 and the same 251 development links were used throughout. The test froze each package's runtime sources and used the same installed dependencies. Each launch verified the same 250 non-theme package names, 252 active entries including themes, the expected text editor paths, one column-selection control, one diagnostics control and no error notifications. Startup pages, update checks, native geometry persistence and URI association changes were disabled. The disabled packages were ide-texlab, ide-tailwindcss and ide-cmake.

The reference was core `65a7def188`, IDE `4607836` and Autocomplete `59104a5`. The candidate used a copy of that core with only `abf5605900`, `2842c8b302`, `8f1d5cbdcb` and `4f52357e95` applied, plus IDE `449b008` and Autocomplete `81dc911`. Both sides used the same measurement code. The [startup benchmark](window-startup.md#reproducible-editing-workloads) provides the generated workloads and Chromium input probe. The comparison driver alternated the launch order in successive pairs per workload, reused a separate warmed profile for each version and workload, and opened the four project files only to seed the session. For project samples it launched the folder and verified that the text, Markdown, JSON and active JavaScript tabs came back. A single file was passed on the command line. The empty window had no active document.

### Combined comparison

The final series ran in a reserved interval after the concurrent full test run. Each row gives the two medians in milliseconds. The final column is the median of the individual after-minus-before differences in matched pairs. It can differ from subtracting the two medians.

| Workload | Measurement              | Pairs |  Before |   After | Paired change |
| -------- | ------------------------ | ----: | ------: | ------: | ------------: |
| Empty    | Window load              |    10 |  1576.5 |    1439 |          -155 |
| Empty    | Package loading          |    10 |     633 |     551 |           -97 |
| Empty    | Restore                  |    10 |   325.5 |   290.5 |           -52 |
| File     | Window load              |    10 |  1519.5 |    1341 |        -137.5 |
| File     | Package loading          |    10 |     629 |     556 |         -79.5 |
| File     | Launch to confirmed edit |    10 | 2468.58 | 2337.10 |       -136.32 |
| File     | Input to confirmation    |    10 |   46.87 |   48.23 |         +0.92 |
| Project  | Window load              |    11 |    1952 |    1791 |          -161 |
| Project  | Discovery                |    11 |     179 |     183 |           +10 |
| Project  | Package loading          |    11 |     622 |     551 |           -78 |
| Project  | Synchronous activation   |    11 |     156 |     152 |            -4 |
| Project  | Full activation          |    11 |     510 |     461 |           -76 |
| Project  | Restore                  |    11 |     613 |     586 |           -59 |
| Project  | Launch to confirmed edit |    11 | 2470.18 | 2387.19 |       -123.12 |
| Project  | Input to confirmation    |    11 |   40.37 |   45.60 |         +6.55 |

Window load improved in 30 of 31 pairs, and the first edit was confirmed sooner in 20 of 21 pairs with a document. Input to confirmation includes protocol and scheduling latency. Its median increased in both workloads. The project window P95 fell from 2150 to 1936 ms. At these sample sizes the nearest-rank P95 is the maximum. These samples do not demonstrate a consistent improvement in input latency or physical paint time.

Across 31 launches per version, package loading overruns dropped from 14 to 1 and activation overruns increased from 11 to 13. The number of launches with no overruns rose from 19 to 22. IDE went from four launches over 5 ms in either phase to zero. The project scenario still had one loading overrun (Git Center) and seven activation overruns (Status Bar three times, Git Panel, Jupyter REPL, Jupyter View and Tasks once each). Four activation overruns occurred together in project pair 8. The stylesheet count, order, scope and source lengths matched across all 31 pairs.

### Incremental experiments

The benchmark commits were `6118cc2c27` and `d497072587`. A separate eight-pair project probe timed the first `beforeinput` event through the buffer change. Its median was 10.15 ms before and 9.15 ms after. The confirmation request alone took 31.02 and 31.10 ms respectively. The diagnostic series ran under variable load, with median host CPU utilization of 71% before and 61.5% after. One earlier attempt timed out at full CPU before any sample completed. This probe cannot establish a one-millisecond speedup. It illustrates why driver confirmation latency should be interpreted separately from buffer work.

The CSV keeps the original launch order. Pair zero identifies profile preparation and is excluded from all medians. Match records by stage, scenario and positive pair number. The CPU column is approximate host utilization during startup. The individual experiments ran alongside varying workloads and their deltas cannot be summed. Only the combined comparison used the reserved time interval.

The final `input-probe` rows contain the two extra renderer and driver intervals. Empty CSV fields indicate unavailable measurements. The original profiles, absolute paths and application logs are omitted.

| Stage                       | Change and observation                                                                                                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| providers                   | Enabled per-feature IDE startup and delayed the inline edit runtime. IDE activation exceeded 5 ms in eight of 18 launches before and five after.                                                |
| routes-disturbed            | A concurrent test formatted a large object graph during the series. All eight pairs are retained for diagnosis and excluded from the reported route comparison.                                 |
| routes                      | Repeated all eight pairs with one validated initial publication. Paired median package loading fell by 56 ms for an empty window and 60 ms for the project.                                     |
| bootstrap, bootstrap-repeat | Shared the discovery index during bootstrap, refilled bounded read slots and reused positive CommonJS wrapper checks. Loading improved in 16 of 22 pairs with a paired median change of -55 ms. |
| contents-experiment         | Reading full grammar and settings definitions during discovery increased project launch-to-edit time in the paired comparison. This variant was discarded.                                      |
| resource-paths              | Enumerated only definition paths so reads could overlap bootstrap. Project restore fell by 11.5 ms in the median pair, with a small sample of four pairs.                                       |
| styles                      | Reused fresh package CSS at the first theme switch, preserving cascade order. Project restore fell by 45 ms in the median pair. Later theme changes still reread package CSS.                   |
| combined                    | Compared the reference and the retained changes directly. All 31 warm pairs are included above.                                                                                                 |

## Repeated module scans and development links

The [next series of paired measurements](../benchmark/results/startup-discovery-2026-12-27.csv) covers two additional optimizations. During initial registration, `5b1e98bc7c` indexes the directories of modules in the CommonJS cache. A root that could own a preload still runs the full adoption logic. Modules loaded during registration update the index, and the index is discarded on exit, including a failed startup. During discovery, `7017c4aaf4` uses native path resolution for an unchanged path or an exact direct link. Ambiguous spellings and indirect links fall back to the CommonJS path walk.

The first four stages used isolated copies of core `861189b789` and package runtime sources while the shared dependencies were being updated. Each pair used the same copies of its dependencies. The preload index reduced the loading interval in 17 of 18 pairs, by 48.5 ms in the median pair. Two experiments against that version were discarded. Reusing an individual CommonJS resolution during the next loader call reached only two matches per launch, and starting resource reads before the full set of manifests was known did not consistently improve startup. Adding the direct-link lookup to the index reduced discovery in 12 of 12 pairs, by 23 ms in the median pair.

### Results after updating dependencies

The combined series used core `e3dbe711ab` before and `7017c4aaf4` after, with the same rebuilt dependencies and actual development links. Do not compare the absolute times with the earlier series, which used a different dependency snapshot and different machine loads. The same Windows machine and Electron 45.8.2 ran both sides. The benchmark used separate isolated profiles, alternated order on each successive pair per scenario and took an exclusive measurement slot. Pair zero prepared each profile. The reported medians below use nine warm pairs per scenario.

| Median time in ms                   | Empty before | Empty after | File before | File after | Project before | Project after |
| ----------------------------------- | -----------: | ----------: | ----------: | ---------: | -------------: | ------------: |
| Discovery                           |          180 |         160 |         179 |        166 |            184 |           161 |
| Package loading including discovery |          509 |         463 |         508 |        472 |            521 |           462 |
| Synchronous activation              |          143 |         143 |         142 |        140 |            142 |           141 |
| Restore                             |          249 |         249 |         171 |        168 |            530 |           535 |
| Window load                         |         1288 |        1263 |        1257 |       1201 |           1665 |          1596 |
| Launch to confirmed edit            |            — |           — |     2112.31 |    2052.40 |        2136.71 |       2075.81 |
| Browser input to buffer change      |            — |           — |         9.0 |        7.8 |            7.5 |           7.2 |

Loading improved in 26 of 27 pairs and window load in 21. Their median paired reductions were 45 and 46 ms respectively. The first edit was confirmed sooner in 14 of 18 pairs with a document. The median paired change in restore time was zero. In the first warm project pair the new version took 21.4 ms from browser input to buffer change, the largest value in that series. A sample of nine gives a nearest-rank P95 equal to the maximum.

Each combined run verified the same 250 non-theme package names, 252 active entries including themes, expected document paths and both status controls. Stylesheet order, scope and lengths matched within every pair. Both versions recorded three overruns across 27 launches and 24 launches with none. The new version had zero loading overruns and three 6 ms activations, Jupyter View during file pair 5 and empty pair 6, and Status Bar during empty pair 9. Both versions had zero overruns in all nine restored project pairs.

## Project restore and packages above five milliseconds

The [per-launch data](../benchmark/results/startup-restore-2026-12-27.csv) cover four startup changes and a compatibility check. The Windows host ran Electron 45.8.2 with isolated profiles, source snapshots and the same dependencies. We froze the runtime files of the development packages for these comparisons. Each launch loaded the same 250 non-theme packages, with 252 active entries including themes. The profile disabled `ide-texlab`, `ide-tailwindcss` and `ide-cmake`. No test edited a user document.

| Version | Change from the previous version                                                                                                                |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| v0      | Core `8b0b10f38b`, Navigation Panel `dac4289`, More Icons `a72bfb6`                                                                             |
| v1      | Navigation Panel `440833f` tracks headings without constructing a closed panel and preserves an existing editor subscription during activation. |
| v2      | Navigation Panel `be46060` renders both views with Etch directly, avoiding the first JSX compilation.                                           |
| v3      | More Icons `c99aee1` skips rules with an incompatible literal suffix while keeping the original expressions, path precedence and table order.   |
| v4      | Core `39e424e60b` adds the CommonJS check below. Only this patch was applied to the v0 core snapshot.                                           |
| v5      | Navigation Panel `6a51ef9` names the replacement JavaScript files explicitly. Core `6f72913263` refreshes relative lookups on unload.           |

Each pair ran in an exclusive measurement slot with the order alternating between pairs. Pair zero prepared each scenario and is excluded from all medians. Each `fresh` file launch and each `cold` panel launch used a new profile with no previous window, compiler cache or module checks. The OS file cache was left alone. All other measured launches reused their scenario's profile in a new process. The project reopens `notes.txt`, `overview.md`, `sample.json` and `calculator.js` from the folder alone. The `cold` panel scenario opens these files in the new profile and then requests the panel. The edit probe checks the document, inserts a character through Chromium, verifies the changed text and undoes the edit.

To check one revision from the editor repository, use the same package set for every run. The project command seeds once and restores nine times. For each fresh file trial, launch the command separately with `--scenario file --runs 1`.

```powershell
node script/drive.js benchmark --dev --packages-dev "$HOME/.lumine/packages-dev" --scenario project --runs 10 --disable-package ide-texlab --disable-package ide-tailwindcss --disable-package ide-cmake --package-threshold 5
```

### Costs outside package activation

A renderer profile traced work during workspace restoration to the first text editor hook and tab icons. Timing the package's activation alone misses both. The eight `nav-panel` pairs reduced median workspace deserialization from 223 to 191.5 ms. Restore improved in every pair, by 37 ms in the median pair. The first open of the panel then had to compile JSX. The first call took 306.5 ms in the setup launch, prompting the second change. In the warm pairs the median synchronous call to open the panel increased from 12.85 to 25.15 ms.

The `nav-native` series measured the synchronous first call to open the panel after the editor was ready. In five fresh profiles per version, the median fell from 260.7 to 25.1 ms. The second animation frame arrived after 281 and 39.2 ms respectively. In five warm pairs, opening took 24.5 and 23.5 ms. A separate five pairs restored an open panel with 350 headings. Both versions mounted 63 rows. Workspace deserialization fell from 235 to 217 ms and restore from 531 to 511 ms. Launch to confirmed edit rose from 2125.5 to 2149.1 ms in that scenario.

The [icon matcher measurements](../benchmark/results/startup-icons-2026-12-27.csv) used 12 alternating pairs of fresh Node.js 24.24 processes. Loading the table and matching the four tab names fell from 39.71 to 29.67 ms. The next 2000 distinct paths took 227.34 and 113.16 ms, with identical rule selections in all runs. The index itself added about 1 ms at module load. In eight Electron pairs (`icons`), restore improved in six, by 5.5 ms in the median pair. Launch to confirmed edit improved in four. All four tab icons kept the same classes. A separate comparison across the package sources found identical matches for 11,726 paths and name variants and 93 directory names.

### Fresh profiles

When an untyped JavaScript file contained the string `using`, even in a comment or a background tip, the loader always performed a full syntax analysis. V8 now checks that source as an unwrapped script as well as a CommonJS function body before caching a positive result. Neither check runs the module. Top-level resource declarations, wrapper parameter conflicts and script-incompatible returns still go through full analysis. Of 100 JavaScript sources containing `using` in the sampled packages, 92 passed the native checks. All 92 also parsed as scripts with the existing parser. The other eight went through full analysis. The audit covered `lib` and `src` and skipped two files larger than 500,000 bytes.

The `wrapper` series held the packages fixed at v3 for both sides. Opening a single file in eight fresh profile pairs reduced the median count of full syntax analyses from 38 to zero. Package loading fell from 575 to 512.5 ms, window time from 1366 to 1271.5 ms and launch to confirmed edit from 2245.68 to 2081.88 ms. All eight pairs improved on each of those three durations. Loading exceeded 5 ms on 69 occasions before and once after, when `ide` took 6 ms in pair 5. No activations exceeded the threshold.

| Repeated loading overruns | Pairs over 5 ms before | Median before (ms) | Median after (ms) | Maximum after (ms) |
| ------------------------- | ---------------------: | -----------------: | ----------------: | -----------------: |
| `local-1`                 |                      8 |                 14 |               1.5 |                  2 |
| `diff-view`               |                      8 |                 11 |                 4 |                  4 |
| `code-format`             |                      8 |                  7 |                 3 |                  3 |
| `symbol`                  |                      8 |                  7 |                 4 |                  4 |
| `tabs`                    |                      8 |                  7 |                 3 |                  4 |
| `jupyter-repl`            |                      8 |                  6 |                 4 |                  4 |
| `git-panel`               |                      7 |                  6 |               3.5 |                  5 |
| `search-panel`            |                      7 |                  6 |                 3 |                  3 |
| `color-inline`            |                      6 |                  6 |                 2 |                  2 |

The warm project already had cached analyses. Its median restore stayed at 486.5 ms, and window time rose from 1556.5 to 1569.5 ms. Pair 1 recorded a 6 ms `snippets` load after the change. The remaining seven project launches had no overruns.

### Direct comparison

The `combined` and `controls` stages compare v0 directly to v4. Durations are medians in milliseconds. The final two columns count individual package overruns across all measured launches.

| Scenario                | Pairs | Package loading | Synchronous activation |   Restore |      Window |    Launch to edit | Input to buffer | Loading over 5 ms | Activation over 5 ms |
| ----------------------- | ----: | --------------: | ---------------------: | --------: | ----------: | ----------------: | --------------: | ----------------: | -------------------: |
| File in a fresh profile |     9 |       568 → 512 |              148 → 146 | 181 → 188 | 1329 → 1271 | 2421.18 → 2088.82 |         8 → 8.2 |            74 → 1 |                0 → 0 |
| Empty window            |     7 |       463 → 458 |              142 → 140 | 241 → 239 | 1244 → 1231 |                 — |               — |             0 → 0 |                0 → 0 |
| File in a warm profile  |     7 |       463 → 461 |              141 → 140 | 168 → 164 | 1172 → 1170 | 1997.03 → 1958.71 |         7.9 → 9 |             0 → 0 |                0 → 0 |
| Restored project        |     9 |       470 → 463 |              142 → 140 | 526 → 488 | 1600 → 1561 | 2051.17 → 2040.06 |       7.2 → 7.1 |             0 → 0 |                0 → 0 |

With a fresh profile, all nine pairs reached the first confirmed edit sooner. The median paired reduction was 330.64 ms. This includes opening the command-line file after the initial window load. Only `diff-view` took longer than 5 ms to load in the new version, at 6 ms in pair 3. Restoring a project improved in eight of nine pairs. The median reduction per pair was 30 ms for restore, 34 ms for the window and 21.35 ms for launch to confirmed edit. Workspace deserialization improved in all nine pairs, from a median of 223 to 190 ms. Neither version exceeded 5 ms for any package in those project launches. Across all 32 measured launches of v4 in this direct comparison, Status Bar took at most 2 ms to load and 4 ms to activate. Spell Check took at most 1 ms in either phase.

There were no overruns in the seven empty and seven warm file pairs. For a single file the first confirmed edit arrived earlier in all seven pairs, while the median interval from browser input to buffer change increased from 7.9 to 9 ms. For the restored project the slowest input confirmation took 100.8 ms including browser dispatch and the automation round trip. The maximum measured inside the renderer for the updated project scenario was 7.3 ms.

For every measured launch, `slow_loading_ms` and `slow_activation_ms` identify each package over 5 ms by name and duration. The stage, version, scenario and pair columns locate the launch. The loading field includes main module evaluation and initialization. `local-1` denotes a private development package. Setup rows retain counts only. Times for the package batch and restore overlap.

### Updating an open window

A live update from JSX to JavaScript reproduced a lookup of the deleted `navi-tree.jsx` in the same window. We verified the corrected update on core `e3dbe711ab` and on the patched loader. The package names the new files explicitly so that an already running editor can load them. On unload the loader also separates old relative resolutions from those of the new package. Callbacks that own a previous generation keep their original module instances while public lookups resolve the replacement files.

The `update` stage compared v4 and v5 in five project pairs with a closed panel and five with a saved panel. No package exceeded 5 ms in either phase. The median paired change in restore time was +1 ms with the panel closed and −12 ms with it already open. After the first edit in the closed-panel runs, the test opened and closed the panel, unloaded its package, activated it again and opened a new tree. Median deactivation and unload increased from 17.8 to 20.9 ms. The full sequence from deactivation to reopening increased from 59.7 to 63.9 ms. This additional cost applies to replacing the package in a running window.

### Final run on all five changes

The `final` stage compares v0 with v5 in another six pairs per scenario. Each column gives the reference and the updated version in that order. The last two columns count individual overruns. Earlier stage medians come from separate samples.

| Scenario                | Pairs | Package loading | Synchronous activation |     Restore |          Window |    Launch to edit | Input to buffer | Loading over 5 ms | Activation over 5 ms |
| ----------------------- | ----: | --------------: | ---------------------: | ----------: | --------------: | ----------------: | --------------: | ----------------: | -------------------: |
| File in a fresh profile |     6 |   580.5 → 518.5 |            149 → 148.5 | 201 → 192.5 | 1347.5 → 1274.5 | 2437.84 → 2079.29 |     7.85 → 9.35 |            56 → 1 |                3 → 2 |
| Empty window            |     6 |     485 → 475.5 |              147 → 144 | 255 → 243.5 |     1290 → 1262 |                 — |               — |             0 → 0 |                1 → 0 |
| File in a warm profile  |     6 |     478 → 481.5 |          142.5 → 144.5 |   170 → 169 |   1185.5 → 1192 | 2074.59 → 2042.67 |      8.65 → 8.1 |             0 → 0 |                1 → 0 |
| Restored project        |     6 |       472 → 471 |            143 → 142.5 | 515.5 → 488 |     1605 → 1569 | 2090.12 → 2076.94 |     7.15 → 7.25 |             0 → 0 |                0 → 0 |

The updated editor recorded three overruns across 24 measured launches. All occurred in fresh profiles. Image Editor took 6 ms to load in pair 3. Git Panel and IDE each took 6 ms to activate in pair 4. In all 24 launches Status Bar took at most 2 ms to load and 4 ms to activate. Spell Check took at most 2 ms to load and 1 ms to activate. Both versions stayed within the package budget in all six restored project pairs.

Workspace deserialization improved in every project pair, from a median of 221 to 191.5 ms. Restore improved in five pairs, with a median paired reduction of 23.5 ms. Launch to confirmed edit improved in only two of six project pairs, so this sample does not establish a first-edit gain for restored projects.

First edit arrived earlier in all six fresh profile pairs. Most of the saving preceded input. The interval from browser input to the buffer rose from 7.85 to 9.35 ms. In warm single-file launches the median window time rose by 6.5 ms while the median launch to edit fell by 31.92 ms. Small changes of this size varied between series.
