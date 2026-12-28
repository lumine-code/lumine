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

## Keyboard scrolling

`editor:scroll-up` and `editor:scroll-down` use the shared [page motion](../src/ui/scroll/page-scroll.js) through the [editor keyboard controller](../src/ui/scroll/keyboard-scroll.js). They use the logical editor position, including on documents too tall for the native track. The measured normal step was 318 px over 150 ms, a quarter of the editor height. The precise step was 79.5 px. Seven quick taps in the same direction travelled 2226 px.

Four documents covered direct dispatch, up and down taps, holds, a reversed direction, an existing selection, consecutive taps and precise gestures. Across 80 gestures per version the median / p95 / maximum callback interval changed from 8.3 / 16.7 / 74.8 ms to 8.3 / 8.4 / 50.0 ms. At the measured cadence the estimate of missed callbacks changed from 1404 across 8467 intervals to 5 across 9820. The visible lines remained mounted and the selection range stayed unchanged.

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

## Moving selected lines

An additional control compared the [prepared move optimization](syntax-worker.md) enabled and disabled in the same development window. Each trial selected three lines in reverse, moved them with automatic indentation and restored the source. A pair of trials per variant alternated direction on each of 12 commands at a requested spacing of 36 ms. A second pair moved down for all 12 commands. The first series used A B B A order and the second B A A B. Times below are medians from dispatch to the first matching visible layout in milliseconds. Commands can queue behind a previous move, so a series can take much longer than its requested spacing.

| Generated source     | Alternating off | Alternating on | Down off | Down on |
| -------------------- | --------------- | -------------- | -------- | ------- |
| Wrapped JavaScript   | 31.3            | 31.1           | 29.9     | 29.9    |
| JavaScript functions | 32.2            | 28.0           | 37.6     | 30.6    |
| Python functions     | 70.6            | 48.5           | 25.2     | 21.6    |
| IPython functions    | 79.9            | 54.7           | 39.2     | 30.8    |

The wrapped JavaScript case exposed a regression during development. Reusing the prepared parse could publish intermediate highlighting work between consecutive moves. Large single-root documents now keep their original coalescing behavior. A matching draft can supply the next parse in smaller files and documents with embedded languages. Changes to indentation, ownership or parser ranges still require ordinary processing. Automatic indentation can exceed the frame budget even when animation callbacks remain regular.

## Unicode input

The `--identifiers` pass sends one character at a time through `Input.insertText`. Its 28 characters include Polish and Greek letters. The editor code matches `7c3dc12721`. The bundled comparison used the same updated sources with the previous IPython grammar `971e449093` and then the installed `75bc2fdd04` package. The CSV identifies the editor and IPython package separately. The development runs also used the updated grammar.

JavaScript's `\w` test excluded those letters from the previous IPython content policy. Several characters then queued behind full syntax requests. On 12000 rows, the earlier grammar's p95 animation callback interval was 8.6 ms even as p95 input-to-layout time reached 769.4 ms. The revised policy verifies identifier characters separately from the scanner's ASCII string prefixes.

| IPython rows | Bundled with earlier grammar | Bundled with updated grammar | Development with updated grammar |
| ------------ | ---------------------------- | ---------------------------- | -------------------------------- |
| 480          | 519.8 ms                     | 9.0 ms                       | 9.6 ms                           |
| 12000        | 769.4 ms                     | 9.1 ms                       | 10.1 ms                          |

The table gives p95 input-to-layout time. At 43000 rows in the development profile, p95 was 10.0 ms for JavaScript, 9.6 ms for Python, 9.4 ms for IPython and 10.6 ms inside a SOFiSTiK comment.

## Dense rows and many language layers

A wide JavaScript file with wrapping disabled exposed a separate cost. The viewport and its reserve contained over 56000 spans. Toggling a selection can require new ligature boundaries if a stylesheet changes token colors. Across 24 toggles the median / p95 synchronous update fell from 53.1 / 58.5 ms to 9.6 / 10.4 ms with the live selector check. The comparison started at `3efc331a2f`. Ordinary views keep the existing token checks. Test CSSOM changes, nested styles and shadow hosts when changing this optimization.

A syntax worker diagnostic opened a 6000-row generated Markdown list with a heading every 15 rows and local fragment links. It used the block, inline, HTML and hyperlink grammars with the Markdown syntax module. Opening and grammar settlement originally took 10.27 s. Checking the root first cut full layer enumerations from 6003 to 2. Batching parser starts reduced the peak queue from 5998 to 8 in the next run. Omitting empty URL layers reduced the number of child layers from 12000 to 6000. The final opening and settlement took 1.62 s. This measures worker completion separately from time to first paint.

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
