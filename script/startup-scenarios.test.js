"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const { validateFixture, prepareFixture, probeFirstEdit } = require("./startup-scenarios");

function fixture(t, name) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "startup-fixture-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return prepareFixture(home, name, ["excluded"]);
}

function renderer(profile, { beforeInput = true } = {}) {
  const editors = [];
  const sends = [];
  const document = new EventTarget();
  let change;
  const view = {
    ownerDocument: document,
    focus() {
      document.activeElement = this;
    },
    contains(target) {
      return target === this;
    },
  };
  const workspace = {
    getActiveTextEditor: () => editors.at(-1),
    getTextEditors: () => editors,
    open(file) {
      const source = fs.readFileSync(file, "utf8");
      const editor = {
        text: source,
        getPath: () => file,
        getText: () => editor.text,
        getFileState: () => (editor.text === source ? "unmodified" : "modified"),
        setCursorBufferPosition() {},
        getElement: () => view,
        getBuffer: () => ({
          onDidChangeText(callback) {
            change = callback;
            return {
              dispose() {
                change = undefined;
              },
            };
          },
        }),
        undo() {
          editor.text = source;
        },
      };
      editors.push(editor);
      return editor;
    },
  };
  const lumine = {
    window: { whenLoaded: async () => {} },
    project: { getPaths: () => profile.paths },
    workspace,
  };
  return {
    evaluate: async (script) => vm.runInNewContext(script, { lumine, performance, setTimeout }),
    async send(method, { text }) {
      sends.push(method);
      const editor = workspace.getActiveTextEditor();
      if (beforeInput) document.dispatchEvent(new Event("beforeinput"));
      editor.text = text + editor.text;
      change();
    },
    sends,
    editors,
    workspace,
  };
}

test("the edit probe cannot be aimed at a user's launch paths", () => {
  assert.throws(() => validateFixture("file", ["some.txt"], false, 2), /launch paths/);
  assert.throws(() => validateFixture(true, [], false, 2), /scenario/);
  assert.throws(() => validateFixture("project", [], true, 4), /fresh/);
  assert.throws(() => validateFixture("project", [], false, 1), /two runs/);
});

test("an empty window is measured without creating an editor", async (t) => {
  const profile = fixture(t, "empty");
  const client = renderer(profile);
  assert.equal((await probeFirstEdit(client, profile, false, 0)).firstEditWall, null);
  assert.deepEqual(client.sends, []);
  assert.deepEqual(client.editors, []);
});

test("a missing browser event leaves buffer timing unavailable without hiding the verified edit", async (t) => {
  const profile = fixture(t, "file");
  const client = renderer(profile, { beforeInput: false });
  const editor = client.workspace.open(profile.files[0]);
  const timing = await probeFirstEdit(client, profile, false, performance.now());
  assert.equal(timing.firstEditBuffer, null);
  assert.ok(Number.isFinite(timing.firstEditWall));
  assert.equal(editor.getFileState(), "unmodified");
});

test("only the seed opens project tabs and warm runs verify and undo a real input request", async (t) => {
  const profile = fixture(t, "project");
  const client = renderer(profile);
  assert.equal(profile.paths.length, 1);
  assert.equal((await probeFirstEdit(client, profile, true, 0)).firstEditWall, null);
  assert.equal(client.editors.length, 4);
  assert.deepEqual(client.sends, []);
  const metrics = await probeFirstEdit(client, profile, false, performance.now());
  assert.ok(metrics.firstEditWall >= metrics.firstEditLatency);
  assert.ok(Number.isFinite(metrics.firstEditBuffer));
  assert.ok(metrics.firstEditBuffer <= metrics.firstEditLatency);
  assert.deepEqual(client.sends, ["Input.insertText"]);
  assert.equal(client.editors.at(-1).getText(), profile.text);
  client.editors.shift();
  await assert.rejects(probeFirstEdit(client, profile, false, 0), /Unexpected startup documents/);
  assert.equal(client.editors.length, 3);
  assert.equal(client.sends.length, 1);
});

test("a modified buffer, ignored input or failed undo cannot produce a fast sample", async (t) => {
  const profile = fixture(t, "file");
  const client = renderer(profile);
  const editor = client.workspace.open(profile.files[0]);
  editor.text = "changed";
  await assert.rejects(probeFirstEdit(client, profile, false, 0), /Unexpected active/);
  assert.deepEqual(client.sends, []);
  editor.undo();
  await assert.rejects(
    probeFirstEdit({ ...client, send() {} }, profile, false, 0),
    /did not accept/,
  );
  editor.undo = () => {};
  await assert.rejects(probeFirstEdit(client, profile, false, 0), /Could not undo/);
});
