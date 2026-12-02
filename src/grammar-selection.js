const _ = require("@lumine-code/underscore-plus");
const fs = require("@lumine-code/fs-plus");
const NullGrammar = require("./null-grammar");

const PATH_SPLIT_REGEX = new RegExp("[/.]");
const GRAMMAR_SELECTION_SLICE_MS = 5;
const MISSING_FILE_ERRORS = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);

function grammarPathComponents(filePath) {
  if (!filePath) return null;
  if (process.platform === "win32") filePath = filePath.replace(/\\/g, "/");
  return filePath.toLowerCase().split(PATH_SPLIT_REGEX);
}

function scoreGrammarPath(grammar, pathComponents, customFileTypes) {
  if (!pathComponents) return -1;
  let pathScore = 0;

  const grammarCustomFileTypes = customFileTypes?.[grammar.scopeName];

  let { fileTypes } = grammar;
  if (grammarCustomFileTypes) {
    fileTypes = fileTypes.concat(grammarCustomFileTypes);
  }

  for (let i = 0; i < fileTypes.length; i++) {
    const fileType = fileTypes[i];
    const fileTypeComponents = fileType.toLowerCase().split(PATH_SPLIT_REGEX);
    const pathSuffix = pathComponents.slice(-fileTypeComponents.length);
    if (_.isEqual(pathSuffix, fileTypeComponents)) {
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
    let fileContents;
    if (filePath) {
      try {
        fileContents = await fs.promises.readFile(filePath, { encoding: "utf8", signal });
      } catch (error) {
        signal?.throwIfAborted();
        if (!MISSING_FILE_ERRORS.has(error.code)) throw error;
      }
    }

    let sliceStart = performance.now();
    let revision = this.#getRevision();
    let customFileTypes = this.#getCustomFileTypes() ?? null;
    let selection = this.selectGrammarWithScoreFromContents(
      filePath,
      fileContents,
      customFileTypes,
    );
    for (;;) {
      signal?.throwIfAborted();
      const currentRevision = this.#getRevision();
      if (revision !== currentRevision) {
        // A package can reload during a scoring slice. Reuse the single read
        // but start over, so a discarded grammar generation cannot escape.
        revision = currentRevision;
        selection = this.selectGrammarWithScoreFromContents(
          filePath,
          fileContents,
          customFileTypes,
        );
      }
      const result = selection.next();
      if (result.done) return result.value.grammar;
      if (performance.now() - sliceStart >= GRAMMAR_SELECTION_SLICE_MS) {
        await new Promise((resolve) => setImmediate(resolve));
        sliceStart = performance.now();
        const currentFileTypes = this.#getCustomFileTypes() ?? null;
        if (!_.isEqual(customFileTypes, currentFileTypes)) {
          // Config returns a copy, so compare values rather than identities.
          customFileTypes = currentFileTypes;
          selection = this.selectGrammarWithScoreFromContents(
            filePath,
            fileContents,
            customFileTypes,
          );
        }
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
    const pathComponents = grammarPathComponents(filePath);
    let bestMatch = NullGrammar;
    let highestScore = this.scoreGrammarWithContents(
      NullGrammar,
      filePath,
      fileContents,
      customFileTypes,
      pathComponents,
    );
    let plainTextGrammar = null;
    let plainTextScore = -Infinity;
    for (const grammar of this.#getGrammars()) {
      const score = this.scoreGrammarWithContents(
        grammar,
        filePath,
        fileContents,
        customFileTypes,
        pathComponents,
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

  readGrammarSelectionContentsSync(filePath, contents) {
    if (contents != null || !fs.isFileSync(filePath)) return contents;
    try {
      return fs.readFileSync(filePath, "utf8");
    } catch (error) {
      // A watcher can remove or replace the file between the stat and read.
      if (MISSING_FILE_ERRORS.has(error.code)) return contents;
      throw error;
    }
  }

  getGrammarScore(grammar, filePath, contents) {
    if (grammar !== NullGrammar) {
      contents = this.readGrammarSelectionContentsSync(filePath, contents);
    }
    return this.scoreGrammarWithContents(grammar, filePath, contents);
  }

  scoreGrammarWithContents(
    grammar,
    filePath,
    contents,
    customFileTypes = this.#getCustomFileTypes(),
    pathComponents = grammarPathComponents(filePath),
  ) {
    let score = scoreGrammarPath(grammar, pathComponents, customFileTypes);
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
    return scoreGrammarPath(grammar, grammarPathComponents(filePath), customFileTypes);
  }

  grammarMatchesPrefix(grammar, contents) {
    if (contents && grammar.firstLineRegex) {
      let escaped = false;
      let numberOfNewlinesInRegex = 0;
      for (let character of grammar.firstLineRegex.source) {
        switch (character) {
          case "\\":
            escaped = !escaped;
            break;
          case "n":
            if (escaped) {
              numberOfNewlinesInRegex++;
            }
            escaped = false;
            break;
          default:
            escaped = false;
        }
      }

      // Only inspect the needed prefix. Splitting the whole document for every
      // first-line pattern makes large files expensive even after one read.
      let end = -1;
      for (let i = 0; i <= numberOfNewlinesInRegex; i++) {
        end = contents.indexOf("\n", end + 1);
        if (end === -1) break;
      }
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
