const fs = require("fs");
const path = require("path");
const { Language } = require("web-tree-sitter");
const runtime = require("./runtime");
const TreeSitterParser = require("./parser");
const { createHash } = require("node:crypto");
const { CompositeDisposable, Emitter } = require("@lumine-code/event-kit");
const { watchFile } = require("../../platform/file-watch/file-watch");
const { ancestors } = require("../../platform/file-watch/paths");
const { normalizeDelimiters } = require("../comment-utils.js");
const { compileInjectionQuery } = require("./injections");
const { normalizeInputEditPolicy } = require("./input/policy");
const {
  appendLifecycleError,
  captureLifecycleError,
  throwLifecycleErrors,
} = require("../../base/lifecycle-errors");

// Read runtime bytes with Node: Electron cannot fetch file:// Wasm on every OS.
function initializeParser() {
  return runtime.initialize();
}

// QueryError kinds supplied by web-tree-sitter.
const QUERY_ERROR_KIND_LABELS = {
  1: "syntax error",
  2: "unknown node type",
  3: "unknown field name",
  4: "bad capture name",
  5: "pattern structure error",
};

const OPTIONAL_QUERY_TYPES = new Set(["localsQuery", "tagsQuery"]);

function invalidatedQueryError(queryType) {
  const error = new Error(`Query load for ${queryType} was invalidated`);
  error.name = "AbortError";
  return error;
}

function invalidatedLanguageError() {
  const error = new Error("Grammar language load was invalidated");
  error.name = "AbortError";
  return error;
}

function isArchivedQueryPath(filePath) {
  if (!process.versions.electron || !/\.asar[\\/]/i.test(filePath)) return false;
  // Electron's patched fs presents archives as directories, but a native
  // watcher needs an actual directory. Real folders can also end in .asar.
  // eslint-disable-next-line n/no-missing-require -- Built into Electron, absent in standalone Node.
  const diskFs = require("original-fs");
  return ancestors(path.dirname(filePath)).some((directory) => {
    if (!directory.toLowerCase().endsWith(".asar")) return false;
    try {
      return diskFs.statSync(directory).isFile() && fs.statSync(directory).isDirectory();
    } catch {
      // The query read and watcher still report inaccessible or missing paths.
      return false;
    }
  });
}

/**
 * @public
 * @status extended
 *
 * This class holds an instance of a Tree-sitter grammar.
 */
module.exports = class TreeSitterGrammar {
  // Cache each loaded language — or its in-flight load — at the WASM path.
  static LANGUAGE_CACHE = new Map();
  static LANGUAGE_LOADS = new Map();

  static loadLanguage(grammarPath) {
    const pending = this.LANGUAGE_LOADS.get(grammarPath);
    if (pending) return pending;
    // Coalesce the file read too: thousands of injection layers can request
    // one grammar before any of them has finished reading its WASM bytes.
    const request = {};
    const promise = this._loadLanguage(grammarPath, request);
    request.promise = promise;
    this.LANGUAGE_LOADS.set(grammarPath, promise);
    const clear = () => {
      if (this.LANGUAGE_LOADS.get(grammarPath) === promise) this.LANGUAGE_LOADS.delete(grammarPath);
    };
    promise.then(clear, clear);
    return promise;
  }

  static async _loadLanguage(grammarPath, request) {
    await initializeParser();
    const input =
      typeof grammarPath === "string" ? await fs.promises.readFile(grammarPath) : grammarPath;
    const digest = createHash("sha256").update(input).digest("hex");
    const cached = this.LANGUAGE_CACHE.get(grammarPath);
    if (cached?.digest === digest) return cached.promise;
    const entry = {
      digest,
      promise: Language.load(input),
    };
    if (this.LANGUAGE_LOADS.get(grammarPath) === request.promise)
      this.LANGUAGE_CACHE.set(grammarPath, entry);
    try {
      return await entry.promise;
    } catch (error) {
      if (this.LANGUAGE_CACHE.get(grammarPath) === entry) this.LANGUAGE_CACHE.delete(grammarPath);
      throw error;
    }
  }

  constructor(registry, grammarPath, params) {
    // Keep the declarative definition separate from compiled runtime objects.
    // JavaScript injection callbacks are registered through syntax modules.
    this.definition = { ...params };
    this.registry = registry;
    this.name = params.name;
    this.type = "tree-sitter";
    this.scopeName = params.scopeName;

    this.contentRegex = buildRegex(params.contentRegex);
    this.firstLineRegex = buildRegex(params.firstLineRegex);
    this.injectionContentRegex = normalizeInjectionContentRegex(
      params.injectionContentRegex,
      grammarPath,
    );
    this.injectionNames = normalizeInjectionNames(params.injectionNames, grammarPath);
    this.injectionPointsByType = {};

    if (!params.treeSitter || typeof params.treeSitter !== "object") {
      throw new Error(`Tree-sitter grammar ${grammarPath} is missing its treeSitter configuration`);
    }

    this.grammarFilePath = grammarPath;
    this.queryPaths = params.treeSitter;
    this.inputEditPolicy = normalizeInputEditPolicy(grammarPath, params.treeSitter.inputEditPolicy);
    this.contentEditPolicies = new Map();
    for (const [name, file] of Object.entries(params.treeSitter.contentEditPolicies ?? {})) {
      if (!/^[a-z][a-z0-9-]*$/.test(name) || typeof file !== "string" || !file)
        throw new TypeError("Content edit policies require a name and a module path");
      this.contentEditPolicies.set(name, path.resolve(path.dirname(grammarPath), file));
    }
    this.languageSegment = params.treeSitter.languageSegment ?? null;
    if (typeof params.treeSitter.grammar !== "string") {
      throw new Error(`WASM Tree-sitter grammar ${grammarPath} must specify treeSitter.grammar`);
    }
    this.treeSitterGrammarPath = path.join(path.dirname(grammarPath), params.treeSitter.grammar);

    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();

    this.queryCache = new Map();
    this.internalQueryCache = new Map();
    this.querySourceMaps = new Map();
    this.promisesForQueryFiles = new Map();
    this.promisesForQueries = new Map();
    this.requestedQueryTypes = new Set();
    this.reportedQueryErrors = new Set();
    this.queryLoadGeneration = 0;

    this.fileTypes = params.fileTypes || [];

    this.nextScopeId = 256 + 1;
    this.classNamesById = new Map();
    this.scopeNamesById = new Map();
    this.idsByScope = Object.create(null);

    this.commentStrings = {
      commentStartString: params.comments && params.comments.start,
      commentEndString: params.comments && params.comments.end,
    };

    this.commentMetadata = params.comments;

    this.shouldObserveQueryFiles = registry.isDevMode() && !registry.isSpecMode();
    for (const injectionPoint of params.injectionPoints ?? []) {
      this.addInjectionPoint(injectionPoint);
    }
  }

  idForScope(scopeName) {
    if (!scopeName) {
      return undefined;
    }
    let id = this.idsByScope[scopeName];
    if (!id) {
      id = this.nextScopeId += 2;
      const className = scopeName
        .split(".")
        .map((s) => `syntax--${s}`)
        .join(" ");
      this.idsByScope[scopeName] = id;
      this.classNamesById.set(id, className);
      this.scopeNamesById.set(id, scopeName);
    }
    return id;
  }

  /**
   * @category Grammar Details
   */

  /**
   * @public
   * @status extended
   *
   * Retrieve all known comment delimiters for this grammar.
   *
   * Some grammars may have different delimiters for different parts of a file
   * (such as JSX within JavaScript). In these cases, you might want to call
   * {@link TextEditor#getCommentDelimitersForBufferPosition} with a `{Point}` in the
   * buffer.
   *
   *
   * * `line`: If present, a `String` representing a line comment delimiter.
   *   (If `undefined`, there is no known line comment delimiter for the given
   *   buffer position.)
   * * `block`: If present, a two-item `Array` containing `Strings`
   *   representing the starting and ending block comment delimiters. (If
   *   `undefined`, there are no known block comment delimiters for the given
   *   buffer position.)
   *
   * @returns {Object} with the following properties:
   */
  getCommentDelimiters() {
    // Prefer the config system. It's a better place for this data to live.
    let commentDelimiters = this.registry.config.get("editor.commentDelimiters", {
      scope: [this.scopeName],
    });
    if (commentDelimiters) return commentDelimiters;

    // Failing that, try to extract useful information from this metadata.
    if (this.commentMetadata) {
      return normalizeDelimiters(this.commentMetadata);
    }

    // If even that doesn't exist, we can fall back onto the older config
    // settings.
    let start = this.registry.config.get("editor.commentStart", { scope: [this.scopeName] });
    let end = this.registry.config.get("editor.commentEnd", { scope: [this.scopeName] });

    return normalizeDelimiters({ start, end });
  }

  classNameForScopeId(id) {
    return this.classNamesById.get(id);
  }

  scopeNameForScopeId(id) {
    return this.scopeNamesById.get(id);
  }

  /**
   * @category Language Loading
   */

  /**
   * @public
   * @status extended
   *
   * Retrieves the Tree-sitter `Language` instance associated with
   * this grammar _if_ it has already been loaded.
   *
   * Language instances cannot be retrieved synchronously, so this will return
   * `undefined` if the instance has not yet been loaded. In that case, going
   * async will be unavoidable, and you’ll need to call {@link #getLanguage}.
   * @returns {Language|undefined} The loaded Tree-sitter language, or `undefined` before loading completes.
   */
  getLanguageSync() {
    return this._language;
  }

  createParser(language = this._language) {
    return new TreeSitterParser(language);
  }

  _createQuery(language, queryContents) {
    return require("./query/query")(language, queryContents);
  }

  _matchesInjectionContent(node) {
    const filter = this.injectionContentRegex;
    if (!filter) return true;
    const text = node.text;
    return Array.isArray(filter)
      ? filter.some((expression) => expression.test(text))
      : filter.test(text);
  }

  _createGrammarQuery(language, queryType) {
    const query = this._createQuery(language, this[queryType]);
    if (queryType === "injectionsQuery") {
      query.injectionDescriptors = compileInjectionQuery(query, this[queryType]);
    }
    return query;
  }

  /**
   * @public
   * @status extended
   *
   * Retrieves the Tree-sitter language instance associated with this
   * grammar.
   *
   * @returns {Promise<Language>} Resolves to the loaded Tree-sitter language; rejects when loading fails or the grammar is deactivated.
   */
  async getLanguage() {
    const generation = this.queryLoadGeneration;
    if (!this.subscriptions) throw invalidatedLanguageError();
    if (generation !== this.queryLoadGeneration) throw invalidatedLanguageError();
    if (!this._language) {
      try {
        const language = await TreeSitterGrammar.loadLanguage(this.treeSitterGrammarPath);
        // A language load can finish after its package was disabled or replaced.
        // Keep the shared language cache, but never revive that grammar instance.
        if (generation !== this.queryLoadGeneration) throw invalidatedLanguageError();
        this._language = language;
      } catch (err) {
        if (generation !== this.queryLoadGeneration) throw invalidatedLanguageError();
        console.error(`Error loading grammar for ${this.scopeName}; original error follows`);
        console.error(err);
        throw err;
      }
    }

    if (!this._queryFilesLoaded) {
      await this.loadQueryFiles(this.grammarFilePath, this.queryPaths);
    }
    if (generation !== this.queryLoadGeneration) throw invalidatedLanguageError();
    return this._language;
  }

  async loadQueryFiles(grammarPath, queryPaths) {
    if (!this.subscriptions) throw invalidatedLanguageError();
    if (this._loadQueryFilesPromise) {
      return this._loadQueryFilesPromise;
    }

    let promises = [];
    let dirName = path.dirname(grammarPath);
    const generation = this.queryLoadGeneration;

    for (let [key, name] of Object.entries(queryPaths)) {
      if (!key.endsWith("Query")) {
        continue;
      }

      // Every `fooQuery` path can contain either a single file name or an
      // array of file names. If the latter, each is concatenated together in
      // order.
      let paths = Array.isArray(name) ? name : [name];
      let filePaths = paths.map((p) => path.join(dirName, p));

      promises.push(this.loadQueryFile(filePaths, key));

      if (this.shouldObserveQueryFiles && !this._queryFilesLoaded) {
        this.observeQueryFile(filePaths, key);
      }
    }

    const loadPromise = Promise.all(promises).then(() => {
      if (generation !== this.queryLoadGeneration) return;
      this._queryFilesLoaded = true;
      this.emitter.emit("did-load-query-files", this);
    });
    this._loadQueryFilesPromise = loadPromise;

    try {
      return await loadPromise;
    } finally {
      if (this._loadQueryFilesPromise === loadPromise) {
        this._loadQueryFilesPromise = null;
      }
    }
  }

  loadQueryFile(paths, queryType) {
    let key = `${paths.join(",")}/${queryType}`;

    let existingPromise = this.promisesForQueryFiles.get(key);
    if (existingPromise) {
      return existingPromise;
    }
    const generation = this.queryLoadGeneration;

    let readFilePromises = paths.map((path) => {
      return fs.promises.readFile(path, "utf-8").then((contents) => {
        return { contents, path };
      });
    });

    let promise = Promise.all(readFilePromises)
      .then((allResults) => {
        if (generation !== this.queryLoadGeneration) return false;
        let output = "";
        let sourceMap = [];
        for (let result of allResults) {
          let { contents, path } = result;
          if (contents === "") {
            // An empty file should still count as “present” when assessing whether
            // a grammar has a particular query. So we'll set the contents to a
            // comment instead.
            contents = "; (empty)";
          }
          if (contents.includes("._LANG_")) {
            // The `_LANG_` token indicates places where the last segment of a
            // scope name will vary based on which grammar includes it. It
            // assumes that the grammar author will define a segment (like
            // `ts.tsx`) under the `treeSitter.languageSegment` setting in the
            // grammar file.
            if (this.languageSegment) {
              contents = contents.replace(/\._LANG_/g, `.${this.languageSegment}`);
            } else {
              console.warn(
                `Warning: query file at ${path} includes _LANG_ tokens, but grammar does not specify a "treeSitter.languageSegment" setting.`,
              );
            }
          }
          // Remember which span of the concatenated source came from which
          // file so that query compilation errors — whose offsets refer to the
          // concatenated string — can be traced back to a file and line.
          let start = output.length + 1;
          output += `\n${contents}`;
          sourceMap.push({ filePath: path, start, end: output.length });
        }
        this.querySourceMaps.set(queryType, sourceMap);
        if (this[queryType] !== output) {
          this[queryType] = output;
          this.uncacheQuery(queryType);
          // The source changed, so any previously reported errors for this
          // query type are stale; allow them to be reported afresh.
          for (let reportedKey of this.reportedQueryErrors) {
            if (reportedKey.startsWith(`${queryType}:`)) {
              this.reportedQueryErrors.delete(reportedKey);
            }
          }
          return true;
        }
        return false;
      })
      .finally(() => {
        if (this.promisesForQueryFiles.get(key) === promise) {
          this.promisesForQueryFiles.delete(key);
        }
      });

    this.promisesForQueryFiles.set(key, promise);
    return promise;
  }

  getQuerySync(queryType) {
    let language = this.getLanguageSync();
    if (!language) {
      return null;
    }
    this.requestedQueryTypes.add(queryType);
    let query = this.queryCache.get(queryType);
    if (!query) {
      try {
        query = this._createGrammarQuery(language, queryType);
      } catch (error) {
        error.queryDescriptor ??= this.describeQueryError(error, queryType);
        throw error;
      }
      this.cacheQuery(queryType, query);
    }
    return query;
  }

  // Describes a query compilation error in terms useful to a grammar author.
  //
  // The source handed to the Tree-sitter `Query` constructor is a
  // concatenation of one or more `.scm` files (after `._LANG_` substitution),
  // so the raw character offset carried by a `QueryError` doesn't identify a
  // file or line on its own. This maps it back through the source map recorded
  // at load time.
  //
  // Returns an `Object` with `scopeName`, `queryType`, and `message`
  // properties, plus — when the error is a Tree-sitter `QueryError` —
  // `filePath`, `line` (1-based, within that file), `lineText`, `kindLabel`,
  // and `word` (the unknown node type, field name, or capture name, if any).
  // Column information is deliberately omitted: `._LANG_` substitution shifts
  // columns, so only line numbers are reliable.
  describeQueryError(error, queryType) {
    let descriptor = {
      scopeName: this.scopeName,
      queryType,
      message: error.message,
      filePath: null,
      line: null,
      lineText: null,
      word: null,
      kindLabel: null,
      candidateFiles: null,
    };
    // The mapping is best-effort; a failure here must never mask the original
    // compilation error.
    try {
      let source = this[queryType];
      let sourceMap = this.querySourceMaps.get(queryType);
      const index = error.index;
      let isQueryError = typeof index === "number";
      if (isQueryError && typeof source === "string") {
        descriptor.kindLabel = QUERY_ERROR_KIND_LABELS[error.kind] ?? null;
        descriptor.word = error.info?.word || (/^[\w.-]+/.exec(source.slice(index))?.[0] ?? null);

        let entry = null;
        if (sourceMap) {
          for (let candidate of sourceMap) {
            if (candidate.start <= index) entry = candidate;
          }
        }
        let fileStart = 0;
        if (entry) {
          descriptor.filePath = entry.filePath;
          fileStart = entry.start;
        }
        let line = 1;
        for (let i = fileStart; i < index; i++) {
          if (source.charCodeAt(i) === 10) line++;
        }
        descriptor.line = line;

        let lineStart = source.lastIndexOf("\n", Math.max(0, index - 1)) + 1;
        let lineEnd = source.indexOf("\n", index);
        if (lineEnd === -1) lineEnd = source.length;
        descriptor.lineText = source.slice(lineStart, lineEnd).trim() || null;
      } else if (sourceMap) {
        // Predicate errors (bad `#match?` regex, wrong argument counts) are
        // plain `Error`s with no offset; the best we can do is name the files
        // the query came from.
        descriptor.candidateFiles = sourceMap.map((mapEntry) => mapEntry.filePath);
      }
    } catch {
      // Fall through with whatever fields were filled in.
    }
    return descriptor;
  }

  // Renders a descriptor from {@link #describeQueryError} as a human-readable
  // multi-line string.
  static formatQueryErrorDescriptor(descriptor) {
    let parts = [`Error compiling ${descriptor.queryType} for grammar ${descriptor.scopeName}`];
    if (descriptor.filePath) {
      let location =
        descriptor.line != null ? `${descriptor.filePath}:${descriptor.line}` : descriptor.filePath;
      parts.push(`at ${location}`);
    } else if (descriptor.candidateFiles?.length > 0) {
      parts.push(`in one of: ${descriptor.candidateFiles.join(", ")}`);
    }
    if (descriptor.kindLabel) {
      parts.push(
        descriptor.word ? `${descriptor.kindLabel}: '${descriptor.word}'` : descriptor.kindLabel,
      );
    } else {
      parts.push(descriptor.message);
    }
    if (descriptor.lineText) {
      parts.push(`> ${descriptor.lineText}`);
    }
    return parts.join("\n");
  }

  // Reports a query compilation error to the console — and, in dev mode, as a
  // notification — at most once per distinct error. The dedupe re-arms when
  // the query's source changes, so a fixed-then-rebroken query reports again.
  reportQueryError(error, queryType) {
    let dedupeKey = `${queryType}:${error.message}`;
    if (this.reportedQueryErrors.has(dedupeKey)) {
      return;
    }
    this.reportedQueryErrors.add(dedupeKey);

    let descriptor = error.queryDescriptor ?? this.describeQueryError(error, queryType);
    let formatted = TreeSitterGrammar.formatQueryErrorDescriptor(descriptor);
    console.error(formatted, error);
    if (this.registry.isDevMode() && !this.registry.isSpecMode()) {
      this.registry.notificationManager?.addError(`Tree-sitter query error in ${this.scopeName}`, {
        detail: formatted,
        persistent: true,
      });
    }
  }

  /**
   * @category Queries
   */

  /**
   * @public
   * @status extended
   *
   * Given a kind of query, retrieves a Tree-sitter `Query` object
   * in async fashion.
   *
   * @param {String} queryType - A `String` describing the query type: typically one of `highlightsQuery`, `injectionsQuery`, `foldsQuery`, `tagsQuery`, or `indentsQuery`, but could be any other custom type.
   * @returns {Promise<Query>} Resolves to a shared grammar-owned query; rejects on loading, compilation, or deactivation errors.
   */
  getQuery(queryType) {
    this.requestedQueryTypes.add(queryType);
    // Async, but designed so that multiple near-simultaneous calls to
    // `getQuery` from multiple buffers will not cause multiple calls to
    // `language.query`, since it's a major bottleneck. Instead they all
    // receive the same unsettled promise.
    let query = this.queryCache.get(queryType);
    if (query) {
      return Promise.resolve(query);
    }

    let promise = this.promisesForQueries.get(queryType);
    if (promise) {
      return promise;
    }

    const generation = this.queryLoadGeneration;
    promise = new Promise((resolve, reject) => {
      this.getLanguage().then(
        (language) => {
          if (generation !== this.queryLoadGeneration) {
            reject(invalidatedQueryError(queryType));
            return;
          }
          query = this.queryCache.get(queryType);
          if (query) {
            resolve(query);
            return;
          }
          // let timeTag = `${this.scopeName} ${queryType} load time`;
          try {
            // if (inDevMode) { console.time(timeTag); }
            query = this._createGrammarQuery(language, queryType);

            if (generation !== this.queryLoadGeneration) {
              // Native queries are released when the final JavaScript owner disappears.
              reject(invalidatedQueryError(queryType));
              return;
            }

            // if (inDevMode) { console.timeEnd(timeTag); }
            this.cacheQuery(queryType, query);
            resolve(query);
          } catch (error) {
            // if (inDevMode) { console.timeEnd(timeTag); }
            if (generation !== this.queryLoadGeneration) {
              reject(invalidatedQueryError(queryType));
              return;
            }
            error.queryDescriptor ??= this.describeQueryError(error, queryType);
            reject(error);
          }
          // Propagate a failed language load; otherwise this promise never
          // settles and callers await it forever.
        },
        (error) => {
          reject(
            generation === this.queryLoadGeneration ? error : invalidatedQueryError(queryType),
          );
        },
      );
    }).finally(() => {
      if (this.promisesForQueries.get(queryType) === promise) {
        this.promisesForQueries.delete(queryType);
      }
    });

    this.promisesForQueries.set(queryType, promise);
    return promise;
  }

  /**
   * @public
   * @status extended
   *
   * Creates an arbitrary query from this grammar. Package authors
   * and end users can use queries for whatever purposes they like.
   *
   * @param {String} queryContents - A `String` representing the entire contents of a query file. Can contain any number of queries.
   * @returns {Promise<Query>} A query whose parser resources follow its JavaScript lifetime.
   */
  async createQuery(queryContents) {
    let language = await this.getLanguage();
    return this._createQuery(language, queryContents);
  }

  /**
   * @public
   * @status extended
   *
   * Creates an arbitrary query from this grammar. Package authors
   * and end users can use queries for whatever purposes they like.
   *
   * Synchronous; use only when you can be certain that the tree-sitter
   * language has already loaded.
   *
   * @param {String} queryContents - A `String` representing the entire contents of a query file. Can contain any number of queries.
   * @returns {Query} A query whose parser resources follow its JavaScript lifetime.
   * @throws {Error} When the language has not been loaded, or the query cannot be compiled.
   */
  createQuerySync(queryContents) {
    if (!this._language) {
      throw new Error(`Language not loaded!`);
    }
    return this._createQuery(this._language, queryContents);
  }

  cacheQuery(queryType, query) {
    this.queryCache.set(queryType, query);
  }

  uncacheQuery(queryType) {
    const query = this.queryCache.get(queryType);
    if (!query) return;
    this.queryCache.delete(queryType);
  }

  // Internal queries are derived from runtime state rather than query files.
  // They are immutable and shared by every language layer using this grammar,
  // so compiling a given source more than once only wastes time and parser
  // memory. Retained queries stay usable until their last reference is released.
  _getOrCreateInternalQuerySync(queryContents) {
    let query = this.internalQueryCache.get(queryContents);
    if (!query) {
      query = this.createQuerySync(queryContents);
      this.internalQueryCache.set(queryContents, query);
    }
    return query;
  }

  // Used by the specs to override a particular query for testing.
  async setQueryForTest(queryType, contents) {
    await this.getLanguage();
    this.uncacheQuery(queryType);
    // The programmatic source no longer corresponds to any file on disk.
    this.querySourceMaps.delete(queryType);
    this[queryType] = contents;
    let query = await this.getQuery(queryType);
    this.emitter.emit("did-change-query", { filePath: "", queryType });
    return query;
  }

  // Observe a particular query file on disk so that it can immediately be
  // re-applied when it changes. Occurs only in dev mode.
  observeQueryFile(filePaths, queryType) {
    for (let filePath of filePaths) {
      if (isArchivedQueryPath(filePath)) continue;
      const onChange = () => {
        const generation = this.queryLoadGeneration;
        let existingQuery = this[queryType];
        const existingSourceMap = this.querySourceMaps.get(queryType);
        // When any one of the file paths changes, we have to re-concatenate
        // the whole set.
        this.loadQueryFile(filePaths, queryType).then(async (changed) => {
          if (!changed || generation !== this.queryLoadGeneration) return;
          // Sanity-check the language for errors before we let the buffers know
          // about this change.
          try {
            if (!OPTIONAL_QUERY_TYPES.has(queryType) || this.requestedQueryTypes.has(queryType)) {
              await this.getQuery(queryType);
            }
          } catch (error) {
            if (generation !== this.queryLoadGeneration || error.name === "AbortError") return;
            this.registry.notificationManager?.beep?.();
            this.reportQueryError(error, queryType);
            this[queryType] = existingQuery;
            this.uncacheQuery(queryType);
            if (existingSourceMap) {
              this.querySourceMaps.set(queryType, existingSourceMap);
            } else {
              this.querySourceMaps.delete(queryType);
            }
            return;
          }
          if (generation === this.queryLoadGeneration) {
            this.emitter.emit("did-change-query", { filePath, queryType });
          }
        });
      };
      const handle = this.registry.fileWatchClient
        ? this.registry.fileWatchClient.watchFile(filePath)
        : watchFile(filePath);
      this.subscriptions.add(
        handle,
        handle.onDidChange(onChange),
        handle.onDidInvalidate(onChange),
        handle.onDidError((error) => this.reportQueryError(error, queryType)),
      );
      handle.ready.then(onChange, () => {});
    }
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status extended
   *
   * Calls `callback` when any of this grammar's queries change.
   *
   * A grammar's queries typically will not change after initial load. When
   * they do, it may mean:
   *
   * - The user is editing query files in dev mode; Lumine will automatically
   *   reload queries in dev mode after changes.
   * - An installed package is altering a query file via an API like
   *   `setQueryForTest`.
   *
   * @param {Function} callback
   * @param {Object} callback.data
   * @param {String} callback.data.filePath - The query file's path, or an empty string for an in-memory query change.
   * @param {String} callback.data.queryType - The type of query file, as denoted by its configuration key in the grammar file. Usually one of `highlightsQuery`, `indentsQuery`, `foldsQuery`, or `tagsQuery`.
   * @returns {Disposable} Dispose to unsubscribe.
   */
  onDidChangeQuery(callback) {
    return this.emitter.on("did-change-query", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls `callback` when any of this grammar's queries change.
   *
   * Alias of {@link #onDidChangeQuery}.
   * @param {Function} callback
   * @param {Object} callback.data - Query-change details, as in {@link #onDidChangeQuery}.
   * @returns {Disposable} Dispose to unsubscribe.
   */
  onDidChangeQueryFile(callback) {
    return this.onDidChangeQuery(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls `callback` when this grammar first loads its query files.
   *
   * Since a grammar may not load immediately on startup, this method makes it
   * easier to hook into the query life cycle in order to modify or augment a
   * grammar's default queries.
   *
   * @param {Function} callback
   * @param {TreeSitterGrammar} callback.grammar - The grammar whose query files finished loading.
   * @returns {Disposable} Dispose to unsubscribe.
   */
  onDidLoadQueryFiles(callback) {
    return this.emitter.on("did-load-query-files", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls `callback` when an injection point is added to this
   * grammar.
   *
   * @param {Function} callback
   * @param {Object} callback.injectionPoint - The injection-point options.
   * @returns {Disposable} Dispose to unsubscribe.
   */
  onDidAddInjectionPoint(callback) {
    return this.emitter.on("did-add-injection-point", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls `callback` when an injection point is removed from this
   * grammar.
   *
   * @param {Function} callback
   * @param {Object} callback.injectionPoint - The injection-point options.
   * @returns {Disposable} Dispose to unsubscribe.
   */
  onDidRemoveInjectionPoint(callback) {
    return this.emitter.on("did-remove-injection-point", callback);
  }

  activate() {
    const previousActivation = this.activationToken;
    const previousRegistration = this.registration;
    const activation = {};
    this.activationToken = activation;
    this.subscriptions ??= new CompositeDisposable();
    try {
      const registration = this.registry.addGrammar(this);
      if (this.activationToken === activation && !registration.disposed)
        this.registration = registration;
      else if (this.activationToken === activation) this.deactivate();
      else registration.dispose();
    } catch (error) {
      const cleanupFailures = [];
      if (this.activationToken === activation) {
        if (previousRegistration) this.activationToken = previousActivation;
        else captureLifecycleError(cleanupFailures, () => this.deactivate());
      }
      if (cleanupFailures.length === 0) throw error;
      const failures = [];
      appendLifecycleError(failures, error);
      for (const failure of cleanupFailures) appendLifecycleError(failures, failure);
      throwLifecycleErrors(failures, "Grammar activation and cleanup failed");
    }
  }

  deactivate() {
    const registration = this.registration;
    const subscriptions = this.subscriptions;
    this.activationToken = null;
    this.registration = null;
    this.subscriptions = null;
    this.queryLoadGeneration++;
    // A replacement package may already contain different WASM bytes while
    // an old generation's read is still outstanding.
    TreeSitterGrammar.LANGUAGE_LOADS.delete(this.treeSitterGrammarPath);
    this._queryFilesLoaded = false;
    this._loadQueryFilesPromise = null;
    this.promisesForQueryFiles.clear();
    this.promisesForQueries.clear();
    this.requestedQueryTypes.clear();
    this.queryCache.clear();
    this.internalQueryCache.clear();
    this._language = null;
    const failures = [];
    captureLifecycleError(failures, () => registration?.dispose());
    captureLifecycleError(failures, () => subscriptions?.dispose());
    throwLifecycleErrors(failures, "Grammar failed to deactivate cleanly");
  }

  /**
   * @category Language Injections
   */

  /**
   * @public
   * @status extended
   *
   * Define a set of rules for when this grammar should delegate to a
   * different grammar for certain regions of a buffer. Examples:
   *
   * * embedding one language inside another (e.g., JavaScript in HTML)
   * * tokenizing certain structures with greater detail (e.g., regular
   *   expressions in most languages)
   * * highlighting non-standard augmentations to a language (e.g., JSDoc
   *   comments in JavaScript)
   *
   * You should typically not call this method directly; instead, call
   * {@link GrammarRegistry#addInjectionPoint} and pass a given grammar’s root
   * language scope as the first argument.
   *
   * NOTE: Packages will call {@link #addInjectionPoint} with a given scope name,
   * and that call will be delegated to any Tree-sitter grammar matching that
   * scope name.
   *
   * @param {Object} injectionPoint - The options for the injection point:
   * @param {String} injectionPoint.type - A `String` describing the type of node to inject into.
   * @param {String|Function} injectionPoint.language - A fixed language name declared by the target grammar in `injectionNames`, or a function returning one. Prefer a string for a fixed language so operations can skip irrelevant injections before scanning. Matching ignores surrounding whitespace and letter case. A function receives one parameter:
   * @param {SyntaxNode} injectionPoint.language.node - A Tree-sitter node.
   * @param {Function} injectionPoint.content - A `Function` that should return the node (or nodes) that will actually be injected into. Usually this will be the same node that was given, but could also be a specific child or descendant of that node.
   * @param {Boolean} [injectionPoint.includeChildren=false] - controlling whether the injection range should include the ranges of the content node’s children. Defaults to `false`, meaning that the range of each of this node's children will be "subtracted" from the injection range, and the remainder will be parsed as if those ranges of the buffer do not exist.
   * @param {Boolean} [injectionPoint.includeAdjacentWhitespace=false] - controlling whether the injection range should include whitespace that occurs between content nodes. Defaults to `false`. When `true`, if two injection ranges are separated from one another by only whitespace, that whitespace will be added to the injection range, and the ranges will be consolidated.
   * @param {Boolean} [injectionPoint.newlinesBetween=false] - controlling whether the injection range should include any newline characters that may exist in between injection ranges. Defaults to `false`. Grammars like ERB and EJS need this so that they do not interpret two different embedded code sections on different lines as occurring on the same line.
   * @param {Boolean|Function} [injectionPoint.combined=false] - Share child language layers between matching owner nodes per injection point and resolved language name. Defaults to `false`. A function is called synchronously with the owner node after its language and content resolve; returning `false` keeps that owner in an independent layer. Owner and content ranges are tracked individually, so local edits rediscover only affected owners. By default the owners form one shared document. Independent contexts such as Markdown inline blocks should keep separate layers.
   * @param {Number} [injectionPoint.combinedMaxMembers] - An optional positive safe integer limiting the number of owner nodes in each combined child layer. Omit it to keep one unbounded combined document. Use a limit only when splitting the combined document preserves the meaning of its independent owners. An owner returning multiple content nodes counts as one member and is never split across layers.
   * @param {String} [injectionPoint.contentEditPolicy] - A named policy from the parent grammar's `treeSitter.contentEditPolicies`. Every callback injection capable of indentation must opt in before cached ownership can bypass syntax preparation; all its policies must approve the edit.
   * @param {Boolean} [injectionPoint.coverShallowerScopes=false] - controlling whether the injection should prevent the parent grammar (and any of its ancestors) from applying scope boundaries within its injection range(s). Defaults to `false`.
   * @param {String|null|Function} [injectionPoint.languageScope] - A value that determines what scope, if any, is added to the injection as its “base” scope name. Can be a `String`, `null`, or a `Function` that returns either of these values. The base language scope that should be used by this injection. Defaults to the grammar's own `scopeName` property. Set this to a string to override the default scope name, or `null` to omit a base scope name altogether. Set this to a function if the scope name to be applied varies based on the grammar; the function will be called with a grammar instance as its only argument.
   * @param {Boolean} [injectionPoint.excludeChildrenLines=false] - When children are excluded, subtract their complete physical rows from the injection range.
   * @param {Boolean} [injectionPoint.contentDependsOnlyOnNode=false] - For a fixed language, allow reuse of content derived solely from the node's text and subtree when the enclosing parser input moves unchanged. Callback results must move with the node.
   * @param {SyntaxNode} injectionPoint.content.node - The matching syntax node whose content is requested.
   * @returns {void}
   */
  addInjectionPoint(injectionPoint) {
    if (
      injectionPoint.contentEditPolicy !== undefined &&
      (typeof injectionPoint.contentEditPolicy !== "string" ||
        !/^[a-z][a-z0-9-]*$/.test(injectionPoint.contentEditPolicy))
    )
      throw new TypeError("contentEditPolicy must name a content edit policy");
    if (
      injectionPoint.combinedMaxMembers !== undefined &&
      (!Number.isSafeInteger(injectionPoint.combinedMaxMembers) ||
        injectionPoint.combinedMaxMembers <= 0)
    ) {
      throw new TypeError("combinedMaxMembers must be a positive safe integer");
    }
    let { type } = injectionPoint;
    let injectionPoints = this.injectionPointsByType[type];
    if (!injectionPoints) {
      injectionPoints = this.injectionPointsByType[type] = [];
    }
    injectionPoints.push(injectionPoint);
    this.emitter.emit("did-add-injection-point", injectionPoint);
  }

  removeInjectionPoint(injectionPoint) {
    const injectionPoints = this.injectionPointsByType[injectionPoint.type];
    if (injectionPoints) {
      const index = injectionPoints.indexOf(injectionPoint);
      if (index !== -1) injectionPoints.splice(index, 1);
      if (injectionPoints.length === 0) {
        delete this.injectionPointsByType[injectionPoint.type];
      }
    }
    this.emitter.emit("did-remove-injection-point", injectionPoint);
  }

  inspect() {
    return `TreeSitterGrammar {scopeName: ${this.scopeName}}`;
  }
};

function buildRegex(value) {
  // Allow multiple alternatives to be specified via an array, for
  // readability of the grammar file
  if (Array.isArray(value)) value = value.map((_) => `(${_})`).join("|");
  if (typeof value === "string") return new RegExp(value);
  return null;
}

function normalizeInjectionNames(value, grammarPath) {
  if (value == null) return Object.freeze([]);
  if (!Array.isArray(value)) {
    throw new Error(`Tree-sitter grammar ${grammarPath} must specify injectionNames as an array`);
  }

  let names = new Set();
  for (const name of value) {
    if (typeof name !== "string" || name.trim().length === 0) {
      throw new Error(
        `Tree-sitter grammar ${grammarPath} contains an invalid injectionNames entry`,
      );
    }
    names.add(name.trim().toLowerCase());
  }
  return Object.freeze(Array.from(names));
}

function normalizeInjectionContentRegex(value, grammarPath) {
  if (value == null) return null;
  const expressions = Array.isArray(value) ? value : [value];
  if (
    expressions.length === 0 ||
    expressions.some(
      (expression) => typeof expression !== "string" || expression.trim().length === 0,
    )
  ) {
    throw new Error(
      `Tree-sitter grammar ${grammarPath} must specify injectionContentRegex as a nonempty string or array of nonempty strings`,
    );
  }
  try {
    return Array.isArray(value)
      ? value.map((expression) => new RegExp(expression))
      : new RegExp(value);
  } catch (error) {
    throw new Error(
      `Tree-sitter grammar ${grammarPath} contains an invalid injectionContentRegex: ${error.message}`,
      { cause: error },
    );
  }
}
