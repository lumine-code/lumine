"use strict";

const SelectorStore = require("@lumine-code/selector-store");
const ScopeDescriptor = require("../syntax/scopes/scope-descriptor");
const { getValueAtKeyPath, deleteValueAtKeyPath } = require("./key-path");
const { isPlainObject } = require("./schema-enforcers");

// Only inspection omits a specific stored value. Reads and returned records
// must never write through to the underlying layer or the selector cache.
function readLayer(config, settings, keyPath, omitted, source, local) {
  if (
    omitted &&
    omitted.scopeSelector == null &&
    omitted.source === source &&
    omitted.local === local
  ) {
    settings = config.deepClone(settings);
    deleteStoredValue(settings, omitted.keyPath);
  }
  return getValueAtKeyPath(settings, keyPath);
}

function overlay(config, inherited, override) {
  if (override === undefined) return inherited;
  if (isPlainObject(override) && isPlainObject(inherited))
    return config.deepDefaults(config.deepClone(override), inherited);
  return override;
}

// Resolve Core in the same window and project as the requested editor value.
// Copying the effective value into defaultSettings would leak local settings
// into the user settings panel and would lose the distinction on reset.
function resolveDefault(config, keyPath, options) {
  if (options.sources?.length) return undefined;
  const fallback = getValueAtKeyPath(config.defaultSettings, keyPath);
  const names = config.schema.properties?.editor?.coreDefaults;
  if (!names) return fallback;
  if (keyPath?.startsWith("editor.")) {
    const name = keyPath.slice(7);
    if (names.includes(name)) return resolveGlobal(config, "core." + name, options) ?? fallback;
  } else if ((!keyPath || keyPath === "editor") && fallback) {
    // Namespace and whole-config reads must agree with individual reads.
    const editor = { ...config.defaultSettings.editor };
    for (const name of names) {
      editor[name] = resolveGlobal(config, "core." + name, options) ?? editor[name];
    }
    return keyPath ? editor : { ...fallback, editor };
  }
  return fallback;
}

function resolveGlobal(config, keyPath, options) {
  const { excludeSources, sources, withoutOverride } = options;
  let value;
  if (!excludeSources?.includes(config.mainSource)) {
    value = readLayer(config, config.settings, keyPath, withoutOverride, config.mainSource, false);
    if (options.includeLocal !== false) {
      const local = readLayer(
        config,
        config.localSettings,
        keyPath,
        withoutOverride,
        config.mainSource,
        true,
      );
      value = overlay(config, value, local);
    }
    const project = config.projectFile;
    if (
      project != null &&
      !excludeSources?.includes(project) &&
      (!sources || sources.includes(project))
    ) {
      const override = readLayer(
        config,
        config.projectSettings,
        keyPath,
        withoutOverride,
        project,
        false,
      );
      value = overlay(config, value, override);
    }
  }
  if (value != null && !isPlainObject(value)) return config.deepClone(value);
  const fallback = resolveDefault(config, keyPath, options);
  if (value == null) return config.deepClone(fallback);
  const copy = config.deepClone(value);
  return isPlainObject(fallback) ? config.deepDefaults(copy, fallback) : copy;
}

function resolveValue(config, keyPath, options) {
  // SyntaxWorkerConfig tracks dependencies through getRawValue, including
  // paths hidden by a more specific scope in the current configuration.
  const globalValue = config.getRawValue(keyPath, options);
  if (options?.scope == null) return globalValue;
  const chain = ScopeDescriptor.fromObject(options.scope).getScopeChain();
  const scoped = config.getScopedSettingsStore(options).getPropertyValue(chain, keyPath, options);
  if (scoped == null) return globalValue;
  const copy = typeof scoped === "object" ? config.deepClone(scoped) : scoped;
  return isPlainObject(copy) && isPlainObject(globalValue)
    ? config.deepDefaults(copy, globalValue)
    : copy;
}

function resolveAll(config, keyPath, options) {
  if (options?.scopeSelector != null)
    throw new TypeError("Config::getAll reads with 'scope', not 'scopeSelector'");
  const result = [];
  if (options?.scope != null) {
    const chain = ScopeDescriptor.fromObject(options.scope).getScopeChain();
    const rows = config.getScopedSettingsStore(options).getAll(chain, keyPath, options);
    for (const { scopeSelector, value } of rows)
      result.push({ scopeSelector, value: config.deepClone(value) });
  }
  const globalValue = config.getRawValue(keyPath, options);
  if (globalValue != null) result.push({ scopeSelector: "*", value: globalValue });
  return result;
}

function resolveScopedStore(config, options) {
  const includeLocal =
    options.includeLocal !== false && config.localScopedSettingsStore.propertySets.length > 0;
  const omitted = options.withoutOverride;
  if (!includeLocal && (!omitted || omitted.local || omitted.scopeSelector == null))
    return config.scopedSettingsStore;
  if (includeLocal && !omitted && config.resolvedScopedSettingsStore)
    return config.resolvedScopedSettingsStore;
  const store = new SelectorStore();
  const localProperties = includeLocal
    ? config.deepClone(config.localScopedSettingsStore.propertiesForSource(config.mainSource))
    : {};
  const omittedSelectors =
    omitted?.scopeSelector != null ? normalizedSelectorStrings(omitted.scopeSelector) : new Set();
  if (omitted?.local) {
    for (const selector of omittedSelectors) {
      if (localProperties[selector]) deleteStoredValue(localProperties[selector], omitted.keyPath);
    }
  }
  const localSets = new Map();
  if (includeLocal) {
    for (const set of config.localScopedSettingsStore.propertySets) {
      localSets.set(set.selector.toString(), set);
    }
  }
  store.propertySets = config.scopedSettingsStore.propertySets.map((propertySet) => {
    if (!includeLocal && propertySet.source !== omitted.source) return propertySet;
    const selector = propertySet.selector.toString();
    let properties = propertySet.properties;
    let selectorObject = propertySet.selector;
    if (
      omitted &&
      !omitted.local &&
      propertySet.source === omitted.source &&
      omittedSelectors.has(selector)
    ) {
      properties = config.deepClone(properties);
      deleteStoredValue(properties, omitted.keyPath);
    }
    if (
      propertySet.source === config.mainSource &&
      Object.hasOwn(localProperties, selector) &&
      Object.keys(localProperties[selector]).length
    ) {
      properties = config.deepDefaults(config.deepClone(localProperties[selector]), properties);
      selectorObject = localSets.get(selector).selector;
      delete localProperties[selector];
    }
    if (properties === propertySet.properties) return propertySet;
    return new propertySet.constructor(propertySet.source, selectorObject, properties);
  });
  for (const [selector, properties] of Object.entries(localProperties)) {
    if (Object.keys(properties).length) {
      const propertySet = localSets.get(selector);
      store.propertySets.push(
        new propertySet.constructor(config.mainSource, propertySet.selector, properties),
      );
    }
  }
  // Removing a value preserves selector priorities. Only local overlays
  // can introduce a different selector or change the order.
  if (includeLocal) store.propertySets.sort((left, right) => left.compare(right));
  if (includeLocal && !omitted) config.resolvedScopedSettingsStore = store;
  return store;
}

function inspect(config, keyPath, options) {
  if (options.scope != null) {
    throw new TypeError("Config::inspect identifies storage with 'scopeSelector', not 'scope'");
  }
  config.validateLocalSource(options);
  const { local = false, source = config.mainSource } = options;
  const scopeSelector = options.scopeSelector === "*" ? undefined : options.scopeSelector;
  const baseValue = config.get(keyPath);
  const values = new Map();
  let hasScopedSource = false;
  if (scopeSelector != null) {
    const declarations = config.scopedSettingsStore.propertiesBySourceForSelector(scopeSelector);
    hasScopedSource = declarations.has(source);
    for (const [entrySource, properties] of declarations) {
      const value = getValueAtKeyPath(properties, keyPath);
      if (value !== undefined) values.set(entrySource, config.deepClone(value));
    }
  } else {
    const userValue = getValueAtKeyPath(config.settings, keyPath);
    if (userValue !== undefined) values.set(config.mainSource, config.deepClone(userValue));
    const projectValue = getValueAtKeyPath(config.projectSettings, keyPath);
    if (config.projectFile != null && projectValue !== undefined)
      values.set(config.projectFile, config.deepClone(projectValue));
  }

  const localProperties =
    scopeSelector != null
      ? config.localScopedSettingsStore.propertiesForSourceAndSelector(
          config.mainSource,
          scopeSelector,
        )
      : config.localSettings;
  const localValue = config.deepClone(getValueAtKeyPath(localProperties, keyPath));
  const overrideValue = local ? localValue : values.get(source);
  const scopes = scopesForSimpleSelector(scopeSelector);
  let inheritedValue;
  let effectiveValue;
  const readOptions = { includeLocal: local, scope: scopes ?? undefined };
  const canOmit =
    scopeSelector == null || (local ? Object.keys(localProperties).length > 0 : hasScopedSource);
  const withoutOverride = canOmit ? { keyPath, scopeSelector, source, local } : undefined;
  const editableOptions =
    config.projectFile == null
      ? readOptions
      : { ...readOptions, excludeSources: [config.projectFile] };
  let editableValue;
  let editableInheritedValue = config.get(keyPath, { ...editableOptions, withoutOverride });
  if (scopeSelector != null && !scopes) {
    editableInheritedValue = local
      ? config.deepDefaults(config.deepClone(values.get(config.mainSource)), editableInheritedValue)
      : editableInheritedValue;
    editableValue =
      overrideValue === undefined
        ? editableInheritedValue
        : config.deepDefaults(config.deepClone(overrideValue), editableInheritedValue);
  } else {
    editableValue = withoutOverride
      ? config.get(keyPath, editableOptions)
      : config.deepClone(editableInheritedValue);
    effectiveValue = scopes ? config.get(keyPath, { scope: scopes }) : config.deepClone(baseValue);
    inheritedValue =
      config.projectFile == null
        ? config.deepClone(editableInheritedValue)
        : config.get(keyPath, { ...readOptions, withoutOverride });
  }

  return {
    keyPath,
    schema: config.getSchema(keyPath),
    scopeSelector: scopeSelector ?? null,
    baseValue,
    overrideValue,
    hasOverride: overrideValue !== undefined,
    valuesBySource: Object.fromEntries(values),
    inheritedValue,
    effectiveValue,
    editableValue,
    editableInheritedValue,
    localValue,
    hasLocalOverride: localValue !== undefined,
    allowLocal: config.allowsLocalValue(keyPath),
    variableByMatch: scopeSelector != null && !scopes,
    projectValue: config.projectFile != null ? values.get(config.projectFile) : undefined,
  };
}

function deleteStoredValue(settings, keyPath) {
  if (!settings) return;
  if (keyPath == null) {
    for (const key of Object.keys(settings)) delete settings[key];
  } else deleteValueAtKeyPath(settings, keyPath);
}

function scopesForSimpleSelector(selector) {
  if (typeof selector !== "string" || selector.trim() === "") return null;
  if (/[,:[\]#>+~]/.test(selector)) return null;
  const components = selector.trim().split(/\s+/);
  if (!components.every((component) => /^\.[A-Za-z0-9_.-]+$/.test(component))) return null;
  return components;
}

function normalizedSelectorStrings(selector) {
  const store = new SelectorStore();
  store.addProperties("normalize", { [selector]: {} });
  return new Set(store.propertySets.map((propertySet) => propertySet.selector.toString()));
}

module.exports = {
  resolveGlobal,
  resolveValue,
  resolveAll,
  resolveScopedStore,
  inspect,
  normalizedSelectorStrings,
};
