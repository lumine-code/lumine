"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

const root = path.resolve(__dirname, "..");

// Split the dynamic SVG font entries from the initial TeX / SVG graph.
// esbuild shares the font implementation across entries so loading a rare
// glyph extends the live font instead of creating another instance.
async function buildMath(outdir = path.join(root, "dist/mathjax")) {
  const load = createRequire(require.resolve("@mathjax/src/mjs/mathjax.js"));
  const directory = path.dirname(
    load.resolve("@mathjax/mathjax-newcm-font/mjs/svg/dynamic/double-struck.js"),
  );
  const entryPoints = { engine: path.join(root, "src/tools/math/engine-modules.js") };
  for (const file of fs.readdirSync(directory).sort()) {
    if (/^[\w-]+\.js$/.test(file))
      entryPoints["fonts/" + file.slice(0, -3)] = path.join(directory, file);
  }
  const { outputFiles } = await require("esbuild").build({
    entryPoints,
    outdir,
    bundle: true,
    splitting: true,
    platform: "node",
    target: "node24",
    format: "esm",
    outExtension: { ".js": ".mjs" },
    chunkNames: "shared",
    banner: {
      js: "/* Bundled by Lumine from MathJax and its dependencies. See THIRD_PARTY_NOTICES. */",
    },
    minifyWhitespace: true,
    write: false,
  });
  // Publish the entry last, after all files it imports are available.
  const paths = [];
  const isEntry = (file) => path.basename(file.path) === "engine.mjs";
  for (const file of outputFiles.sort((a, b) => Number(isEntry(a)) - Number(isEntry(b)))) {
    fs.mkdirSync(path.dirname(file.path), { recursive: true });
    fs.writeFileSync(file.path, file.contents);
    paths.push(path.relative(outdir, file.path).split(path.sep).join("/"));
  }
  return paths;
}

if (require.main === module)
  buildMath().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
module.exports = buildMath;
