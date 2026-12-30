const { spawn } = require("child_process");
const { stat, lstat } = require("fs/promises");
const path = require("path");
const { toRipgrepGlobArgs } = require("../directories/ignored-names");
const BoundedJsonLines = require("../../base/bounded-json-lines");
const RipgrepProcessQueue = require("./ripgrep-process-queue");
const {
  plans,
  captureLayout,
  captureValues,
  previewReplacement,
  previewUniformReplacement,
  fingerprint,
} = require("./project-search-replacements");
const MAX_MATCHES_PER_FILE = 100000;
const DENSE_LINE_THRESHOLD = 2048;
const MATCH_BATCH_SIZE = 512;

async function isSearchableDirectory(root, relativeDirectory, follow, signal) {
  try {
    if (follow || !relativeDirectory) {
      return (await stat(path.join(root, relativeDirectory))).isDirectory();
    }

    // Ripgrep follows an explicit directory argument even without --follow.
    // Check every component that a walk from the project root would visit.
    let current = root;
    for (const component of relativeDirectory.split(path.sep)) {
      current = path.join(current, component);
      if (signal.aborted || !(await lstat(current)).isDirectory()) return false;
    }
    return true;
  } catch (error) {
    if (signal.aborted || error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

// `ripgrep` and `scandal` have a different way of handling the trailing and leading
// context lines:
//  * `scandal` returns all the context lines that are requested, even if they include
//    previous or future results.
//  * `ripgrep` is a bit smarter and only returns the context lines that do not correspond
//    to any result (in a similar way that is shown in the find and replace UI).
//
// For example, if we have the following file and we request to leading context lines:
//
//    line 1
//    line 2
//    result 1
//    result 2
//    line 3
//    line 4
//
// `scandal` will return two results:
//   * First result with `['line 1', line 2']` as leading context.
//   * Second result with `['line 2', result 1']` as leading context.
// `ripgrep` on the other hand will return a JS object that is more similar to the way that
// the results are shown:
//   [
//     {type: 'begin', ...},
//     {type: 'context', ...}, // context for line 1
//     {type: 'context', ...}, // context for line 2
//     {type: 'match', ...}, // result 1
//     {type: 'match', ...}, // result 2
//     {type: 'end', ...},
//   ]
//
// In order to keep backwards compatibility, and avoid doing changes to the find and replace logic,
// for `ripgrep` we need to keep some state with the context lines (and matches) to be able to build
// a data structure that has the same behaviour as the `scandal` one.
//
// We use the `pendingLeadingContext` array to generate the leading context. This array gets mutated
// to always contain the leading `n` lines and is cloned every time a match is found. It's currently
// implemented as a standard array but we can easily change it to use a linked list if we find that
// the shift operations are slow.
//
// We use the `pendingTrailingContexts` Set to generate the trailing context. Since the trailing
// context needs to be generated after receiving a match, we keep all trailing context arrays that
// haven't been fulfilled in this Set, and mutate them adding new lines until they are fulfilled.

function updateLeadingContext(message, pendingLeadingContext, options) {
  if (message.type !== "match" && message.type !== "context") {
    return;
  }

  if (options.leadingContextLineCount) {
    pendingLeadingContext.push(cleanResultLine(message.data.lines));

    if (pendingLeadingContext.length > options.leadingContextLineCount) {
      pendingLeadingContext.shift();
    }
  }
}

function updateTrailingContexts(message, pendingTrailingContexts, options) {
  if (message.type !== "match" && message.type !== "context") {
    return;
  }

  if (options.trailingContextLineCount) {
    for (const trailingContextLines of pendingTrailingContexts) {
      trailingContextLines.push(cleanResultLine(message.data.lines));

      if (trailingContextLines.length === options.trailingContextLineCount) {
        pendingTrailingContexts.delete(trailingContextLines);
      }
    }
  }
}

function cleanResultLine(resultLine) {
  // ripgrep reports each line including its terminator. Normalize CRLF so match and
  // context text match the editor's line (which carries no `\r`) and downstream column
  // math stays correct, then drop the single trailing terminator (which can be a lone
  // `\r` once the `\n` has been split off for a multi-line match).
  return getText(resultLine)
    .replace(/\r\n/g, "\n")
    .replace(/[\r\n]$/, "");
}

// Ripgrep reports ordered byte offsets. Decode each intervening span once.
// When a line was sent as base64, re-encoding its replacement characters
// would shift every match after the first invalid UTF-8 byte.
function columnReader(text, bytes) {
  if (!bytes && text.length === Buffer.byteLength(text)) return;
  bytes ??= Buffer.from(text);
  let byte = 0,
    column = 0;
  return (position) => {
    if (position !== byte) {
      column += bytes.toString("utf8", byte, position).length;
      byte = position;
    }
    return column;
  };
}

// This function processes a ripgrep submatch to create the correct
// range. This is mostly needed for multi-line results, since the range
// will have different start and end rows and we need to calculate these
// based on the lines that ripgrep returns.
function submatchGeometry(text, firstRow) {
  let row = firstRow;
  let lineStart = 0;
  let newline = text.indexOf("\n");
  const position = (offset) => {
    while (newline !== -1 && newline < offset) {
      lineStart = newline + 1;
      newline = text.indexOf("\n", lineStart);
      row++;
    }
    return [row, Math.min(offset, text[newline - 1] === "\r" ? newline - 1 : offset) - lineStart];
  };
  return ({ start, end }) => {
    const from = position(start);
    const textStart = lineStart;
    const to = position(end);
    return {
      range: [from, to],
      lineText: cleanResultLine({
        text: text.slice(textStart, newline < 0 ? text.length : newline),
      }),
    };
  };
}

function getText(input) {
  return "text" in input ? input.text : Buffer.from(input.bytes, "base64").toString();
}

function prepareReplacement(result, plan, end, layout, signal) {
  const { filePath } = result;
  const { promise: readyToPublish, resolve: markReady } = Promise.withResolvers();
  const captured = { filePath, matches: plan.matches, names: layout?.names };
  const completion = (async () => {
    try {
      if (plan.error) throw plan.error;
      if (end.binary_offset !== null) {
        throw Object.assign(new Error(`Project replacement requires text: ${filePath}`), {
          code: "ERR_PROJECT_REPLACE_ENCODING",
        });
      }
      const snapshot = await fingerprint(
        filePath,
        plan.blocks,
        end.stats.bytes_searched,
        signal,
        () => {
          // The match and its captures are available once the source revision is
          // captured. An early replacement must fail until its digest is verified.
          plans.set(result, {
            ...captured,
            error: {
              code: "ERR_PROJECT_REPLACE_NOT_READY",
              message: `Project search is still preparing replacements for ${filePath}.`,
            },
          });
          result.previewReplacement = previewReplacement;
          result.previewUniformReplacement = previewUniformReplacement;
          markReady();
        },
      );
      signal.throwIfAborted();
      plans.set(result, { ...captured, snapshot });
    } catch (error) {
      plans.set(result, {
        filePath,
        error: { code: error.code, message: error.message },
      });
    } finally {
      markReady();
    }
  })();
  return { readyToPublish, completion };
}

module.exports = class RipgrepDirectorySearcher {
  #queue = new RipgrepProcessQueue();

  canSearchDirectory() {
    return true;
  }

  // Performs a text search for files in the specified `Directory`s, subject to the
  // specified parameters.
  //
  // Results are streamed back to the caller by invoking methods on the specified `options`,
  // such as `didMatch` and `didError`.
  //
  // * `directories` `Array` of `Directory` objects to search, all of which have been accepted by
  // this searcher's `canSearchDirectory()` predicate.
  // * `regex` `RegExp` to search with.
  // * `options` `Object` with the following properties:
  //   * `didMatch` `Function` call with a search result structured as follows:
  //     * `searchResult` `Object` with the following keys:
  //       * `filePath` `String` absolute path to the matching file.
  //       * `matches` `Array` with object elements with the following keys:
  //         * `lineText` `String` The full text of the matching line (without a line terminator character).
  //         * `lineTextOffset` `Number` Always 0, present for backwards compatibility
  //         * `matchText` `String` The text that matched the `regex` used for the search.
  //         * `range` {@link Range} Identifies the matching region in the file. (Likely as an array of numeric arrays.)
  //   * `didError` `Function` call with an Error if there is a problem during the search.
  //   * `didSearchPaths` `Function` periodically call with the number of paths searched that contain results thus far.
  //   * `inclusions` `Array` of glob patterns (as strings) to search within. Note that this
  //   array may be empty, indicating that all files should be searched.
  //
  //   Each item in the array is a file/directory pattern, e.g., `src` to search in the "src"
  //   directory or `*.js` to search all JavaScript files. In practice, this often comes from the
  //   comma-delimited list of patterns in the bottom text input of the ProjectFindView dialog.
  //   * `includeHidden` `boolean` whether to ignore hidden files.
  //   * `excludeVcsIgnores` `boolean` whether to exclude VCS ignored paths.
  //   * `exclusions` `Array` similar to inclusions
  //   * `follow` `boolean` whether symlinks should be followed.
  //
  // Returns a *thenable* `DirectorySearch` that includes a `cancel()` method. If `cancel()` is
  // invoked before the `DirectorySearch` is determined, it will resolve the `DirectorySearch`.
  search(directories, regexp, options) {
    const numPathsFound = { num: 0 };

    return this.#queue.run(directories, (directory) =>
      this.searchInDirectory(directory, regexp, options, numPathsFound),
    );
  }

  #spawnSearch(directoryPath, regexp, layout, options) {
    // Delay the require of @vscode/ripgrep to not mess with the snapshot creation.
    if (!this.rgPath) {
      this.rgPath = require("./ripgrep").rgPath;
    }

    const regexpStr = this.prepareRegexp(regexp.source);

    const args = ["--json", "--regexp", regexpStr];
    if (layout) args.push("--replace", layout.template);
    if (options.leadingContextLineCount) {
      args.push("--before-context", options.leadingContextLineCount);
    }
    if (options.trailingContextLineCount) {
      args.push("--after-context", options.trailingContextLineCount);
    }
    if (regexp.ignoreCase) {
      args.push("--ignore-case");
    }
    for (const inclusion of this.prepareGlobs(options.inclusions, directoryPath)) {
      args.push("--glob", inclusion);
    }
    args.push(...toRipgrepGlobArgs(options.exclusions, { exclude: true }));

    if (this.isMultilineRegexp(regexpStr)) {
      args.push("--multiline");
    }

    // Match `$`/`^` at CRLF boundaries and keep `\r` out of match ranges on
    // Windows-style files (VS Code parity). Harmless on LF-only files.
    args.push("--crlf");

    if (options.includeHidden) {
      args.push("--hidden");
    }

    if (options.follow) {
      args.push("--follow");
    }

    if (!options.excludeVcsIgnores) {
      args.push("--no-ignore-vcs");
    }

    if (options.PCRE2) {
      args.push("--pcre2");
    }

    const relativeDirectory = options.relativeDirectory;
    // The leading separator after "." protects names such as "-", and the
    // trailing separator keeps a folder replaced by a file out of the scan.
    const target = relativeDirectory ? `.${path.sep}${relativeDirectory}${path.sep}` : ".";
    args.push("--", target);

    return spawn(this.rgPath, args, {
      cwd: directoryPath,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  searchInDirectory(directory, regexp, options, numPathsFound) {
    const directoryPath = directory.getPath();
    const didMatch = options.didMatch || (() => {});
    const abort = new AbortController();
    let child;
    let cancelled = false;
    const returnedPromise = (async () => {
      const { relativeDirectory, follow } = options;
      if (relativeDirectory !== undefined) {
        const searchable = await isSearchableDirectory(
          directoryPath,
          relativeDirectory,
          follow,
          abort.signal,
        );
        if (!searchable || cancelled) return;
      }

      const layout = options.prepareReplacement ? captureLayout(regexp) : null;
      child = this.#spawnSearch(directoryPath, regexp, layout, options);
      // Decode as UTF-8 so multibyte characters are never split across `data` chunk
      // boundaries (Node's StringDecoder reassembles them).
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");

      let bufferError = "";
      let receivedSummary = false;
      let pendingEvent;
      let pendingPlan;
      let pendingLeadingContext;
      let pendingTrailingContexts;
      let processError;
      const exited = new Promise((resolve) => child.once("close", resolve));
      child.on("error", (error) => (processError = error));
      child.stderr.on("data", (chunk) => {
        if (cancelled || processError) return;
        if (bufferError.length + chunk.length > 1024 * 1024) {
          processError = Object.assign(
            new Error(
              "Project search produced more than 1 MiB of diagnostics; it was stopped. Results are incomplete.",
            ),
            { code: "ERR_PROJECT_SEARCH_DIAGNOSTIC_LIMIT" },
          );
          child.kill();
        } else bufferError += chunk;
      });

      // A minified document can arrive as one large JSON message. Yield
      // after parsing it, then map its byte offsets in bounded slices.
      const appendDenseLine = async (append, count) => {
        for (let i = 0; i < count; i += MATCH_BATCH_SIZE) {
          const pause = this.#queue.checkpoint(i === 0);
          if (pause) await pause;
          if (cancelled || processError) return;
          append(i, Math.min(i + MATCH_BATCH_SIZE, count));
        }
      };
      const appendLine = (message) => {
        const trailingContextLines = [];
        if (options.trailingContextLineCount) pendingTrailingContexts.add(trailingContextLines);

        if (pendingEvent.matches.length + message.data.submatches.length > MAX_MATCHES_PER_FILE) {
          throw Object.assign(
            new RangeError(
              `Project search found more than ${MAX_MATCHES_PER_FILE} matches in ${pendingEvent.filePath}. Narrow the query or use buffer search. Results are incomplete.`,
            ),
            { code: "ERR_PROJECT_SEARCH_MATCH_LIMIT" },
          );
        }
        const { absolute_offset: offset, lines, submatches } = message.data;
        const sourceBytes = "text" in lines ? null : Buffer.from(lines.bytes, "base64");
        const rawLineText = sourceBytes ? sourceBytes.toString("utf8") : lines.text;
        if (pendingPlan && !pendingPlan.error) {
          const bytes = sourceBytes ?? Buffer.from(rawLineText);
          pendingPlan.blocks.push({ offset, bytes });
        }
        const column = columnReader(rawLineText, sourceBytes);
        const firstNewline = rawLineText.indexOf("\n");
        const singleLine =
          firstNewline < 0 || firstNewline === rawLineText.length - 1
            ? cleanResultLine({ text: rawLineText })
            : null;

        const firstRow = message.data.line_number - 1;
        const geometry = submatchGeometry(rawLineText, firstRow);
        const append = (from, to) => {
          for (let index = from; index < to; index++) {
            const submatch = submatches[index];
            if (pendingPlan && !pendingPlan.error) {
              try {
                pendingPlan.matches.push([
                  offset + submatch.start,
                  offset + submatch.end,
                  captureValues(layout, submatch.replacement),
                ]);
              } catch (error) {
                pendingPlan = { error };
              }
            }
            const start = column ? column(submatch.start) : submatch.start;
            const end = column ? column(submatch.end) : submatch.end;
            const { lineText, range } =
              singleLine !== null && end <= singleLine.length
                ? {
                    lineText: singleLine,
                    range: [
                      [firstRow, start],
                      [firstRow, end],
                    ],
                  }
                : geometry({ start, end });

            pendingEvent.matches.push({
              matchText: getText(submatch.match),
              lineText,
              lineTextOffset: 0,
              range,
              leadingContextLines: [...pendingLeadingContext],
              trailingContextLines,
            });
          }
        };
        if (submatches.length <= DENSE_LINE_THRESHOLD) return append(0, submatches.length);
        return appendDenseLine(append, submatches.length);
      };

      const completed = [];
      const messages = new BoundedJsonLines();
      try {
        for await (const chunk of child.stdout) {
          if (cancelled || processError) break;
          for (const message of messages.read(chunk)) {
            if (cancelled || processError) break;
            updateTrailingContexts(message, pendingTrailingContexts, options);

            if (message.type === "begin") {
              pendingEvent = {
                filePath: path.join(directoryPath, getText(message.data.path)),
                matches: [],
              };
              pendingPlan = options.prepareReplacement ? { matches: [], blocks: [] } : null;
              pendingLeadingContext = [];
              pendingTrailingContexts = new Set();
            } else if (message.type === "match") {
              const pending = appendLine(message);
              if (pending) await pending;
            } else if (message.type === "end") {
              completed.push({ result: pendingEvent, plan: pendingPlan, end: message.data });
              pendingEvent = null;
            } else if (message.type === "summary") {
              receivedSummary = true;
            }

            updateLeadingContext(message, pendingLeadingContext, options);
          }
          for (const { result, plan, end } of completed) {
            if (cancelled || processError) break;
            const preparation =
              plan && result.matches.length
                ? prepareReplacement(result, plan, end, layout, abort.signal)
                : null;
            try {
              if (preparation) await preparation.readyToPublish;
              if (cancelled || processError) break;
              options.didSearchPaths(++numPathsFound.num);
              if (!cancelled && !processError) didMatch(result);
            } finally {
              // Keep stdout backpressure and one verifier per directory. The
              // scan does not finish until every published result is verified.
              if (preparation) await preparation.completion;
            }
          }
          completed.length = 0;
        }
        const code = await exited;
        if (cancelled) return;
        if (processError) throw processError;
        if (code === 0 || code === 1) return;

        // Both invalid queries and unreadable paths exit with 2. Only a
        // completed walk emits a JSON summary, even when it found no matches.
        // Keep its complete files and let the other roots finish.
        const detail = bufferError.trimEnd();
        if (code === 2 && receivedSummary && !pendingEvent && detail && options.didError) {
          options.didError(new Error(`${directoryPath}\n${detail}`));
          return;
        }
        throw new Error(detail || "Project search ended unexpectedly.");
      } catch (error) {
        child.kill();
        await exited;
        if (!cancelled) throw error;
      }
    })();

    returnedPromise.cancel = () => {
      cancelled = true;
      child?.kill();
      abort.abort();
    };

    return returnedPromise;
  }

  // We need to prepare the "globs" that we receive from the user to make their behaviour more
  // user-friendly (e.g when adding `src/` the user probably means `src/**/*`).
  // This helper function takes care of that.
  prepareGlobs(globs, projectRootPath) {
    const output = [];

    for (let pattern of globs) {
      // we need to replace path separators by slashes since globs should
      // always use always slashes as path separators.
      pattern = pattern.replace(new RegExp(`\\${path.sep}`, "g"), "/");

      if (pattern.length === 0) {
        continue;
      }

      const projectName = path.basename(projectRootPath);

      // The user can just search inside one of the opened projects. When we detect
      // this scenario we just consider the glob to include every file.
      if (pattern === projectName) {
        output.push("**/*");
        continue;
      }

      if (pattern.startsWith(projectName + "/")) {
        pattern = pattern.slice(projectName.length + 1);
      }

      if (pattern.endsWith("/")) {
        pattern = pattern.slice(0, -1);
      }

      output.push(pattern);
      output.push(pattern.endsWith("/**") ? pattern : `${pattern}/**`);
    }

    return output;
  }

  prepareRegexp(regexpStr) {
    // ripgrep handles `--` as the arguments separator, so we need to escape it if the
    // user searches for that exact same string.
    if (regexpStr === "--") {
      return "\\-\\-";
    }

    // ripgrep is quite picky about unnecessarily escaped sequences, so we need to unescape
    // them: https://github.com/BurntSushi/ripgrep/issues/434.
    regexpStr = regexpStr.replace(/\\\//g, "/");

    return regexpStr;
  }

  isMultilineRegexp(regexpStr) {
    if (regexpStr.includes("\\n")) {
      return true;
    }

    return false;
  }
};
