# Editor interaction benchmark

[editor-interactions.js](../benchmark/editor-interactions.js) sends mouse and keyboard events through the Chrome DevTools Protocol to an isolated Lumine window. Use it alongside [editor performance diagnostics](editor-performance.md) to compare the bundled editor with an active development fleet.

## Type immediately after a wheel selection

Use the isolated launch below with `--drag-replace js --rows 12000 --samples`. In another fresh window start with `--drag-replace ipy`. The argument selects the first document. Each run also covers the other languages in the set of JavaScript, IPython and Python. Add `--sofistik` for SOFiSTiK or use `--drag-replace dat` to open it first.

The fixture places an assignment at the same column on successive rows. The SOFiSTiK probe edits a comment. Each file gets a downward selection under a stationary pointer and an upward selection with the pointer moving. Both reverse wheel direction. The driver queues the mouse release and the key without waiting for scrolling to settle. It verifies the anchor and head at input, the exact new text, the visible caret and one undo restoring the range and its direction.

Compare `releasedRows` and `reversed` before comparing timings. `releaseToInputMs` measures delivery from mouseup to text input. `replacementToLayoutMs` ends at the first matching visible row, and `releaseToLayoutMs` covers both intervals. A single replacement gives one latency. Keep the first use of each grammar separate when collecting a distribution. These are renderer observations with precise CDP input. Run the [wheel handoff probe](wheel-input-audit-2026-12-29.md) separately for discrete compositor motion.

## Dense JavaScript

Use `--dense --samples` in the same isolated window for a stress case with 3000 JavaScript lines and 120 numeric literals per line. The benchmark disables soft wrapping for this fixture and edits the beginning of a long declaration. The display layer can still split a long buffer row into multiple screen lines. The ordinary gestures check the selection endpoints, undo, visible lines and gutter alignment on these rows.

Use `--dense --typing-only` for repeated input or `--dense --first-input js --presentation` to capture a cold and a warm insertion. The JSON rows include `"fixture": "dense"`. Compare equivalent views in fresh renderer processes with the full package fleet active. A window that has already evaluated a broad CSS selector can behave differently even after replacing the stylesheet.

## Run

From the editor repository with dependencies installed, use a fresh scratch profile and an unused local port. Keep the window visible and focused. Leave the mouse and keyboard idle, and run other benchmarks separately.

```powershell
Remove-Item Env:CI -ErrorAction SilentlyContinue
$env:LUMINE_DEV_MODE = '1'
$env:LUMINE_RESOURCE_PATH = (Get-Location).Path
$scratch = Join-Path (Split-Path (Get-Location).Path) ('.dev\interactions-' + [guid]::NewGuid().ToString('N'))
$port = 39434
node -e "const drive = require('./script/drive'); drive.prepareIsolatedHome(process.argv[1]); drive.linkDevelopmentPackages(process.argv[1], process.argv[2])" $scratch "$env:USERPROFILE\.lumine\packages-dev"
if ($LASTEXITCODE) { throw 'Development links failed' }
node script/drive.js launch --fresh --home $scratch --port $port
if ($LASTEXITCODE) { throw 'Isolated launch failed' }
try {
  node benchmark/editor-interactions.js --home $scratch --port $port --sofistik
  if ($LASTEXITCODE) { throw 'Editor interactions failed' }
} finally {
  node script/drive.js quit --port $port --home $scratch
}
```

For a bundled control omit the two lines that create and check the development links and remove `--sofistik`. Mirroring the links keeps the scratch profile's own settings. For comparisons, match the enabled packages, editor configuration, theme, zoom, window dimensions and display. Record the revisions of the editor and packages you change. After quitting, remove the scratch links and profile while preserving the original package directories.

For a separate [workspace panel pass](../benchmark/workspace-panels.js), use a fresh development profile and replace the benchmark invocation with `node benchmark/workspace-panels.js --home $scratch --port $port --switches 48`. Keep the same launch and quit steps. The pass needs the full development fleet, including SOFiSTiK and the Jupyter packages, and Git on the path. It creates a private synthetic project inside the scratch profile. Quit the driven window before removing it.

This pass switches between six scrolled documents, opens sixteen dock items and exercises the first overflowing port under the pointer in each. It repeats tab switches with all three docks open, while changing the selected panels and after hiding them. Each switch checks the active document, keyboard focus, row coverage, text and vertical offset on two animation callbacks. The first is included in `readyMs`. Opening a panel records when its shell becomes visible. A language server or repository can deliver data later. A panel without overflowing content has no wheel timing. For scrollable panels compare displacement and the drift on the first frame and after restoring the dock.

Compare `firstCycleMs` for the first visit to all six documents in each layout with `returnMs` for subsequent visits. The first cycle can include outstanding pane resize and syntax work. Add `--samples` to record the zero-based document index, optional panel ID, synchronous action time, first validated layout and both frame intervals for each switch. In a mixed switch, `panelMs` times showing the dock item and `documentMs` times activating the editor, including any pending layout it forces. Other modes report zero for `panelMs`. Compare the total `actionMs` with `readyMs` to catch work postponed until the first frame.

For rapid completion input, use `--first-input py --rows 12000 --suggestions --typing-interval 8`. Repeat at 12 ms and with `--without-popup` in fresh windows. Add `--presentation` in separate runs to compare visible text with Chromium presentation feedback. Several keys can share a single presented update. Compare `samples.inputStartMs` with `typingIntervalMs` to detect uneven delivery. The interval accepts whole milliseconds from 1 to 1000 and defaults to 20. Mouse and scroll gestures keep their usual spacing.

Each `--first-input` visit reports `first60Ms` starting at the first trusted text input. Compare `inputs` with `laidOutInputs` to see how many characters reached a verified editor layout during that window. `missed` counts estimated animation callback slots inside it, including part of a gap that crosses the boundary. With `--presentation` the report also includes decoration queries and their duration, Chromium style passes and layout work on the renderer thread. Durations are clipped to the window. Element counts include the full intersecting passes and may count an element more than once. These timings can overlap. Use `presentation.inputToPresentationMs` to check when the text reached the screen.

Run `--rows 12000 --samples` and then `--rows 12000 --samples --typing-only` to compare the same 36 keystrokes with and without the preceding scroll and selection gestures. The `samples.frameMs` and `samples.inputToLayoutMs` arrays preserve the original order of frame intervals and typing latencies in milliseconds. Check the first input separately from the input that wraps the edited line. A single slow first edit can be invisible in p95. The benchmark rounds and exports samples after the timed gesture.

For typing runs with samples, compare `samples.dispatchToInputMs` with `samples.dispatchToLayoutMs`. The first starts just before the driver sends the character and ends at the trusted `textInput` event. The second includes the wait for the actual characters and cursor in a visible row. `samples.dispatchStartMs` gives the actual dispatch times relative to the first send. The driver checks that its monotonic clock and the renderer clock share the same time base. The delay includes transport and time queued before the editor receives the character, so a busy renderer can have a much higher dispatch latency than `inputToLayoutMs` suggests.

Use `verifiedLayouts` and `samples.layoutPrefixes` to distinguish individual changes from a view catching up after several inputs. For example, prefixes `[1, 3, 4]` mean the view showed the first character, then the first three together, then all four. Repeat `--multicursor --samples` at a slower typing interval as well. Use `--presentation` with `--first-input` separately to measure when Chromium presented the updates.

Use `--first-input py` in a fresh window to measure the first edit before any scrolling or typing in another language. The script opens two separate 480-row Python files in succession and sends the same 36 keys to each. Compare `firstInputMs` and `secondInputMs` with the full ordered samples, which this mode always includes. A single slow key only affects the maximum, while two keys waiting for the same layout can raise p95. Use `--rows` to override the size or select `js`, `ipy` or `dat` in place of `py`. Restart the window for every pair and compare the same viewport, theme, wrapping and package set.

For `--first-input`, compare `firstKeydownToInputMs` (captured keydown to textInput) and `firstKeydownToLayoutMs` (captured keydown to the verified row). The former includes keyboard layout resolution and shortcut matching. The existing `firstInputMs` clock starts at textInput. These measurements exclude time queued before the keydown reaches the renderer and time from layout to presentation.

To investigate stalls after the first character, pair each `samples.frameStartMs` with its corresponding `frameMs`. Each interval starts relative to the first trusted input. A negative start identifies the interval already in progress. For typing, add `samples.inputStartMs[i]` to `samples.inputToLayoutMs[i]` to locate the first verified layout for that character on the same timeline. Several edits can reach layout together.

The paired `--first-input` workload also reports `samples.keydownQueueMs` from the browser's event timestamp to keydown capture, and `samples.keydownToLayoutMs` from capture to the verified row. The former excludes any delay before the browser timestamps the event. Compare these with the frame intervals to distinguish late event delivery from an editor waiting to render. Frame timestamps describe animation callbacks, not display presentation.

For a separate Chromium trace, add `--presentation` to `--first-input py --rows 12000 --suggestions` and repeat with `--without-popup`. The driver marks each verified text prefix and matches the enclosing renderer frame to `AnimationFrame::Presentation` by ID. The next notification after a layout can belong to an older frame. The trace runs in memory and only the measurements are printed. Allow the last edit to remain on screen for an additional 80 ms before rollback. Tracing itself has a cost, so keep these results separate from the ordinary runs.

The `presentation.layoutToPresentationMs` and `presentation.inputToPresentationMs` arrays follow input order. The latter adds the measured textInput-to-layout latency. Keys rendered together share the same presentation time and count once in `presentation.presentedUpdates`. An unmatched frame or a notification without a submitted frame leaves a `null` at that key. Count those separately. A run with no matching feedback fails. These timestamps measure Chromium's presentation feedback and cannot establish the exact moment a physical monitor displayed the glyph.

Choose `--expressions`, `--identifiers` or `--multicursor` for a focused typing pass in JavaScript, Python and IPython. Add `--sofistik` to include SOFiSTiK comments. Run these passes with the automatic pairing package active and check the same workloads with the bundled packages alone.

Use `--suggestions` with the development fleet and the active Autocomplete package. Leave its suggestion list anchored to the word. The benchmark supplies twelve matching completions, opens the popup before the first character and removes the provider after the trial. Before the timed inputs, it scrolls down and back up with the popup open. Each time, the edge carrying the arrow must meet the cursor line within one CSS pixel. It then verifies all 24 trusted inputs arrived with the popup active. Compare `frameMs` alongside `inputToLayoutMs` because moving the popup arrow can trigger a second style calculation after the edit reaches the view.

To isolate the first edit with the popup visible, run `--first-input py --suggestions --rows 12000` and repeat in another fresh window with `--without-popup` added. Both runs open two Python files and use the same wheel reversal and sequence of 24 keys. The control temporarily disables automatic suggestions in that window and checks that no key arrived with the popup active. Compare the first two keys separately from the rest of each visit. The supplied provider bypasses language server completions, so measure server startup and time to the first real result separately.

The script checks the explicit home, disabled window-state persistence and an empty workspace. The default empty untitled editor can stay open. Only synthetic files are created and removed in the scratch profile. On Linux the probe temporarily suppresses writes to the PRIMARY selection. Use `--rows N` for one size between 480 and 200000 rows. The default covers 480 and 12000 rows each in JavaScript and Python. `--sofistik` also requires the SOFiSTiK grammar.

### Frame gaps during a typing burst

The Windows comparison used Electron 45.8.2, 253 active development packages, One Day themes, a 525 × 1276 wrapped viewport and an idle interval of 6.06–6.07 ms. The two versions used the same installed dependencies and Autocomplete `b297db8`. Both ran `--first-input py --rows 12000 --suggestions` with 24 keys spaced 20 ms apart. A used the previous caches and B retained unchanged line geometry and indentation during single-row edits. Four pairs ran in A B B A B A A B order, each in a fresh window.

The table pools the 23 inputs after the first character and the frame intervals starting at or after the first textInput in each visit. Times are median / p95 / maximum in milliseconds. The last column estimates missed callbacks from each window's measured idle interval.

| File   | Version | Input to layout     | Frame interval       | Missed |
| ------ | ------- | ------------------- | -------------------- | -----: |
| First  | A       | 5.87 / 9.70 / 15.94 | 6.07 / 12.14 / 30.32 |     54 |
| First  | B       | 5.68 / 9.56 / 15.48 | 6.07 / 12.16 / 30.34 |     54 |
| Second | A       | 5.09 / 7.76 / 10.78 | 6.07 / 12.14 / 18.19 |     33 |
| Second | B       | 4.50 / 7.78 / 10.69 | 6.07 / 12.13 / 18.21 |     31 |

Including the interval that straddled the first input gives 87 missed callbacks for A and 91 for B across both files. Every first file had a 24–31 ms interval starting within 4 ms of the first input. Counting only intervals starting at or after the second input, the worst gap was 18.22 ms in both versions. With `--without-popup`, two pairs produced 14 and 13 missed callbacks across both files using the table's cutoff.

The cache changes reduced repeated work, with no consistent improvement in frame p95. In separate instrumented passes the median number of line-start lookups by the first layout after a key in the second file fell from 450 to 252 with the Core change alone and to 152 with Indent Guide also updated. In a separate buffer benchmark, alternating insertion and deletion followed by reads across 168 rows took 32.1–33.5 µs per iteration for A and 25.0–27.5 µs for B (range of two medians each). Reading only the edited row took 5.8–6.1 µs and 5.7–6.0 µs respectively.

Keep the original ordered samples when investigating rare stalls. In a separate trial a 72.77 ms gap began 1.98 ms after the first textInput. The next three characters arrived during the gap and reached the same layout. This stall did not recur in the four paired runs. Separate traces showed minor garbage collections lasting up to 5.11 ms and syntax worker message handlers lasting up to 5.11 ms. They cannot establish the cause of the longer gap.

### Typing immediately after a wheel reversal

The wheel probe finishes before typing starts, but the first caret reveal still falls within the native gesture deadline. Previously the reveal switched the editor to a blocking wheel listener and hid native overflow for 160 ms. Chromium repainted `.editor-scroll-frame` at takeover and again on release. Keeping overflow unchanged while switching listeners reproduced both paints. Keeping the passive listener after both axes reached their targets eliminated both. The editor still checks late physical offsets and takes over if they move. A new native pulse starts a new target immediately. An active gesture or a premature scroll end still requires the blocking path.

The comparison used Core `ba401dde0a`, Autocomplete `7766a63`, 253 active development packages, Electron 45.8.2 on Windows, One Day themes, a 525 × 1276 wrapped viewport at scale 1 and a 6.06–6.07 ms idle interval. Four pairs ran `--first-input py --rows 12000 --suggestions` in A B B A B A A B order in fresh windows. A used the previous takeover and B guarded completed gestures. Each window opened two files. The table includes the frame straddling the first input. Times are median / p95 / maximum in milliseconds. Input latency covers keys 2–24.

| File   | Version | Input to layout      | Frame interval       | Missed |
| ------ | ------- | -------------------- | -------------------- | -----: |
| First  | A       | 5.72 / 11.47 / 18.20 | 6.07 / 12.16 / 36.38 |     66 |
| First  | B       | 5.83 / 10.04 / 14.88 | 6.07 / 12.16 / 36.39 |     58 |
| Second | A       | 5.19 / 7.65 / 11.21  | 6.07 / 12.14 / 18.22 |     35 |
| Second | B       | 5.07 / 7.91 / 8.79   | 6.07 / 12.13 / 18.19 |     31 |

Across both files, estimated missed callbacks per window ranged from 22 to 32 before and 20 to 25 after. Host CPU usage ranged from 29% to 43% in both groups. Two further pairs with `--without-popup` gave 42 and 22 missed callbacks in total, but CPU usage was higher for A (46–51% versus 35–36%). Keep this control separate.

In separate Chromium traces, count `Paint` events for the scroll frame in the first 450 ms. Across two visits with suggestions and two without, the count fell from eight to zero. The reversal ended 0.5 CSS px from the initial offset in both versions. Frame p95 stayed near 12 ms in the untraced suggestion runs. Presentation events still had occasional long gaps, including 42.42 ms across the first edit in a traced control without suggestions. The repeated repaints explain some rendering work but do not account for the earlier 72.77 ms stall.

### Presentation during typing with status and caret animations

The One syntax themes faded the caret for 500 ms while the editor changed its blink state every 400 ms. Typing interrupted the fade and started another transition. In the first Python document the Busy Signal dot also pulsed continuously while work was pending. In the second document it was transitioning back to the idle color. Inspect `document.getAnimations()` before the gesture and `PipelineReporter` during it. A steady stream of compositor frames can contain older editor content.

The Windows comparison used a fixed Core source snapshot based on `1cd6039bfb`, the same development packages and installed dependencies within each pair, Electron 45.8.2, 253 active packages, One Day themes, a 525 × 1276 wrapped viewport at scale 1, worker syntax and a 6.06–6.07 ms idle interval. The reference used One `02e0781` and Busy Signal `85dc472`. The updated version moved the hidden input with the caret transform, removed the caret fade and pulsed the dot once for 320 ms. The dot stays orange throughout the task.

Four pairs ran in A B B A B A A B order with two files per fresh window and 24 keys per file. Repeat `--first-input py --rows 12000 --suggestions --presentation` with and without `--without-popup`. The comparison marked verified prefixes in Chromium traces with extra compositor diagnostics in the first two pairs. All 192 keys per version had presentation feedback. The table gives median / p95 / maximum in milliseconds, including the first key. Host CPU usage ranged from 37% to 55% before and 42% to 52% after.

| Measurement                         | Before                | After                 |
| ----------------------------------- | --------------------- | --------------------- |
| Input to presentation, popup open   | 22.66 / 36.25 / 49.70 | 13.26 / 19.75 / 36.50 |
| Input to presentation, popup closed | 19.30 / 31.71 / 59.13 | 10.99 / 18.87 / 33.11 |
| Input to presentation, pooled       | 20.90 / 34.64 / 59.13 | 12.40 / 18.87 / 36.50 |
| Input to verified layout            | 6.07 / 11.03 / 33.84  | 5.64 / 8.72 / 21.84   |
| Verified layout to presentation     | 14.98 / 24.07 / 29.83 | 7.15 / 11.28 / 15.47  |
| Animation callback interval         | 6.07 / 12.17 / 48.47  | 6.07 / 6.13 / 24.25   |

Estimated missed callbacks fell from 115 to 22. The 192 keystrokes reached 186 distinct presentation times before and 191 after. Chromium reported no missing content in the detailed traces. In the first 450 ms per file the compositor drew 589 frames across the eight reference visits and 227 after the change. Fewer frames were needed between edits once the animations had stopped. The intervals between display events alone therefore give a poor estimate of input latency.

In the first two pairs, keeping the previous Busy Signal alongside the Core and One changes gave a median layout-to-presentation delay of 15.14 ms in the first file and 7.74 ms in the second. With the new indicator these medians were 7.55 and 6.84 ms. Separately, moving only the hidden input reduced layout work but left callback p95 at 12.14 ms in five pairs covering ordinary typing and both popup states. The results identify recurring animation costs. They do not establish the cause of the earlier isolated 72.77 ms gap.

### Idle caret transitions

Core `19114801dc` exposes `.is-blinking` on the shared `.cursors` layer after 500 ms without input or cursor movement. The editor toggles `.blink-off` every 400 ms. One Day and One Night (`57568dc`) ease opacity over the first 200 ms of each half-cycle. Typing, moving the cursor or leaving the editor removes the transition. Set `transition-property: none` outside the idle state so an interrupted fade towards full opacity also stops immediately. Reduced motion keeps the blink without interpolation.

The Windows comparison used the same Core snapshot for all runs, Electron 45.8.2, 253 active development packages, One Day themes, wrapping, a 525 × 1276 viewport and 6.06–6.07 ms idle frames. Each fresh window ran `--first-input py --rows 12000 --suggestions --presentation` over two files. The transition durations were 0, 100, 150 and 200 ms with suggestions open, then the reverse order with `--without-popup`. The two endpoints ran again in reverse order for each popup state. Only the CSS duration changed.

| Transition | Keys | Input to presentation, median / p95 / max (ms) | Frame interval p95 (ms) | Missed callbacks |
| ---------- | ---: | ---------------------------------------------- | ----------------------: | ---------------: |
| 0 ms       |  192 | 12.74 / 19.39 / 48.04                          |                    6.14 |               34 |
| 100 ms     |   96 | 11.96 / 17.96 / 33.86                          |                    6.12 |                5 |
| 150 ms     |   96 | 13.34 / 19.16 / 30.11                          |                    6.12 |               10 |
| 200 ms     |  192 | 12.04 / 19.15 / 37.36                          |                    6.13 |               19 |

Every key had presentation feedback. Host CPU usage varied from 29% to 53%, so the small differences do not establish a speed advantage. A separate live check at 165 Hz sampled 32 intermediate opacity values in each complete 200 ms fade. Editing and moving the cursor during a fade both restored full opacity with no active transition. Switching reduced motion on and off in the isolated window disabled and restored interpolation.

### First edit after startup

The renderer can prepare the first keyboard transaction in an idle callback after startup. It edits and destroys a private in-memory model with no view, project or language server. Preparation stops if input has already started, the window unloads, or eight consecutive idle callbacks offer less than 12 ms each. The budget is an admission check. Once the transaction starts it runs to completion.

On Windows with Electron 45.8.2, 253 active development packages, One Day themes, wrapping enabled and a 525 × 1276 editor, the idle interval was 6.07 ms. Four pairs of fresh windows ran `--first-input py --rows 12000` in A B B A A B B A order. A used the previous startup sequence and B enabled idle preparation. Both used the same installed dependencies. Each cell below shows the median across runs followed by the full range.

| First file                          | Previous            | Prepared            |
| ----------------------------------- | ------------------- | ------------------- |
| First input to updated layout (ms)  | 22.69 (21.91–24.38) | 18.74 (18.35–20.41) |
| Second input to updated layout (ms) | 9.80 (9.32–10.20)   | 8.68 (8.37–9.42)    |
| Input to layout p95 (ms)            | 9.80 (9.32–10.20)   | 8.85 (8.54–9.42)    |
| Worst frame interval (ms)           | 24.23 (24.22–30.41) | 24.24 (18.13–30.35) |
| Estimated missed callbacks          | 5 (4–6)             | 5 (2–6)             |

Two further pairs with `--suggestions` gave 22.18–22.31 ms and 14.91–15.25 ms for the first input. In the plain typing runs Chromium's rounded first keydown duration had a median of 40 ms in both versions. One prepared run queued the second keydown for 9.27 ms. Check event delivery and frame intervals alongside layout latency. Forcing a synchronous render after the first key gave earlier layout notifications but also delayed delivery of the next key, so the regular frame scheduler remains in use.

Single control pairs gave 18.38 and 18.50 ms for a 480-line Python file, 21.72 and 19.26 ms for 12000 lines of JavaScript, and 24.96 and 21.32 ms for IPython with suggestions. Across the ten pairs, median time from launching the driver to a ready window was 1627 ms before and 1617 ms after. The ranges overlapped. Separate instrumented trials put the private model's creation, edit and disposal at roughly 7–10 ms of idle time.

### First physical key

The renderer also uses spare idle time to load the native keyboard map. It requires at least 6 ms remaining and can use a separate idle callback if the model transaction used the previous budget. The native module still checks the current layout on each physical character. Ordinary key translation now shares one map across AltGr handling, script detection and lookup of the physical key. Custom resolvers still receive their own current layout and map.

The comparison below used Windows, Electron 45.8.2, 253 active development packages, One Day themes, wrapping and a 6.06–6.07 ms idle interval. Each trial opened a fresh window with the same installed dependencies. The previous and updated versions alternated in A B B A B A A B order at 480 lines and A B B A or B A A B at 12000 lines. Each entry gives the median and range in milliseconds for the first character in the first Python document.

| Workload                     | Keydown to textInput, before | After            | Keydown to layout, before | After               |
| ---------------------------- | ---------------------------- | ---------------- | ------------------------- | ------------------- |
| 480 lines, 543 × 1276        | 5.53 (4.93–7.08)             | 1.36 (1.27–1.50) | 30.00 (24.74–40.19)       | 21.87 (20.49–26.37) |
| 12000 lines, 525 × 1276      | 6.30 (5.97–6.62)             | 1.83 (1.43–2.22) | 33.12 (29.58–36.66)       | 24.86 (24.50–25.21) |
| 12000 lines with suggestions | 6.03 (5.48–6.57)             | 1.49 (1.32–1.64) | 29.56 (22.65–36.48)       | 24.38 (22.92–25.83) |

Other renderer tests overlapped part of the small-file trials and the end of the suggestions trials. A separate earlier series overlapped a dependency installation and is excluded. Treat the full layout differences as observations under load. With suggestions, frame p95 varied from 12.21 to 18.22 ms before and 12.19 to 18.22 ms after. The worst gaps were 60.66 and 42.45 ms, with 17–25 and 20 estimated missed callbacks respectively. The most consistent change was the shorter interval before textInput.

Single control pairs showed why both clocks matter. With 12000 lines of JavaScript, the first interval fell from 4.81 to 1.31 ms, yet total time to layout increased from 20.35 to 22.52 ms. IPython with suggestions took 27.86 and 23.74 ms to layout. In the closed-popup Python control the first character reached layout in 28.26 and 24.60 ms, but the updated run also had a 91.03 ms frame gap and a 70.03 ms second input. These single trials cannot establish the cause of the stalls.

### First Python completion

On Windows with Electron 45.8.2, 253 active development packages, One Day themes, wrapping enabled and a 525 × 1276 editor, the idle interval was 6.07 ms. Each condition below started in a fresh window with 12000 lines. Each time column gives median / p95 / maximum in milliseconds over one visit.

| Popup  | File   | Input to layout      | Frame interval       | Estimated missed callbacks |
| ------ | ------ | -------------------- | -------------------- | -------------------------: |
| Open   | First  | 6.41 / 12.01 / 26.22 | 6.07 / 12.17 / 42.52 |                         19 |
| Open   | Second | 5.41 / 8.39 / 11.67  | 6.07 / 12.16 / 18.23 |                         16 |
| Closed | First  | 5.63 / 13.52 / 25.90 | 6.07 / 12.14 / 42.45 |                         16 |
| Closed | Second | 5.52 / 7.23 / 7.54   | 6.07 / 12.14 / 18.18 |                          8 |

The first character took 26.22 ms with the popup and 25.90 ms without it. Both runs show an initial edit cost. The single pair gives no reliable estimate of a difference that small.

A separate check used the bundled Basedpyright 1.40.3 server in a fresh three-file project. Each file contained `value: str = "Word"` followed by `value.ca`. Request completions immediately after the grammar settles and time the first visible `casefold` row, ignoring earlier snippets. Alternate the initial settings notification on, off, off, on across four fresh windows. The server requested the Python and Basedpyright sections twice with the notification (1482 and 1695 ms to the first result) and once without it (1189 and 1223 ms). The adapter now relies on the bundled server's initial requests. Later configuration changes still send a notification.

## Workloads

- `wheel` sends 24 wheel pulses down and 12 up, 100 pixels each, at 20 ms intervals. `held` keeps the left button down at a fixed point. `drag` moves once after pressing and before the first pulse. `moving` moves the held pointer on both axes with every pulse, including during the reversal.
- `select` drags across visible lines. After release it replaces the selection and checks that one undo restores the exact text, range and direction. `edge` holds the pointer near the lower edge for 700 ms.
- `down` and `up` hold Alt+PageDown and Alt+PageUp for 1500 ms with a reversed selection. Each command must scroll in the requested direction and preserve the selection.
- `typing` sends 36 letters at 20 ms intervals in an indented function or a SOFiSTiK comment.
- `expression` sends ` + config.items[0].value` at 20 ms intervals after the expression on the assignment line. An automatically inserted closing bracket can appear before its physical key. The final line must contain the typed expression exactly once, and reverting the typing checkpoint must restore the original source.
- `identifier` appends `_długość_podpór_Δσ_αβγδεζηθι` to a name using one `Input.insertText` event per character at 20 ms intervals, independent of the keyboard layout. Try `--rows 43000` to expose queued input while a large embedded grammar is still parsing.
- `--multicursor` sends 25 letters at 20 ms intervals with 2, 16 and 128 cursors. `multicursor-append` types after an existing name and `multicursor-replace` starts with each name selected. The default fixture has 2400 rows. The minimum is 512 to allow 128 separate functions. The benchmark times the visible primary caret and checks every final cursor position, the full text and restoration of the original selections and source. Use the [multicursor input benchmark](syntax-worker.md#multicursor-input-benchmark) for indentation and worker settlement under sustained load.

## Read the results

Each JSON line records a completed gesture, its grammar, package count, display settings and scrolling parameters. `elapsedMs` runs from the first trusted input through the last input, scroll, selection change or typing layout in the sample. `frameMs` reports the count, median, 95th percentile and maximum interval between animation callbacks across that period. `cadenceMs` is the median of 40 idle intervals. `missed` estimates skipped callback opportunities by rounding each active interval to a multiple of that cadence and counting the excess. These timings describe renderer scheduling. They cannot establish when pixels reached the display.

`inputToLayoutMs` measures from the renderer's trusted `textInput` event to a visible-line layout with matching text and caret. When several characters reach the view together, they share that endpoint. `deltaPx` is the final vertical displacement. `scrollChanges` and `selectionChanges` count editor notifications, which may combine several device events. The script checks visible row coverage during each gesture and the final text, line and gutter positions and pointer selection where applicable. Functional errors fail the run. Timings have no fixed pass threshold.
