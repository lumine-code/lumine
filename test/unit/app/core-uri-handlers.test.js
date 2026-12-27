const { it } = require("node:test");
const assert = require("node:assert/strict");
const CoreURIHandlers = require("../../../src/app/renderer/core-uri-handlers");
const URIHandlerRegistry = require("../../../src/app/renderer/uri-handler-registry");

function register(open) {
  const registry = new URIHandlerRegistry();
  registry.registerHostHandler("core", CoreURIHandlers.create({ workspace: { open } }));
  return registry;
}

it("opens a decoded core file path with zero-based cursor coordinates", async (t) => {
  const open = t.mock.fn();
  const registry = register(open);
  await registry.handleURI("lumine://core/open/file?filename=a%20%231.md&line=5&column=8");
  assert.deepEqual(open.mock.calls[0].arguments, [
    "a #1.md",
    { initialLine: 4, initialColumn: 7, searchAllPanes: true },
  ]);
  await registry.handleURI("lumine://core/open/file?filename=a.md&line=bad&column=-1");
  assert.deepEqual(open.mock.calls[1].arguments, [
    "a.md",
    { initialLine: 0, initialColumn: 0, searchAllPanes: true },
  ]);
});

it("ignores invalid core file targets even when dispatched directly to the renderer", async (t) => {
  const open = t.mock.fn();
  const registry = register(open);
  for (const path of [
    "other",
    "open/file",
    "open/file?filename=",
    "open/file?filename=a&filename=b",
    "open/file?filename=a%00b",
  ]) {
    await registry.handleURI(`lumine://core/${path}`);
  }
  assert.equal(open.mock.callCount(), 0);
});
