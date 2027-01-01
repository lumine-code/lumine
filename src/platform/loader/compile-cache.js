"use strict";

// Lumine's compile-cache when installing or updating packages, called by apm's Node-js

const path = require("path");
const fs = require("@lumine-code/fs-plus");
const sourceMapSupport = require("source-map-support");
const ModuleLoader = require("./module-loader");

const babelCompiler = require("./babel");
// JSX and TypeScript always use Babel, without pragma sniffing. Delegate to the
// same compiler so its configuration, cache and spies cover all four extensions.
const unconditionalBabelCompiler = Object.assign(Object.create(babelCompiler), {
  shouldCompile: () => true,
});

const COMPILERS = {
  ".js": babelCompiler,
  ".jsx": unconditionalBabelCompiler,
  ".ts": unconditionalBabelCompiler,
  ".tsx": unconditionalBabelCompiler,
};

const cacheStats = {};
let cacheDirectory = null;

exports.setLumineHomeDirectory = function (lumineHome) {
  let cacheDir = path.join(lumineHome, "compile-cache");
  if (
    process.env.USER === "root" &&
    process.env.SUDO_USER &&
    process.env.SUDO_USER !== process.env.USER
  ) {
    cacheDir = path.join(cacheDir, "root");
  }
  this.setCacheDirectory(cacheDir);
};

exports.setCacheDirectory = function (directory) {
  cacheDirectory = directory;
  ModuleLoader.setCacheDirectory(directory);
};

exports.getCacheDirectory = function () {
  return cacheDirectory;
};

exports.addPathToCache = function (filePath, lumineHome) {
  this.setLumineHomeDirectory(lumineHome);
  const extension = path.extname(filePath);

  const compiler = COMPILERS[extension];
  if (compiler) {
    return compileFileAtPath(compiler, filePath, extension);
  }
};

exports.getCacheStats = function () {
  return cacheStats;
};

exports.resetCacheStats = function () {
  Object.keys(COMPILERS).forEach(function (extension) {
    cacheStats[extension] = {
      hits: 0,
      misses: 0,
    };
  });
};

function compileFileAtPath(compiler, filePath, extension) {
  const sourceCode = fs.readFileSync(filePath, "utf8");
  return compileSource(compiler, sourceCode, filePath, extension);
}

function compileSource(compiler, sourceCode, filePath, extension) {
  if (compiler.shouldCompile(sourceCode, filePath)) {
    const cachePath = compiler.getCachePath(sourceCode, filePath);
    let compiledCode = readCachedJavaScript(cachePath);
    if (compiledCode != null) {
      cacheStats[extension].hits++;
    } else {
      cacheStats[extension].misses++;
      compiledCode = compiler.compile(sourceCode, filePath);
      writeCachedJavaScript(cachePath, compiledCode);
    }
    return compiledCode;
  }
  return sourceCode;
}

function readCachedJavaScript(relativeCachePath) {
  const cachePath = path.join(cacheDirectory, relativeCachePath);
  if (fs.isFileSync(cachePath)) {
    try {
      return fs.readFileSync(cachePath, "utf8");
    } catch {
      /* ignore */
    }
  }
  return null;
}

function writeCachedJavaScript(relativeCachePath, code) {
  const cachePath = path.join(cacheDirectory, relativeCachePath);
  fs.writeFileSync(cachePath, code, "utf8");
}

const INLINE_SOURCE_MAP_REGEXP = /\/\/[#@]\s*sourceMappingURL=([^'"\n]+)\s*$/gm;

exports.install = function (resourcesPath, nodeRequire) {
  sourceMapSupport.install({
    handleUncaughtExceptions: false,

    // Most of this logic is the same as the default implementation in the
    // source-map-support module, but we've overridden it to read the javascript
    // code from our cache directory.
    retrieveSourceMap: function (filePath) {
      const moduleMap = ModuleLoader.getSourceMap(filePath);
      if (moduleMap) return moduleMap;
      filePath = ModuleLoader.getSourcePath(filePath);
      const compiler = COMPILERS[path.extname(filePath)];
      if (!compiler || !cacheDirectory || !fs.isFileSync(filePath)) {
        return null;
      }

      try {
        var sourceCode = fs.readFileSync(filePath, "utf8");
      } catch (error) {
        console.warn("Error reading source file", error.stack);
        return null;
      }

      // Use the same admission rule as compileSource. Looking up even one
      // cache key initializes the compiler's entire dependency fingerprint.
      // source-map-support can read an uncompiled script's own map directly.
      if (!compiler.shouldCompile(sourceCode, filePath)) return null;

      try {
        var fileData = readCachedJavaScript(compiler.getCachePath(sourceCode, filePath));
      } catch (error) {
        console.warn("Error reading compiled file", error.stack);
        return null;
      }

      if (fileData == null) {
        return null;
      }

      let match, lastMatch;
      INLINE_SOURCE_MAP_REGEXP.lastIndex = 0;
      while ((match = INLINE_SOURCE_MAP_REGEXP.exec(fileData))) {
        lastMatch = match;
      }
      if (lastMatch == null) {
        return null;
      }

      const sourceMappingURL = lastMatch[1];
      const rawData = sourceMappingURL.slice(sourceMappingURL.indexOf(",") + 1);

      try {
        var sourceMap = JSON.parse(Buffer.from(rawData, "base64"));
      } catch (error) {
        console.warn("Error parsing source map", error.stack);
        return null;
      }

      return {
        map: sourceMap,
        url: null,
      };
    },
  });

  const formatMappedStack = Error.prepareStackTrace;
  function prepareStackTraceWithSourceMapping(error, frames) {
    try {
      return formatMappedStack(error, frames);
    } catch {
      // A malformed map must not replace the original exception. Preserve
      // usable mappings on the rest of the stack and V8's raw location on
      // any frame whose source map cannot be read.
      const lines = [Error.prototype.toString.call(error)];
      for (const frame of frames) {
        try {
          lines.push("    at " + sourceMapSupport.wrapCallSite(frame));
        } catch {
          lines.push("    at " + frame);
        }
      }
      return lines.join("\n");
    }
  }
  var prepareStackTrace = prepareStackTraceWithSourceMapping;

  function prepareStackTraceWithRawStackAssignment(error, frames) {
    if (error.rawStack) {
      // avoid infinite recursion
      return prepareStackTraceWithSourceMapping(error, frames);
    } else {
      error.rawStack = frames;
      return prepareStackTrace(error, frames);
    }
  }

  Error.stackTraceLimit = 30;

  Object.defineProperty(Error, "prepareStackTrace", {
    get: function () {
      return prepareStackTraceWithRawStackAssignment;
    },

    set: function (newValue) {
      prepareStackTrace = newValue;
      process.nextTick(function () {
        prepareStackTrace = prepareStackTraceWithSourceMapping;
      });
    },
  });

  Error.prototype.getRawStack = function () {
    // Access this.stack to ensure prepareStackTrace has been run on this error
    // because it assigns this.rawStack as a side-effect
    this.stack;
    return this.rawStack;
  };

  ModuleLoader.install((sourceCode, filePath) => {
    const extension = path.extname(filePath);
    const compiler = COMPILERS[extension];
    return compiler ? compileSource(compiler, sourceCode, filePath, extension) : sourceCode;
  }, nodeRequire);
};

exports.supportedExtensions = Object.keys(COMPILERS);
exports.resetCacheStats();
