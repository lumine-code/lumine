"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const buildMath = require("./build-math");
const { forWorker } = require("../src/tools/math/load-modules");
const { createMathJaxRuntime } = require("../src/tools/math/runtime");

test("the built engine shares font classes with lazy glyphs and isolates TeX definitions", async (t) => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-math-"));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const files = await buildMath(output);
  for (const file of ["engine.mjs", "shared.mjs", "fonts/double-struck.mjs"])
    assert.ok(files.includes(file), file);
  const modules = forWorker(output);
  const loadFont = t.mock.method(modules, "loadFont");
  const runtime = createMathJaxRuntime("built", () => modules);
  await runtime.warm();
  assert.equal(loadFont.mock.callCount(), 0);
  const [plain, glyph, chemistry, , local] = await runtime.renderBatch([
    { tex: "x^2" },
    { tex: "\\mathbb{R}" },
    { tex: "\\ce{H2O}" },
    { tex: "\\newcommand{\\testsymbol}{x^2}" },
    { tex: "\\testsymbol" },
  ]);
  assert.match(glyph.svg, /data-c="211D"/);
  assert.ok(loadFont.mock.calls.some((call) => call.arguments[0] === "double-struck"));
  assert.doesNotMatch(chemistry.svg, /data-mjx-error/);
  // The original TeX in data-latex differs even when the glyphs agree.
  const glyphs = (run) => run.svg.match(/data-c="[^"]+"/g);
  assert.deepEqual(glyphs(local), glyphs(plain));
  const [isolated] = await runtime.renderBatch([{ tex: "\\testsymbol" }]);
  assert.notDeepEqual(glyphs(isolated), glyphs(local));
  await assert.rejects(
    modules.mathjax.asyncLoad("@mathjax/src/mjs/input/tex/html/HtmlConfiguration.js"),
    /Unsupported dynamic MathJax module/,
  );
});
