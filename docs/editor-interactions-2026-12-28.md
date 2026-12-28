# Editor interaction measurements on 2026-12-28

The [interaction benchmark](editor-interactions.md) drives a visible editor window through the Chrome DevTools Protocol. The results here describe one Windows machine with Electron 45.8.2, Node 24.24.0, a 1024 × 1402 window at scale 1, the Aura Day UI and syntax themes and a 120 Hz display. The idle interval between animation callbacks was 8.3 ms. Both versions loaded 252 active packages, including development packages and language services. Each run checked focus and the loaded package paths. No timings are CI thresholds.

## Comparing development environments

The original editor was `ca9b038d6e` and the updated editor was `a66205ecc5`. The comparison includes CSS, grammar rules and package observers alongside editor changes. Both versions used the same installed library dependencies. Development links selected the package sources listed below. The comparison used the same files, settings, viewport, wrapping and input sequences in A B B A order. Each variant contributed two runs. Percentiles use the pooled samples for each gesture. The number of callbacks depends on stalls and Chromium can combine device events.

A separate diagnostic used a generated 12000-line JavaScript document. Each line declared a numbered object with a name, line number and an array of eight numbers. Soft wrapping produced 23000 screen rows in the 645 × 1272 editing area. Each gesture started at the middle of the file, with 35 inputs at 20 ms intervals. The wheel moved down for 25 pulses and up for 10 at 100 CSS pixels per pulse. Each cell gives the median / p95 / maximum in milliseconds.

| Gesture                                 | Original             | Updated           |
| --------------------------------------- | -------------------- | ----------------- |
| Wheel                                   | 8.3 / 91.6 / 125.0   | 8.4 / 16.7 / 16.9 |
| Wheel with the left button held still   | 8.3 / 91.6 / 91.8    | 8.3 / 8.4 / 16.7  |
| Move the held pointer once, then scroll | 50.1 / 175.3 / 191.6 | 8.3 / 8.4 / 8.6   |
| Move the held pointer with every pulse  | 91.8 / 225.1 / 225.1 | 8.3 / 8.4 / 8.5   |
| Select across visible lines             | 41.6 / 83.4 / 291.6  | 8.3 / 8.5 / 16.7  |

These intervals measure renderer callbacks during the gesture. The original held click left the selection head at the press point. The updated selection reached the row and column under the pointer during the gesture and after release. For ordinary wheel motion Chromium can advance the scroll timeline independently of renderer callbacks. Renderer intervals alone cannot establish when pixels reached the display.

The typing diagnostic inserted 35 characters, including spaces, at column 7. Each input was timed from the trusted `textInput` event to a visible line layout containing the published edit. All 35 inputs had to reach the view and reverting the checkpoint had to restore the full source. The median / p95 / maximum in the same JavaScript document was 87.0 / 101.4 / 106.4 ms originally and 6.6 / 10.4 / 17.1 ms after the changes. In a separate generated JavaScript file with 12008 rows and templates it was 524.5 / 946.5 / 990.1 ms originally and 6.2 / 9.1 / 10.0 ms after the changes. This second case illustrates why a frame metric alone can miss input waiting for indentation.

## What changed

Styles from closed panels still participated in Chromium's style invalidation. Broad sibling selectors and rules combining `:has()` with generic elements made a local editor change affect thousands of syntax spans. The package styles now target the controls that actually need them. The editor keeps changing scroll dimensions on the track and clip and [retains unaffected rows](../src/editor/view/rendering/line-tiles.js) across edits.

The [mouse handler](../src/editor/view/input/mouse-selection.js) remembers the press even if no pointer movement arrives. During a held wheel gesture the editor advances the text and the selection head in the same animation frame. A pending movement is applied on release. Ordinary wheel scrolling can still use the native timeline.

The [typing context](../src/syntax/analysis/typing-context.js) lets a grammar certify simple input between syntax publications. A delimiter can change which language owns a later row. In that case the editor can keep a proof for one row and discard the remaining ranges. Dedent triggers, uncertain syntax and changes made by insertion observers still need validation.

### Following the pointer during reversals

A follow-up on Windows at a measured 6.1 ms cadence compared `86e770d454` and the revised drag path in a development window with 252 packages. Thirty trusted pulses of 100 CSS pixels arrived at a requested spacing of 25 ms. The final nine reversed the direction. Each row describes a single gesture on the same 12461-line Python document. Displacement starts just before the first wheel event, excluding the initial drag to the edge. Positive values move down.

| Gesture                     | Requested | Before | Updated |
| --------------------------- | --------: | -----: | ------: |
| Ordinary wheel              |      1200 | 1200.5 |  1200.5 |
| Held at the press position  |      1200 | 1019.1 |  1200.5 |
| Held after one move         |      1200 |  997.8 |  1200.5 |
| Moving with each pulse      |      1200 | 1070.3 |  1200.5 |
| Held near the lower edge    |     -1200 |  678.0 | -1199.7 |
| Moving along the lower edge |     -1200 |  738.0 | -1199.9 |

The two edge gestures interrupted an active glide 29 and 30 times, respectively. Neither interrupted a glide after the change. The editor now keeps eligible wheel input on the native scroll timeline during a press. It extends the selection after both axes advance and reads the last pending offset on release. Explicit scrolling takes precedence over drag autoscroll, which uses elapsed time to keep the same target speed across refresh rates.

A separate geometry check found a fixed completion popup following the previous wheel position. The error changed sign on reversal and persisted after a 20 or 85 pixel pulse. Computing the anchor from the stationary viewport and the rounded editor offsets removed the lag. The [interaction benchmark](editor-interactions.md) checks the popup after scrolling in each direction before measuring typing.

## Native wheel and presentation

A follow-up on `5fc99ad7fd` collected Chromium `Display::FrameDisplayed` events across ordinary and held-button wheel gestures. It used the 480-row JavaScript, Python and SOFiSTiK fixtures, the 12000-row JavaScript and Python fixtures and a 43038-row IPython file. Each sequence sent 26 downward and 10 upward pulses at 20 ms intervals. Across these twelve gestures the p95 interval between reported presentations was 8.37–16.68 ms. No pipeline report flagged missing content. Some reports did record dropped frames. For ordinary scrolling in the small JavaScript file the longest callback gap was 25.1 ms and the longest presentation gap was 16.72 ms. These events describe Chromium's compositor, with no direct measurement of the physical panel.

An untraced A B B A comparison switched between native and renderer wheel motion in the same window. In the 480-row JavaScript document, native scrolling used 283 ms of renderer task time in each trial. Renderer-driven scrolling used 456 and 394 ms. The p95 time from scheduled input to protocol acknowledgement was 26.3–26.5 ms with native scrolling and 35.0–39.9 ms with renderer scrolling. Renderer callbacks were more regular on the latter path, but the reversal also cut short part of the unfinished motion. The editor keeps native scrolling for eligible ordinary gestures and takes over when selection hit testing needs the same frame.

## Keyboard scrolling

`editor:scroll-up` and `editor:scroll-down` use the shared [page motion](../src/ui/scroll/page-scroll.js) through the [editor keyboard controller](../src/ui/scroll/keyboard-scroll.js). They use the logical editor position, including on documents too tall for the native track. The measured normal step was 318 px over 150 ms, a quarter of the editor height. The precise step was 79.5 px. Seven quick taps in the same direction travelled 2226 px.

Four documents covered direct dispatch, up and down taps, holds, a reversed direction, an existing selection, consecutive taps and precise gestures. Across 80 gestures per version the median / p95 / maximum callback interval changed from 8.3 / 16.7 / 74.8 ms to 8.3 / 8.4 / 50.0 ms. At the measured cadence the estimate of missed callbacks changed from 1404 across 8467 intervals to 5 across 9820. The visible lines remained mounted and the selection range stayed unchanged.

### Editing immediately after release

A separate check on `b8910500c3` released the left button and immediately typed while the viewport was still moving. The 48 trials included direction changes, a last pointer movement and Alt+Page input. Another 32 trials used two views of one buffer, split horizontally or vertically. All 80 trials checked the anchor, release position, replaced text, caret visibility and a single undo restoring the exact selection and its direction. The second view retained its scroll position and reversed selection.

In one SOFiSTiK split, an animation callback saw the updated logical position before the renderer published the corresponding rows. A separate geometry diagnostic reproduced this in 11 of 14 trials. The previous lines still covered the viewport during the pending update. The new rows covered it after layout and in the next frame.

## Repeating the interaction benchmark

The standard command with `--sofistik` uses synthetic fixtures. A wheel, pointer or typing series contains 36 inputs. The edge gesture holds for 700 ms and each keyboard scroll lasts 1500 ms. The table gives p95 in milliseconds from one updated run. Typing measures input to layout. All other columns measure callback intervals. Use the same theme and enabled package set and compare like workloads. Large jumps with a scrollbar thumb and line moves with automatic indentation have different costs.

| Language   | Lines | Wheel | Held | Drag | Moving | Select | Edge | Down | Up  | Typing |
| ---------- | ----- | ----- | ---- | ---- | ------ | ------ | ---- | ---- | --- | ------ |
| JavaScript | 480   | 16.7  | 16.7 | 16.7 | 16.7   | 8.4    | 8.4  | 8.5  | 8.4 | 12.3   |
| Python     | 480   | 16.7  | 8.4  | 8.4  | 8.4    | 8.4    | 8.4  | 8.4  | 8.4 | 11.9   |
| SOFiSTiK   | 480   | 8.5   | 8.5  | 8.4  | 8.4    | 8.5    | 8.4  | 8.4  | 8.4 | 11.3   |
| JavaScript | 12000 | 16.7  | 8.6  | 16.7 | 16.7   | 8.5    | 8.4  | 8.4  | 8.4 | 11.7   |
| Python     | 12000 | 16.6  | 8.5  | 8.4  | 8.4    | 8.4    | 8.4  | 8.4  | 8.4 | 9.5    |
| SOFiSTiK   | 12000 | 16.7  | 8.5  | 8.4  | 8.5    | 8.4    | 8.4  | 8.4  | 8.4 | 9.3    |

The [128 synthetic measurements](../benchmark/results/editor-interactions-2026-12-28.csv) also include a focused `--expressions` pass. Each file received 24 characters at 20 ms intervals, including a subscript and a closing bracket. The final source and checkpoint restoration were checked for every sequence. Across the two sizes in JavaScript, Python, IPython and a SOFiSTiK comment, the development profile recorded p95 input-to-layout times of 8.2–10.1 ms.

The bundled profile used the default One Day themes and 55 active packages. It ran the standard JavaScript and Python cases plus expression typing in JavaScript, Python and IPython. Expression p95 values were 8.5–9.8 ms. The two profiles differ in viewport, theme and available grammars. Use the paired development runs above to assess changes between revisions.

## Typing after navigation

A fresh project hid the cost of restoring a long list of closed files. Cursor History checked every closed path as a tracked position moved. Finishing the storage write could repeat that traversal. With 99 closed positions, a moving marker and 35 characters, the renderer could call `existsSync` 6930 times.

Four trials in A B B A order used editor `c8001ea69a`, Cursor History `64912aa9e9` and `25e4ed28f1`, 252 active packages and a 120 Hz display. The test restored a position one column beyond the insertion point, then sent 35 characters at 20 ms intervals. It checked the text, saved position, entry count and history index. The second pair reversed the order of the four files and three history configurations. Each history configuration received 280 input events per version across JavaScript, Python, SOFiSTiK and IPython. Each cell below shows the pooled median / p95 / maximum in milliseconds. The last two columns measure animation callback intervals.

| History                              | Earlier input to layout | Updated input to layout | Earlier frames    | Updated frames   |
| ------------------------------------ | ----------------------- | ----------------------- | ----------------- | ---------------- |
| One active position                  | 6.3 / 9.8 / 116.6       | 6.0 / 9.8 / 27.0        | 8.3 / 8.5 / 108.3 | 8.3 / 8.5 / 25.0 |
| Plus 99 positions in one closed file | 13.3 / 24.9 / 41.7      | 6.4 / 10.1 / 21.8       | 8.4 / 16.8 / 50.0 | 8.3 / 8.5 / 16.7 |
| Plus 99 different closed files       | 13.6 / 19.8 / 48.2      | 6.4 / 9.7 / 30.5        | 8.4 / 16.8 / 33.4 | 8.3 / 8.5 / 25.0 |

Both versions submitted 840 history writes. Serializations fell from 1680 to 840 and synchronous validity checks of closed entries during typing fell from 110880 to zero. Across the two long histories, estimated missed callbacks fell from 394 over 902 intervals to 8 over 1308. Navigation and pruning still validate closed files. A separate test checks that a file missing on one pass can be found again later.

### Persisting moving positions

A second A B B A comparison used editor `b96599bf4a` with Cursor History `25e4ed28f1` and `1e5d30ea5a`. The workspace used a persistent store. This test counted committed changes and timed the synchronous part of each project storage update, including its SQLite transaction. It sent 50 characters at 20 ms intervals per trial in each of the same four documents. The second pair reversed file and workload order. Across 2400 characters the test checked the text, saved position, history index and the positions of unaffected markers.

| Positions                              | Earlier commits | Updated commits | Earlier storage time (ms) | Updated storage time (ms) | Earlier typing p95 (ms) | Updated typing p95 (ms) |
| -------------------------------------- | --------------- | --------------- | ------------------------- | ------------------------- | ----------------------- | ----------------------- |
| One before the edit                    | 0               | 0               | 0                         | 0                         | 9.9                     | 9.7                     |
| One moving and 99 closed files         | 400             | 40              | 652.5                     | 71.5                      | 9.9                     | 9.5                     |
| One moving and 99 other live positions | 400             | 40              | 671.3                     | 68.8                      | 9.8                     | 9.3                     |

For the two workloads with a moving marker, input-to-layout median / p95 / maximum changed from 6.4 / 9.9 / 31.5 ms to 5.9 / 9.4 / 27.0 ms. The package still submitted 800 position updates per version. The [storage option](package-storage.md#coalescing-frequent-position-updates) reduced 800 commits to 80 and cumulative storage time from 1323.8 to 140.3 ms. Each trial kept a p95 frame interval between 8.4 and 8.6 ms.

Only marker movement caused by text changes opts into the 200 ms window. Navigation uses current positions immediately. Tests cover a quick switch away from a project and back, a change to the root order, clearing the history in another window, deactivation and write failures. An abrupt process exit can lose the most recent position changes before commit.

### Returning to a busy workspace

The final pass returned to the development profile used throughout the audit. It had accumulated navigation history. The table shows p95 times in milliseconds for 35 inputs per gesture with `b96599bf4a` and Cursor History `1e5d30ea5a`. The first four gesture columns measure intervals between animation callbacks. The final column measures trusted input to the first matching visible layout.

| Document               | Wheel | Held still | Moving pointer and wheel | Visible selection | Typing |
| ---------------------- | ----- | ---------- | ------------------------ | ----------------- | ------ |
| JavaScript, 12000 rows | 16.7  | 8.4        | 8.4                      | 8.5               | 12.0   |
| Python, 12461 rows     | 16.8  | 16.6       | 8.4                      | 8.5               | 10.3   |
| SOFiSTiK, 195789 rows  | 8.4   | 8.4        | 8.4                      | 8.5               | 8.9    |
| IPython, 43038 rows    | 16.7  | 16.7       | 16.7                     | 8.4               | 8.5    |

The stationary Python gesture had ten intervals over 12 ms out of 87, with a maximum of 16.7 ms. Moving the pointer once before scrolling gave 96 intervals with a maximum of 8.5 ms. The longest interval while holding still in IPython was 41.6 ms. Across 40 keyboard scrolling gestures in four documents, 4909 callback intervals had a median of 8.3 ms, a p95 of 8.4 ms, a p99 of 8.5 ms and a maximum of 16.8 ms. The estimated missed callback count was one.

Across the six standard typing trials in generated JavaScript, Python and SOFiSTiK files of 480 and 12000 rows, input-to-layout p95 ranged from 8.5 to 9.7 ms. In a separate multicursor check on the same editor revision, replacing 128 selections in JavaScript reached 23.2 ms p95. Each run checks the published source and restored text.

## Typing with a completion list

The [suggestion results](../benchmark/results/suggestions-2026-12-28.csv) cover two A B B A comparisons on the same development machine. Each version received 384 characters across 16 trials in JavaScript, Python, IPython and SOFiSTiK at 480 and 12000 rows. A local provider supplied twelve items. The benchmark opened the list before typing and verified that it stayed active for all 24 characters per file. Each sequence used 20 ms input spacing.

The original Autocomplete package published the arrow position as a CSS custom property on the editor. That caused thousands of syntax elements to recalculate style as the caret moved. On editor `b8dd7d60bc`, moving the value to the popup and coalescing reads reduced the estimate of missed callbacks from 723 to 40. The final package also limits inheritance to the two arrow layers.

The following rows compare Autocomplete `81dc911f12` and `6d1d45e0eb` on editor `5cc50dc532`. Each cell lists the two p95 frame intervals in milliseconds at 12000 rows. Both sizes contributed to the totals below.

| Language   | Earlier     | Updated    |
| ---------- | ----------- | ---------- |
| JavaScript | 41.8 / 41.7 | 8.5 / 8.4  |
| Python     | 41.7 / 41.8 | 8.5 / 8.4  |
| IPython    | 41.7 / 41.6 | 8.5 / 8.5  |
| SOFiSTiK   | 33.4 / 33.4 | 16.7 / 8.5 |

Across the 16 trials per version, missed callbacks fell from 720 across 253 recorded intervals to 10 across 893. The largest gap fell from 50.1 to 25.0 ms. Input-to-layout p95 ranged from 6.0 to 10.6 ms earlier and 8.5 to 12.2 ms after the change. That measure starts when the renderer receives the event. It excludes time waiting for the renderer to accept the next character, and several events can share a layout. Measuring only that latency missed the cost of moving the pointer after layout.

## Resizing an annotation gutter

Git Blame also wrote an inherited width on the editor. Its gutter now owns a non-inheriting width. In an A B B A comparison of `94406f20a6` and `a7c3edc2e5`, the editor ran real gutter decorations with synthetic attribution alternating on each line. The benchmark sent 30 mouse moves 16 ms apart, waited two frames at the turning point and returned over 30 more moves. It checked the widths at 250, 160 and 250 px, the final setting, release of the layout drag, selection identity, visible row coverage and mounted marker counts.

| Document   | Rows   | Mounted markers | Earlier p95 (ms) | Updated p95 (ms) |
| ---------- | ------ | --------------- | ---------------- | ---------------- |
| JavaScript | 12000  | 55              | 458.3            | 16.7             |
| Python     | 12461  | 64              | 75.0             | 8.4              |
| SOFiSTiK   | 195789 | 110             | 33.3             | 8.5              |

These are pooled animation callback intervals during the drag. The original JavaScript editor received only 22 of 60 moves per trial after Chromium coalesced the input. All three documents received all 60 moves in each updated trial. In JavaScript, style recalculation during the drag fell from 998–1019 ms to 34–35 ms.

## Moving selected lines

An additional control compared the [prepared move optimization](syntax-worker.md) enabled and disabled in the same development window. Each trial selected three lines in reverse, moved them with automatic indentation and restored the source. A pair of trials per variant alternated direction on each of 12 commands at a requested spacing of 36 ms. A second pair moved down for all 12 commands. The first series used A B B A order and the second B A A B. Times below are medians from dispatch to the first matching visible layout in milliseconds. Commands can queue behind a previous move, so a series can take much longer than its requested spacing.

| Generated source     | Alternating off | Alternating on | Down off | Down on |
| -------------------- | --------------- | -------------- | -------- | ------- |
| Wrapped JavaScript   | 31.3            | 31.1           | 29.9     | 29.9    |
| JavaScript functions | 32.2            | 28.0           | 37.6     | 30.6    |
| Python functions     | 70.6            | 48.5           | 25.2     | 21.6    |
| IPython functions    | 79.9            | 54.7           | 39.2     | 30.8    |

The wrapped JavaScript case exposed a regression during development. Reusing the prepared parse could publish intermediate highlighting work between consecutive moves. Large single-root documents now keep their original coalescing behavior. A matching draft can supply the next parse in smaller files and documents with embedded languages. Changes to indentation, ownership or parser ranges still require ordinary processing. Automatic indentation can exceed the frame budget even when animation callbacks remain regular.

### Repeated downward moves

A later comparison used editor `096491a523` and `5cc50dc532` with the same development packages. It ran A B B A followed by B A A B. Each run moved three reversed lines down 18 times at a requested spacing of 36 ms. The two versions produced identical text around each edit, selection ranges and directions, and full document contents at the end of each run. Reverting the checkpoint restored the original source. The table shows median / p95 dispatch-to-layout times in milliseconds for 72 moves per document and version.

| Document                              | Rows  | Earlier       | Updated      |
| ------------------------------------- | ----- | ------------- | ------------ |
| Python with annotation layers         | 12461 | 115.8 / 253.0 | 21.8 / 254.1 |
| IPython with an embedded Python layer | 43038 | 98.2 / 140.2  | 90.5 / 145.8 |
| Generated Python functions            | 12005 | 30.7 / 50.1   | 26.1 / 50.3  |
| Generated IPython functions           | 12005 | 42.8 / 62.2   | 40.8 / 55.9  |

The Python example had 16 TODO layers that could not affect indentation. The worker now replays a bounded journal without waiting for those layers. It also accepts a small move immediately behind a posted edit and waits for both replies before publishing. The full sequence in that file took 1.31–2.17 s earlier and 0.87–1.29 s after the change. The most expensive steps still cross temporarily invalid syntax. In those cases checking indentation can require a fresh parse. The median improvement does not extend to every tail measurement.

A separate comparison of `01fcb2b522` and `9e565555fd` covered the two IPython files above in A B B A and B A A B order. All 288 moves produced matching text, ranges and selection directions. A replay of the 43038-row document exposed a duplicate parse when a move repaired a temporary syntax error inside the combined Python layer. The worker now reuses the clean draft for the matching edit and compares it with the previously published tree to find the regions to repaint. For the twelfth move, which waited on that work, dispatch to visible layout took 132.8–145.2 ms before and 88.9–94.3 ms after the change. The median across the two adjacent moves changed from 135.8 to 135.9 ms. Across all moves in this document the p95 changed from 145.2 to 139.7 ms. The generated document had p95 values of 55.1 and 55.8 ms.

### Annotations and line endings

A worker diagnostic opened a 12461-row Python document with TODO and hyperlink annotations. Each of four trials per version produced 27045 matches. Many queries capture a comment or string twice, as both the owner and the content. Comparing the node identities before reading the end offsets reduced the time spent collecting those matches from 36.0–37.3 to 12.6–13.5 ms. Opening the syntax document and waiting for grammar settlement took 313.9–321.7 ms before and 292.5–302.9 ms after this change in `1fe134433c`. These times exclude the editor window and the first paint.

The four-file comparison of `01fcb2b522` and `1fe134433c` exposed a higher p95 for the generated Python example, from 50.6 to 77.1 ms. The file contained no strings or comments. A separate comparison used two source archives and opened only the two generated files. The Python p95 was then 59.2 and 59.7 ms, with one 167.4 ms first move in the second version. Its command spent 126.7 ms in synchronous dispatch. The indentation request took 16.9 ms.

A comment can include the carriage return in a CRLF line ending. Editor markers stop at the visible end of the line. Reconstructing the parser range directly from those markers lost one UTF-16 unit, which also prevented reuse when earlier rows shifted. In a separate replay, each new move could interrupt a pending annotation update and force discovery across all 12461 rows. With a 2 ms pause after each edit, 24 moves triggered 23 full scans. Retaining the raw endpoints eliminated all 23. A horizontal shift can still require an update to an existing annotation. If the next edit interrupts it, the new root revision now revisits that marker. A change to the grammar or an independent request still triggers reconciliation.

A final A B B A and B A A B comparison used `1fe134433c` and `102934cead` with 252 packages. The table shows median / p95 dispatch-to-layout times in milliseconds for 72 moves per document and version. All 576 moves matched in text, selection range and direction. The large Python file had shorter stalls. The generated Python file recorded a higher p95, and some steps in every document still exceeded the frame budget.

| Document                              | Earlier      | Updated      |
| ------------------------------------- | ------------ | ------------ |
| Python with annotation layers         | 22.6 / 235.8 | 22.2 / 166.4 |
| IPython with an embedded Python layer | 90.8 / 139.3 | 90.9 / 139.2 |
| Generated Python functions            | 25.5 / 50.7  | 26.4 / 56.5  |
| Generated IPython functions           | 40.9 / 54.6  | 41.6 / 54.9  |

## Unicode input

The `--identifiers` pass sends one character at a time through `Input.insertText`. Its 28 characters include Polish and Greek letters. The editor code matches `7c3dc12721`. The bundled comparison used the same updated sources with the previous IPython grammar `971e449093` and then the installed `75bc2fdd04` package. The CSV identifies the editor and IPython package separately. The development runs also used the updated grammar.

JavaScript's `\w` test excluded those letters from the previous IPython content policy. Several characters then queued behind full syntax requests. On 12000 rows, the earlier grammar's p95 animation callback interval was 8.6 ms even as p95 input-to-layout time reached 769.4 ms. The revised policy verifies identifier characters separately from the scanner's ASCII string prefixes.

| IPython rows | Bundled with earlier grammar | Bundled with updated grammar | Development with updated grammar |
| ------------ | ---------------------------- | ---------------------------- | -------------------------------- |
| 480          | 519.8 ms                     | 9.0 ms                       | 9.6 ms                           |
| 12000        | 769.4 ms                     | 9.1 ms                       | 10.1 ms                          |

The table gives p95 input-to-layout time. At 43000 rows in the development profile, p95 was 10.0 ms for JavaScript, 9.6 ms for Python, 9.4 ms for IPython and 10.6 ms inside a SOFiSTiK comment.

### Composition and cancellation

Ordinary Unicode insertion and IME composition exercise different paths. In an indented JavaScript line, a final repeated composition update could start a private indentation draft. Rolling back its checkpoint immediately then cancelled the draft and dropped the committed character. A checkpoint created while Enter was pending could also remove that newline. Checkpoints, previews and commits now share input ordering. Only the final text requests indentation and emits the settled input.

The development window received real Chromium composition events through `Input.imeSetComposition` and `Input.insertText`. All 30 cases passed across JavaScript, Python, IPython, SOFiSTiK, TypeScript and TSX. They included a pause before committing `あ`, an immediate following key, cancellation, composition after Enter and committing `ą`. Checks included the final text, input notifications, focus, undo and redo. Separate renderer tests cover replacing a selection, changing documents, disabling input and both orders of `textInput` and `compositionend`.

## Repeated typing and replacement at multiple cursors

A separate run used editor `c264406eb4`, the installed IPython grammar `5ef1f24eb7` and the same grammar with updated tests at `e64d5b1f96` in the development fleet. The [84 multicursor measurements](../benchmark/results/multicursor-interactions-2026-12-28.csv) cover 512 and 2400 rows. Run `--multicursor` for 2400 rows and add `--rows 512` for the smaller file. Each sequence sends 25 letters at 20 ms intervals, either appending to a name or replacing the selected names. The timer stops at a matching visible layout for the primary caret. Each sequence checks the entire text, all final cursor positions and the original source and selections after reverting.

The table gives p95 input-to-layout time in milliseconds for the 2400-row fixtures with 252 packages active. Each cell shows append / replace.

| Grammar    | 2 cursors  | 16 cursors  | 128 cursors |
| ---------- | ---------- | ----------- | ----------- |
| JavaScript | 10.1 / 9.1 | 12.9 / 13.5 | 21.9 / 31.2 |
| Python     | 8.9 / 8.2  | 10.2 / 10.8 | 20.7 / 14.1 |
| IPython    | 8.4 / 9.2  | 11.4 / 10.9 | 16.2 / 15.5 |
| SOFiSTiK   | 9.2 / 9.2  | 9.4 / 9.8   | 16.3 / 20.3 |

An independent edit batch reaches the syntax observer with the final buffer revision. Checking that revision once per cursor had discarded the typing context after the first cursor. The editor now validates the complete batch and retains unaffected scope checkpoints. In a separate buffer test, a single tracked marker before 128 edited rows used to turn one display update into 128. The batch path now verifies the bounds of every tracked layer before committing the change. A marker touching an edit still requires the conservative path.

In the first bundled run at the same revision, replacing 128 names in the 2400-row IPython file took 34.8 ms at the median and 93.4 ms at p95. The CSV retains that result. Two further runs without extra profiling reproduced the delay.

Reverting the preceding burst cleared the editor's record of which grammar controlled indentation. In one diagnostic the worker finished parsing after 145 ms, but the renderer only received the new metadata after 753 ms. A second burst starting after 600 ms could therefore trigger a private indentation draft for each of the 25 letters. Other packages can request syntax settlement earlier, which explains why this problem was easy to miss in a larger configuration.

At `e819229ed2` the editor can verify independent word deletions during undo. Once visible tiles are ready for a reconciled revision, it also accepts the new metadata before resuming offscreen painting. In a second diagnostic the worker finished after 147 ms and the metadata arrived after 157 ms. Both instrumented repetitions recorded zero indentation drafts for this burst.

The two uninstrumented repetitions at each revision used `--multicursor` in the same order with 55 packages. Each cell gives median / p95 / maximum in milliseconds for the last workload, replacing 128 IPython names.

| Editor       | First run            | Second run         |
| ------------ | -------------------- | ------------------ |
| `c264406eb4` | 33.8 / 111.2 / 158.6 | 33.3 / 51.8 / 60.1 |
| `e819229ed2` | 12.2 / 17.3 / 18.8   | 12.1 / 15.9 / 23.3 |

## Returning to a scrolled tab

The [panel benchmark](../benchmark/panel-navigation.test.js) switches among 18 JavaScript documents, an open notebook, project search and docked tools. A restored document can start with a smaller scroll reserve. Reporting the new tile size during the first render pass caused the second pass to reuse bounds from the previous frame. Regression tests reproduced a mismatch of 6 or 30 rows, enough to hide visible text or replace all the token elements on the next update.

Before the fix at `e215bb2af3`, three runs had a median of 55.3 ms to reach the first verified layout. Three subsequent runs at `b2858bb119` took 42.1–47.0 ms, with a median of 44.0 ms. A final repetition at `c264406eb4` took 42.0–42.8 ms across three runs, with a median of 42.2 ms. This measurement includes the synchronous layout checks and the first animation callback. The target for this combined operation was 50 ms.

## TypeScript and TSX

In the same 252-package environment, a 12005-row fixture contained five blank rows and 3000 four-row functions. Each function assigned a local variable and returned a value or a JSX element. The TypeScript file used LF and the TSX file used CRLF. Each run inserted 32 letters at 19 ms intervals inside the indented variable name near the middle of the file. A second fixture included a complete template string and a template literal type at the top.

These are individual p95 input-to-layout times in milliseconds. Before the changes the callback interval was already 8.5 ms at p95 in both ordinary fixtures, even in a run where the TSX input took 260.5 ms at p95 to reach the visible line.

| Fixture                   | Before       | After    |
| ------------------------- | ------------ | -------- |
| TypeScript                | 66.0, 30.6   | 8.8, 9.4 |
| TSX                       | 260.5, 230.1 | 9.1, 9.2 |
| TypeScript with templates | 61.5         | 9.6, 9.2 |
| TSX with templates        | 166.4        | 8.8, 9.1 |

The original editor was `cd9807052c` with `language-typescript` at `05c2cc432c`. Both grammars now declare their [word triggers](tree-sitter-grammars.md#word-triggers-during-typing) in `60f60684c0`. Core can recognize complete nodes of either template kind and leave their rows to syntax analysis. In 39 comparison cases the text and caret matched the original results, including type arguments, JSX tags, switch labels and opt-in indentation after a braceless conditional. The checks also covered undo and redo.

## Dense rows and many language layers

A wide JavaScript file with wrapping disabled exposed a separate cost. The viewport and its reserve contained over 56000 spans. Toggling a selection can require new ligature boundaries if a stylesheet changes token colors. Across 24 toggles the median / p95 synchronous update fell from 53.1 / 58.5 ms to 9.6 / 10.4 ms with the live selector check. The comparison started at `3efc331a2f`. Ordinary views keep the existing token checks. Test CSSOM changes, nested styles and shadow hosts when changing this optimization.

A syntax worker diagnostic opened a 6000-row generated Markdown list with a heading every 15 rows and local fragment links. It used the block, inline, HTML and hyperlink grammars with the Markdown syntax module. Opening and grammar settlement originally took 10.27 s. Checking the root first cut full layer enumerations from 6003 to 2. Batching parser starts reduced the peak queue from 5998 to 8 in the next run. Omitting empty URL layers reduced the number of child layers from 12000 to 6000. The final opening and settlement took 1.62 s. This measures worker completion separately from time to first paint.

Four trials per version checked the cost of tracking parser ranges on the same Markdown fixture. Median worker settlement times in milliseconds were 1597.5 → 1599.2 for opening, 254.0 → 252.8 for typing, 269.2 → 274.8 for Enter and 208.1 → 208.9 for adding a link. Those runs compared `1fe134433c` with the range fix before the final snapshot adjustment. Both versions performed two complete layer walks per operation. In a separate 252-package window on `5fc99ad7fd`, all 32 typed characters reached the visible layout of a 12000-row Markdown file. The median / p95 / maximum input-to-layout times were 6.7 / 11.3 / 12.7 ms. The two measurements have different endpoints and document sizes.

## Development packages in the paired runs

| Package               | Original     | Updated      |
| --------------------- | ------------ | ------------ |
| `bracket-matcher`     | `8a818163ec` | `e3ccfca368` |
| `cursor-leader`       | `97bc1f46d3` | `ce9d44db8c` |
| `git-panel`           | `32b6954d96` | `7ac8baf010` |
| `hyperclick`          | `ef5d83bcb6` | `b259520527` |
| `indent-guide`        | `76461c9bc4` | `5305d3afc7` |
| `jupyter-explorer`    | `79a25135b6` | `26383d65a0` |
| `jupyter-view`        | `c5a75c04f0` | `39f6829f8d` |
| `language-gfm`        | `768500613c` | `25345e97e2` |
| `language-ipython`    | `4ed81d831d` | `971e449093` |
| `language-javascript` | `f312bdc6d4` | `a8c7caf595` |
| `minimap`             | `a5513c1139` | `4742bcb425` |
| `navigation-panel`    | `21c4513c06` | `f41139c68e` |
| `scrollmap`           | `1270446124` | `d7c8ebc1e8` |
| `search-panel`        | `79620929ff` | `d6877ccf9e` |
| `settings-view`       | `3a15661168` | `83682c53b1` |
| `spell-check`         | `a5c97f58de` | `4a9f7ef6b8` |
