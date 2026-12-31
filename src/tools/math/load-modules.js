"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

function fromSource() {
  const load = createRequire(require.resolve("@mathjax/src/mjs/mathjax.js"));
  return {
    ...require("./engine-modules"),
    loadFont: (name) => load(`@mathjax/mathjax-newcm-font/mjs/svg/dynamic/${name}.js`),
  };
}

// A source checkout can run the worker before its first build. Never mix
// bundled and source glyph modules, even when a chunk is missing.
function forWorker(directory = path.resolve(__dirname, "../../../dist/mathjax")) {
  const entry = path.join(directory, "engine.mjs");
  if (!fs.existsSync(entry)) return fromSource();
  const load = createRequire(entry);
  return {
    ...load(entry).default,
    loadFont: (name) => load(`./fonts/${name}.mjs`),
  };
}

module.exports = { fromSource, forWorker };
