const { CompositeDisposable, Emitter } = require("@lumine-code/event-kit");
const Point = require("../text/point");
const ScopeDescriptor = require("./scope-descriptor");
const { rangeIsBlank } = require("../text/text-source");
const matchScopePattern = require("./scope-regex-match");

const EMPTY_PROPERTIES = Object.freeze({});
const MAX_ANCESTOR_RESULTS = 4096;

// TODO: These utility functions are duplicated between this file and
// `tree-sitter-language-mode.js`. Eventually they might need to be moved
// into a `utils` file somewhere.

// Compares “informal” points like the ones in a tree-sitter tree; saves us
// from having to convert them to actual `Point`s.
function comparePoints(a, b) {
  const rows = a.row - b.row;
  if (rows === 0) {
    return a.column - b.column;
  } else {
    return rows;
  }
}

function rangeSpecToString(range) {
  let [sp, ep] = [range.startPosition, range.endPosition];
  return `(${sp.row}, ${sp.column}) - (${ep.row}, ${ep.column})`;
}

function resolveNodeDescriptor(node, descriptor) {
  let result = node;
  for (const part of descriptor.split(".")) {
    result = result?.[part];
    if (!result) return null;
  }
  return result;
}

function resolveNodePosition(node, descriptor) {
  let parts = descriptor.split(".");
  let lastPart = parts.pop();
  let result = parts.length === 0 ? node : resolveNodeDescriptor(node, parts.join("."));
  if (!result) {
    return null;
  }
  return result[lastPart];
}

function interpretPredicateValue(value) {
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  if (/^\d+$/.test(value)) {
    return Number(value);
  }
  return value;
}

// Tracks which predicate problems have already been warned about so that a
// busted third-party query can't flood the console on every re-highlight. Keyed
// by grammar scope name plus a problem-specific key.
const predicateWarningRegistry = new Set();

function interpretPossibleKeyValuePair(rawValue, coerceValue = false) {
  if (!rawValue.includes(" ")) {
    return [rawValue, null];
  }

  // Split on the first space. Everything after the first space is the value.
  let parts = rawValue.split(" ");
  let key = parts.shift(),
    value = parts.join(" ");

  // We only want to interpret the value if we're comparing it to a config
  // value; otherwise we want to compare strings to strings.
  if (coerceValue) value = interpretPredicateValue(value);

  return [key, value];
}

// `ScopeResolver`s can share a config cache if they have the same grammar.
// There are many such `ScopeResolver`s (because there are many such
// `LanguageLayer`s), and this consolidation cuts down on the number of
// `onDidChange` handlers (which are costly when observing all config values).
class ConfigCache {
  constructor(config) {
    this.subscriptions = new CompositeDisposable();
    this.emitter = new Emitter();
    this.cachesByGrammar = new Map();
    this.config = config;
    this.configEmitter = config.emitter;

    this.subscriptions.add(
      this.config.onDidChangeConfiguration((event) => {
        for (const [scopeName, cache] of this.cachesByGrammar) {
          const options = { scope: [scopeName], matchScope: true };
          for (const key of cache.keys())
            if (event.affectsConfiguration(key, options)) cache.delete(key);
        }
        this.emitter.emit("did-change-configuration", event);
      }),
      lumine.grammars.onDidAddGrammar(() => this.clearAll()),
      lumine.grammars.onDidUpdateGrammar(() => this.clearAll()),
    );
  }

  dispose() {
    this.subscriptions.dispose();
    this.emitter.dispose();
  }

  clearAll() {
    for (let cache of this.cachesByGrammar.values()) {
      cache.clear();
    }
  }

  getCacheForGrammar(grammar) {
    let { scopeName } = grammar;
    // We key on the scope name rather than the grammar instance. We need to be
    // able to iterate over grammars, so we can't use a `WeakSet` here, and we
    // have no lifecycle event to keep the map from getting stale.
    //
    // To prevent two different incarnations of the same grammar (after
    // disabling and reenabling) from incorrectly sharing a cache, we clear all
    // caches whenever grammars are added or updated.
    let cache = this.cachesByGrammar.get(scopeName);
    if (!cache) {
      cache = new Map();
      this.cachesByGrammar.set(scopeName, cache);
    }
    return cache;
  }
}

// We can technically have more than one configuration object, though in
// practice this will only point to `lumine.config`. We do it this way for ease
// of testing (e.g., if a test mocks a config object) and to avoid silly hacks.
ConfigCache.CACHES_FOR_CONFIG_OBJECTS = new Map();

ConfigCache.forConfig = (config) => {
  let { CACHES_FOR_CONFIG_OBJECTS } = ConfigCache;
  let configCache = CACHES_FOR_CONFIG_OBJECTS.get(config);
  // Environment resets keep the Config object but replace its emitter.
  // Reusing that cache would strand all observers on the previous emitter.
  if (configCache && configCache.configEmitter !== config.emitter) {
    configCache.dispose();
    configCache = null;
  }
  if (!configCache) {
    configCache = new ConfigCache(config);
    CACHES_FOR_CONFIG_OBJECTS.set(config, configCache);
  }
  return configCache;
};

ConfigCache.clear = () => {
  for (const cache of ConfigCache.CACHES_FOR_CONFIG_OBJECTS.values()) {
    cache.dispose();
  }
  ConfigCache.CACHES_FOR_CONFIG_OBJECTS.clear();
};

// A data structure for storing scope information while processing capture
// data. The data is reset in between each task.
//
// It also applies the conventions that we've adopted in SCM files
// (particularly in `highlights.scm`) that let us constrain the conditions
// under which various scopes get applied. When a given query capture is added,
// `ScopeResolver` may "reject" it if it fails to pass the given test.
//
// `ScopeResolver` also sets boundaries for possible consumption by a
// `HighlightIterator`. However, it is used to resolve several different kinds
// of query captures — not just highlights.
//
class ScopeResolver {
  constructor(languageLayer, idForScope) {
    this.languageLayer = languageLayer;
    this.buffer = languageLayer.buffer;
    this.config = languageLayer?.languageMode?.config ?? lumine.config;
    this.grammar = languageLayer.grammar;
    this.idForScope = idForScope ?? ((x) => x);
    this.boundaries = new Map();
    this.boundarySequence = 0;
    this.rangeData = new Map();
    this.patternCache = new Map();
    this.fieldIndexCache = new Map();
    this.ancestorResults = null;
    this.configCache = ConfigCache.forConfig(this.config).getCacheForGrammar(this.grammar);
  }

  getOrCompilePattern(pattern) {
    if (this.patternCache.has(pattern)) {
      return this.patternCache.get(pattern);
    }
    // An invalid pattern is cached as `null` — and each adjustment that uses
    // patterns treats `null` as “drop this capture” — so one bad regex in a
    // query costs its own captures without crashing the whole highlight pass.
    let regex = null;
    try {
      regex = new RegExp(pattern);
    } catch {
      this.warnOncePerGrammar(`pattern:${pattern}`, `invalid regular expression: ${pattern}`);
    }
    this.patternCache.set(pattern, regex);
    return regex;
  }

  matchPattern(node, regex) {
    return matchScopePattern(
      node,
      regex,
      () =>
        this.languageLayer.languageMode?.document?.capture().text ?? this.buffer.getTextSnapshot(),
    );
  }

  // Logs a warning about a problematic predicate at most once per grammar and
  // key, and only in dev mode.
  warnOncePerGrammar(key, message) {
    if (!lumine.window.isDevMode()) return;
    let warningKey = `${this.grammar.scopeName}:${key}`;
    if (predicateWarningRegistry.has(warningKey)) return;
    predicateWarningRegistry.add(warningKey);
    console.warn(`ScopeResolver (grammar ${this.grammar.scopeName}): ${message}`);
  }

  getConfig(key) {
    if (this.configCache.has(key)) {
      return this.configCache.get(key);
    }
    let value = this.config.get(key, {
      scope: new ScopeDescriptor({ scopes: [this.grammar.scopeName] }),
    });
    this.configCache.set(key, value);
    return value;
  }

  indexToPosition(index) {
    return this.buffer.positionForCharacterIndex(index);
  }

  positionToIndex(position) {
    return this.buffer.characterIndexForPosition(position);
  }

  adjustPositionByOffset(position, offset) {
    let index = this.positionToIndex(position);
    index += offset;
    let newPosition = this.indexToPosition(index);
    return this.buffer.clipPosition(newPosition);
  }

  shouldInvalidateOnChange(capture) {
    return capture.setProperties && "highlight.invalidateOnChange" in capture.setProperties;
  }

  shouldInvalidateFoldOnChange(capture) {
    return capture.setProperties && "fold.invalidateOnChange" in capture.setProperties;
  }

  _keyForRange(range) {
    let { startIndex, endIndex } = range;
    return `${startIndex}/${endIndex}`;
  }

  setDataForRange(range, props) {
    let key = this._keyForRange(range);
    return this.rangeData.set(key, props);
  }

  getDataForRange(syntax) {
    let key = this._keyForRange(syntax);
    return this.rangeData.get(key);
  }

  isValidRange(range) {
    let { startPosition, startIndex, endPosition, endIndex } = range;
    if (!(
      typeof startIndex === "number" &&
      typeof endIndex === "number" &&
      typeof startPosition === "object" &&
      typeof endPosition === "object"
    )) {
      return false;
    }
    if (startIndex > endIndex) {
      return false;
    }
    if (comparePoints(startPosition, endPosition) >= 0) {
      return false;
    }
    return true;
  }

  // Detects whether a capture wants to alter its range from the default.
  adjustsCaptureRange(capture) {
    const props = capture.setProperties ?? EMPTY_PROPERTIES;
    for (const key in props)
      if (Object.hasOwn(props, key) && this.capturePropertyIsAdjustment(key)) return true;
    return false;
  }

  rangeExceedsBoundsOfCapture(range, capture) {
    return range.startIndex < capture.node.startIndex || range.endIndex > capture.node.endIndex;
  }

  normalizeAdjustmentProperty(prop) {
    if (prop.startsWith("adjust.")) {
      prop = prop.replace(/^adjust\./, "");
    }
    return prop;
  }

  capturePropertyIsAdjustment(prop) {
    prop = this.normalizeAdjustmentProperty(prop);
    return prop in ScopeResolver.ADJUSTMENTS;
  }

  applyAdjustment(prop, ...args) {
    prop = this.normalizeAdjustmentProperty(prop);
    return ScopeResolver.ADJUSTMENTS[prop](...args);
  }

  normalizeTestProperty(prop) {
    if (prop.startsWith("test.")) {
      prop = prop.substring(5);
    }
    return prop;
  }

  normalizeCaptureSettingProperty(prop) {
    if (prop.startsWith("capture.")) {
      prop = prop.substring(8);
    }
    return prop;
  }

  capturePropertyIsTest(prop) {
    prop = this.normalizeTestProperty(prop);
    return prop in ScopeResolver.TESTS;
  }

  capturePropertyIsCaptureSetting(prop) {
    if (prop.includes(".") && !prop.startsWith("capture.")) {
      return false;
    }
    prop = this.normalizeCaptureSettingProperty(prop);
    return prop in ScopeResolver.CAPTURE_SETTINGS;
  }

  applyTest(prop, ...args) {
    prop = this.normalizeTestProperty(prop);
    return ScopeResolver.TESTS[prop](...args);
  }

  applyCaptureSettingProperty(prop, ...args) {
    prop = this.normalizeCaptureSettingProperty(prop);
    return ScopeResolver.CAPTURE_SETTINGS[prop](...args);
  }

  warnAboutExceededRange(range, capture) {
    let msg = ["Cannot extend past original range of capture!"];

    msg.push(`Scope name: ${capture.name}`);
    msg.push(`Original range: ${rangeSpecToString(capture.node)}`);
    msg.push(`Adjusted range: ${rangeSpecToString(range)}`);

    console.warn(msg.join("\n"));
  }

  // Given a capture and possible predicate data, determines the buffer range
  // that this capture wants to cover.
  determineCaptureRange(capture) {
    // For our purposes, a "range" is not a `Range` object, but rather an
    // object that has all four of `startPosition`, `endPosition`,
    // `startIndex`, and `endIndex`. Any single node can thus fulfill this
    // contract, but so can a plain object of our own construction.
    let props = capture.setProperties ?? EMPTY_PROPERTIES;
    if (!this.adjustsCaptureRange(capture)) {
      return capture.node;
    }

    let range = {
      startPosition: capture.node.startPosition,
      startIndex: capture.node.startIndex,
      endPosition: capture.node.endPosition,
      endIndex: capture.node.endIndex,
    };

    for (let key in props) {
      if (this.capturePropertyIsAdjustment(key)) {
        let value = props[key];

        // Transform the range successively. Later adjustments can optionally
        // act on earlier adjustments, or they can ignore the current position
        // and inspect the original node instead. An adjustment that throws —
        // e.g. a valueless `(#set! adjust.startAt)` — drops the capture
        // rather than aborting the entire pass.
        try {
          range = this.applyAdjustment(key, capture.node, value, range, this);
        } catch (error) {
          if (error.code === "ERR_SYNTAX_QUERY_BUDGET") throw error;
          this.warnOncePerGrammar(`error:${key}`, `adjustment "${key}" threw: ${error.message}`);
          return null;
        }

        // If any single adjustment returns `null`, we shouldn't store this
        // capture.
        if (range === null) {
          return null;
        }
      }
    }

    if (this.rangeExceedsBoundsOfCapture(range, capture)) {
      this.warnAboutExceededRange(range, capture);
    }

    // Any invalidity in the returned range means we shouldn't store this
    // capture.
    if (!this.isValidRange(range)) {
      return null;
    }
    return range;
  }

  isFinal(existingData = EMPTY_PROPERTIES) {
    return "capture.final" in existingData;
  }

  // Given a syntax capture, test whether we should include its scope in the
  // document.
  test(capture, existingData) {
    let { node } = capture;
    let props = capture.setProperties ?? EMPTY_PROPERTIES;
    let asserted = capture.assertedProperties ?? EMPTY_PROPERTIES;
    let refuted = capture.refutedProperties ?? EMPTY_PROPERTIES;

    if (this.isFinal(existingData)) {
      return false;
    }

    // Capture settings (final/shy) are the only keys in `setProperties` that
    // are interpreted outside the `test.*` namespace. Custom query tests may
    // use either `#set! test.*` or the dedicated `#is?`/`#is-not?` predicates.
    for (let key in props) {
      let isCaptureSettingProperty = this.capturePropertyIsCaptureSetting(key);
      let isTest = this.capturePropertyIsTest(key);
      if (!(isCaptureSettingProperty || isTest)) {
        // Most `#set!` keys are plain data, or belong to other resolvers
        // (`indent.*`, `fold.*`, `highlight.*`) — but a key that claims one of
        // our namespaces and matches nothing is almost certainly a typo.
        if (key.startsWith("test.")) {
          this.warnOncePerGrammar(key, `unknown scope test "${key}"`);
        } else if (key.startsWith("capture.")) {
          this.warnOncePerGrammar(key, `unknown capture setting "${key}"`);
        } else if (key.startsWith("adjust.") && !this.capturePropertyIsAdjustment(key)) {
          this.warnOncePerGrammar(key, `unknown adjustment "${key}"`);
        }
        continue;
      }
      if (isCaptureSettingProperty) {
        if (!this.applyCaptureSettingProperty(key, node, existingData, this)) {
          return false;
        }
      } else {
        let value = props[key] ?? true;
        if (!this.applyTestGuarded(key, node, value, existingData)) {
          return false;
        }
      }
    }

    // Apply tests of the form `(#is? foo)`.
    for (let key in asserted) {
      if (!this.capturePropertyIsTest(key)) {
        if (!key.includes(".") || key.startsWith("test.")) {
          this.warnOncePerGrammar(key, `unknown scope test "${key}" in #is? predicate`);
        }
        continue;
      }
      let value = asserted[key] ?? true;
      let result = this.applyTestGuarded(key, node, value, existingData);
      if (!result) return false;
    }

    // Apply tests of the form `(#is-not? foo)`.
    for (let key in refuted) {
      if (!this.capturePropertyIsTest(key)) {
        if (!key.includes(".") || key.startsWith("test.")) {
          this.warnOncePerGrammar(key, `unknown scope test "${key}" in #is-not? predicate`);
        }
        continue;
      }
      let value = refuted[key] ?? true;
      let result;
      try {
        result = this.applyTest(key, node, value, existingData, this);
      } catch (error) {
        if (error.code === "ERR_SYNTAX_QUERY_BUDGET") throw error;
        this.warnOncePerGrammar(`error:${key}`, `scope test "${key}" threw: ${error.message}`);
        // A test that can't run at all should drop the capture, matching the
        // guarded behavior of `#is?` tests.
        return false;
      }
      if (result) return false;
    }

    return true;
  }

  // Applies a scope test, treating a thrown error — e.g. from a valueless
  // predicate like `(#is? test.type)` — as a failed test rather than letting
  // it abort the entire highlight, fold, or indent pass.
  applyTestGuarded(key, node, value, existingData) {
    try {
      return this.applyTest(key, node, value, existingData, this);
    } catch (error) {
      if (error.code === "ERR_SYNTAX_QUERY_BUDGET") throw error;
      this.warnOncePerGrammar(`error:${key}`, `scope test "${key}" threw: ${error.message}`);
      return false;
    }
  }

  // Attempt to add a syntax capture to the boundary data, along with its scope
  // ID. Will apply any adjustments to determine the range of the scope being
  // applied, then check any test rules to see whether the scope should be
  // added for that range.
  //
  // Will return `false` if the scope should not be added for the given range;
  // otherwise will return the computed range.
  store(capture, { boundaries = true } = {}) {
    let { node, name } = capture;
    let props = capture.setProperties ?? EMPTY_PROPERTIES;

    if (boundaries) {
      name = ScopeResolver.interpolateName(name, node);
    }

    // Find out which range this capture wants.
    let range = this.determineCaptureRange(capture);
    if (range === null) {
      // This capture specified a range adjustment that turned out not to be
      // valid. We view those adjustments as essential — that is, if the
      // assumed conditions of the `#set!` rules result in invalidity, it means
      // that we should not try to honor the capture in the first place.
      return false;
    }

    let data = this.getDataForRange(range);

    if (!this.test(capture, data)) {
      return false;
    } else {
      this.setDataForRange(range, props);
    }

    if (name === "_IGNORE_" || name.startsWith("_IGNORE_.")) {
      // "@_IGNORE_" is a magical variable in an SCM file that will not be
      // applied in the grammar, but which allows us to prevent other kinds of
      // scopes from matching. We purposefully allowed this syntax node to set
      // data for a given range, but not to apply its scope ID to any
      // boundaries.
      //
      // A query can also use multiple different @_IGNORE_-style variables by
      // adding segments after the @_IGNORE_, such as @_IGNORE_.foo.bar.
      return false;
    }

    if (!boundaries) {
      return range;
    }

    // Tree-sitter nodes can include line-ending characters that aren't part of
    // the buffer's logical line. Clip only the renderer-facing boundaries and
    // leave the range and its character indices unchanged for other consumers.
    // We should not store boundaries when clipping collapses the range. At a
    // given position, we close scopes _before_ opening them, so an empty scope
    // would incorrectly never get closed.
    //
    // But some consumers use this method to test whether a capture is _valid_,
    // and do not care about its impact on the set of boundaries. We are happy
    // to return a truthy range to indicate that it's otherwise valid; but they
    // can discern for themselves that this will not result in any new
    // boundaries, since the range we return is self-evidently empty.
    //
    // Or, for short: empty ranges “pass” this test, but are otherwise silently
    // ignored.
    let { startPosition, endPosition } = range;
    let boundaryStart = this.buffer.clipPosition(startPosition);
    let boundaryEnd = this.buffer.clipPosition(endPosition);

    if (comparePoints(boundaryStart, boundaryEnd) < 0) {
      let id = this.idForScope(name);
      this.setClippedBoundary(boundaryStart, id, "open", false, boundaryEnd);
      this.setClippedBoundary(boundaryEnd, id, "close", false, boundaryStart);
    }

    return range;
  }

  setBoundary(point, id, which, { root = false } = {}) {
    // Language-layer root scopes use this method directly, so enforce the
    // renderer's position invariant here as well as in `store`.
    this.setClippedBoundary(this.buffer.clipPosition(point), id, which, root);
  }

  setClippedBoundary(point, id, which, root = false, opposite = null) {
    const key = `${point.row},${point.column}`;
    let bundle = this.boundaries.get(key);
    if (!bundle) {
      bundle = {
        point: new Point(Number(point.row), Number(point.column)).freeze(),
        open: [],
        close: [],
      };
      this.boundaries.set(key, bundle);
    }
    bundle[which].push({ id, root, opposite, sequence: this.boundarySequence++ });
  }

  scopeIdsForBoundary(entries, which) {
    if (entries.length === 1) return [entries[0].id];
    const opening = which === "open";
    return entries
      .sort((a, b) => {
        // Language scopes must remain outside the query's scopes. Preserve
        // the existing prepend/append convention for multiple root scopes.
        if (a.root !== b.root) return a.root === opening ? -1 : 1;
        if (!a.root && Boolean(a.opposite) !== Boolean(b.opposite)) {
          // A directly stored boundary has no opposite endpoint. Treat it
          // as enclosing the ranged captures, rather than mixing capture
          // order and geometry into a non-transitive comparison.
          return Boolean(a.opposite) === opening ? 1 : -1;
        }
        if (!a.root && a.opposite && b.opposite) {
          // At a shared start, open the outer range first; at a shared end,
          // close the inner range first. Native capture order can differ
          // between a paint window and a point query, especially when a
          // predicate delays a capture. It must not reverse their nesting.
          const comparison = comparePoints(b.opposite, a.opposite);
          if (comparison) return comparison;
        }
        // Identical ranges retain capture precedence, closing in reverse.
        return opening !== a.root ? a.sequence - b.sequence : b.sequence - a.sequence;
      })
      .map((entry) => entry.id);
  }

  reset() {
    this.boundaries.clear();
    this.boundarySequence = 0;
    this.rangeData.clear();
    this.fieldIndexCache.clear();
    this.ancestorResults = null;
  }

  destroy() {
    this.reset();
    this.patternCache.clear();
  }

  *[Symbol.iterator]() {
    // Iterate in buffer position order.
    let bundles = [...this.boundaries.values()];
    bundles.sort((a, b) => a.point.compare(b.point));

    for (let bundle of bundles) {
      yield [
        bundle.point,
        {
          point: bundle.point,
          open: this.scopeIdsForBoundary(bundle.open, "open"),
          close: this.scopeIdsForBoundary(bundle.close, "close"),
        },
      ];
    }
  }
}

// Scope names can mark themselves with `TEXT` to interpolate the node's text
// into the capture, or `TYPE` to interpolate the anonymous node's type.
ScopeResolver.interpolateName = (name, node) => {
  // Only interpolate `_TEXT_` if we know the text has no spaces. Spaces are
  // not valid in scope names.
  if (name.includes("_TEXT_") && !node.text.includes(" ")) {
    name = name.replace("_TEXT_", node.text);
  }
  if (name.includes("_TYPE_")) {
    name = name.replace("_TYPE_", node.type);
  }
  return name;
};

// Special `#set!` predicates that work on “claimed” and “unclaimed” ranges.
ScopeResolver.CAPTURE_SETTINGS = {
  // Passes only if another capture has not already declared `final` for the
  // exact same range. If a capture is the first one to define `exact`, then
  // all other captures for that same range are ignored, whether they try to
  // define `final` or not.
  final(_node, existingData) {
    if (!existingData) return true;
    return !("capture.final" in existingData);
  },

  // Passes only if no earlier capture has occurred for the exact same range.
  shy(_node, existingData) {
    return existingData === undefined;
  },
};

// These tests are used to define criteria under which the scope should be
// applied. Set them in a query file like so:
//
// (
//   (foo) @some.scope.name
//   (#is? test.first)
// )
//
// For boolean rules, the second argument to `#is?` can be omitted.
//
// A test can be negated with `#is-not?`:
//
// (
//   (foo) @some.scope.name
//   (#is-not? test.first)
// )
//
// These tests come in handy for criteria that can't be represented by the
// built-in predicates like `#match?` and `#eq?`.
//
// NOTE: Syntax queries will always be run through a `ScopeResolver`, but other
// kinds of queries may or may not, depending on purpose.
//

ScopeResolver.TESTS = {
  // Passes only if the node is of the given type. Can accept multiple
  // space-separated types.
  type(node, nodeType) {
    if (!nodeType.includes(" ")) {
      return node.type === nodeType;
    }
    let nodeTypes = nodeType.split(/\s+/);
    return nodeTypes.some((t) => t === node.type);
  },

  // Passes only if the node contains any descendant ERROR nodes.
  hasError(node) {
    return node.hasError;
  },

  // Passes when the node's tree belongs to an injection layer, rather than the
  // buffer's root language layer.
  injection(node, value, existingData, instance) {
    return instance.languageLayer.depth > 0;
  },

  // Passes when the node has no parent.
  root(node) {
    return !node.parent;
  },

  // Passes only if the given node is the first among its siblings.
  //
  // Is not guaranteed to pass if descended from an ERROR node.
  first(node) {
    // Root nodes are always first.
    if (!node.parent) {
      return true;
    }

    // We're really paranoid on these because if the parse tree is in an error
    // state, weird things can happen, like a node's parent not having a
    // `firstChild`.
    return node?.parent?.firstChild?.id === node.id;
  },

  // Passes only if the given node is the last among its siblings.
  //
  // Is not guaranteed to pass if descended from an ERROR node.
  last(node) {
    // Root nodes are always last.
    if (!node.parent) {
      return true;
    }
    return node?.parent?.lastChild?.id === node.id;
  },

  // Passes when the node is the first of its type among its siblings.
  //
  // Is not guaranteed to pass if descended from an ERROR node.
  firstOfType(node) {
    if (!node.parent) {
      return true;
    }
    let type = node.type;
    let parent = node.parent;
    // Lots of optional chaining here to guard against weird states inside
    // ERROR nodes.
    if ((parent?.childCount ?? 0) === 0) {
      return false;
    }
    for (let i = 0; i < parent.childCount; i++) {
      let child = parent?.child(i);
      if (!child) {
        continue;
      }
      if (child?.id === node.id) {
        return true;
      } else if (child?.type === type) {
        return false;
      }
    }
    return false;
  },

  // Passes when the node is the last of its type among its siblings.
  //
  // Is not guaranteed to pass if descended from an ERROR node.
  lastOfType(node) {
    if (!node.parent) {
      return true;
    }
    let type = node.type;
    let parent = node.parent;
    if ((parent?.childCount ?? 0) === 0) {
      return false;
    }
    for (let i = parent.childCount - 1; i >= 0; i--) {
      let child = parent?.child(i);
      if (!child) {
        continue;
      }
      if (child?.id === node.id) {
        return true;
      } else if (child?.type === type) {
        return false;
      }
    }
    return false;
  },

  // Passes when the node represents the last non-whitespace content on its
  // row. Considers the node's ending row.
  lastTextOnRow(node, value, existingData, instance) {
    let { buffer } = instance;
    const source = buffer.getTextSnapshot();
    const start = source.lineStart(node.endPosition.row);
    return rangeIsBlank(
      source,
      start + node.endPosition.column,
      start + buffer.lineLengthForRow(node.endPosition.row),
    );
  },

  // Passes when the node represents the first non-whitespace content on its
  // row. Considers the node's starting row.
  firstTextOnRow(node, value, existingData, instance) {
    let { buffer } = instance;
    const source = buffer.getTextSnapshot();
    const start = source.lineStart(node.startPosition.row);
    return rangeIsBlank(source, start, start + node.startPosition.column);
  },

  // Passes if this node has any node of the given type(s) in its ancestor
  // chain.
  descendantOfType(node, type, _existingData, instance) {
    // Sibling captures share an ancestor chain. Cache the answer including
    // each visited parent, but start at the parent to exclude the node itself.
    // Tree-sitter can reuse node IDs across different trees.
    let results;
    if (instance && node.tree) {
      const trees = (instance.ancestorResults ??= new WeakMap());
      let predicates = trees.get(node.tree);
      if (!predicates) trees.set(node.tree, (predicates = new Map()));
      results = predicates.get(type);
      if (!results) predicates.set(type, (results = new Map()));
      if (results.size >= MAX_ANCESTOR_RESULTS) results.clear();
    }

    const types = type.includes(" ") ? type.split(/\s+/) : null;
    const visited = [];
    let matches = false;
    for (let parent = node.parent; parent; parent = parent.parent) {
      const id = parent.id;
      if (results && id != null) {
        const cached = results.get(id);
        if (cached !== undefined) {
          matches = cached;
          break;
        }
        if (results.size + visited.length < MAX_ANCESTOR_RESULTS) visited.push(id);
      }
      if (types ? types.includes(parent.type) : parent.type === type) {
        matches = true;
        break;
      }
    }
    for (const id of visited) results.set(id, matches);
    return matches;
  },

  // Passes if this node's parent is of the given type(s).
  //
  // Only rarely needed, but may be useful when dealing with ERROR nodes.
  childOfType(node, type) {
    const parent = node.parent;
    if (!parent) return false;
    let multiple = type.includes(" ");
    let target = multiple ? type.split(/\s+/) : type;
    return multiple ? target.includes(parent.type) : parent.type === type;
  },

  // Passes when this node occupies one of the given named fields on its
  // parent. Unlike a parent-rooted query with a field constraint, this keeps
  // the query rooted on the field value itself and avoids scanning all of a
  // large field value's children to rediscover that relationship.
  field(node, fieldNames) {
    const parent = node.parent;
    if (!parent || typeof fieldNames !== "string") return false;
    for (const fieldName of fieldNames.split(/\s+/)) {
      if (parent.childForFieldName(fieldName)?.id === node.id) return true;
    }
    return false;
  },

  // Zero-based position among a parent's named values of a repeated field.
  // Comments and other extras do not occupy field values. Cache each field's
  // index for this resolver pass so a large flat collection stays linear.
  fieldIndex(node, rawValue, existingData, instance) {
    const parent = node.parent;
    if (!parent || typeof rawValue !== "string") return false;
    const match = /^(\S+)\s+(even|odd|\d+)$/.exec(rawValue.trim());
    if (!match) return false;
    const [, field, wanted] = match;
    if (typeof parent.childrenForFieldName !== "function") return false;
    const key = `${parent.id}:${field}`;
    let indices = instance?.fieldIndexCache.get(key);
    if (!indices) {
      indices = new Map();
      for (const child of parent.childrenForFieldName(field)) {
        if (child.isNamed) indices.set(child.id, indices.size);
      }
      instance?.fieldIndexCache.set(key, indices);
    }
    const index = indices.get(node.id);
    if (index === undefined) return false;
    if (wanted === "even") return index % 2 === 0;
    if (wanted === "odd") return index % 2 === 1;
    return index === Number(wanted);
  },

  // Passes when the node at a relative descriptor has one of the given types.
  // The descriptor "self" addresses the captured node without traversing it.
  // This keeps queries rooted on the captured leaf while still letting them
  // describe nearby structural context without traversing a large container.
  typeAt(node, rawValue) {
    let [descriptor, ...types] = rawValue.split(/\s+/);
    if (!descriptor || types.length === 0) return false;
    let target = descriptor === "self" ? node : resolveNodeDescriptor(node, descriptor);
    return target ? types.includes(target.type) : false;
  },

  // Passes when the node at a relative descriptor has the given text.
  textAt(node, rawValue) {
    let [descriptor, ...text] = rawValue.split(/\s+/);
    if (!descriptor || text.length === 0) return false;
    let target = resolveNodeDescriptor(node, descriptor);
    if (!target) return false;
    const expected = text.join(" ");
    const length = target.endIndex - target.startIndex;
    if (Number.isSafeInteger(length) && length !== expected.length) return false;
    return target.text === expected;
  },

  // Passes when the text of the node at a relative descriptor matches a
  // regular expression. This keeps queries rooted on a local capture while
  // still allowing them to classify it from a nearby sibling or ancestor.
  matchAt(node, rawValue, _existingData, instance) {
    let [descriptor, pattern] = interpretPossibleKeyValuePair(rawValue, false);
    if (!descriptor || pattern === null) return false;
    let target = resolveNodeDescriptor(node, descriptor);
    if (!target) return false;
    let regex = instance.getOrCompilePattern(pattern);
    return regex ? !!instance.matchPattern(target, regex) : false;
  },

  // Takes at least two node types (separated by spaces) and starts traversing
  // up the node's parent chain. Passes if the first node type is encountered
  // before any of the rest; fails if any of the rest are reached before the
  // first.
  ancestorTypeNearerThan(node, types) {
    let [target, ...rejected] = types.split(/\s+/);
    rejected = new Set(rejected);
    let current = node;
    while ((current = current.parent)) {
      if (rejected.has(current.type)) {
        return false;
      }
      if (target === current.type) {
        return true;
      }
    }
    return false;
  },

  // Passes if this node has at least one descendant of the given type(s).
  ancestorOfType(node, type) {
    let target = type.includes(" ") ? type.split(/\s+/) : type;
    let descendants = node.descendantsOfType(target);
    return descendants.length > 0;
  },

  // Passes if this node has at least one child of the given type(s).
  //
  // Only rarely needed, but may be useful when dealing with ERROR nodes.
  parentOfType(node, type) {
    if (node.childCount === 0) return false;
    let multiple = type.includes(" ");
    let target = multiple ? type.split(/\s+/) : type;
    return node.children.some((c) => {
      return multiple ? target.includes(c.type) : c.type === target;
    });
  },

  // Passes if this range (after adjustments) has previously had data stored at
  // the given key.
  rangeWithData(_node, rawValue, existingData) {
    if (existingData === undefined) {
      return false;
    }
    let [key, value] = interpretPossibleKeyValuePair(rawValue, false);

    // Invalid predicates should be ignored.
    if (!key) {
      return true;
    }

    return value !== null ? existingData[key] === value : key in existingData;
  },

  // Passes if one of this node's ancestors has stored data at the given key
  // for its inherent range (ignoring adjustments).
  descendantOfNodeWithData(node, rawValue, _existingData, instance) {
    let current = node;
    let [key, value] = interpretPossibleKeyValuePair(rawValue, false);

    // Invalid predicates should be ignored.
    if (!key) {
      return true;
    }

    while ((current = current.parent)) {
      let data = instance.getDataForRange(current);
      if (data === undefined) {
        continue;
      }
      let passes = value !== null ? data[key] === value : key in data;
      if (passes) {
        return true;
      }
    }
    return false;
  },

  // Passes if this node starts on the same row as the one in the described
  // position. Accepts a node position descriptor.
  startsOnSameRowAs(node, descriptor) {
    let otherNodePosition = resolveNodePosition(node, descriptor);
    if (!otherNodePosition) return false;
    return otherNodePosition.row === node.startPosition.row;
  },

  // Passes if this node ends on the same row as the one in the described
  // position. Accepts a node position descriptor.
  endsOnSameRowAs(node, descriptor) {
    let otherNodePosition = resolveNodePosition(node, descriptor);
    if (!otherNodePosition) return false;
    return otherNodePosition.row === node.endPosition.row;
  },

  // Passes only when a given config option is present and truthy. Accepts
  // either (a) a configuration key or (b) a configuration key and value
  // separated by a space.
  config(_node, rawValue, _existingData, instance) {
    let [key, value] = interpretPossibleKeyValuePair(rawValue, true);

    // Invalid predicates should be ignored.
    if (!key) {
      return true;
    }

    let configValue = instance.getConfig(key) ?? false;
    return value === null ? !!configValue : configValue === value;
  },
};

// Usually, we want to map a scope to the exact range of a node in the tree,
// but sometimes that isn't possible. "Adjustments" are pieces of metadata
// assigned to captures that can transform the range to a subset of the initial
// range.
//
// In order to retain our ability to know what scopes to apply when
// re-highlighting an arbitrary buffer region, scope adjustments cannot go
// beyond the bounds of their originally captured node. To have a capture span
// two siblings, for instance, you must capture the _parent_ node and adjust
// the range down from there.
//
ScopeResolver.ADJUSTMENTS = {
  // Alter the given range to start at the start or end of a different node.
  startAt(node, value, range, resolver) {
    let start = resolveNodePosition(node, value);
    if (!start) {
      return null;
    }

    range.startPosition = start;
    range.startIndex = resolver.positionToIndex(range.startPosition);
    return range;
  },

  // Alter the given range to end at the start or end of a different node.
  endAt(node, value, range, resolver) {
    let end = resolveNodePosition(node, value);
    if (!end) {
      return null;
    }

    range.endPosition = end;
    range.endIndex = resolver.positionToIndex(range.endPosition);
    return range;
  },

  // Offset the start position by a fixed number of characters in either
  // direction. Can act after other range alterations.
  offsetStart(node, value, range, resolver) {
    let offset = Number(value);
    if (isNaN(offset)) {
      return null;
    }
    let { startPosition } = range;

    let offsetPosition = resolver.adjustPositionByOffset(startPosition, offset);
    let offsetIndex = resolver.positionToIndex(offsetPosition);

    range.startPosition = offsetPosition;
    range.startIndex = offsetIndex;

    return range;
  },

  // Offset the end position by a fixed number of characters in either
  // direction. Can act after other range alterations.
  offsetEnd(node, value, range, resolver) {
    let offset = Number(value);
    if (isNaN(offset)) {
      return null;
    }
    let { endPosition } = range;

    let offsetPosition = resolver.adjustPositionByOffset(endPosition, offset);
    let offsetIndex = resolver.positionToIndex(offsetPosition);

    range.endPosition = offsetPosition;
    range.endIndex = offsetIndex;

    return range;
  },

  // Change the start and end positions to correspond exactly to the extent of
  // the match of the given regular expression. Will match against the text of
  // the capture's node.
  startAndEndAroundFirstMatchOf(node, value, position, resolver) {
    let regex = resolver.getOrCompilePattern(value);
    if (!regex) {
      return null;
    }
    let match = resolver.matchPattern(node, regex);
    if (!match) {
      return null;
    }
    let oldStartPosition = { ...node.startPosition };
    let startOffset = match.index;
    let endOffset = match.index + match[0].length;

    position.startPosition = resolver.adjustPositionByOffset(oldStartPosition, startOffset);
    position.endPosition = resolver.adjustPositionByOffset(oldStartPosition, endOffset);

    position.startIndex = resolver.positionToIndex(position.startPosition);
    position.endIndex = resolver.positionToIndex(position.endPosition);

    return position;
  },

  // Change the start position to the point at the beginning of the match of
  // the given regular expression. Will match against the text of the capture's
  // node.
  startBeforeFirstMatchOf(node, value, position, resolver) {
    let regex = resolver.getOrCompilePattern(value);
    if (!regex) {
      return null;
    }
    let match = resolver.matchPattern(node, regex);

    if (!match) {
      return null;
    }
    let oldStartPosition = { ...node.startPosition };

    let startOffset = match.index;

    position.startPosition = resolver.adjustPositionByOffset(oldStartPosition, startOffset);
    position.startIndex = resolver.positionToIndex(position.startPosition);

    return position;
  },

  // Change the start position to the point at the end of the match of the
  // given regular expression. Will match against the text of the capture's
  // node.
  startAfterFirstMatchOf(node, value, position, resolver) {
    let regex = resolver.getOrCompilePattern(value);
    if (!regex) {
      return null;
    }
    let match = resolver.matchPattern(node, regex);

    if (!match) {
      return null;
    }
    let oldStartPosition = { ...node.startPosition };

    let startOffset = match.index + match[0].length;

    position.startPosition = resolver.adjustPositionByOffset(oldStartPosition, startOffset);
    position.startIndex = resolver.positionToIndex(position.startPosition);

    return position;
  },

  // Change the end position to the point at the start of the match of the
  // given regular expression. Will match against the text of the capture's
  // node.
  endBeforeFirstMatchOf(node, value, position, resolver) {
    let regex = resolver.getOrCompilePattern(value);
    if (!regex) {
      return null;
    }
    let match = resolver.matchPattern(node, regex);

    if (!match) {
      return null;
    }
    let oldStartPosition = { ...node.startPosition };
    let endOffset = match.index;

    position.endPosition = resolver.adjustPositionByOffset(oldStartPosition, endOffset);
    position.endIndex = resolver.positionToIndex(position.endPosition);

    return position;
  },

  // Change the end position to the point at the end of the match of the
  // given regular expression. Will match against the text of the capture's
  // node.
  endAfterFirstMatchOf(node, value, position, resolver) {
    let regex = resolver.getOrCompilePattern(value);
    if (!regex) {
      return null;
    }
    let match = resolver.matchPattern(node, regex);

    if (!match) {
      return null;
    }
    let oldStartPosition = { ...node.startPosition };
    let endOffset = match.index + match[0].length;

    position.endPosition = resolver.adjustPositionByOffset(oldStartPosition, endOffset);
    position.endIndex = resolver.positionToIndex(position.endPosition);

    return position;
  },
};

ScopeResolver.clearConfigCache = () => {
  ConfigCache.clear();
};

// Notify language modes after the shared predicate cache has been invalidated,
// so a synchronous highlight refresh cannot read the previous setting.
ScopeResolver.onDidChangeConfiguration = (config, callback) =>
  ConfigCache.forConfig(config).emitter.on("did-change-configuration", callback);

// Resets the warn-once registry for predicate warnings. Intended for specs.
ScopeResolver._clearPredicateWarnings = () => {
  predicateWarningRegistry.clear();
};

module.exports = ScopeResolver;
