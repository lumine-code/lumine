# CSS motion and hidden views, 2026-12-31

The audit covered Core, 172 editor packages and 79 language packages. It searched shipped styles and runtime sources for CSS and scripted animation, transitions, permanent compositor hints and frame callbacks. The workspace CSS check covered 292 repositories. The renderer comparisons below exercise selected workloads. They do not measure each package independently.

## What changed

- Tasks and Git Center signal the start of work once. Their status markers stay visible until the operation finishes. Settings keeps install stripes stationary. A search or a loading view that needs continuous feedback can still animate while visible.
- A collapsed dock keeps the size of its content. Use the inert dock wrapper and inactive pane item to stop covered indicators and suspend scrollbar measurements. A restoration placeholder outside the wrapper stays visible. An open drop target and a generic inert control are different cases.
- A running notebook cell retains an execution stripe. Only the visible gutter moves. REPL waiting bars have dedicated classes so they cannot animate arbitrary output or change Autocomplete descriptions.
- Core and Markdown Preview use CSS rings in place of animated background images. They support reduced motion, delayed reveal and fixed geometry. A refresh can complete before the spinner starts. One keeps its two rings and releases them when their host is hidden.
- The cursor layer keeps its dimensions across overtype blinks. Wrap Guide defers hidden measurements. Marker batches new style probes, and Scrollmap skips layout reads for unchanged bound tracks.

## Typing with work in progress

The reference used Core `6245d05972`, One `57568dc`, Tasks `a664082` and Git Center `9af2129`. The two variants shared the same installed dependencies. Each fresh Windows window used Electron 45.8.2, 253 active development packages, One Day themes, a 525 × 1276 wrapped viewport at scale 1, worker syntax and a 6.06–6.07 ms idle interval.

In an isolated profile, show a bottom dock item containing a dock loading view, an in-place refresh with `aria-busy="true"`, a small spinner, an indeterminate progress bar and a scrollable region. Scroll to 127 px, hide the dock, change the scrollable content height, reopen and hide it again. Keep two visible status fixtures on screen during the input pass. Use a Tasks status with `data-running="true"` and an `.icon-tools` child, and a Git Center branch icon with `.icon-sync.animate-rotate`. These fixtures exercise the real styles without starting an external build or fetching a repository.

Use the [interaction benchmark](editor-interactions.md) with `--first-input py --rows 12000 --suggestions --presentation`. Run the closed control with `--without-popup`. The order was A B B A B A A B, alternating popup state between pairs. Each window received 24 keys in each of two files. CPU usage ranged from 22% to 35% for A and from 24% to 41% for B. All 192 keys in each variant had Chromium presentation feedback. Times below are median / p95 / maximum in milliseconds.

| Measurement                            | Reference             | Updated               |
| -------------------------------------- | --------------------- | --------------------- |
| Input to presentation with suggestions | 21.83 / 30.75 / 48.09 | 13.34 / 22.03 / 38.01 |
| Input to presentation without popup    | 19.43 / 30.66 / 44.75 | 11.01 / 18.75 / 32.66 |
| Input to presentation, pooled          | 20.74 / 30.66 / 48.09 | 12.28 / 20.93 / 38.01 |
| Input to verified layout               | 5.47 / 8.57 / 24.63   | 5.59 / 9.37 / 22.24   |
| Verified layout to presentation        | 15.38 / 22.00 / 25.67 | 7.39 / 11.59 / 18.35  |
| Animation callback interval            | 6.07 / 12.15 / 36.42  | 6.07 / 6.11 / 24.25   |

Estimated missed callbacks fell from 88 to 15. Some keys shared a paint, with 189 and 185 distinct presentation times respectively. The main difference followed layout. The time to the verified row was slightly higher in the updated runs. These results apply to the simulated concurrent work above. Both versions already produced zero draw frames in the 450 ms idle control.

## Isolated checks

- Across four runs per version the dock had five running CSS animations before closing and after reopening. While closed, it had five before the change and zero after. Its scroll offset remained 127 px and the wrapper kept its 268 px height. Chromium already culled drawing in the closed dock. The visible status fixtures alone produced 74–75 compositor draws per 450 ms after settling, then zero with the updated styles.
- A separate fixture combined an installing package card, a running notebook cell, five waiting bars and a loading Markdown preview. During 450 ms of visible activity Chromium recorded 75 style updates and 150 paint events before, then one style update and zero paint events. The visible hatch, waiting bars and Markdown ring still moved. Marking the notebook and outputs inactive and deferring the cell left no running fixture animations.
- Drawing 96 new marker classes caused 97 layouts before and two after in every run. Cached redraws required zero layouts in both versions. The sampled pixel matched. Thirty horizontal moves triggered 30 scoped Wrap Guide configuration checks before and zero after. Fifteen hidden column changes caused 15 position calculations before and zero after. The revealed guide was at the expected 630 px in both versions.
- The [workspace panel pass](../benchmark/workspace-panels.js) opened 16 items and cycled six documents 18 times per mode. In a single pair the median time to the first correct layout with docks open was 18.96 and 19.10 ms. With docks hidden it was 10.53 and 10.63 ms. These trials show no clear tab-switching improvement. Tree View, Navigation and Outline each delivered 12 wheel changes and 492 px displacement with zero measured drift in both versions.
