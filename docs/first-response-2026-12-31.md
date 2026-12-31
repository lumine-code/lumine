# First Markdown, equation and language-server results

Windows x64, 2026-12-31. The median first equation took **100 ms** after the change, down from **211 ms**. The first TypeScript answer reached the panel 41 ms after grammar settlement, down from 133 ms. The corresponding Python time dropped from 796 to 660 ms.

## Comparison

A was the original code and B included all four changes. C used the same code as B except for the original Basedpyright adapter. Each run opened a new isolated development window under the `lem perf` lock. The editor snapshots shared Core `23e48569fc`, installed dependencies, 253 active packages, One Day themes, wrapping, scale 1, Node 24.24.0 and Electron 45.8.2. The following revisions identify the code under test. For Core the updated tools and generated MathJax graph were overlaid on the same base to isolate them from unrelated work.

| Component            | A            | B            |
| -------------------- | ------------ | ------------ |
| Core tools           | `23e48569fc` | `b119644dda` |
| IDE                  | `cd8bc21`    | `5ce0a51`    |
| ESLint adapter       | `6c647ea`    | `6c25f6e`    |
| Basedpyright adapter | `9ca5f39`    | `a37fe25`    |

The TypeScript adapter stayed at `9441e21`. Run order was A18i, B19i, B20i, A21i, A22i, B23i. B20i and A21i lost focus during the trial or its typing control. The tables replace that pair with B24i and A25i in the same variant order. CPU is mean host utilization during the Markdown and server probes. Earlier trials under higher load were variable. In particular, a new engine took 229 ms at 41% host utilization, and an original engine took 231 ms at 68%. Those exploratory runs preceded the Python change.

Times are milliseconds. Triples give median / p95 / maximum within a run. Medians in the text compare the three runs per variant, or four per variant for the Python control. Cold means the first use in a fresh renderer. The operating system's file cache was left alone.

## Markdown and MathJax

Render a numbered sentence with bold and inline code, then the same inline equation `$a^2+b^2=c^2$` with changing prose, then a different `$x^2 + n$` each time. Finally render a fenced TypeScript declaration. Use fragment mode, with HTML, task checkboxes and front matter off. Await `renderAsync` with math enabled for equations, checking the returned SVG. Measure parsing, conversion and sanitization through HTML delivery. Exclude DOM mounting and editor syntax highlighting.

The warm samples follow one first call per case. There were 100 prose, 50 repeated equation, 40 new equation and 100 code fence samples per trial. The first prose conversion changed little. Parser reuse helped subsequent calls without caching the resulting document.

| Run  | CPU % | First prose | First equation | Warm prose         | Repeated equation  | New equation       | Code fence         |
| ---- | ----- | ----------- | -------------- | ------------------ | ------------------ | ------------------ | ------------------ |
| A18i | 25.0  | 16.92       | 211.24         | 0.57 / 0.85 / 1.09 | 0.72 / 0.91 / 1.00 | 1.86 / 2.50 / 2.93 | 0.55 / 0.63 / 0.93 |
| B19i | 26.0  | 16.52       | 101.30         | 0.32 / 0.46 / 0.56 | 0.47 / 0.58 / 0.82 | 1.52 / 2.02 / 2.33 | 0.33 / 0.45 / 0.55 |
| B24i | 27.0  | 16.88       | 100.32         | 0.33 / 0.44 / 0.56 | 0.47 / 0.66 / 0.74 | 1.53 / 2.13 / 2.25 | 0.32 / 0.41 / 0.66 |
| A25i | 27.5  | 16.68       | 248.44         | 0.56 / 0.75 / 1.06 | 0.72 / 0.88 / 1.06 | 2.26 / 3.09 / 3.35 | 0.63 / 0.99 / 1.15 |
| A22i | 22.0  | 16.47       | 206.28         | 0.56 / 0.69 / 0.89 | 0.72 / 0.85 / 1.03 | 2.03 / 2.60 / 2.73 | 0.55 / 0.65 / 0.84 |
| B23i | 22.7  | 15.99       | 98.02          | 0.32 / 0.47 / 0.57 | 0.46 / 0.52 / 0.68 | 1.47 / 1.94 / 2.13 | 0.32 / 0.38 / 0.60 |

## Language servers

Open TypeScript first and then Python in a synthetic project with a 525 × 1276 editor. Use two documented functions called `alpha` and `bravo`, a row containing `alpha(1, 2);  bravo(2, 1)`, and a type mismatch. Append 1,200 numbered declarations, each followed by nine comment lines. Use strict TypeScript with no emit and basic Python checking. The files contained 12,006 and 12,010 lines.

Request hover at column 2 of the call row as soon as the grammar settles. Check the first response contains `alpha` and that the panel is connected on the next animation callback. Each run succeeded on the first attempt. The first six timing columns are relative to the start of opening that file. The editor and server start concurrently. The panel sample includes rendering and scheduling and does not measure screen presentation.

When TypeScript was ready and ESLint was still starting, median time from grammar settlement to sending hover fell from 98 to 5 ms. The bundled ESLint server cannot provide hover. Waiting for its handshake was delaying the request. Median time from opening the file to the first panel changed from 715 to 644 ms for TypeScript and from 975 to 854 ms for Python.

The last column is a separate control. After 12 warm hovers, request signature help from a real ready server followed by a simulated second session that takes 240 ms to finish starting without providing a result. The duration includes selection and the primary server's reply. This isolates waiting for an irrelevant session. An earlier eligible server still has priority.

| Run  | Language | File open | Grammar ready | Server running | Hover sent | Reply  | First panel | Signature + follower |
| ---- | -------- | --------- | ------------- | -------------- | ---------- | ------ | ----------- | -------------------- |
| A18i | ts       | 276.79    | 591.23        | 478.46         | 688.97     | 705.16 | 724.04      | 245.57               |
| A18i | py       | 42.16     | 178.81        | 260.37         | 271.78     | 936.61 | 975.13      | 246.10               |
| B19i | ts       | 274.34    | 603.13        | 458.07         | 608.38     | 620.30 | 644.48      | 2.62                 |
| B19i | py       | 43.48     | 185.36        | 273.11         | 277.55     | 884.57 | 923.94      | 2.47                 |
| B24i | ts       | 292.66    | 629.34        | 500.08         | 634.35     | 648.88 | 671.02      | 3.95                 |
| B24i | py       | 46.22     | 185.65        | 276.74         | 282.74     | 804.05 | 843.89      | 2.64                 |
| A25i | ts       | 270.94    | 571.32        | 462.09         | 676.70     | 689.96 | 714.56      | 244.50               |
| A25i | py       | 43.71     | 182.03        | 245.97         | 250.49     | 948.85 | 981.92      | 244.14               |
| A22i | ts       | 285.94    | 582.13        | 468.77         | 651.68     | 666.91 | 698.09      | 241.71               |
| A22i | py       | 44.05     | 181.80        | 248.34         | 251.55     | 829.03 | 862.93      | 245.86               |
| B23i | ts       | 260.60    | 570.29        | 443.70         | 574.83     | 582.97 | 606.81      | 1.37                 |
| B23i | py       | 46.52     | 194.26        | 294.62         | 297.39     | 815.53 | 854.16      | 1.46                 |

## Python adapter control

Keep Core, IDE and the other adapters fixed. Alternate the original launch (C) and the bundled 1.40.3 launcher (B). The server's first search path query and its immediately repeated watcher query use the same interpreter, working directory and arguments. Only that synchronous pair shares an answer. The version query, background worker, subsequent configuration changes and separately installed servers keep their own probes.

The median request-to-reply time went from 606 to 477 ms. The median opening-to-panel time went from 893 to 806 ms. The ranges overlap and the first B trial was slower than its paired control. The remaining time includes interpreter discovery and server analysis.

| Run | CPU % | Python request to reply | Python grammar to panel | Python open to panel |
| --- | ----- | ----------------------- | ----------------------- | -------------------- |
| C10 | 17.1  | 581.74                  | 697.29                  | 881.44               |
| B11 | 16.8  | 581.37                  | 740.52                  | 916.03               |
| B12 | 18.8  | 472.46                  | 608.71                  | 783.51               |
| C13 | 14.8  | 629.65                  | 729.97                  | 906.40               |
| C14 | 12.9  | 556.50                  | 659.46                  | 834.94               |
| B15 | 15.1  | 476.62                  | 624.21                  | 821.29               |
| B16 | 16.1  | 477.84                  | 607.89                  | 790.65               |
| C17 | 17.0  | 630.20                  | 720.54                  | 904.95               |

## Typing control

After closing the project, run the [interaction benchmark](editor-interactions.md) with `--rows 480 --typing-only --samples` in the same focused window. It sends 36 inputs per language. The viewport was 543 × 1276 and the median idle interval was about 6.07 ms. Missed callbacks are estimates against that cadence. These trials do not establish an overall typing speedup.

| Run  | Language      | Input to layout      | Frame interval      | Missed |
| ---- | ------------- | -------------------- | ------------------- | ------ |
| A18i | source.js     | 4.90 / 12.08 / 17.19 | 6.07 / 6.13 / 12.15 | 3      |
| A18i | source.python | 5.10 / 7.64 / 8.15   | 6.07 / 6.11 / 6.16  | 0      |
| B19i | source.js     | 5.32 / 14.53 / 17.38 | 6.07 / 6.13 / 18.21 | 4      |
| B19i | source.python | 4.62 / 7.47 / 7.50   | 6.07 / 6.11 / 6.21  | 0      |
| B24i | source.js     | 4.87 / 11.93 / 16.21 | 6.07 / 6.11 / 12.15 | 3      |
| B24i | source.python | 4.81 / 7.00 / 7.44   | 6.07 / 6.10 / 6.22  | 0      |
| A25i | source.js     | 4.40 / 12.80 / 13.57 | 6.07 / 6.13 / 12.18 | 3      |
| A25i | source.python | 4.68 / 7.41 / 7.50   | 6.06 / 6.11 / 6.19  | 0      |
| A22i | source.js     | 4.36 / 12.96 / 13.18 | 6.07 / 6.13 / 12.16 | 3      |
| A22i | source.python | 4.73 / 7.39 / 7.46   | 6.07 / 6.11 / 6.14  | 0      |
| B23i | source.js     | 4.56 / 13.13 / 14.68 | 6.07 / 6.17 / 12.13 | 3      |
| B23i | source.python | 5.12 / 7.89 / 7.94   | 6.07 / 6.11 / 6.23  | 0      |
