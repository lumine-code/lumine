const { isDeepStrictEqual } = require("node:util");
const fs = require("@lumine-code/fs-plus");
const NullGrammar = require("./null-grammar");

// The size thresholds only choose the I/O strategy, never a matching limit.
const PREFIX_BYTES = 16 * 1024;
const LARGE_FILE_BYTES = 256 * 1024;
const GRAMMAR_SELECTION_SLICE_MS = 5;
const MISSING_FILE_ERRORS = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);

// A slash and a dot are equivalent component boundaries. Keep empty
// components (notably the one before a dotfile) and compare in place.
function grammarPath(filePath) {
  if (!filePath) return null;
  if (process.platform === "win32") filePath = filePath.replaceAll("\\", "/");
  return filePath.toLowerCase().replaceAll("/", ".");
}

function scoreGrammarPath(grammar, path, customFileTypes) {
  if (path == null) return -1;
  let pathScore = 0;

  const grammarCustomFileTypes = customFileTypes?.[grammar.scopeName];

  let { fileTypes } = grammar;
  if (grammarCustomFileTypes) {
    fileTypes = fileTypes.concat(grammarCustomFileTypes);
  }

  for (let i = 0; i < fileTypes.length; i++) {
    const fileType = fileTypes[i];
    const lower = fileType.toLowerCase();
    const suffix = lower.includes("/") ? lower.replaceAll("/", ".") : lower;
    const offset = path.length - suffix.length;
    if ((offset === 0 || (offset > 0 && path[offset - 1] === ".")) && path.endsWith(suffix)) {
      pathScore = Math.max(pathScore, fileType.length);
      if (i >= grammar.fileTypes.length) {
        pathScore += 0.5;
      }
    }
  }

  return pathScore;
}

// File reads and scoring are shared by synchronous and cooperative selection.
// The registry supplies the currently installed grammars and their revision.
module.exports = class GrammarSelection {
  #getGrammars;
  #getRevision;
  #getCustomFileTypes;

  constructor({ getGrammars, getRevision, getCustomFileTypes }) {
    this.#getGrammars = getGrammars;
    this.#getRevision = getRevision;
    this.#getCustomFileTypes = getCustomFileTypes;
  }

  async selectGrammarAsync(filePath, { signal } = {}) {
    signal?.throwIfAborted();
    let input = filePath ? await readSelectionFile(filePath, signal, true) : {};
    let sliceStart = performance.now();
    let revision, customFileTypes, selection;
    for (;;) {
      signal?.throwIfAborted();
      const currentRevision = this.#getRevision();
      if (!selection || revision !== currentRevision) {
        // A new grammar or file-type override can require more of the file.
        // Recheck the same prefix before scoring a different generation.
        revision = currentRevision;
        customFileTypes = this.#getCustomFileTypes() ?? null;
        if (
          input.partial &&
          !this.#coversScoring(filePath, input.contents, this.#getGrammars(), customFileTypes)
        ) {
          input = await readSelectionFile(filePath, signal, false);
          selection = null;
          continue;
        }
        selection = this.selectGrammarWithScoreFromContents(
          filePath,
          input.contents,
          customFileTypes,
        );
      }
      const result = selection.next();
      if (result.done) return result.value.grammar;
      if (performance.now() - sliceStart >= GRAMMAR_SELECTION_SLICE_MS) {
        await new Promise((resolve) => setImmediate(resolve));
        sliceStart = performance.now();
        // Config returns a copy, so compare values rather than identities.
        if (!isDeepStrictEqual(customFileTypes, this.#getCustomFileTypes() ?? null))
          selection = null;
      }
    }
  }

  selectGrammarWithScore(filePath, fileContents) {
    fileContents = this.readGrammarSelectionContentsSync(filePath, fileContents);
    const selection = this.selectGrammarWithScoreFromContents(filePath, fileContents);
    for (;;) {
      const result = selection.next();
      if (result.done) return result.value;
    }
  }

  *selectGrammarWithScoreFromContents(
    filePath,
    fileContents,
    customFileTypes = this.#getCustomFileTypes() ?? null,
  ) {
    const normalizedPath = grammarPath(filePath);
    let bestMatch = NullGrammar;
    let highestScore = this.scoreGrammarWithContents(
      NullGrammar,
      filePath,
      fileContents,
      customFileTypes,
      normalizedPath,
    );
    let plainTextGrammar = null;
    let plainTextScore = -Infinity;
    for (const grammar of this.#getGrammars()) {
      const score = this.scoreGrammarWithContents(
        grammar,
        filePath,
        fileContents,
        customFileTypes,
        normalizedPath,
      );
      if (grammar.scopeName === "text.plain") {
        plainTextGrammar = grammar;
        plainTextScore = score;
      }
      if (score > highestScore) {
        bestMatch = grammar;
        highestScore = score;
      }
      yield;
    }
    // The null sentinel is the unmatched baseline. Prefer the registered
    // plain-text grammar when no more specific grammar matched.
    if (bestMatch === NullGrammar && highestScore <= 0 && plainTextGrammar) {
      return { grammar: plainTextGrammar, score: plainTextScore };
    }
    return { grammar: bestMatch, score: highestScore };
  }

  // A content regex only participates for a matching path or prefix.
  // Never run it against truncated text, even when it could only affect the
  // numeric score. A line crossing the probe boundary needs the full read too.
  #coversScoring(filePath, contents, grammars, customFileTypes) {
    const normalizedPath = grammarPath(filePath);
    for (const grammar of grammars) {
      if (grammar.firstLineRegex && prefixEnd(grammar.firstLineRegex, contents) < 0) return false;
      if (
        grammar.contentRegex &&
        (scoreGrammarPath(grammar, normalizedPath, customFileTypes) > 0 ||
          this.grammarMatchesPrefix(grammar, contents))
      )
        return false;
    }
    return true;
  }

  readGrammarSelectionContentsSync(filePath, contents, grammar) {
    if (contents != null || !fs.isFileSync(filePath)) return contents;
    try {
      if (fs.getSizeSync(filePath) > LARGE_FILE_BYTES) {
        const fd = fs.openSync(filePath, "r");
        try {
          const buffer = Buffer.allocUnsafe(PREFIX_BYTES);
          const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
          const prefix = buffer.toString("utf8", 0, length);
          if (
            length &&
            this.#coversScoring(
              filePath,
              prefix,
              grammar ? [grammar] : this.#getGrammars(),
              this.#getCustomFileTypes(),
            )
          )
            return prefix;
          return fs.readFileSync(fd, "utf8");
        } finally {
          fs.closeSync(fd);
        }
      }
      return fs.readFileSync(filePath, "utf8");
    } catch (error) {
      // A watcher can remove or replace the file between the stat and read.
      if (MISSING_FILE_ERRORS.has(error.code)) return contents;
      throw error;
    }
  }

  getGrammarScore(grammar, filePath, contents) {
    if (grammar !== NullGrammar) {
      contents = this.readGrammarSelectionContentsSync(filePath, contents, grammar);
    }
    return this.scoreGrammarWithContents(grammar, filePath, contents);
  }

  scoreGrammarWithContents(
    grammar,
    filePath,
    contents,
    customFileTypes = this.#getCustomFileTypes(),
    normalizedPath = grammarPath(filePath),
  ) {
    let score = scoreGrammarPath(grammar, normalizedPath, customFileTypes);
    // None remains the unmatched baseline unless the user explicitly maps a
    // file type to it, in which case it competes like any other chosen grammar.
    if (grammar === NullGrammar && score <= 0) return filePath ? 0 : -1;

    // Initially identify matching grammars based on the filename and the first
    // line of the file.
    if (this.grammarMatchesPrefix(grammar, contents)) score += 0.5;

    // If multiple grammars match by one of the above criteria, break ties.
    if (score > 0) {
      score += 0.1;

      // Prefer grammars with matching content regexes. Prefer a grammar with
      // no content regex over one with a non-matching content regex.
      //
      // There may be no contents to match against: the caller passed none and
      // the path is not a file on disk — an unsaved buffer, a remote path, or a
      // package calling `selectGrammar(path)`. Count that as a miss.
      if (grammar.contentRegex) {
        let contentMatch = false;
        if (typeof contents === "string") {
          grammar.contentRegex.lastIndex = 0;
          contentMatch = grammar.contentRegex.test(contents);
          grammar.contentRegex.lastIndex = 0;
        }
        if (contentMatch) {
          score += 0.05;
        } else {
          score -= 0.05;
        }
      }

      // Prefer grammars that the user has manually installed over bundled
      // grammars.
      if (!grammar.bundledPackage) score += 0.01;
    }

    return score;
  }

  getGrammarPathScore(grammar, filePath, customFileTypes = this.#getCustomFileTypes()) {
    return scoreGrammarPath(grammar, grammarPath(filePath), customFileTypes);
  }

  grammarMatchesPrefix(grammar, contents) {
    if (contents && grammar.firstLineRegex) {
      const end = prefixEnd(grammar.firstLineRegex, contents);
      const prefix = end === -1 ? contents : contents.slice(0, end);
      grammar.firstLineRegex.lastIndex = 0;
      const matches = grammar.firstLineRegex.test(prefix);
      grammar.firstLineRegex.lastIndex = 0;
      return matches;
    } else {
      return false;
    }
  }
};

// Count unescaped \n tokens just as the grammar matcher does. A prefix is
// complete only after the newline terminating the last requested line.
function prefixEnd(regex, contents) {
  let end = contents.indexOf("\n");
  if (end === -1 || !regex.source.includes("\\n")) return end;

  let escaped = false;
  for (const character of regex.source) {
    if (character === "n" && escaped) {
      end = contents.indexOf("\n", end + 1);
      if (end === -1) break;
    }
    escaped = character === "\\" && !escaped;
  }
  return end;
}

// The size is only a hint. Preserve readFile semantics for virtual paths,
// directories and failures, and close a probe before yielding to the scorer.
async function readSelectionFile(filePath, signal, probe) {
  try {
    if (probe) {
      const stats = await fs.promises.stat(filePath).catch(() => null);
      signal?.throwIfAborted();
      if (stats?.isFile() && stats.size > LARGE_FILE_BYTES) {
        const file = await fs.promises.open(filePath, "r");
        try {
          signal?.throwIfAborted();
          const buffer = Buffer.allocUnsafe(PREFIX_BYTES);
          const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
          if (bytesRead) return { contents: buffer.toString("utf8", 0, bytesRead), partial: true };
        } finally {
          await file.close();
        }
      }
    }
    signal?.throwIfAborted();
    return { contents: await fs.promises.readFile(filePath, { encoding: "utf8", signal }) };
  } catch (error) {
    signal?.throwIfAborted();
    if (!MISSING_FILE_ERRORS.has(error.code)) throw error;
    return {};
  }
}
