"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const windowEntry = require("../../../src/app/main/window-entry");

test("choose renderer resources and their startup script from one tree", (t) => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-window-entry-"));
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  const installed = path.resolve(__dirname, "../../..");
  const expected = {
    resourcePath: installed,
    windowInitializationScript: require.resolve("../../../src/app/renderer/initialize-window"),
  };
  assert.deepEqual(windowEntry(installed), expected);
  assert.deepEqual(windowEntry(installed, checkout), expected);

  const script = path.join(checkout, "src", "app", "renderer", "initialize-window.js");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, 'throw new Error("The main process cannot execute the renderer")');
  assert.deepEqual(windowEntry(installed, checkout), {
    resourcePath: checkout,
    windowInitializationScript: fs.realpathSync(script),
  });
});
