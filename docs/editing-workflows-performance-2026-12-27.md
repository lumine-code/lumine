# Everyday editing performance

## Measurement setup

The [editing benchmark](../benchmark/editing-workflows.test.js) runs 12 commands on visible JavaScript editors in Electron, with the syntax worker, Tabs and Whitespace active. A fixture has 720 plus twice the requested number of rows. The block starts at row 80. The multicursor workloads select every other row, preserving unselected gaps. Paste uses an in-memory clipboard with reformatting disabled.

Variant A is an archive of Core `e3dbe711ab71a4992454317c5d07d868db20eb36`. Variant B uses the same archive with these nine runtime files from `7843529316475aeb7e3da63c21406f06044c231b`. This isolates the editing changes from parallel changes to startup, Git and project indexing.

- `src/editor/operations/rows.js`, `src/editor/operations/join-lines.js`, `src/editor/operations/duplicate-lines.js` and `src/editor/selections/selection.js`
- `src/buffer/edits/independent-edits.js`, `src/buffer/edits/transfer-edits.js`, `src/buffer/text-buffer.js` and `src/buffer/text-store.js`
- `src/syntax/tree-sitter/worker-language-mode.js`

Both variants used independent copies of the installed dependencies for A. Both ran the benchmark from `dbde5a9444` on Windows with Electron 45.8.2 and Node 24.24.0. Each run used a fresh process and profile. The LF series ran A B B A with five timed trials per case. The CRLF series ran B A A B with three. Each had one warmup per case. The [768 timing records](../benchmark/results/editing-workflows-2026-12-27.csv) retain the line ending, run, variant and sample order. Each table entry below is a median of 16 observations in milliseconds.

Command completion includes asynchronous preparation. Layout includes an explicit component update, and settlement continues through `whenGrammarSettled()`. Undo and redo each include their own component update. The benchmark checks the complete text, one publication per command, visible screen rows, selection count, original selections after undo and final selections after redo. Source, output and selection hashes matched across variants. Timed runs exclude verification. A screen row can be a wrapped segment of a joined line. These timings do not measure compositor presentation.

## Command completion

| Operation                          | 12 rows A | 12 rows B | 128 rows A | 128 rows B |
| ---------------------------------- | --------: | --------: | ---------: | ---------: |
| Indent selected rows               |      2.55 |      1.35 |      14.35 |       3.10 |
| Outdent selected rows              |      2.15 |      1.10 |      14.50 |       2.85 |
| Tab over a selection               |      1.70 |      1.00 |      12.50 |       1.80 |
| Toggle line comments               |     16.80 |     18.90 |      22.90 |      22.85 |
| Join selected lines                |      5.95 |      1.50 |      66.85 |       6.85 |
| Move the block down                |      0.95 |      1.05 |       0.90 |       0.75 |
| Duplicate the block                |      0.70 |      0.70 |       0.80 |       0.95 |
| Paste without reformatting         |      0.70 |      0.70 |       0.60 |       0.70 |
| Replace all matches                |      1.50 |      1.65 |       3.35 |       3.55 |
| Apply a whole-document diff        |      2.70 |      2.65 |      12.35 |       3.45 |
| Rename at multiple cursors         |      2.65 |      2.90 |       4.40 |       3.20 |
| Duplicate rows at multiple cursors |      4.25 |      1.50 |      54.55 |       6.35 |

The largest gains came from editing multiple rows together. The 128-row join still emitted the original 254 ordered text splices while updating display geometry once. Copying at 128 cursors retained 128 splices and the existing cursor objects. Both commands avoid the transient selection movements previously used to navigate through each edit. Packages listening for selection and scroll events can therefore see fewer intermediate callbacks.

For 128 rows, the median through layout fell from 75.20 to 12.75 ms for joining and from 60.55 to 10.65 ms for multicursor duplication. Full grammar settlement fell from 93.60 to 31.65 ms and from 81.65 to 38.70 ms respectively. Undo of the multicursor copy fell from 21.55 to 9.70 ms and redo from 21.35 to 8.35 ms.

Some operations showed little change or higher times. Toggling comments on 12 rows took 2.10 ms longer in the pooled median. Undo of Replace All at 128 matches rose from 17.95 to 20.60 ms. In the 128-cursor rename the command completed sooner, while grammar settlement rose from 28.65 to 38.25 ms. These are local samples, and the measurements alone cannot identify the cause of those differences.

## Git patch refresh

Git Panel can refresh a displayed diff by passing an immutable document to `TextBuffer.setTextViaDiff`. For an eligible batch of independent changes on separate rows, the store now adopts that target and shares the persistent history patch. The applied-change journal remains in descending source order. The word index and unsaved change tracking still receive the full update. An unsupported boundary, an overlapping edit or a range tracker that reads intermediate text retains the existing fallback.

For bounded character comparisons, the store also recognizes runs of equal-length substitutions on distinct lines. The removed and inserted character sets must be disjoint, and the unchanged character on each side must belong to neither set. This ensures that maintaining the unchanged positions is optimal and that the boundaries cannot slide. Ambiguous changes, line-ending changes and edits to surrogate code units use the ordinary comparison. A separate local comparison found identical boundaries in 600 generated cases, 240 of which qualified for the shortcut.

The [Git measurements](../benchmark/results/git-patch-workflows-2026-12-27.csv) used [the Git Panel fixture](https://github.com/lumine-code/git-panel/blob/8f68d9c3f12094af8c932c6bcfb1313807758ec5/benchmark/git-patch.test.js) against the same A and B runtimes. Only the pair count and export of per-trial samples changed in the local harness. Each pair comprises context, deletion and addition. The Git read is synthetic. The real patch model, marker layers, buffer and mounted diff view handle each update. The run order was A B B A. Each run alternated five sparse refreshes changing only the middle addition with five dense refreshes changing every addition.

| Pairs | Refresh | Publication A | Publication B | Frame A | Frame B |
| ----: | ------- | ------------: | ------------: | ------: | ------: |
|   200 | Sparse  |          5.20 |          5.40 |   33.55 |   33.90 |
|   200 | Dense   |         20.00 |         13.10 |   33.40 |   33.60 |
|  2400 | Sparse  |         12.95 |         13.30 |   52.10 |   57.70 |
|  2400 | Dense   |         91.50 |         75.45 |  133.10 |  114.95 |

Each cell is the median of ten trials in milliseconds. Publication starts when the repository returns its prepared model. Frame time includes model preparation, publication and the next animation callback after the editor update. The large dense refresh improved on both measures. The small dense refresh showed faster publication with little change in the frame result. Sparse refreshes showed no improvement. The benchmark checked scroll position, marker validity, buffer identity and rendered text.

## Broader application checks

A separate `lem perf --all --check` run exercised the full clean Core checkout at `dbde5a944476d264db3d11135776044a972b5388`. All nine default scenarios completed. The four scenarios with explicit targets met them. Each scenario ran in one fresh process and used its own internal samples. This run also includes changes outside the controlled editing comparison, so these numbers describe that checkout only.

| Scenario                | Workload                                                        | Observations                                                                                                                                        |
| ----------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Navigation              | Six 60000-row editors, up to 600 tabs                           | Activation p95 at 600 tabs was 11.5 ms against a 16 ms target.                                                                                      |
| Large-file scrolling    | 64 MiB, 120 samples                                             | Frame interval p95 was 16.8 ms against a 20 ms target. The longest interval was 49.9 ms.                                                            |
| Search across roots     | 48 roots of eight files each                                    | First match came at 32.4 ms against a 100 ms target, or 94.6 ms during simultaneous discovery. The longest frame interval across modes was 72.8 ms. |
| Opening a large file    | Cancel the initial read, then reopen 64 MiB in the background   | Cancellation through resource release took 23.7 ms. Reopening took 83.5 ms. The background file was ready for session persistence at 342.8 ms.      |
| Opening the tree        | One synthetic root of 100000 files, then 25 roots of 1000 files | Maximum frame gaps were 40.7 and 26.9 ms against a 50 ms target. Total opening times were 2919.9 and 806.7 ms.                                      |
| Returning to a notebook | 5000 code cells, three returns per size                         | No blank frames or scroll drift. Median time to the first animation callback was 44.9 ms at the same width and 101.6 ms after a hidden resize.      |
| Git patch               | 2400 pairs, five updates of each kind                           | Median dense publication took 76.9 ms, sparse publication 10.6 ms. The largest frame gap was 140.1 ms.                                              |
| Inline color switching  | 10000 declarations                                              | Maximum frame gaps were 7.5 ms on switching to plain text and 8.0 ms on returning to colors.                                                        |
| Workspace lifetime      | Five cycles, six documents, two roots                           | No retained buffers or watchers and no additional DOM elements or processes at the end of the run.                                                  |

A separate instrumented open-file check on the earlier `861189b789` runtime measured cancellation through release at 25.8–419.2 ms across three launches. The slowest cancelled open itself took 416.0 ms, so the delay in that run was already present before waiting for watcher cleanup. More samples are needed to identify the cause. The current notebook and Git measurements likewise leave significant frame delays at the largest sizes.

## Reproduction

From an editor checkout with installed dependencies and the optional test packages available, launch `node script/test-renderer.js benchmark/editing-workflows.test.js` with an isolated home, `LUMINE_SYNTAX_EXECUTION=worker`, and `LUMINE_EDITING_WORKFLOWS_OUTPUT` set to a fresh JSON path. Keep `CI` unset. Set `LUMINE_EDITING_WORKFLOWS_CONFIG` to `{"counts":[12,128],"warmups":1,"samples":5}` for LF or `{"counts":[12,128],"warmups":1,"samples":3,"crlf":true}` for CRLF. To restrict commands supply `cases` with names from the CSV. Use the same benchmark file for both versions.

The timing CSV groups records by line ending, run, variant, command and size. Dispatch ends when the call returns, completion after any returned promise, layout after the explicit view update and settlement after the worker finishes. The undo and redo durations start independently. Git records use separate publication and frame clocks as described above.
