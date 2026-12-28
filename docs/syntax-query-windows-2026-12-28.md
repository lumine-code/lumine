# Tree-sitter queries in small windows

## Outcome

The selected implementation compares literal predicate lengths before reading text from an exact snapshot. It also evaluates matching captures in one pass. Custom text readers still run, and capture-to-capture comparisons use the existing binding. The query budget now excludes time spent parsing a required tree during a predicate and restores its context after clock failures.

The [raw results](../benchmark/results/syntax-query-windows-2026-12-28.csv) cover 14 workloads. The clearest improvements were in JavaScript, TypeScript and Python highlight captures. Across paired one-row and eight-row windows, median time decreased by 3.5% to 6.8% in these three languages. The TypeScript one-row result was effectively flat in separate processes. Paired Markdown results and HTML injection queries changed by less than 1%. The independent eight-row CSS result was slower, 235.78 to 276.66 µs, while the paired effect was a 2.2% reduction. The differing results make the CSS effect uncertain.

## Measurement

Run `node benchmark/syntax-query-windows.js` from the editor checkout to measure the current implementation in a fresh process. To compare older revisions, use the same benchmark file and installed dependency versions on both sides. The benchmark loads the packaged WASM and query sources, builds a tree over a piece tree and verifies capture names, patterns, node types and UTF-16 ranges against the binding before timing. Each round visits 32 predetermined windows twice, verifies the total number of captures and reports mean microseconds per window. Timed work is limited to warm queries. Parsing, query compilation, scope resolution, rendering and worker messaging are outside these intervals.

Windows runs used Node 24.24.0 and the dependency tree of Core `30f3662386c1f421677a160edaab0ee8d1fa5829`. Measurements used an exclusive workspace slot. Installed language revisions were JavaScript `2168cda`, TypeScript `d2ecfd8`, Python `995cc0d`, HTML `466cf8d`, GFM `7685006` and CSS `624a02d`. The later additions to JavaScript and TypeScript built-in method lists were checked separately.

| Arm | Changes over the common base                                                         |
| --- | ------------------------------------------------------------------------------------ |
| A   | Original queries and query budgets                                                   |
| H   | Selected clock fix `c2e60ece87` and predicates `f93929620e`                          |
| F   | H with reusable per-pattern callback arrays indexed by the original predicate table  |
| G   | H with a common callback for patterns with no text predicates within each query call |

The alternating comparison ran all four implementations against the same immutable tree in each of two processes. The initial orders were AFGH and HGFA. Each process warmed each arm twice, then ran 16 rounds, rotating the starting arm and reversing the sequence every four rounds. F and G offered no consistent additional benefit across workloads, so H keeps the per-call handling of predicate tables. The independent comparison used eight fresh processes in AHHAHAAH order, each with two warmup rounds and seven timed rounds. All 2,576 timed rounds are in the CSV.

## Results

The paired columns give median round times over 32 rounds per arm, and the change column gives the median of the 32 individual percentage changes from A to H. Negative values mean less time. The independent columns give median round times over 56 rounds per arm. The two query operations measure highlight captures and injection matches respectively.

| Scope           | Operation | Rows | Paired A (µs) | Paired H (µs) | Median paired change | Independent A (µs) | Independent H (µs) |
| --------------- | --------- | ---: | ------------: | ------------: | -------------------: | -----------------: | -----------------: |
| source.js       | captures  |    1 |        149.83 |        139.28 |                -6.8% |             159.05 |             145.36 |
| source.js       | captures  |    8 |       1090.29 |       1051.58 |                -3.5% |            1059.80 |            1018.45 |
| source.ts       | captures  |    1 |        113.08 |        106.60 |                -5.2% |             101.27 |             101.25 |
| source.ts       | captures  |    8 |        780.83 |        747.14 |                -4.3% |             750.77 |             714.46 |
| source.python   | captures  |    1 |         55.01 |         50.69 |                -5.3% |              51.35 |              47.36 |
| source.python   | captures  |    8 |        365.71 |        348.68 |                -5.9% |             364.43 |             338.02 |
| text.html.basic | captures  |    1 |         44.26 |         43.91 |                -1.8% |              44.45 |              44.36 |
| text.html.basic | captures  |    8 |        342.63 |        327.68 |                -2.3% |             334.54 |             321.52 |
| text.html.basic | matches   |    8 |         53.75 |         51.78 |                 0.6% |              83.57 |              52.21 |
| source.gfm      | captures  |    1 |          5.16 |          5.17 |                -0.2% |              10.59 |               5.65 |
| source.gfm      | captures  |    8 |         12.40 |         11.80 |                 0.4% |              21.15 |              11.94 |
| source.gfm      | matches   |    8 |          9.97 |          9.68 |                 0.2% |              16.76 |               9.88 |
| source.css      | captures  |    1 |         35.03 |         33.00 |                -3.9% |              50.44 |              42.16 |
| source.css      | captures  |    8 |        195.43 |        190.50 |                -2.2% |             235.78 |             276.66 |

## Correctness

The isolated candidate passed 3,303 Core unit tests and 976 syntax integration tests. These included literal and regular expression predicates, repeated and missing captures, Unicode lengths, bounded comparisons on large nodes, cancellation and nested parse budgets. Electron tests checked changes, undo and redo with JavaScript, Python and TypeScript in both syntax execution modes, including JavaScript in HTML and Python in Markdown.
