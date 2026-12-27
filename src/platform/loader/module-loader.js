const Module = require("node:module");
const fs = require("node:fs");
const path = require("node:path");
const resourceRoot = require("../resource-root");
const { fileURLToPath, pathToFileURL } = require("node:url");
const { types } = require("node:util");
const CommonJSChecks = require("./commonjs-checks");

// Node's require(esm) drops URL queries from the entry module's identity.
// Use virtual sibling filenames instead. No virtual files are written; the
// load hook reads the original source. Keeping the directory intact also
// preserves relative imports and native-module resolution on every platform.
const GENERATION_PREFIX = /^\.lumine-generation-(\d+)-(.+)$/;
const JAVASCRIPT_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx"]);
const MODULE_EXTENSIONS = new Set([...JAVASCRIPT_EXTENSIONS, ".json"]);
const packages = new Map();
const packageRoots = new Map();
const moduleOwners = new Map();
const dependencies = new Map();
const dependencyEdges = new Map();
const testModules = new Set();
const sourceMaps = new Map();
const pendingSourceMaps = new Map();
const sourceMapMetadata = new Map();
const moduleGenerations = new WeakMap();
let preloadedDirectories = null;
const retiredModules = new Map();
const moduleSources = new Map();
// Canonical filenames are the first managed epoch. Unlike a virtual filename,
// their parent URL cannot encode that epoch after an update. Retain the epoch
// that evaluated each URL so late native imports keep their original graph.
const canonicalGenerations = new Map();
const unmanagedESMSources = new Map();
const packageTypes = new Map();
const sourceAnalyses = new Map();
let analysisHits = 0;
let analysisMisses = 0;
let analysisCacheDirectory = null;
let wrapperChecks;
let nextGeneration = 1;
let compiler = null;
let hooks = null;
let resourcePath = resourceRoot;
let apiURL = pathToFileURL(path.join(resourcePath, "exports", ".lumine-api.mjs")).href;
let apiSource = null;
let parser = null;

function prependAfterDirectives(source, prefix) {
  // A quoted first line can continue as an expression on the next line, so
  // a textual directive scan would accidentally make valid scripts strict.
  const offset = analyzeSource(source).directiveOffset;
  return {
    output: source.slice(0, offset) + ";" + prefix + source.slice(offset),
    offset,
    length: prefix.length + 1,
  };
}

function parseSource(source) {
  if (typeof source !== "string") source = Buffer.from(source).toString("utf8");
  return parser.parse(source, {
    sourceType: "unambiguous",
    allowReturnOutsideFunction: true,
    allowNewTargetOutsideFunction: true,
  });
}

function hasModuleSyntax(source) {
  return analyzeSource(source).moduleSyntax;
}

// Electron wraps ambiguous JavaScript as CommonJS without Node's fallback
// to ESM. Let V8 check that exact parameter scope without executing the body.
// On failure keep the full parser for ESM, shebangs and real syntax errors.
function acceptsCommonJSWrapper(source) {
  wrapperChecks ??= new CommonJSChecks(analysisCacheDirectory);
  return wrapperChecks.accepts(source);
}

function moduleSyntaxIn(ast) {
  if (ast.program.sourceType === "module") return true;
  // Node also detects ESM when a lexical declaration shadows one of the
  // CommonJS wrapper parameters, which cannot be redeclared in that wrapper.
  const wrapperNames = new Set(CommonJSChecks.parameters);
  return ast.program.body.some((node) => {
    if (
      node.type !== "ClassDeclaration" &&
      !(node.type === "VariableDeclaration" && node.kind !== "var")
    )
      return false;
    const identifiers =
      node.type === "ClassDeclaration"
        ? [node.id?.name]
        : node.declarations.flatMap((declaration) => bindingNames(declaration.id));
    return identifiers.some((name) => wrapperNames.has(name));
  });
}

function analyzeSource(source) {
  const digest = contentDigest(source);
  let analysis = sourceAnalyses.get(digest);
  if (analysis) {
    analysisHits++;
    return analysis;
  }
  const cachePath = analysisCacheDirectory && path.join(analysisCacheDirectory, digest + ".json");
  if (cachePath) {
    try {
      analysis = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      if (
        typeof analysis.moduleSyntax === "boolean" &&
        Number.isInteger(analysis.directiveOffset) &&
        analysis.directiveOffset >= 0 &&
        analysis.directiveOffset <= source.length
      ) {
        sourceAnalyses.set(digest, analysis);
        analysisHits++;
        return analysis;
      }
    } catch {
      // A stale or incomplete analysis cache must not prevent loading.
    }
  }
  analysisMisses++;
  const ast = parseSource(source);
  let directiveOffset = ast.program.directives.at(-1)?.end ?? 0;
  if (directiveOffset === 0 && ast.program.interpreter) directiveOffset = source.indexOf("\n") + 1;
  analysis = { moduleSyntax: moduleSyntaxIn(ast), directiveOffset };
  sourceAnalyses.set(digest, analysis);
  if (cachePath) {
    try {
      fs.mkdirSync(analysisCacheDirectory, { recursive: true });
      fs.writeFileSync(cachePath, JSON.stringify(analysis));
    } catch {
      // Read-only profiles still load modules; they simply re-analyze them.
    }
  }
  return analysis;
}

function bindingNames(pattern) {
  if (!pattern) return [];
  if (pattern.type === "Identifier") return [pattern.name];
  if (pattern.type === "RestElement") return bindingNames(pattern.argument);
  if (pattern.type === "AssignmentPattern") return bindingNames(pattern.left);
  if (pattern.type === "ArrayPattern") return pattern.elements.flatMap(bindingNames);
  if (pattern.type === "ObjectPattern")
    return pattern.properties.flatMap((property) =>
      bindingNames(property.type === "RestElement" ? property.argument : property.value),
    );
  return [];
}

function originalURL(url) {
  if (!url?.startsWith("file:")) return { url, generation: null };
  if (!url.includes("/.lumine-generation-")) return { url, generation: null };
  const parsed = new URL(url);
  const filePath = fileURLToPath(parsed);
  const match = GENERATION_PREFIX.exec(path.basename(filePath));
  if (!match) return { url, generation: null };
  const original = pathToFileURL(path.join(path.dirname(filePath), match[2]));
  original.search = parsed.search;
  original.hash = parsed.hash;
  return { url: original.href, generation: Number(match[1]) };
}

function packageOwnerOf(filePath) {
  let directory = filePath;
  while (true) {
    const entry = packageRoots.get(directory);
    if (entry) return entry;
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

// Only the initial synchronous registration loop shares this index. A
// directory hit still uses the normal adoption logic, including aliases,
// dependency epochs and mixed CommonJS/ESM graphs.
function rememberPreload(filename) {
  let directory = path.dirname(filename);
  while (!preloadedDirectories.has(directory)) {
    preloadedDirectories.add(directory);
    directory = path.dirname(directory);
  }
}

exports.withInitialRegistrations = function (register) {
  if (!hooks || preloadedDirectories) return register();
  preloadedDirectories = new Set();
  try {
    for (const filename of Object.keys(require.cache)) rememberPreload(filename);
    return register();
  } finally {
    preloadedDirectories = null;
  }
};

function contentDigest(contents) {
  return require("node:crypto").createHash("sha256").update(contents).digest("hex");
}

function dependencySignature(root) {
  try {
    const stat = fs.statSync(root);
    const manifest = fs.readFileSync(path.join(root, "package.json"));
    return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${stat.mtimeMs}:${contentDigest(manifest)}`;
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    return null;
  }
}

function ownerOf(filePath) {
  if (moduleOwners.has(filePath)) return moduleOwners.get(filePath);
  if (testModules.has(filePath)) return null;
  const parent = packageOwnerOf(filePath);
  if (!parent) {
    moduleOwners.set(filePath, null);
    return null;
  }
  const root = [...parent.roots]
    .filter((candidate) => filePath === candidate || filePath.startsWith(candidate + path.sep))
    .sort((left, right) => right.length - left.length)[0];
  const parts = path.relative(root, filePath).split(path.sep);
  const modules = parts.lastIndexOf("node_modules");
  if (modules < 0 || !parts[modules + 1]) {
    moduleOwners.set(filePath, parent);
    return parent;
  }
  const end = modules + (parts[modules + 1].startsWith("@") ? 3 : 2);
  const dependencyRoot = path.join(root, ...parts.slice(0, end));
  let entry = dependencies.get(dependencyRoot);
  if (!entry) {
    entry = {
      kind: "dependency",
      parent,
      roots: new Set([dependencyRoot]),
      generation: 0,
      signature: dependencySignature(dependencyRoot),
      files: new Map(),
    };
    dependencies.set(dependencyRoot, entry);
  }
  moduleOwners.set(filePath, entry);
  return entry;
}

function resolveGeneration(owner, parentOwner, parentGeneration, requestedGeneration) {
  if (requestedGeneration != null) return requestedGeneration;
  if (parentOwner === owner && parentGeneration != null) return parentGeneration;
  if (owner.kind === "dependency" && parentGeneration != null) {
    let generations = dependencyEdges.get(parentOwner);
    if (!generations) dependencyEdges.set(parentOwner, (generations = new Map()));
    let edges = generations.get(parentGeneration);
    if (!edges) generations.set(parentGeneration, (edges = new Map()));
    if (!edges.has(owner)) edges.set(owner, owner.generation);
    return edges.get(owner);
  }
  return owner.generation;
}

function recordDependencySource(filePath, contents) {
  const owner = ownerOf(filePath);
  if (owner?.kind === "dependency" && !owner.files.has(filePath)) {
    owner.files.set(filePath, contentDigest(contents));
  }
}

function generationFilename(filename, generation) {
  if (generation === 0) return filename;
  return path.join(
    path.dirname(filename),
    `.lumine-generation-${generation}-${path.basename(filename)}`,
  );
}

function recordCanonicalGeneration(url, filePath, owner, generation, format) {
  if (generation === 0 && owner && !canonicalGenerations.has(url)) {
    canonicalGenerations.set(url, { owner, generation });
  } else if (!owner && format === "module") {
    let urls = unmanagedESMSources.get(filePath);
    if (!urls) unmanagedESMSources.set(filePath, (urls = new Set()));
    urls.add(url);
  }
}

function retainDiagnosticSource(url, sourceURL, source, insertion = { offset: 0, length: 0 }) {
  pendingSourceMaps.set(fileURLToPath(url), {
    url,
    sourceURL,
    source,
    insertion: { offset: insertion.offset, length: insertion.length },
  });
}

function packageTypeAt(filePath, generation) {
  let cache = packageTypes.get(generation);
  if (!cache) packageTypes.set(generation, (cache = new Map()));
  let directory = path.dirname(filePath);
  const visited = [];
  let type;
  while (true) {
    if (cache.has(directory)) {
      type = cache.get(directory);
      break;
    }
    visited.push(directory);
    try {
      type = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8")).type;
      break;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  for (const entry of visited) cache.set(entry, type);
  return type;
}

function resolve(specifier, context, nextResolve) {
  const parent = originalURL(context.parentURL);
  let requestedGeneration = null;
  if (specifier.startsWith("file:")) {
    const original = originalURL(specifier);
    specifier = original.url;
    requestedGeneration = original.generation;
  } else if (path.isAbsolute(specifier)) {
    const original = originalURL(pathToFileURL(specifier).href);
    specifier = fileURLToPath(original.url);
    requestedGeneration = original.generation;
  }

  const adjustedContext =
    parent.generation == null ? context : { ...context, parentURL: parent.url };
  // The API is an object with lazy properties, so Node's static CommonJS
  // export analysis cannot expose all its named exports. Supply one shared
  // ESM facade while require('lumine') keeps returning the original object.
  if (specifier === "lumine" && !context.conditions.includes("require")) {
    return {
      url: apiURL,
      format: "module",
      shortCircuit: true,
    };
  }

  const result = nextResolve(specifier, adjustedContext);
  // _load routes managed require() requests to an explicit generation before
  // this hook. A raw CommonJS resolve is therefore public require.resolve(),
  // whose result must remain a real file for asset and grammar readers.
  if (context.conditions.includes("require") && requestedGeneration == null) return result;
  if (!result.url.startsWith("file:")) return result;
  const filePath = fileURLToPath(result.url);
  if (!MODULE_EXTENSIONS.has(path.extname(filePath))) return result;
  const owner = ownerOf(filePath);
  if (!owner) return result;
  const canonicalParent = canonicalGenerations.get(context.parentURL);
  const parentOwner =
    canonicalParent?.owner ??
    (parent.url?.startsWith("file:") ? ownerOf(fileURLToPath(parent.url)) : null);
  const parentGeneration =
    parent.generation ??
    canonicalParent?.generation ??
    (parentOwner?.kind === "dependency" ? 0 : null);
  const generation = resolveGeneration(owner, parentOwner, parentGeneration, requestedGeneration);
  const virtual = pathToFileURL(generationFilename(filePath, generation));
  const parsed = new URL(result.url);
  virtual.search = parsed.search;
  virtual.hash = parsed.hash;
  return { ...result, url: virtual.href };
}

function load(url, context, nextLoad) {
  if (url === apiURL) {
    if (apiSource == null) {
      const apiPath = path.join(resourcePath, "exports", "lumine.js");
      const api = require(apiPath);
      const names = Object.keys(api).filter(
        (name) =>
          /^[A-Za-z_$][\w$]*$/.test(name) &&
          // This lazy UI getter cannot run in Electron's Node-only task host.
          // Leave it lazy on the default CommonJS object instead of evaluating
          // it merely because a task imports an unrelated named class.
          (name !== "WinShell" || process.type === "browser" || process.type === "renderer"),
      );
      apiSource =
        `import { createRequire } from "node:module";\n` +
        `const api = createRequire(${JSON.stringify(pathToFileURL(apiPath).href)})(${JSON.stringify(apiPath)});\n` +
        `export default api;\n` +
        names.map((name) => `export const ${name} = api[${JSON.stringify(name)}];`).join("\n");
    }
    return { format: "module", source: apiSource, shortCircuit: true };
  }
  const original = originalURL(url);
  if (!original.url.startsWith("file:")) return nextLoad(url, context);
  const filePath = fileURLToPath(original.url);
  if (preloadedDirectories) rememberPreload(filePath);
  const extension = path.extname(filePath);
  const sourceOwner = ownerOf(filePath);
  const canonical = canonicalGenerations.get(url);
  const saved =
    original.generation == null &&
    !canonical &&
    !(sourceOwner?.kind === "dependency" && sourceOwner.generation > 0)
      ? null
      : moduleSources.get(url);
  if (saved) {
    // The CommonJS nextLoad deliberately leaves ambiguous .js format unset:
    // Node detects it later in _compile. Native ESM cannot translate that
    // cached result until its format is concrete. Detect against this epoch's
    // retained source, rather than a file that may already have been updated.
    let retained = saved;
    if (retained.format == null) {
      retained = {
        ...retained,
        format: hasModuleSyntax(retained.source) ? "module" : "commonjs",
      };
      moduleSources.set(url, retained);
    }
    // Still let Node validate JSON import attributes for this request.
    if (extension === ".json" || Object.keys(context.importAttributes ?? {}).length > 0) {
      nextLoad(original.url, { ...context, format: retained.format, source: retained.source });
    }
    // Native CommonJS and JSON translators share default exports with
    // require.cache. A first late import must use the retired runtime object,
    // including mutations, rather than evaluating its saved source again.
    const retired = retiredModules.get(fileURLToPath(url));
    if (retired) require.cache[fileURLToPath(url)] = retired;
    return { ...retained, shortCircuit: true };
  }
  if (extension === ".json") {
    const result = { ...nextLoad(original.url, context), shortCircuit: true };
    recordDependencySource(filePath, result.source);
    recordCanonicalGeneration(
      url,
      filePath,
      sourceOwner,
      original.generation ?? sourceOwner?.generation,
      result.format,
    );
    moduleSources.set(url, result);
    const retired = retiredModules.get(fileURLToPath(url));
    if (retired) require.cache[fileURLToPath(url)] = retired;
    return result;
  }
  if (!JAVASCRIPT_EXTENSIONS.has(extension)) return nextLoad(url, context);
  const nativeExtension = [".js", ".mjs", ".cjs"].includes(extension);
  // Ordinary library identities use the native loader. Reuse the source it
  // returns rather than reading it once ourselves and then making Node read it
  // again. Managed generations select their format below without another load.
  // Nonempty attributes still pass through Node's validation, even for JS.
  const nativeResult =
    nativeExtension &&
    (original.generation == null || Object.keys(context.importAttributes ?? {}).length > 0)
      ? nextLoad(original.url, context)
      : null;
  const source =
    nativeResult?.source == null
      ? fs.readFileSync(filePath, "utf8")
      : typeof nativeResult.source === "string"
        ? nativeResult.source
        : Buffer.from(nativeResult.source).toString("utf8");
  recordDependencySource(filePath, source);
  const compiled = compiler(source, filePath);
  // Unchanged installed JavaScript uses Node's native format detector and
  // source loader. Do not parse a 10 MB Plotly/Three bundle through Babel
  // merely to wrap a library whose canonical identity is already stable.
  if (
    original.generation == null &&
    compiled === source &&
    nativeExtension &&
    (sourceOwner?.kind === "dependency" ||
      (!sourceOwner && filePath.includes(`${path.sep}node_modules${path.sep}`)))
  ) {
    recordCanonicalGeneration(url, filePath, sourceOwner, 0, nativeResult.format);
    moduleSources.set(url, nativeResult);
    return nativeResult;
  }
  // Node has already selected the package scope for canonical, unchanged
  // JavaScript. An unset native format is meaningful too: the nearest scope
  // has no explicit type. Do not rediscover it by probing every directory.
  const initialJavaScript =
    extension === ".js" &&
    original.generation == null &&
    sourceOwner?.generation === 0 &&
    !sourceOwner.kind &&
    compiled === source &&
    nativeResult != null;
  // Node has no built-in JSX loader. Babel removes JSX and types but leaves
  // module syntax; detect the resulting format only for these extensions.
  let result;
  if ([".jsx", ".ts", ".tsx"].includes(extension)) {
    result = { format: hasModuleSyntax(compiled) ? "module" : "commonjs" };
  } else {
    result = nativeResult ?? {
      format: extension === ".mjs" ? "module" : extension === ".cjs" ? "commonjs" : undefined,
    };
  }
  if (extension === ".js" && !initialJavaScript) {
    // Node caches package.json types independently of module generations.
    // Read the nearest manifest once per generation, so a package update can
    // switch its .js files between CommonJS and ESM without stale formats.
    const type = packageTypeAt(filePath, original.generation ?? "unmanaged");
    result = {
      ...result,
      format: type === "module" ? "module" : type === "commonjs" ? "commonjs" : undefined,
    };
  }
  // The initial CommonJS body needs no generation prefix or directive
  // offsets. Avoid reading a separate analysis file for each plain module.
  if (initialJavaScript && result.format == null && acceptsCommonJSWrapper(source)) {
    result = { ...result, format: "commonjs" };
  }
  const isModule =
    result.format === "module" || (result.format == null && hasModuleSyntax(compiled));
  let output = compiled;
  let insertion;
  if (original.generation != null || (sourceOwner && !sourceOwner.kind && isModule)) {
    // Assets, source maps and libraries such as MathJax use these public
    // paths. The loader retains its virtual identity independently of them.
    if (isModule) {
      let binding = "__lumineModuleLoader";
      while (output.includes(binding)) binding += "_";
      const prefix =
        `import ${binding} from ${JSON.stringify(pathToFileURL(__filename).href)};` +
        `${binding}.restoreImportMeta(import.meta, ${JSON.stringify({ url: original.url, filename: filePath, dirname: path.dirname(filePath) })}, ${JSON.stringify(url)});`;
      insertion = prependAfterDirectives(output, prefix);
    } else {
      const prefix =
        `__filename = ${JSON.stringify(filePath)};` +
        `require(${JSON.stringify(__filename)}).restoreCommonJSPaths(module, require, __filename);`;
      insertion = prependAfterDirectives(output, prefix);
    }
    output = insertion.output;
    // Stack mapping is diagnostic work. Keep the exact source for this
    // generation, but build its token mappings only when a stack needs them.
    retainDiagnosticSource(url, original.url, compiled, insertion);
    output += `\n//# sourceURL=${original.url}`;
  } else if (sourceOwner && !sourceOwner.kind) {
    // Initial CommonJS needs no path-restoring code. Its unmodified source
    // still belongs to this epoch when an old callback later reports an error.
    retainDiagnosticSource(url, original.url, compiled);
  }
  const resultSource = {
    ...result,
    format: isModule ? "module" : (result.format ?? "commonjs"),
    source: output,
    shortCircuit: true,
  };
  recordCanonicalGeneration(
    url,
    filePath,
    sourceOwner,
    original.generation ?? sourceOwner?.generation,
    resultSource.format,
  );
  moduleSources.set(url, resultSource);
  return resultSource;
}

function retiredRelativePath(specifier, parent) {
  let caller = moduleGenerations.get(parent);
  if (!caller) {
    // import.meta.require carries its generation in the virtual parent name.
    // A public createRequire(realFilename) always follows the current files.
    const match = GENERATION_PREFIX.exec(path.basename(parent.filename));
    if (!match) return;
    caller = { owner: ownerOf(parent.filename), generation: Number(match[1]) };
  }
  const paths = caller.owner?.retiredPaths?.get(caller.generation);
  // Node keys a relative lookup by its request and single parent directory.
  return paths?.get(specifier + "\0" + path.dirname(parent.filename));
}

exports.install = function (compileSource, nodeRequire = require) {
  compiler = compileSource;
  if (hooks) return;
  // Load the standalone parser before registering hooks. Syntax detection
  // must not require Babel core while its own dependencies are loading.
  parser = Module.createRequire(require.resolve("@babel/core"))("@babel/parser");
  const resolveFilename = Module._resolveFilename;
  Module._resolveFilename = function (specifier, parent, isMain, options) {
    if (nextGeneration > 1 && specifier.startsWith(".") && parent?.filename && !options?.paths) {
      const previous = retiredRelativePath(specifier, parent);
      if (previous) return previous;
    }
    // Node's synchronous ESM translator can hand a pre-resolved CommonJS
    // filename back to _load with hooks disabled. It must retain the virtual
    // identity instead of looking for a physical generation file.
    if (path.isAbsolute(specifier)) {
      const match = GENERATION_PREFIX.exec(path.basename(specifier));
      if (match && ownerOf(path.join(path.dirname(specifier), match[2]))) return specifier;
    }
    return resolveFilename.call(this, specifier, parent, isMain, options);
  };
  const loadModule = Module._load;
  Module._load = function (specifier, parent, isMain, ...args) {
    if (Module.isBuiltin(specifier))
      return loadModule.call(this, specifier, parent, isMain, ...args);
    const resolved = Module._resolveFilename(specifier, parent, isMain);
    if (!path.isAbsolute(resolved))
      return loadModule.call(this, specifier, parent, isMain, ...args);
    // CommonJS resolution already returned a native path. Most requests use a
    // real filename, so do not round-trip it through two URL conversions just
    // to check whether its basename carries a generation.
    const match = GENERATION_PREFIX.exec(path.basename(resolved));
    const filename = match ? path.join(path.dirname(resolved), match[2]) : resolved;
    // A provider or load observer can require a later package in this loop.
    if (preloadedDirectories) rememberPreload(filename);
    const owner = ownerOf(filename);
    if (!owner || !MODULE_EXTENSIONS.has(path.extname(filename))) {
      return loadModule.call(this, specifier, parent, isMain, ...args);
    }
    let caller = moduleGenerations.get(parent);
    if (!caller && parent?.filename) {
      const parentURL = pathToFileURL(parent.filename).href;
      caller = originalURL(parentURL);
      // Before a first CommonJS body finishes evaluating, _load has not yet
      // recorded its Module object. Its synchronous child loads must already
      // pin dependency edges to that epoch. A public createRequire() parent
      // is not the actual cached Module and still selects the current epoch.
      if (caller.generation == null && require.cache[parent.filename] === parent) {
        caller = { ...caller, ...canonicalGenerations.get(parentURL) };
      }
    }
    const parentOwner = caller?.owner ?? (caller?.url ? ownerOf(fileURLToPath(caller.url)) : null);
    const generation = resolveGeneration(
      owner,
      parentOwner,
      caller?.generation,
      match ? Number(match[1]) : null,
    );
    // Route before Node's private relativeResolveCache shortcut. Retaining an
    // old generation in require.cache must not redirect a new package load
    // to the old filename before the public resolve hook can run.
    const virtualFilename = generationFilename(filename, generation);
    const retired = retiredModules.get(virtualFilename);
    if (retired) return retired.exports;
    const loaded = loadModule.call(this, virtualFilename, parent, isMain, ...args);
    if (generation === owner.generation && require.cache[virtualFilename]) {
      // Keep the usual require.cache[require.resolve(...)] relation for the
      // active CommonJS bridge, without giving retired generations that alias.
      require.cache[filename] = require.cache[virtualFilename];
      const cached = require.cache[virtualFilename];
      if (moduleGenerations.get(cached)?.generation !== generation) {
        moduleGenerations.set(cached, { url: pathToFileURL(filename).href, generation, owner });
      }
    }
    return loaded;
  };
  // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Supported by Lumine's Node 24 runtime; synchronous hooks also cover require(esm).
  hooks = Module.registerHooks({ resolve, load });
  // CommonJS's extension inference still reads this table. Compilation is
  // shared by require() and import() through the load hook above.
  for (const extension of [".jsx", ".ts", ".tsx"]) {
    // eslint-disable-next-line n/no-deprecated-api -- Retain CommonJS extension inference; compilation itself lives in the shared load hook.
    if (!nodeRequire.extensions[extension])
      // eslint-disable-next-line n/no-deprecated-api -- Add an extension alias, not a separate transpiler.
      nodeRequire.extensions[extension] = nodeRequire.extensions[".js"];
  }
};

exports.setResourcePath = function (directory) {
  resourcePath = directory;
  apiURL = pathToFileURL(path.join(resourcePath, "exports", ".lumine-api.mjs")).href;
  apiSource = null;
};

exports.setCacheDirectory = function (directory) {
  analysisCacheDirectory = directory && path.join(directory, "module-analysis-v1");
  wrapperChecks = null;
};

exports.saveStartupChecks = function () {
  wrapperChecks?.save();
};

exports.getCacheStats = function () {
  // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Optional on older Node versions, available in the supported Electron runtime.
  return { analysisHits, analysisMisses, v8Enabled: Module.getCompileCacheDir?.() != null };
};

exports.registerTestModule = function (filename) {
  const actual = exports.getSourcePath(path.resolve(filename));
  testModules.add(actual);
  try {
    testModules.add(fs.realpathSync(actual));
  } catch {
    /* A removed test may still have a cached module. */
  }
  moduleOwners.clear();
  for (const cached of Object.values(require.cache)) {
    if (cached.filename === actual) moduleGenerations.delete(cached);
  }
};

exports.registerPackage = function (directory, initialRoot) {
  const root = path.resolve(directory);
  // Only share a path resolved during this registration. An existing alias
  // may have been retargeted since its previous package generation.
  if (packages.has(root)) return;
  const roots = new Set([root]);
  let realRoot;
  try {
    realRoot = initialRoot ?? fs.realpathSync(root);
    roots.add(realRoot);
  } catch {
    /* The package may have been removed. */
  }
  const rootOwner = packageRoots.get(root);
  const realRootOwner = packageRoots.get(realRoot);
  let existing = rootOwner ?? realRootOwner;
  if (rootOwner && realRootOwner && rootOwner !== realRootOwner) {
    // A retargeted junction can join two preexisting aliases. Keep selecting
    // the first registered owner in that case.
    existing = [...packages.values()].find((entry) =>
      [...roots].some((candidate) => entry.roots.has(candidate)),
    );
  }
  if (existing) {
    for (const candidate of roots) {
      existing.roots.add(candidate);
      packageRoots.set(candidate, existing);
    }
    packages.set(root, existing);
    moduleOwners.clear();
  } else {
    const rootPrefixes = [...roots].map((candidate) => candidate + path.sep);
    // An already evaluated ESM namespace cannot be adopted by require.cache.
    // Keep its ordinary URL as the prior epoch and use a virtual managed one.
    const ownedRoots = [...roots].sort((left, right) => right.length - left.length);
    const preloadedESM = [...unmanagedESMSources].filter(([filename]) => {
      // A junction can point from outside node_modules into an installed
      // package. Only paths below the matching root are dependencies; the
      // route from its other alias must not exclude its own preloaded ESM.
      const matchingRoot = ownedRoots.find((candidate) =>
        filename.startsWith(candidate + path.sep),
      );
      return (
        matchingRoot &&
        !path.relative(matchingRoot, filename).split(path.sep).includes("node_modules")
      );
    });
    const entry = { roots, generation: preloadedESM.length ? nextGeneration++ : 0 };
    packages.set(root, entry);
    for (const candidate of roots) packageRoots.set(candidate, entry);
    moduleOwners.clear();
    // Adopt an ordinary CommonJS copy loaded before package discovery, rather
    // than duplicating a bootstrap already used by a spec or service consumer.
    for (const [filename, urls] of preloadedESM) {
      for (const url of urls) {
        canonicalGenerations.set(url, { owner: entry, generation: 0 });
        const source = moduleSources.get(url)?.source;
        if (source != null)
          retainDiagnosticSource(
            url,
            url,
            typeof source === "string" ? source : Buffer.from(source).toString("utf8"),
          );
      }
      unmanagedESMSources.delete(filename);
    }
    if (preloadedDirectories && !ownedRoots.some((root) => preloadedDirectories.has(root)))
      return realRoot;
    for (const filename of Object.keys(require.cache)) {
      // Only newly discovered roots can own a preload being adopted here.
      // Avoid resolving every core and previously discovered module again.
      if (!rootPrefixes.some((prefix) => filename.startsWith(prefix))) continue;
      const owner = ownerOf(filename);
      if (
        GENERATION_PREFIX.test(path.basename(filename)) ||
        (owner !== entry && !(owner?.kind === "dependency" && owner.parent === entry))
      )
        continue;
      if (!MODULE_EXTENSIONS.has(path.extname(filename))) continue;
      const cached = require.cache[filename];
      // A namespace already evaluated at an ordinary ESM URL cannot be
      // aliased into Node's separate ESM cache. Both managed import() and
      // require(esm) must evaluate the same new generation instead.
      const source = moduleSources.get(pathToFileURL(filename).href);
      if (
        path.extname(filename) === ".mjs" ||
        source?.format === "module" ||
        (source?.format == null && source?.source && hasModuleSyntax(source.source)) ||
        types.isModuleNamespaceObject(cached.exports)
      )
        continue;
      require.cache[generationFilename(filename, owner.generation)] = cached;
      if (source)
        moduleSources.set(
          pathToFileURL(generationFilename(filename, owner.generation)).href,
          source,
        );
      const canonicalURL = pathToFileURL(filename).href;
      canonicalGenerations.set(canonicalURL, { owner, generation: owner.generation });
      if (source?.source != null && owner === entry)
        retainDiagnosticSource(
          canonicalURL,
          canonicalURL,
          typeof source.source === "string"
            ? source.source
            : Buffer.from(source.source).toString("utf8"),
        );
      moduleGenerations.set(cached, {
        url: pathToFileURL(filename).href,
        generation: owner.generation,
        owner,
      });
    }
  }
  return realRoot;
};

exports.invalidatePackage = function (directory) {
  const entry = packages.get(path.resolve(directory));
  // Library modules belong to their installed payload, not to each consumer
  // activation. Keep one Three.js/MathJax/etc. identity across package reloads;
  // a replaced manifest, installation directory or loaded source advances
  // only that dependency's generation.
  if (entry)
    for (const dependency of dependencies.values()) {
      if (dependency.parent !== entry) continue;
      const root = [...dependency.roots][0];
      const signature = dependencySignature(root);
      let changed = signature !== dependency.signature;
      if (!changed)
        for (const [filename, digest] of dependency.files) {
          try {
            if (contentDigest(fs.readFileSync(filename)) !== digest) {
              changed = true;
              break;
            }
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
            changed = true;
            break;
          }
        }
      if (changed) {
        retireModules(dependency);
        dependency.generation = nextGeneration++;
        dependency.signature = signature;
        dependency.files.clear();
      }
    }
  retireModules(entry ?? { roots: new Set([path.resolve(directory)]) });
  if (entry) entry.generation = nextGeneration++;
};

function retireModules(entry) {
  const roots = [...entry.roots];
  const unregistered = !entry.kind && !packages.has(roots[0]);
  const owns = (filename) =>
    roots.some((root) => filename === root || filename.startsWith(root + path.sep)) &&
    (unregistered || ownerOf(exports.getSourcePath(filename)) === entry);

  // Clearing require.cache alone leaves extensionless requests pointing to
  // removed files after an update. Save relative lookups for old callbacks
  // and let Node resolve them again for the replacement package.
  let paths;
  const cache = Module._pathCache;
  for (const key of Object.keys(cache ?? {})) {
    if (!key.startsWith(".")) continue;
    const filename = cache[key];
    if (!owns(filename)) continue;
    if (!unregistered) {
      paths ??= new Map();
      paths.set(key, filename);
    }
    delete cache[key];
  }
  if (paths) {
    entry.retiredPaths ??= new Map();
    entry.retiredPaths.set(entry.generation, paths);
  }

  for (const modulePath of Object.keys(require.cache)) {
    // Retired exports keep old callbacks coherent while require.cache stops
    // exposing modules belonging to an unloaded package.
    if (owns(modulePath)) {
      const cached = require.cache[modulePath];
      // A positive generation also has a public source-path cache alias.
      // Retiring that alias must not replace the canonical generation zero
      // object needed by callbacks from before the first library update.
      if (
        GENERATION_PREFIX.test(path.basename(modulePath)) ||
        (moduleGenerations.get(cached)?.generation ?? 0) === 0 ||
        (canonicalGenerations.get(pathToFileURL(modulePath).href)?.generation ===
          moduleGenerations.get(cached)?.generation &&
          !retiredModules.has(modulePath))
      )
        retiredModules.set(modulePath, cached);
      delete require.cache[modulePath];
    }
  }
}

exports.getSourcePath = function (filePath) {
  if (!filePath.startsWith("file:") && !path.isAbsolute(filePath)) return filePath;
  return fileURLToPath(
    originalURL(filePath.startsWith("file:") ? filePath : pathToFileURL(filePath).href).url,
  );
};

exports.restoreImportMeta = function (meta, publicPaths, url) {
  const resolve = meta.resolve;
  meta.resolve = (...args) => originalURL(resolve(...args)).url;
  // A standard createRequire(import.meta.url) uses the public source URL,
  // which cannot identify an old generation. Offer its generation-bound
  // equivalent for packages that lazily cross back into CommonJS.
  let requireURL = url;
  if (canonicalGenerations.get(url)?.generation === 0) {
    const parsed = new URL(url);
    const filename = fileURLToPath(parsed);
    const bound = pathToFileURL(
      path.join(path.dirname(filename), `.lumine-generation-0-${path.basename(filename)}`),
    );
    bound.search = parsed.search;
    bound.hash = parsed.hash;
    requireURL = bound.href;
  }
  meta.require = Module.createRequire(requireURL);
  meta.require.resolve("node:module");
  const requireResolve = meta.require.resolve;
  meta.require.resolve = (...args) => exports.getSourcePath(requireResolve(...args));
  meta.require.resolve.paths = requireResolve.paths;
  Object.assign(meta, publicPaths);
};

exports.restoreCommonJSPaths = function (module, nodeRequire, filename) {
  // Capture Node's internal parent URL before restoring the public filename.
  // Subsequent lazy require() calls then stay in this module's generation.
  nodeRequire.resolve("node:module");
  moduleGenerations.set(module, {
    ...originalURL(pathToFileURL(module.filename).href),
    owner: ownerOf(filename),
  });
  module.filename = filename;
  const resolve = nodeRequire.resolve;
  nodeRequire.resolve = (...args) => exports.getSourcePath(resolve(...args));
  nodeRequire.resolve.paths = resolve.paths;
};

function recordSourceMap(url, sourceURL, source, insertion) {
  // Reuse source-map-support's own synchronous source-map implementation.
  const { SourceMapGenerator, SourceMapConsumer } = Module.createRequire(
    require.resolve("source-map-support"),
  )("source-map");
  const before = source.slice(0, insertion.offset).split("\n");
  const line = before.length;
  const column = before[before.length - 1].length;
  let generator = new SourceMapGenerator({ file: url });
  const shift = (position) => ({
    line: position.line,
    column:
      position.column +
      (position.line === line && position.column >= column ? insertion.length : 0),
  });
  const maps = (parseSource(source).comments ?? [])
    .filter((comment) => comment.type === "CommentLine")
    .map((comment) =>
      /^\s*[@#]\s*sourceMappingURL=data:application\/json[^,]*,([^\s]+)\s*$/.exec(comment.value),
    )
    .filter(Boolean);
  let mapped = false;
  if (maps.length) {
    try {
      const raw = JSON.parse(Buffer.from(maps[maps.length - 1][1], "base64").toString());
      const consumer = new SourceMapConsumer(raw);
      consumer.eachMapping((mapping) => {
        if (mapping.source == null || mapping.originalLine == null) return;
        generator.addMapping({
          generated: shift({ line: mapping.generatedLine, column: mapping.generatedColumn }),
          original: { line: mapping.originalLine, column: mapping.originalColumn },
          source: mapping.source,
          name: mapping.name || undefined,
        });
      });
      for (const name of consumer.sources) {
        const content = consumer.sourceContentFor(name, true);
        if (content != null) generator.setSourceContent(name, content);
      }
      mapped = true;
    } catch {
      // Invalid diagnostic metadata must not prevent a valid module loading.
      generator = new SourceMapGenerator({ file: url });
    }
  }
  if (!mapped) {
    // Uncompiled sources need a map too, so stack frames do not expose the
    // private generation filename. Preserve columns rather than only lines.
    const sourceName = path.basename(fileURLToPath(sourceURL));
    source.split("\n").forEach((text, index) => {
      const positions = new Set([
        0,
        ...[...text.matchAll(/[A-Za-z_$][\w$]*|[^\s]/g)].map((match) => match.index),
      ]);
      for (const position of positions) {
        generator.addMapping({
          generated: shift({ line: index + 1, column: position }),
          original: { line: index + 1, column: position },
          source: sourceName,
        });
      }
    });
    generator.setSourceContent(sourceName, source);
  }
  // The generated filename belongs to its runtime generation. All remaining
  // mapping coordinates and source contents can be shared when they match.
  const { file, ...payload } = generator.toJSON();
  const serialized = JSON.stringify({ map: payload, url: sourceURL });
  const digest = contentDigest(serialized);
  let metadata = sourceMapMetadata.get(digest);
  if (!metadata) {
    // Round-tripping flattens generated mapping strings before retaining
    // them. Keeping their concatenation trees multiplies the cost of a large
    // vendored bundle even when no source-map consumer ever parses it.
    metadata = freezeSourceMapMetadata(JSON.parse(serialized));
    sourceMapMetadata.set(digest, metadata);
  }
  sourceMaps.set(
    fileURLToPath(url),
    Object.freeze({ map: Object.freeze({ file, ...metadata.map }), url: metadata.url }),
  );
}

function freezeSourceMapMetadata(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeSourceMapMetadata(child);
    Object.freeze(value);
  }
  return value;
}

exports.getSourceMap = function (filePath) {
  if (filePath.startsWith("file:")) filePath = fileURLToPath(filePath);
  const pending = pendingSourceMaps.get(filePath);
  if (pending) {
    recordSourceMap(pending.url, pending.sourceURL, pending.source, pending.insertion);
    pendingSourceMaps.delete(filePath);
  }
  return sourceMaps.get(filePath) ?? null;
};
