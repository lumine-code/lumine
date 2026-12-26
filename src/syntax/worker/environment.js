const Config = require("../../config/config");

class SyntaxWorkerConfig extends Config {
  #dependencyKeys;

  // Factories and injection callbacks are synchronous. Track their reads
  // without attributing configuration used by other worker sessions to them.
  readForSyntax(keys, callback) {
    const previous = this.#dependencyKeys;
    this.#dependencyKeys = keys;
    try {
      return callback();
    } finally {
      this.#dependencyKeys = previous;
    }
  }

  getRawValue(keyPath, options) {
    this.#dependencyKeys?.add(keyPath ?? null);
    return super.getRawValue(keyPath, options);
  }

  getSchema(keyPath) {
    this.#dependencyKeys?.add(keyPath ?? null);
    return super.getSchema(keyPath);
  }

  // A scoped setting at any key can introduce or remove a source or selector.
  getSources() {
    this.#dependencyKeys?.add(null);
    return super.getSources();
  }

  getScopeSelectors() {
    this.#dependencyKeys?.add(null);
    return super.getScopeSelectors();
  }

  onDidChangeConfiguration(callback) {
    this.#dependencyKeys?.add(null);
    return super.onDidChangeConfiguration(callback);
  }
}

function configuration(config) {
  return structuredClone({
    schema: config.schema,
    values: config.get(),
    scoped: config.getScopedSettingsStore().propertySets.map((entry) => ({
      source: entry.source,
      selector: entry.selector.toString(),
      properties: entry.properties,
      priority: entry.priority,
    })),
  });
}

function environment(grammars, version, { devMode = false, specMode = false } = {}) {
  return {
    version,
    devMode,
    specMode,
    configuration: configuration(grammars.config),
    grammars: grammars.getGrammars().map((grammar) => {
      if (grammar.definition.injectionPoints?.length)
        throw new Error(
          "Grammar definitions must register JavaScript injection points through a syntax module",
        );
      const { injectionPoints: _points, ...definition } = grammar.definition;
      return { file: grammar.grammarFilePath, definition: structuredClone(definition) };
    }),
    modules: [...grammars.syntaxModules.values()].map(({ id, path, method, args }) => ({
      id,
      path,
      method,
      args,
    })),
  };
}

module.exports = { SyntaxWorkerConfig, configuration, environment };
