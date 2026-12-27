# Typing latency while the worker advances embedded trees

The [continuous input benchmark](continuous-input-performance-2026-12-27.md) exposed two sources of delay. A foreground keystroke could spend several worker turns waiting behind updates of unrelated language layers. Yielding sooner uncovered a second problem. When another edit arrived during a yield, the root update could still be waiting for its old task. The next private input plan then had no current root tree to borrow and had to parse the entire source. This was particularly expensive for fenced Markdown.

## Changes

- `59e6da175a` limits each batch of unchanged trees in the worker to a cooperative 1 ms allowance. The next edit or close wakes the suspended walk. Its revision check retires obsolete work and the existing update loop can retry against the latest source. Inline syntax keeps its synchronous path.
- `f147295386` lets one newly discovered child of an edited-row indentation plan use the remaining shared parser budget. It checks for cancellation and siblings after a microtask. Ordinary updates, groups of children and exhausted budgets retain their task boundary.

The regression test suspends background work and delivers three more edits. Before the fix a subsequent fork could have no baseline. After the fix each fork can use the current root while the rest of the forest is still pending. The completed forest is compared with a fresh parse.

## Controlled comparison

The [timing samples](../benchmark/results/typing-queue-2026-12-27.csv) cover two series on Windows, Electron 45.8.2 and Node 24.24.0. All runs used the same installed dependencies, benchmark, grammar packages and worker backend. A used `48fb53385c5df3d7108c46b31574c4905703e066`. B used the same archive with the two changes above, identical to `f147295386381d2061e655ea360d9955d3dd16b5`. C was an isolated experiment based on B. It allowed a 4 ms batch after a yield when a whole-document transaction waiter existed and no visible range was waiting.

Each letter in the run order denotes a new Electron process with a fresh profile. Series 1 ran A B B A with five measured trials per case. Series 2 ran A B C C B A with four. Both used one warmup, 100 and 300 blocks, and the same three modes. To repeat the workload follow the [benchmark instructions](syntax-worker.md#continuous-input-and-lifetime-benchmarks), set `sizes` to `[100,300]` and select the sample count for the series. Use A and B from this comparison together. The earlier report used a different baseline and its runs contained only the larger documents.

Each paced trial schedules Enter and the twelve characters of `sample_value` at 16 ms intervals. Publication is the applied buffer change. Visible text is the first layout of the actual DOM line containing the character. Multiple characters can first appear together. The benchmark checks each intermediate publication, the cursor and undo/redo. Timings start at renderer arrival and exclude OS input and compositor presentation.

## Continuous typing

Each A and B row pools 234 events from 18 bursts per variant. Times are milliseconds. Medians average the central pair and tail percentiles use nearest ranks. The events in each burst share a queue. These are local observations with substantial run-to-run variation.

| Document | Blocks | Queue p95 A → B | Publication p95 A → B | Visible median A → B | Visible p95 A → B | Visible p99 A → B |
| -------- | -----: | --------------: | --------------------: | -------------------: | ----------------: | ----------------: |
| HTML     |    100 |       1.3 → 0.1 |           16.5 → 12.9 |        16.10 → 18.35 |       27.7 → 24.6 |       30.1 → 28.0 |
| Markdown |    100 |       0.9 → 0.1 |           16.7 → 15.2 |        16.65 → 19.10 |       26.2 → 25.2 |       31.3 → 26.8 |
| HTML     |    300 |      37.4 → 0.1 |           54.8 → 15.4 |        22.80 → 17.75 |       61.2 → 27.9 |       73.0 → 31.7 |
| Markdown |    300 |      99.4 → 2.8 |          130.3 → 18.6 |        36.75 → 18.20 |      132.3 → 25.4 |      171.5 → 38.5 |

The largest gains were in the 300-block documents. At 100 blocks median visible latency rose by about 2–2.5 ms even as publication became faster. The pooled p95 delay between scheduled and actual arrival was at most 2.2 ms. In B, 29 of 234 HTML events and 21 of 234 Markdown events at 300 blocks first appeared with a later edit. They are included in visible-text latency.

## Command and settlement costs

The following medians cover 18 trials per variant. Single Enter and queued Enter plus `insertText("work()")` are distinct command workloads. The last two columns describe the paced workload. The last column measures only the remaining wait after the final buffer publication.

| Document | Blocks | Single publication A → B | Single settlement A → B | Queued final publication A → B | Burst settlement A → B | After last publication A → B |
| -------- | -----: | -----------------------: | ----------------------: | -----------------------------: | ---------------------: | ---------------------------: |
| HTML     |    100 |            16.50 → 13.65 |           45.00 → 45.60 |                  33.85 → 38.00 |        208.95 → 212.65 |                 9.70 → 13.75 |
| Markdown |    100 |              9.10 → 9.60 |           21.60 → 25.00 |                  23.55 → 22.50 |        211.55 → 220.30 |                10.85 → 16.25 |
| HTML     |    300 |            10.05 → 10.80 |           29.85 → 37.95 |                  29.85 → 20.50 |        220.25 → 225.10 |                15.95 → 24.65 |
| Markdown |    300 |            10.70 → 12.10 |           32.05 → 44.85 |                  34.60 → 26.85 |        256.15 → 229.60 |                17.15 → 27.90 |

B trades additional background completion time for shorter waits during a burst. In the 300-block documents a single Enter reached the buffer 0.75–1.40 ms later and full syntax settlement took 8.10–12.80 ms longer. The queued pair finished sooner for both large fixtures. The 100-block HTML pair took 4.15 ms longer.

## Choice of scheduling policy

The scheduling decision uses only runs within the second series when comparing B and C. At 300 blocks C reduced median HTML burst settlement from 220.45 to 211.00 ms and p95 visible latency from 26.4 to 23.9 ms. In Markdown the corresponding values rose from 223.45 to 226.25 ms and from 24.5 to 31.7 ms. C also raised Markdown p95 queue wait from 0.1 to 7.7 ms. B kept visible p95 below 27 ms in both large fixtures in that series and avoids coupling the background slice to the lifetime of a waiting consumer.

The two series gave different absolute values. In series 1 the 300-block p95 visible delay fell from 58.3 to 29.3 ms for HTML and from 159.0 to 27.6 ms for Markdown. In series 2 it fell from 71.1 to 26.4 ms and from 43.1 to 24.5 ms respectively. The tables pool the underlying samples across both series.

## Correctness checks

The B runtime passed 3174 local unit tests. The input audit at `lem` revision `cf3b7d9de52f2aa19e1dfa03c2ca21825f012e76` passed all 329 tests across 121 grammar definitions with a stable fingerprint of `c8e1af274a6843c11c913ad930ede79bd050263656cc6c4fa9db8c6b2779392d`. An additional 313 Electron integration tests passed on the shared checkout with the same syntax implementation. These covered scheduling, language ownership, input cancellation, highlighting, single and multicursor indentation, and streamed worker requests.

## Reading the data

Use `series`, `run`, `variant`, `fixture`, `blocks`, `mode` and `trial` to group observations. For `paced-input`, subtract `arrival_ms` from `invoked_ms`, `publication_ms` or `visible_text_ms` to obtain queue, publication and visible-text delays. The key index starts at 1 for Enter. A blank `layout_ms` records a merged update. The settlement timestamp appears only on the last row of a trial. Single and queued command rows instead record first and final publication from the command start, followed by an explicit synchronous layout and grammar settlement.
