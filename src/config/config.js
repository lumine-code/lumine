const debounce = require("../base/debounce");
const valuesEqual = require("../base/values-equal");
const ConfigObservers = require("./observers");
const changeEventForRecords = require("./change-event");
const {
  getOwn,
  setOwn,
  getValueAtKeyPath,
  setValueAtKeyPath,
  deleteValueAtKeyPath,
  pushKeyPath,
  splitKeyPath,
} = require("./key-path");
const Color = require("./color");
const SelectorStore = require("@lumine-code/selector-store");
const {
  resolveGlobal,
  resolveValue,
  resolveAll,
  resolveScopedStore,
  inspect,
  normalizedSelectorStrings,
} = require("./value-resolution");

const {
  addSchemaEnforcer,
  executeSchemaEnforcers,
  isPlainObject,
  validateScopeResolutionMetadata,
} = require("./schema-enforcers");

/**
 * @public
 * @status essential
 *
 * Used to access all of Lumine's configuration details.
 *
 * An instance of this class is always available as the `lumine.config` global.
 *
 * ## Getting and setting config settings.
 *
 * ```js
 * // Note that with no value set, ::get returns the setting's default value.
 * lumine.config.get('my-package.myKey') // -> 'defaultValue'
 *
 * lumine.config.set('my-package.myKey', 'value')
 * lumine.config.get('my-package.myKey') // -> 'value'
 *
 * // Change only this window until it reloads, without saving to config.json.
 * lumine.config.set('my-package.myKey', 'temporary', { local: true })
 * lumine.config.unset('my-package.myKey', { local: true })
 * ```
 *
 * You may want to watch for changes. Use {@link #observe} to catch changes to the setting.
 *
 * ```js
 * lumine.config.set('my-package.myKey', 'value')
 * lumine.config.observe('my-package.myKey', (newValue) => {
 *   // `observe` calls immediately and every time the value is changed
 *   console.log('My configuration changed:', newValue)
 * })
 * ```
 *
 * If you want a notification only when the value changes, use {@link #onDidChange}.
 *
 * ```js
 * lumine.config.onDidChange('my-package.myKey', ({ newValue, oldValue }) => {
 *   console.log('My configuration changed:', newValue, oldValue)
 * })
 * ```
 *
 * ### Value Coercion
 *
 * Config settings each have a type specified by way of a
 * [schema](https://json-schema.org). For example we might want an integer setting that only
 * allows integers greater than `0`:
 *
 * ```js
 * // When no value has been set, `::get` returns the setting's default value
 * lumine.config.get('my-package.anInt') // -> 12
 *
 * // The string will be coerced to the integer 123
 * lumine.config.set('my-package.anInt', '123')
 * lumine.config.get('my-package.anInt') // -> 123
 *
 * // The string will be coerced to an integer, but it must be greater than 0, so is set to 1
 * lumine.config.set('my-package.anInt', '-20')
 * lumine.config.get('my-package.anInt') // -> 1
 * ```
 *
 * ## Defining settings for your package
 *
 * Declare a `configSchema` in your package's `package.json`:
 *
 * ```json
 * {
 *   "name": "my-package",
 *   "configSchema": {
 *     "someInt": {
 *       "title": "Some Int",
 *       "description": "How many of the thing to do.",
 *       "type": "integer",
 *       "minimum": 1,
 *       "default": 23
 *     }
 *   }
 * }
 * ```
 *
 * The schema is read before the package activates, so its settings appear in
 * the settings view and its defaults apply whether or not the package has been
 * loaded yet. Export a `config` object from the package's main module only when
 * the schema cannot be written down ahead of time and has to be built at
 * runtime.
 *
 * See the [package tutorial](https://lumine-code.github.io/docs.html#developing-for-lumine/developing-a-package) for
 * more info.
 *
 * ## Config Schemas
 *
 * We use [json schema](https://json-schema.org) which allows you to define your value's
 * default, the type it should be, etc. Every example below is the value of the
 * `configSchema` key. A simple one, providing an `enableThing` and a
 * `thingVolume`:
 *
 * ```json
 * {
 *   "enableThing": {
 *     "type": "boolean",
 *     "default": false
 *   },
 *   "thingVolume": {
 *     "type": "integer",
 *     "minimum": 1,
 *     "maximum": 11,
 *     "default": 5
 *   }
 * }
 * ```
 *
 * The type keyword allows for type coercion and validation. If a `thingVolume` is
 * set to a string `'10'`, it will be coerced into an integer.
 *
 * ```js
 * lumine.config.set('my-package.thingVolume', '10')
 * lumine.config.get('my-package.thingVolume') // -> 10
 *
 * // It respects the min / max
 * lumine.config.set('my-package.thingVolume', '400')
 * lumine.config.get('my-package.thingVolume') // -> 11
 *
 * // If it cannot be coerced, the value will not be set
 * lumine.config.set('my-package.thingVolume', 'cats')
 * lumine.config.get('my-package.thingVolume') // -> 11
 * ```
 *
 * ### Supported Types
 *
 * The `type` keyword can be a string with any one of the following. You can also
 * chain them by specifying multiple in an array. For example
 *
 * ```json
 * {
 *   "someSetting": {
 *     "type": ["boolean", "integer"],
 *     "default": 5
 *   }
 * }
 * ```
 *
 * ```js
 * lumine.config.set('my-package.someSetting', 'true')
 * lumine.config.get('my-package.someSetting') // -> true
 *
 * lumine.config.set('my-package.someSetting', '12')
 * lumine.config.get('my-package.someSetting') // -> 12
 * ```
 *
 * #### string
 *
 * Values must be a string.
 *
 * ```json
 * {
 *   "someSetting": {
 *     "type": "string",
 *     "default": "hello"
 *   }
 * }
 * ```
 *
 * #### integer
 *
 * Values will be coerced into integer. Supports the (optional) `minimum` and
 * `maximum` keys.
 *
 * ```json
 * {
 *   "someSetting": {
 *     "type": "integer",
 *     "minimum": 1,
 *     "maximum": 11,
 *     "default": 5
 *   }
 * }
 * ```
 *
 * #### number
 *
 * Values will be coerced into a number, including real numbers. Supports the
 * (optional) `minimum` and `maximum` keys.
 *
 * ```json
 * {
 *   "someSetting": {
 *     "type": "number",
 *     "minimum": 1.5,
 *     "maximum": 11.5,
 *     "default": 5.3
 *   }
 * }
 * ```
 *
 * #### boolean
 *
 * Values will be coerced into a Boolean. `'true'` and `'false'` will be coerced into
 * a boolean. Numbers, arrays, objects, and anything else will not be coerced.
 *
 * ```json
 * {
 *   "someSetting": {
 *     "type": "boolean",
 *     "default": false
 *   }
 * }
 * ```
 *
 * #### array
 *
 * Value must be an Array. The types of the values can be specified by a
 * subschema in the `items` key. An item that does not conform to that subschema
 * is dropped rather than rejecting the whole array. Supports the (optional)
 * `minItems` and `maxItems` keys, which bound the length of the array that
 * survives; a value outside those bounds is rejected and the setting keeps its
 * previous value.
 *
 * ```json
 * {
 *   "someSetting": {
 *     "type": "array",
 *     "items": {
 *       "type": "integer",
 *       "minimum": 1.5,
 *       "maximum": 11.5
 *     },
 *     "minItems": 1,
 *     "maxItems": 3,
 *     "default": [1, 2, 3]
 *   }
 * }
 * ```
 *
 * #### color
 *
 * Values will be coerced into a {@link Color} with `red`, `green`, `blue`, and `alpha`
 * properties that all have numeric values. `red`, `green`, `blue` will be in
 * the range 0 to 255 and `value` will be in the range 0 to 1. Values can be any
 * valid CSS color format such as `#abc`, `#abcdef`, `white`,
 * `rgb(50, 100, 150)`, and `rgba(25, 75, 125, .75)`.
 *
 * ```json
 * {
 *   "someSetting": {
 *     "type": "color",
 *     "default": "white"
 *   }
 * }
 * ```
 *
 * #### object / Grouping other types
 *
 * A config setting with the type `object` allows grouping a set of config
 * settings. The group will be visually separated and has its own group headline.
 * The sub options must be listed under a `properties` key.
 *
 * ```json
 * {
 *   "someSetting": {
 *     "type": "object",
 *     "properties": {
 *       "myChildIntOption": {
 *         "type": "integer",
 *         "minimum": 1.5,
 *         "maximum": 11.5
 *       }
 *     }
 *   }
 * }
 * ```
 *
 * ### Other Supported Keys
 *
 * #### enum
 *
 * All types support an `enum` key, which lets you specify all the values the
 * setting can take. `enum` may be an array of allowed values (of the specified
 * type), or an array of objects with `value` and `description` properties, where
 * the `value` is an allowed value, and the `description` is a descriptive string
 * used in the settings view.
 *
 * In this example, the setting must be one of the 4 integers:
 *
 * ```json
 * {
 *   "someSetting": {
 *     "type": "integer",
 *     "enum": [2, 4, 6, 8],
 *     "default": 4
 *   }
 * }
 * ```
 *
 * In this example, the setting must be either 'foo' or 'bar', which are
 * presented using the provided descriptions in the settings pane:
 *
 * ```json
 * {
 *   "someSetting": {
 *     "type": "string",
 *     "enum": [
 *       { "value": "foo", "description": "Foo mode. You want this." },
 *       { "value": "bar", "description": "Bar mode. Nobody wants that!" }
 *     ],
 *     "default": "foo"
 *   }
 * }
 * ```
 *
 * If you only have a few elements, you can display your enum as a list of
 * radio buttons in the settings view rather than a select list. To do so,
 * specify `radio: true` as a sibling property to the `enum` array.
 *
 * ```json
 * {
 *   "someSetting": {
 *     "type": "string",
 *     "enum": [
 *       { "value": "foo", "description": "Foo mode. You want this." },
 *       { "value": "bar", "description": "Bar mode. Nobody wants that!" }
 *     ],
 *     "radio": true,
 *     "default": "foo"
 *   }
 * }
 * ```
 *
 * Usage:
 *
 * ```js
 * lumine.config.set('my-package.someSetting', '2')
 * lumine.config.get('my-package.someSetting') // -> 2
 *
 * // a value outside the enum is rejected, and the setting keeps what it had
 * lumine.config.set('my-package.someSetting', '3')
 * lumine.config.get('my-package.someSetting') // -> 2
 *
 * // a value inside it is coerced to the declared type and set
 * lumine.config.set('my-package.someSetting', '4')
 * lumine.config.get('my-package.someSetting') // -> 4
 * ```
 *
 * #### title and description
 *
 * The settings view will use the `title` and `description` keys to display your
 * config setting in a readable way. By default the settings view humanizes your
 * config key, so `someSetting` becomes `Some Setting`. In some cases, this is
 * confusing for users, and a more descriptive title is useful.
 *
 * Descriptions will be displayed below the title in the settings view.
 *
 * For a group of config settings the humanized key or the title and the
 * description are used for the group headline.
 *
 * ```json
 * {
 *   "someSetting": {
 *     "title": "Setting Magnitude",
 *     "description": "This will affect the blah and the other blah",
 *     "type": "integer",
 *     "default": 4
 *   }
 * }
 * ```
 *
 * __Note__: You should strive to be so clear in your naming of the setting that
 * you do not need to specify a title or description!
 *
 * Descriptions allow a subset of
 * [Markdown formatting](https://help.github.com/articles/github-flavored-markdown/).
 * Specifically, you may use the following in configuration setting descriptions:
 *
 * * **bold** - `**bold**`
 * * *italics* - `*italics*`
 * * [links](https://lumine-code.github.io) - `[links](https://lumine-code.github.io)`
 * * `code spans` - `` `code spans` ``
 * * line breaks - `line breaks<br/>`
 * * ~~strikethrough~~ - `~~strikethrough~~`
 *
 * #### order
 *
 * The settings view displays your settings in the order the schema declares
 * them, so arranging the schema is all this normally takes.
 *
 * An explicit `order` key still takes precedence where one is present, but
 * prefer not to use it: a setting without `order` sorts after every setting
 * that has one, so adding `order` to part of a schema reorders the rest of it
 * too.
 *
 * ## Manipulating values outside your configuration schema
 *
 * It is possible to manipulate(`get`, `set`, `observe` etc) values that do not
 * appear in your configuration schema. For example, if the config schema of the
 * package 'some-package' is
 *
 * ```json
 * {
 *   "someSetting": {
 *     "type": "boolean",
 *     "default": false
 *   }
 * }
 * ```
 *
 * You can still do the following
 *
 * ```js
 * const otherSetting = lumine.config.get('some-package.otherSetting')
 * lumine.config.set('some-package.stillAnotherSetting', otherSetting * 5)
 * ```
 *
 * In other words, if a function asks for a `key-path`, that path doesn't have to
 * be described in the config schema for the package or any package. However, as
 * highlighted in the best practices section, you are advised against doing the
 * above.
 *
 * ## Best practices
 *
 * * Don't depend on (or write to) configuration keys outside of your keypath.
 */
class Config {
  #observers;

  get emitter() {
    return this.#observers.emitter;
  }

  get transactDepth() {
    return this.#observers.transactions.depth;
  }

  static addSchemaEnforcer(typeName, enforcerFunction) {
    return addSchemaEnforcer(typeName, enforcerFunction);
  }

  static addSchemaEnforcers(filters) {
    for (const [typeName, functions] of Object.entries(filters)) {
      for (const enforcerFunction of Object.values(functions)) {
        this.addSchemaEnforcer(typeName, enforcerFunction);
      }
    }
  }

  static executeSchemaEnforcers(keyPath, value, schema) {
    return executeSchemaEnforcers(this, keyPath, value, schema);
  }

  // Created during initialization, available as `lumine.config`
  constructor(params = {}) {
    this.clear();
    this.initialize(params);
  }

  initialize({ saveCallback, mainSource }) {
    if (saveCallback) {
      this.saveCallback = saveCallback;
    }
    if (mainSource) this.mainSource = mainSource;
  }

  clear() {
    this.requestSave?.cancel();
    this.#observers?.dispose();
    this.#observers = new ConfigObservers(this);
    this.schema = {
      type: "object",
      properties: {},
    };

    this.defaultSettings = {};
    this.settings = {};
    this.localSettings = {};
    this.projectSettings = {};
    this.projectFile = null;

    this.scopedSettingsStore = new SelectorStore();
    this.localScopedSettingsStore = new SelectorStore();
    this.resolvedScopedSettingsStore = null;

    this.settingsLoaded = false;
    this.pendingOperations = [];
    this.requestSave = debounce(() => this.save(), 1);
  }

  /**
   * @category Config Subscription
   */

  /**
   * @public
   * @status essential
   *
   * Add a listener for changes to a given key path. This is different
   * than {@link #onDidChange} in that it will immediately call your callback with the
   * current value of the config entry.
   *
   * ### Examples
   *
   * You might want to be notified when the theme mode changes. We'll watch
   * `theme.mode` for changes
   *
   * ```js
   * lumine.config.observe('theme.mode', (value) => {
   *   // do stuff with value
   * })
   * ```
   *
   * @param {String} keyPath - The configuration key to observe.
   * @param {Object} [options] - Observation options.
   * @param {ScopeDescriptor} [options.scope] - A path from the root of the
   *   syntax tree to a token. Get one by calling
   *   `editor.getLastCursor().getScopeDescriptor()`. See {@link #get} and
   *   [the scopes docs](https://lumine-code.github.io/docs.html#customizing-lumine/language-settings)
   *   for examples.
   * @param {Function} callback - Called when the value changes.
   * @param {*} callback.value - The new value.
   * @returns {Disposable} A disposable on which `.dispose()` can be called to unsubscribe.
   */
  observe(...args) {
    let callback, keyPath, options, scopeDescriptor;
    if (args.length === 2) {
      [keyPath, callback] = args;
    } else if (
      args.length === 3 &&
      typeof args[0] === "string" &&
      args[1] !== null &&
      typeof args[1] === "object"
    ) {
      [keyPath, options, callback] = args;
      if (options.scopeSelector != null) {
        throw new TypeError("Config::observe reads with 'scope', not 'scopeSelector'");
      }
      scopeDescriptor = options.scope;
    } else {
      console.error(
        "An unsupported form of Config::observe is being used. See https://lumine-code.github.io/api/#class-config for details",
      );
      return;
    }

    return this.#observers.observe(
      keyPath,
      scopeDescriptor == null ? (options ?? {}) : { ...options, scope: scopeDescriptor },
      callback,
    );
  }

  /**
   * @public
   * @status essential
   *
   * Add a listener for changes to a given key path. If `keyPath` is
   * not specified, your callback will be called on changes to any key.
   *
   * @param {String} [keyPath] - The key to observe. Required when `options.scope`
   *   is specified.
   * @param {Object} [options] - Observation options.
   * @param {ScopeDescriptor} [options.scope] - A path from the root of the
   *   syntax tree to a token. Get one by calling
   *   `editor.getLastCursor().getScopeDescriptor()`. See {@link #get} and
   *   [the scopes docs](https://lumine-code.github.io/docs.html#customizing-lumine/language-settings)
   *   for examples.
   * @param {Function} callback - Called when the value changes.
   * @param {Object} callback.event - The change event.
   * @param {*} callback.event.newValue - The new value.
   * @param {*} callback.event.oldValue - The previous value.
   * @returns {Disposable} A disposable on which `.dispose()` can be called to unsubscribe.
   */
  onDidChange(...args) {
    let callback, keyPath, scopeDescriptor;
    let options = {};
    if (args.length === 1) {
      [callback] = args;
    } else if (args.length === 2) {
      [keyPath, callback] = args;
    } else {
      [keyPath, options, callback] = args;
      if (options.scopeSelector != null) {
        throw new TypeError("Config::onDidChange reads with 'scope', not 'scopeSelector'");
      }
      scopeDescriptor = options.scope;
    }

    return this.#observers.onDidChange(
      keyPath,
      scopeDescriptor == null ? {} : { ...options, scope: scopeDescriptor },
      callback,
    );
  }

  /**
   * Observe configuration mutations at any source or selector. The event can
   * be filtered with `affectsConfiguration`, including for scoped consumers.
   */
  onDidChangeConfiguration(callback) {
    return this.emitter.on("did-change-configuration", callback);
  }

  /**
   * @category Managing Settings
   */

  /**
   * @public
   * @status essential
   *
   * Retrieves the setting for the given key.
   *
   * ### Examples
   *
   * You might want to know what theme mode is enabled, so check `theme.mode`
   *
   * ```js
   * lumine.config.get('theme.mode')
   * ```
   *
   * With scope descriptors you can get settings within a specific editor
   * scope. For example, you might want to know `editor.tabLength` for ruby
   * files.
   *
   * ```js
   * lumine.config.get('editor.tabLength', { scope: ['source.ruby'] }) // => 2
   * ```
   *
   * This setting in ruby files might be different than the global tabLength setting
   *
   * ```js
   * lumine.config.get('editor.tabLength') // => 4
   * lumine.config.get('editor.tabLength', { scope: ['source.ruby'] }) // => 2
   * ```
   *
   * You can get the language scope descriptor via
   * {@link TextEditor#getRootScopeDescriptor}. This will get the setting specifically
   * for the editor's language.
   *
   * ```js
   * lumine.config.get('editor.tabLength', { scope: editor.getRootScopeDescriptor() }) // => 2
   * ```
   *
   * Additionally, you can get the setting at the specific cursor position.
   *
   * ```js
   * const scopeDescriptor = editor.getLastCursor().getScopeDescriptor()
   * lumine.config.get('editor.tabLength', { scope: scopeDescriptor }) // => 2
   * ```
   *
   * @param {String} keyPath - The key to retrieve.
   * @param {Object} [options] - Lookup options.
   * @param {Array<String>} [options.sources] - If provided, use only values
   *   associated with these sources during {@link #set}.
   * @param {Array<String>} [options.excludeSources] - If provided, exclude
   *   values associated with these sources during {@link #set}.
   * @param {ScopeDescriptor} [options.scope] - A path from the root of the
   *   syntax tree to a token. Get one by calling
   *   `editor.getLastCursor().getScopeDescriptor()`. See
   *   [the scopes docs](https://lumine-code.github.io/docs.html#customizing-lumine/language-settings)
   *   for more information.
   * @returns {*} The resolved value, including this window's local user
   *   overrides, in the type specified by the configuration schema.
   */
  get(...args) {
    const [keyPath, options] = args;
    if (options?.scopeSelector != null)
      throw new TypeError("Config::get reads with 'scope', not 'scopeSelector'");
    return resolveValue(this, keyPath, options);
  }

  /**
   * @public
   * @status extended
   *
   * Get all of the values for the given key-path, along with their
   * associated scope selector.
   *
   * @param {String} keyPath - The `String` name of the key to retrieve
   * @param {Object} [options] - see the `options` argument to {@link #get}
   * @param {ScopeDescriptor|Array<String>} [options.scope] - The scope with which the values are associated.
   * @returns {Array<Object>} of objects containing a `scopeSelector` string and its corresponding `value`, ordered from the most specific matching selector to the global `*` value.
   */
  getAll(keyPath, options) {
    return resolveAll(this, keyPath, options);
  }

  /**
   * @public
   * @status essential
   *
   * Sets the value for a configuration setting.
   *
   * This value is stored in Lumine's configuration file unless `local` is true.
   * Local values replace user values in this renderer until it reloads. Project
   * and scope precedence remains unchanged, and synchronized file changes do
   * not remove local values. An ordinary write removes the local override at
   * the same selector and key path before updating the user value.
   *
   * ### Examples
   *
   * You might want to change the themes programmatically:
   *
   * ```js
   * lumine.config.set('theme.dark', ['one-night-ui', 'one-night-syntax'])
   * ```
   *
   * You can also set scoped settings. For example, you might want change the
   * `editor.tabLength` only for ruby files.
   *
   * ```js
   * lumine.config.get('editor.tabLength') // => 4
   * lumine.config.get('editor.tabLength', { scope: ['source.ruby'] }) // => 4
   * lumine.config.get('editor.tabLength', { scope: ['source.js'] }) // => 4
   *
   * // Set ruby to 2
   * lumine.config.set('editor.tabLength', 2, { scopeSelector: '.source.ruby' }) // => true
   *
   * // Notice it's only set to 2 in the case of ruby
   * lumine.config.get('editor.tabLength') // => 4
   * lumine.config.get('editor.tabLength', { scope: ['source.ruby'] }) // => 2
   * lumine.config.get('editor.tabLength', { scope: ['source.js'] }) // => 4
   * ```
   *
   * Explicit values remain stored even when equal to the current default.
   *
   * @param {String} keyPath - The configuration key.
   * @param {*} value - The setting value. Passing `undefined` reverts it to the
   *   default value, or removes the override when `local` is true.
   * @param {Object} [options] - Write options.
   * @param {Boolean} [options.local=false] - Keep the value in this window only.
   * @param {String} [options.scopeSelector] - A scope such as `.source.ruby`.
   *   See [the scopes docs](https://lumine-code.github.io/docs.html#customizing-lumine/language-settings)
   *   for more information.
   * @param {String} [options.source] - The associated source file. Defaults to
   *   the user's configuration file.
   * @returns {Boolean} `true` if the value was set; `false` if it could not be
   *   coerced to the type specified by the setting's schema or the schema
   *   declares `allowLocal: false` for a requested local write.
   */
  set(...args) {
    let [keyPath, value, options = {}] = args;

    if (options.scope != null) {
      throw new TypeError("Config::set writes with 'scopeSelector', not 'scope'");
    }

    // We should never use the scoped store to set global settings, since they are kept directly
    // in the config object.
    const scopeSelector = options.scopeSelector !== "*" ? options.scopeSelector : undefined;
    let source = options.source;
    const shouldSave = options.save != null ? options.save : true;

    this.validateLocalSource(options);
    if (source && !scopeSelector && source !== this.projectFile && source !== this.mainSource) {
      throw new Error("::set with a 'source' and no 'scopeSelector' is not yet implemented!");
    }

    if (!source) source = this.mainSource;

    if (options.local && value !== undefined && !this.allowsLocalValue(keyPath, value))
      return false;

    if (value !== undefined) {
      try {
        value = this.makeValueConformToSchema(keyPath, value);
      } catch {
        return false;
      }
    }

    if (!this.settingsLoaded) {
      const queuedValue = this.deepClone(value);
      const queuedOptions = { ...options };
      this.pendingOperations.push(() => this.set(keyPath, queuedValue, queuedOptions));
    }

    this.transact(() => {
      if (options.local) {
        this.setRawLocalValue(keyPath, value, scopeSelector);
      } else {
        if (source === this.mainSource) this.removeLocalValue(keyPath, scopeSelector);
        if (scopeSelector != null) this.setRawScopedValue(keyPath, value, source, scopeSelector);
        else this.setRawValue(keyPath, value, { source });
      }
    });

    if (!options.local && source === this.mainSource && shouldSave && this.settingsLoaded) {
      this.requestSave();
    }
    return true;
  }

  /**
   * @public
   * @status essential
   *
   * Without a selector, remove the user setting across all scopes. To clear
   * only the base entry, use ::set with undefined. With `local: true`,
   * remove only the selected local override and inherit the current user value.
   *
   * @param {String} keyPath - The `String` name of the key.
   * @param {Object} [options]
   * @param {Boolean} [options.local=false] - Remove only this window's override,
   *   revealing the current user value. An absent override is a no-op.
   * @param {String} [options.scopeSelector] - See {@link #set}
   * @param {String} [options.source] - See {@link #set}
   */
  unset(keyPath, options) {
    if (options?.scope != null) {
      throw new TypeError("Config::unset writes with 'scopeSelector', not 'scope'");
    }
    this.validateLocalSource(options ?? {});
    if (!this.settingsLoaded) {
      const queuedOptions = { ...options };
      this.pendingOperations.push(() => this.unset(keyPath, queuedOptions));
    }
    let { scopeSelector, source } = options != null ? options : {};
    if (scopeSelector === "*") scopeSelector = undefined;
    if (source == null) {
      source = this.mainSource;
    }

    if (options?.local) return this.removeLocalValue(keyPath, scopeSelector);
    return this.transact(() => this.unsetUserValue(keyPath, { scopeSelector, source }));
  }

  /** @private */
  unsetUserValue(keyPath, { scopeSelector, source }) {
    if (source === this.mainSource) this.removeLocalValue(keyPath, scopeSelector);

    if (scopeSelector != null) {
      if (keyPath != null) {
        let settings = this.scopedSettingsStore.propertiesForSourceAndSelector(
          source,
          scopeSelector,
        );
        if (getValueAtKeyPath(settings, keyPath) != null) {
          this.scopedSettingsStore.removePropertiesForSourceAndSelector(source, scopeSelector);
          deleteValueAtKeyPath(settings, keyPath);
          settings = withoutEmptyObjects(settings);
          if (settings != null) {
            this.setRawScopedValue(null, settings, source, scopeSelector);
          } else {
            this.emitChangeEvent({ keyPath, scopeSelector, source });
          }

          const configIsReady = source === this.mainSource && this.settingsLoaded;
          if (configIsReady) {
            return this.requestSave();
          }
        }
      } else {
        this.scopedSettingsStore.removePropertiesForSourceAndSelector(source, scopeSelector);
        return this.emitChangeEvent({ keyPath: null, scopeSelector, source });
      }
    } else {
      const scoped = this.getScopedSettingsStore().propertiesForSource(source);
      for (scopeSelector of Object.keys(scoped)) {
        this.unset(keyPath, { scopeSelector, source });
      }
      if (keyPath != null && source === this.mainSource) {
        return this.set(keyPath, undefined);
      }
    }
  }

  /**
   * @public
   * @status extended
   *
   * Get an `Array` of all of the `source` `Strings` with which
   * settings have been added via {@link #set}.
   * @returns {Array<String>}
   */
  getSources() {
    return [...new Set(this.getScopedSettingsStore().propertySets.map((set) => set.source))].sort();
  }

  /** Return every selector currently contributed by user, project, schema or package settings. */
  getScopeSelectors() {
    const selectors = new Set();
    for (const { selector } of this.getScopedSettingsStore().propertySets) {
      const name = selector.toString();
      if (name && name !== "*") selectors.add(name);
    }
    return [...selectors].sort();
  }

  validateScopeSelector(selector) {
    if (typeof selector !== "string" || selector.trim() === "") {
      throw new TypeError("A scope selector must be a non-empty string");
    }
    return [...normalizedSelectorStrings(selector)];
  }

  /** @private */
  validateLocalSource(options) {
    if (Object.hasOwn(options, "local") && typeof options.local !== "boolean") {
      throw new TypeError("The local configuration option must be a boolean");
    }
    if (options.local && options.source != null && options.source !== this.mainSource) {
      throw new TypeError("Local configuration belongs to the user's configuration source");
    }
  }

  /** @private */
  allowsLocalValue(keyPath, value) {
    let schema = this.schema;
    if (schema.allowLocal === false) return false;
    for (const key of splitKeyPath(keyPath)) {
      schema = getOwn(schema?.properties, key) ?? schema?.additionalProperties;
      if (schema?.allowLocal === false) return false;
    }
    if (isPlainObject(value)) {
      return Object.entries(value).every(([key, child]) =>
        this.allowsLocalValue(pushKeyPath(keyPath, key), child),
      );
    }
    return true;
  }

  /** @private */
  setRawLocalValue(keyPath, value, scopeSelector) {
    if (value === undefined) return this.removeLocalValue(keyPath, scopeSelector);
    if (scopeSelector != null) {
      const settings = this.localScopedSettingsStore.propertiesForSourceAndSelector(
        this.mainSource,
        scopeSelector,
      );
      const properties = keyPath == null ? this.deepClone(value) : this.deepClone(settings);
      if (keyPath != null) setValueAtKeyPath(properties, keyPath, this.deepClone(value));
      this.localScopedSettingsStore.removePropertiesForSourceAndSelector(
        this.mainSource,
        scopeSelector,
      );
      this.localScopedSettingsStore.addProperties(
        this.mainSource,
        { [scopeSelector]: properties },
        {
          priority: this.priorityForSource(this.mainSource),
        },
      );
    } else if (keyPath == null) {
      this.localSettings = this.deepClone(value);
    } else {
      this.#observers.setValue(this.localSettings, keyPath, this.deepClone(value));
    }
    this.emitChangeEvent({
      keyPath,
      scopeSelector: scopeSelector ?? null,
      source: this.mainSource,
      local: true,
    });
  }

  /** @private */
  removeLocalValue(keyPath, scopeSelector) {
    if (scopeSelector != null) {
      const settings = this.localScopedSettingsStore.propertiesForSourceAndSelector(
        this.mainSource,
        scopeSelector,
      );
      if (keyPath != null && getValueAtKeyPath(settings, keyPath) === undefined) return;
      if (keyPath == null && Object.keys(settings).length === 0) return;
      this.localScopedSettingsStore.removePropertiesForSourceAndSelector(
        this.mainSource,
        scopeSelector,
      );
      if (keyPath != null) {
        deleteValueAtKeyPath(settings, keyPath);
        const remaining = withoutEmptyObjects(settings);
        if (remaining != null)
          this.localScopedSettingsStore.addProperties(
            this.mainSource,
            { [scopeSelector]: remaining },
            {
              priority: this.priorityForSource(this.mainSource),
            },
          );
      }
    } else {
      if (keyPath != null && getValueAtKeyPath(this.localSettings, keyPath) === undefined) return;
      if (keyPath == null && Object.keys(this.localSettings).length === 0) return;
      if (keyPath == null) this.localSettings = {};
      else {
        // Pruning can also remove empty siblings.
        this.#observers.invalidate();
        deleteValueAtKeyPath(this.localSettings, keyPath);
        this.localSettings = withoutEmptyObjects(this.localSettings) ?? {};
      }
    }
    this.emitChangeEvent({
      keyPath,
      scopeSelector: scopeSelector ?? null,
      source: this.mainSource,
      local: true,
    });
  }

  /** @private */
  getScopedSettingsStore(options = {}) {
    return resolveScopedStore(this, options);
  }

  /**
   * @public
   * @status extended
   *
   * Inspect the stored layers for a key at an exact selector. Complex
   * selectors describe several possible scope chains, so only their exact
   * entries are reported; simple chains also receive inherited/effective
   * values.
   *
   * The selected target is the user file by default, or this window when
   * `local` is true. `overrideValue` and `hasOverride` describe that target's
   * exact declaration. `inheritedValue` removes that declaration while retaining
   * normal project precedence. `editableValue` and `editableInheritedValue`
   * exclude project values, and exclude all local values for the user-file
   * target. `localValue` and `hasLocalOverride` describe the exact local
   * declaration independently of the selected target. `effectiveValue` always
   * describes actual runtime resolution, including projects and locals; it is
   * undefined for a complex selector whose match cannot be inferred.
   *
   * @param {String|null} keyPath - The configuration key, or null to inspect the entire tree.
   * @param {Object} [options] - Storage target options.
   * @param {Boolean} [options.local=false] - Inspect this window's declaration.
   * @param {String} [options.scopeSelector] - An exact selector; omitted or `*`
   *   selects the base declaration.
   * @param {String} [options.source] - The stored source, defaulting to the user
   *   file. Local inspection only accepts the user source.
   * @returns {Object} Stored and resolved values: `overrideValue`, `hasOverride`,
   *   `inheritedValue`, `editableValue`, `editableInheritedValue`, `localValue`,
   *   `hasLocalOverride`, `effectiveValue`, `baseValue`, `valuesBySource`,
   *   `projectValue`, `variableByMatch`, `keyPath`, `scopeSelector`, and `schema`.
   *   `allowLocal` is false when the key or a parent schema forbids local writes.
   */
  inspect(keyPath, options = {}) {
    return inspect(this, keyPath, options);
  }

  /**
   * @public
   * @status extended
   *
   * Compare two setting values using the same rules as change observers.
   * Arrays and records may contain a {@link Color} and its CSS spelling.
   *
   * @param {*} left - The first setting value.
   * @param {*} right - The second setting value.
   * @returns {Boolean} Whether both represent the same value.
   */
  valuesEqual(left, right) {
    return valuesEqual(left, right);
  }

  /**
   * @public
   * @status extended
   *
   * Retrieve the schema for a specific key path. The schema will tell
   * you what type the keyPath expects, and other metadata about the config
   * option.
   *
   * @param {String} keyPath - The `String` name of the key.
   * @returns {Object|null} A schema such as `{type: 'integer', default: 23, minimum: 1}`, or `null` when the key path has no accessible schema.
   */
  getSchema(keyPath) {
    const keys = splitKeyPath(keyPath);
    let { schema } = this;
    for (let key of keys) {
      let childSchema;
      if (schema.type === "object") {
        childSchema = getOwn(schema.properties, key);
        if (childSchema == null) {
          if (isPlainObject(schema.additionalProperties)) {
            childSchema = schema.additionalProperties;
          } else if (schema.additionalProperties === false) {
            return null;
          } else {
            return { type: "any" };
          }
        }
      } else {
        return null;
      }
      schema = childSchema;
    }
    return schema;
  }

  getUserConfigPath() {
    return this.mainSource;
  }

  /**
   * @public
   * @status extended
   *
   * Suppress calls to handler functions registered with {@link #onDidChange}
   * and {@link #observe} for the duration of `callback`. After `callback` executes,
   * handlers will be called once if the value for their key-path has changed.
   *
   * @param {Function} callback - to execute while suppressing calls to handlers.
   * @returns {*} The value returned by `callback`.
   */
  transact(callback) {
    return this.#observers.transactions.run(callback);
  }

  /**
   * @category Internal methods used by core
   */

  /**
   * Suppress calls to handler functions registered with {@link #onDidChange}
   * and {@link #observe} for the duration of the `Promise` returned by `callback`.
   * After the `Promise` is either resolved or rejected, handlers will be called
   * once if the value for their key-path has changed.
   *
   * @param {Function} callback - that returns a `Promise`, which will be executed while suppressing calls to handlers.
   * @returns {Promise} that is either resolved or rejected according to the `{Promise}` returned by `callback`. If `callback` throws an error, a rejected `Promise` will be returned instead.
   * @private
   */
  transactAsync(callback) {
    return this.#observers.transactions.runAsync(callback);
  }

  pushAtKeyPath(keyPath, value) {
    const left = this.get(keyPath);
    const arrayValue = left == null ? [] : left;
    const result = arrayValue.push(value);
    this.set(keyPath, arrayValue);
    return result;
  }

  unshiftAtKeyPath(keyPath, value) {
    const left = this.get(keyPath);
    const arrayValue = left == null ? [] : left;
    const result = arrayValue.unshift(value);
    this.set(keyPath, arrayValue);
    return result;
  }

  removeAtKeyPath(keyPath, value) {
    const left = this.get(keyPath);
    const arrayValue = left == null ? [] : left;
    const index = arrayValue.indexOf(value);
    if (index >= 0) arrayValue.splice(index, 1);
    this.set(keyPath, arrayValue);
    return arrayValue;
  }

  setSchema(keyPath, schema) {
    if (!isPlainObject(schema)) {
      throw new Error(`Error loading schema for ${keyPath}: schemas can only be objects!`);
    }

    schema = this.deepClone(schema);
    if (schema.type == null) {
      throw new Error(
        `Error loading schema for ${keyPath}: schema objects must have a type attribute`,
      );
    }

    validateScopeResolutionMetadata(keyPath, schema);

    let rootSchema = this.schema;
    if (keyPath) {
      for (let key of splitKeyPath(keyPath)) {
        rootSchema.type = "object";
        if (rootSchema.properties == null) {
          rootSchema.properties = {};
        }
        const { properties } = rootSchema;
        if (getOwn(properties, key) == null) setOwn(properties, key, {});
        rootSchema = properties[key];
      }
    }

    for (const [key, value] of Object.entries(schema)) setOwn(rootSchema, key, value);
    this.transact(() => {
      this.setDefaults(keyPath, this.extractDefaultsFromSchema(schema));
      this.setScopedDefaultsFromSchema(keyPath, schema);
      this.resetSettingsForSchemaChange();
    });
  }

  unsetSchema(keyPath) {
    const keys = splitKeyPath(keyPath);
    if (keys.length === 0) throw new Error("Cannot remove the root configuration schema");
    let parent = this.schema;
    for (const key of keys.slice(0, -1)) {
      parent = getOwn(parent.properties, key);
      if (!parent) return false;
    }
    const leaf = keys.at(-1);
    if (!parent.properties || !Object.hasOwn(parent.properties, leaf)) return false;

    delete parent.properties[leaf];
    deleteValueAtKeyPath(this.defaultSettings, keyPath);

    const scopedDefaults = this.scopedSettingsStore.propertiesForSource("schema-default");
    this.scopedSettingsStore.removePropertiesForSource("schema-default");
    for (const [selector, settings] of Object.entries(scopedDefaults)) {
      deleteValueAtKeyPath(settings, keyPath);
      const remaining = withoutEmptyObjects(settings);
      if (remaining != null) {
        this.scopedSettingsStore.addProperties(
          "schema-default",
          { [selector]: remaining },
          {
            priority: this.priorityForSource("schema-default"),
          },
        );
      }
    }

    this.resetSettingsForSchemaChange();
    this.emitChangeEvent({ keyPath, scopeSelector: null, source: "schema-default" });
    return true;
  }

  save() {
    if (this.saveCallback) {
      const allSettings = sortObject({
        "*": this.settings,
        ...this.scopedSettingsStore.propertiesForSource(this.mainSource),
      });
      this.saveCallback(allSettings);
    }
  }

  /**
   * @category Private methods managing global settings
   */

  resetUserSettings(newSettings, options = {}) {
    this._resetSettings(newSettings, options);
  }

  _resetSettings(newSettings, options = {}) {
    const source = options.source ?? this.mainSource;
    newSettings = { ...newSettings };
    if (newSettings.global != null) {
      newSettings["*"] = newSettings.global;
      delete newSettings.global;
    }

    let scopedSettings = {};
    if (newSettings["*"] != null) {
      scopedSettings = newSettings;
      newSettings = newSettings["*"];
      delete scopedSettings["*"];
    }

    const result = this.transact(() => {
      this.resetScopedSettings(scopedSettings, { source });
      const settingsToChange = source === this.projectFile ? "projectSettings" : "settings";
      const oldSettings = this[settingsToChange];
      const settings = {};
      for (const [key, value] of Object.entries(newSettings)) {
        const keyPath = pushKeyPath(null, key);
        const conformed = this.makeValueConformToSchema(keyPath, value, {
          suppressException: true,
        });
        if (conformed === undefined) continue;
        setOwn(settings, key, this.deepClone(conformed));
      }
      this[settingsToChange] = settings;
      for (const keyPath of changedKeyPaths(oldSettings, settings))
        this.emitChangeEvent({ keyPath, scopeSelector: null, source });
      this.settingsLoaded = true;
      if (this.pendingOperations.length) {
        for (let op of this.pendingOperations) {
          op();
        }
        this.pendingOperations = [];
      }
    });
    return result;
  }

  resetProjectSettings(newSettings, projectFile) {
    // Sets the scope and source of all project settings to `path`.
    const oldProjectFile = this.projectFile;
    return this.transact(() => {
      if (oldProjectFile != null && oldProjectFile !== projectFile) {
        this.resetScopedSettings({}, { source: oldProjectFile });
        const previous = this.projectSettings;
        this.projectSettings = {};
        for (const keyPath of changedKeyPaths(previous, this.projectSettings))
          this.emitChangeEvent({ keyPath, scopeSelector: null, source: oldProjectFile });
      }
      this.projectFile = projectFile;
      if (this.projectFile != null) this._resetSettings(newSettings, { source: this.projectFile });
    });
  }

  clearProjectSettings() {
    this.resetProjectSettings({}, null);
  }

  getRawValue(keyPath, options = {}) {
    return resolveGlobal(this, keyPath, options);
  }

  setRawValue(keyPath, value, options = {}) {
    const source = options.source ? options.source : undefined;
    const settingsToChange = source === this.projectFile ? "projectSettings" : "settings";

    value = this.deepClone(value);
    if (value === undefined) {
      if (keyPath != null) {
        deleteValueAtKeyPath(this[settingsToChange], keyPath);
      } else {
        this[settingsToChange] = {};
      }
    } else {
      if (keyPath != null) {
        this.#observers.setValue(this[settingsToChange], keyPath, value);
      } else {
        this[settingsToChange] = value;
      }
    }
    return this.emitChangeEvent({
      keyPath,
      scopeSelector: null,
      source: source ?? this.mainSource,
    });
  }

  setRawDefault(keyPath, value) {
    this.#observers.setValue(this.defaultSettings, keyPath, this.deepClone(value));
    return this.emitChangeEvent({
      keyPath,
      scopeSelector: null,
      source: "schema-default",
    });
  }

  setDefaults(keyPath, defaults) {
    if (defaults != null && isPlainObject(defaults)) {
      this.transact(() => {
        for (const [key, childValue] of Object.entries(defaults)) {
          this.setDefaults(pushKeyPath(keyPath, key), childValue);
        }
      });
    } else {
      try {
        defaults = this.makeValueConformToSchema(keyPath, defaults);
        this.setRawDefault(keyPath, defaults);
      } catch {
        console.warn(
          `'${keyPath}' could not set the default. Attempted default: ${JSON.stringify(
            defaults,
          )}; Schema: ${JSON.stringify(this.getSchema(keyPath))}`,
        );
      }
    }
  }

  deepClone(object) {
    return cloneValue(object);
  }

  deepDefaults(target) {
    let result = target;
    let i = 0;
    while (++i < arguments.length) {
      const object = arguments[i];
      if (isPlainObject(result) && isPlainObject(object)) {
        for (const key of Object.keys(object)) {
          const inherited = this.deepDefaults(getOwn(result, key), object[key]);
          setOwn(result, key, inherited);
        }
      } else {
        if (result == null) {
          result = this.deepClone(object);
        }
      }
    }
    return result;
  }

  // `schema` will look something like this
  //
  // ```json
  // {
  //   "type": "string",
  //   "default": "ok",
  //   "scopes": {
  //     ".source.js": { "default": "omg" }
  //   }
  // }
  // ```
  setScopedDefaultsFromSchema(keyPath, schema) {
    this.resolvedScopedSettingsStore = null;
    if (schema.scopes != null && isPlainObject(schema.scopes)) {
      const scopedDefaults = {};
      for (const [scope, scopeSchema] of Object.entries(schema.scopes)) {
        if (!Object.hasOwn(scopeSchema, "default")) continue;
        const properties = {};
        setValueAtKeyPath(properties, keyPath, this.deepClone(scopeSchema.default));
        setOwn(scopedDefaults, scope, properties);
      }
      this.scopedSettingsStore.addProperties("schema-default", scopedDefaults);
    }

    if (schema.type === "object" && schema.properties != null && isPlainObject(schema.properties)) {
      for (const [key, childSchema] of Object.entries(schema.properties)) {
        this.setScopedDefaultsFromSchema(pushKeyPath(keyPath, key), childSchema);
      }
    }
  }

  extractDefaultsFromSchema(schema) {
    if (schema.default != null) {
      return schema.default;
    } else if (
      schema.type === "object" &&
      schema.properties != null &&
      isPlainObject(schema.properties)
    ) {
      const defaults = {};
      for (const [key, value] of Object.entries(schema.properties)) {
        const childDefault = this.extractDefaultsFromSchema(value);
        if (childDefault !== undefined) setOwn(defaults, key, childDefault);
      }
      return Object.keys(defaults).length ? defaults : undefined;
    }
  }

  makeValueConformToSchema(keyPath, value, options) {
    if (options != null ? options.suppressException : undefined) {
      try {
        return this.makeValueConformToSchema(keyPath, value);
      } catch {
        return undefined;
      }
    } else {
      let schema;
      if ((schema = this.getSchema(keyPath)) == null) {
        if (schema === false) {
          throw new Error(`Illegal key path ${keyPath}`);
        }
      }
      return this.constructor.executeSchemaEnforcers(keyPath, value, schema);
    }
  }

  // When the schema is changed / added, there may be values set in the config
  // that do not conform to the schema. This will reset make them conform.
  resetSettingsForSchemaChange(source) {
    // Coercion can change values outside the recorded default paths.
    this.#observers.invalidate();
    if (source == null) {
      source = this.mainSource;
    }
    return this.transact(() => {
      this.settings = this.makeValueConformToSchema(null, this.settings, {
        suppressException: true,
      });
      this.localSettings =
        this.makeValueConformToSchema(null, this.localSettings, { suppressException: true }) ?? {};
      const localSelectors = this.localScopedSettingsStore.propertiesForSource(this.mainSource);
      this.localScopedSettingsStore.removePropertiesForSource(this.mainSource);
      for (const [selector, values] of Object.entries(localSelectors)) {
        const conformed = this.makeValueConformToSchema(null, values, { suppressException: true });
        if (conformed != null)
          this.localScopedSettingsStore.addProperties(
            this.mainSource,
            { [selector]: conformed },
            {
              priority: this.priorityForSource(this.mainSource),
            },
          );
      }
      const selectorsAndSettings = this.scopedSettingsStore.propertiesForSource(source);
      this.scopedSettingsStore.removePropertiesForSource(source);
      for (const scopeSelector of Object.keys(selectorsAndSettings)) {
        let settings = selectorsAndSettings[scopeSelector];
        settings = this.makeValueConformToSchema(null, settings, {
          suppressException: true,
        });
        this.setRawScopedValue(null, settings, source, scopeSelector);
      }
    });
  }

  /**
   * @category Private Scoped Settings
   */

  priorityForSource(source) {
    switch (source) {
      case this.mainSource:
        return 1000;
      case this.projectFile:
        return 2000;
      default:
        return 0;
    }
  }

  emitChangeEvent(change) {
    if (change) this.resolvedScopedSettingsStore = null;
    return this.#observers.transactions.record(change);
  }

  static changeEventForRecords(changes) {
    return changeEventForRecords(changes);
  }

  resetScopedSettings(newScopedSettings, options = {}) {
    const source = options.source == null ? this.mainSource : options.source;
    const priority = this.priorityForSource(source);
    const previous = this.scopedSettingsStore.propertiesForSource(source);
    const nextStore = new SelectorStore();
    for (const [scopeSelector, values] of Object.entries(newScopedSettings)) {
      const settings = this.makeValueConformToSchema(null, values, {
        suppressException: true,
      });
      const properties = withoutEmptyObjects(settings);
      if (properties != null)
        nextStore.addProperties(source, { [scopeSelector]: properties }, { priority });
    }
    const next = nextStore.propertiesForSource(source);
    if (valuesEqual(previous, next)) return;

    return this.transact(() => {
      // Retain selector insertion indices: rebuilding an unchanged sibling
      // would change which equally specific selector wins after a file reload.
      this.scopedSettingsStore.propertySets = this.scopedSettingsStore.propertySets.flatMap(
        (propertySet) => {
          if (propertySet.source !== source) return [propertySet];
          const selector = propertySet.selector.toString() || "*";
          if (!Object.hasOwn(next, selector)) return [];
          return [new propertySet.constructor(source, propertySet.selector, next[selector])];
        },
      );
      for (const propertySet of nextStore.propertySets) {
        const selector = propertySet.selector.toString() || "*";
        if (!Object.hasOwn(previous, selector))
          this.scopedSettingsStore.propertySets.push(propertySet);
      }
      this.scopedSettingsStore.propertySets.sort((a, b) => a.compare(b));
      this.scopedSettingsStore.bustCache();
      for (const selector of new Set([...Object.keys(previous), ...Object.keys(next)]))
        for (const keyPath of changedKeyPaths(getOwn(previous, selector), getOwn(next, selector)))
          this.emitChangeEvent({ keyPath, scopeSelector: selector, source });
    });
  }

  setRawScopedValue(keyPath, value, source, selector, _options) {
    let settings = this.scopedSettingsStore.propertiesForSourceAndSelector(source, selector);
    if (keyPath != null) {
      setValueAtKeyPath(settings, keyPath, value);
    } else {
      settings = value;
    }

    const properties = withoutEmptyObjects(settings);
    this.scopedSettingsStore.removePropertiesForSourceAndSelector(source, selector);
    if (properties != null) {
      this.scopedSettingsStore.addProperties(
        source,
        { [selector]: properties },
        {
          priority: this.priorityForSource(source),
        },
      );
    }
    return this.emitChangeEvent({ keyPath, scopeSelector: selector, source });
  }
}

function cloneValue(object) {
  if (object instanceof Color) {
    return object.clone();
  } else if (Array.isArray(object)) {
    // Key paths can shadow map or constructor. Copy indexed settings directly
    // so reads never call a stored value and sparse lists retain their holes.
    const copy = new Array(object.length);
    for (let i = 0; i < object.length; i++) {
      if (Object.hasOwn(object, i)) copy[i] = cloneValue(object[i]);
    }
    return copy;
  } else if (isPlainObject(object)) {
    const copy = { ...object };
    for (const key of Object.keys(copy)) copy[key] = cloneValue(copy[key]);
    return copy;
  } else {
    return object;
  }
}

function changedKeyPaths(previous, next, keyPath = null) {
  if (valuesEqual(previous, next)) return [];
  if (
    (isPlainObject(previous) || previous === undefined) &&
    (isPlainObject(next) || next === undefined)
  ) {
    const keys = new Set([...Object.keys(previous ?? {}), ...Object.keys(next ?? {})]);
    if (keys.size > 0)
      return [...keys].flatMap((key) =>
        changedKeyPaths(getOwn(previous, key), getOwn(next, key), pushKeyPath(keyPath, key)),
      );
  }
  return [keyPath];
}

const sortObject = (value) => {
  if (!isPlainObject(value)) {
    return cloneValue(value);
  }
  const result = {};
  for (let key of Object.keys(value).sort()) {
    setOwn(result, key, sortObject(value[key]));
  }
  return result;
};

const withoutEmptyObjects = (object) => {
  let resultObject;
  if (isPlainObject(object)) {
    for (const key of Object.keys(object)) {
      const value = object[key];
      const newValue = withoutEmptyObjects(value);
      if (newValue != null) {
        if (resultObject == null) {
          resultObject = {};
        }
        setOwn(resultObject, key, newValue);
      }
    }
  } else {
    resultObject = cloneValue(object);
  }
  return resultObject;
};

module.exports = Config;
