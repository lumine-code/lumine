# Wheel input audit, 2026-12-29

The Windows reference was Lumine `a1d65db631` with Electron 45.8.2 and Node 24.24.0. The comparison used disposable editor profiles. The full development window loaded 252 packages. Controlled event ordering in renderer specs, discrete Electron input and precise Chrome DevTools Protocol input cover different failure modes. Neither injection method identifies the physical device or proves a monitor deadline.

## Results

| Case | Interaction                                                                                                       | Regression check                                                                                                                                                                                                                 |
| ---- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01   | Type over a selection, reveal a position, issue a keyboard command or set the current offset during a wheel glide | Ignore further compositor offsets after a takeover. The discrete selection probe kept the caret visible in both directions. One undo restored the exact text, range and direction.                                               |
| 02   | Move between text, synchronized panes and the minimap                                                             | Tested both directions after 0, 3, 6 and 18 frames. From 2000, two positive 120 px steps ended at 2240 and 2120 in the paired panes. Reversals moved the first pane back from its current position. Both minimap targets passed. |
| 03   | Change wrapping during a glide                                                                                    | Apply the delta relative to the restored buffer anchor. A downwards probe from buffer row 101 previously landed at 28. It landed at 110 with the correction. Check the anchor on both wrap transitions.                          |
| 04   | Widen the view or replace long lines with short ones                                                              | Constrain X after measuring the new longest line, including partial shrinkage. Verify visibility before another wheel event.                                                                                                     |
| 05   | Grab a thumb, issue a command or reverse over result controls during native motion                                | Check both positions again after the previous trajectory ends. Exercised 112 discrete list cases across both binding forms. Jupyter results reversed over their close button, grip and rail and with Alt.                        |
| 06   | Release a rectangular selection before the last scroll event                                                      | Consume the physical offset and final pointer without another edge step. Check edited rows and undo, including a reversal and replacement of the editor.                                                                         |
| 07   | Request reduced motion                                                                                            | In a separate process with the media preference enabled, a trusted wheel moved from 5000 to 5120 in one update. Exercise live preference changes and detached windows.                                                           |
| 08   | Set one axis while the other has an unpublished offset                                                            | Acknowledge only the written axis. Keep the pending coordinate for hit testing, selection and the next modified pulse.                                                                                                           |
| 09   | Start with a horizontal or diagonal step larger than the viewport                                                 | A 1200 px impulse crossed the full distance in a 550 px view. Check Shift and distinguish an initial jump from coalesced input during motion.                                                                                    |
| 10   | Use Shift across native and renderer input                                                                        | Only redirect pure vertical input outside macOS. Verify X, Y and diagonal inputs in pixels, lines and pages.                                                                                                                     |
| 11   | Scroll over a fixed decoration or documentation popup                                                             | Inspect the original event path even after synchronous dismissal. A short tooltip dismissed and forwarded 75 px. A long tooltip and its nested list reversed at both limits without moving the editor.                           |
| 12   | Chain from a nested viewport                                                                                      | Explicit and declarative children preserve their parent's multiplier, position notifications and containment. A fitting result must leave the entire editor gesture passive.                                                     |
| 13   | Reverse a direct impulse before a frame                                                                           | Both impulses were consumed even if their sum is zero. A rail must never apply the second pulse twice or pass it to the parent.                                                                                                  |
| 14   | Release without the last mousemove                                                                                | Use the release coordinates for an existing drag, preserving a plain click and the original selection anchor.                                                                                                                    |
| 15   | Change a scroll setting on a standalone editor                                                                    | Re-evaluate the mounted port on a settings change without forcing a render in the test. Preserve explicit overrides and release observers on detach.                                                                             |

## Embedded results

On a fitting Jupyter REPL result the original discrete six-step probe sometimes advanced only 600 of 720 px down and 360 of 720 px up. The inner port claimed the wheel without moving. When the result passed under the pointer the parent could switch from the compositor to JavaScript. After the change both directions reached 720 px. A separate 30-pulse sequence over a fitting result in a full Python window stayed native for all 3600 px. This is a displacement check. The interval between injected pulses is not a frame-time measurement.

For a result with its own range, test the default boundary after a pause on both edges. Then enable output scroll chaining without reopening the result. Updating only the computed overscroll style can leave Chromium using an earlier boundary. Two outward impulses with chaining enabled moved the outer document 240 px. Disabling it kept that document stationary. See [nested scrolling](list-virtualization.md#nested-scrolling).

## Retiring text layers

At gain 0.5 an odd physical position can project to a half pixel. In the original implementation the animated band rounded 44752.5 down while the resting transform rounded it up. Both the gutter and the text moved by one physical pixel as ClearType returned. Align the initial half-step, the mounted band and its end with the output grid. At fractional scale the timeline and the browser's CSS offset readback can differ slightly. Reuse the final painted pixel only for the matching position. Preserve the logical reading offset for subsequent input.

The initial Windows sweep exercised 720 two-axis positions, including large documents. There were 347 shifts before the correction and zero after it. Another 1344 positions covered further zoom factors and gains. A separate full-window check compared text and gutter geometry and luminance displacement in 67 pairs of captured frames. The comparison used the same settled native offset before and after releasing the animations. Images, private fixtures and traces stay outside the repository.

## Chromium's scroll delta limit

Keep Chromium's default `LimitScrollDeltaToScrollerSize` for the whole application. The [feature declaration](https://chromium.googlesource.com/chromium/src/+/HEAD/ui/base/ui_base_features.cc#258) enables the limit. The [input handler](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/input/input_handler.cc#1793) caps each affected component separately. It excludes direct manipulation, inertial phases, scrollbar input and page or document steps.

Three fresh Windows Electron 45.8.2 processes using Chromium 156.0.8078.159 compared the default, explicitly enabled and disabled settings with the same trusted wheel inputs. The editor control below bypassed Lumine's large-step handling in the diagnostic process only. The table gives final displacements in CSS pixels. Every target had room to scroll.

| Target                                         | Input          | Default        | Disabled       |
| ---------------------------------------------- | -------------- | -------------- | -------------- |
| Editor control, 550 × 360, gain 1              | X 1200, Y 1200 | X 550, Y 360   | X 1200, Y 1200 |
| Lumine editor, same viewport and gain          | X 1200, Y 1200 | X 1200, Y 1200 | X 1200, Y 1200 |
| Lumine editor, gain 0.5                        | Y 1200         | 600            | 600            |
| Managed list, 85 high                          | Y 120          | 85             | 120            |
| Jupyter result, 100 high                       | Y 800          | 100            | 800            |
| Same result, six discrete impulses 25 ms apart | 6 × Y 120      | 700            | 720            |
| DOM viewport, 130 high, precise pixel input    | Y 700          | 700            | 700            |

The observed cap affected the start of a discrete gesture. A burst can extend an existing trajectory beyond a single viewport. Global disabling would let one impulse skip several screens in compact lists and outputs. The editor already preserves the full requested distance. The setting does not address release alignment or the cost of blocking listeners. Timing two scrolls covering different distances does not measure a rendering speedup.

## Reproduction

Run these commands from the editor repository with the local environment described in [Writing specs](writing-specs.md). The last command requires a desktop where Chromium interpolates discrete wheel input. It deliberately checks for an intermediate frame. The functional tests set the notification order directly so they can run independently of refresh rate.

```sh
node --test "test/unit/ui/scroll/*.test.js"
node script/test-renderer.js test/integration/editor/view/native-scroll.test.js test/integration/editor/view/native-scroll-tabs.test.js test/integration/editor/view/horizontal-scroll-bounds.test.js test/integration/editor/view/editor-scroll-preferences.test.js test/integration/editor/view/text-editor-component-scrolling.test.js test/integration/ui/scroll test/integration/workspace/workspace-element.test.js
node script/test-renderer.js benchmark/editor-wheel-handoff.test.js
```

For input latency, gesture cadence, selections and grammar coverage use the [interaction benchmark](editor-interactions.md) and [paired measurements](editor-interactions-2026-12-28.md). Run performance measurements separately from dependency installation and other test processes.
