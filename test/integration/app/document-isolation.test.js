const { it } = require("node:test");
const assert = require("node:assert/strict");

it("keeps a detached editor on the opener's isolated origin", async () => {
  const extra = await lumine.workspace.openEditorWindow({ show: false });
  try {
    const child = extra.getDocument().defaultView;
    assert.equal(child.opener, window);
    assert.equal(child.crossOriginIsolated, true);
    assert.equal(child.lumine, lumine);
    const icon = new child.Image();
    icon.src = "../resources/app-icons/lumine.png";
    await icon.decode();
    assert.ok(icon.naturalWidth > 0);
  } finally {
    await lumine.workspace.releaseEditorWindow(extra);
  }
});

it(
  "shares memory with an isolated editor Web Worker without a process-wide override",
  { timeout: 15000 },
  async () => {
    assert.equal(location.origin, "lumine-app://editor");
    assert.equal(crossOriginIsolated, true);
    const buffer = new SharedArrayBuffer(4);
    const source = `onmessage = ({ data }) => {
      Atomics.store(new Int32Array(data), 0, 17);
      postMessage({ isolated: self.crossOriginIsolated, node: typeof require });
    };`;
    const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    let worker;
    try {
      // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Chromium's renderer Worker.
      worker = new window.Worker(url);
      const reply = new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => resolve(data);
        worker.onerror = (event) => reject(new Error(event.message));
        worker.onmessageerror = () => reject(new Error("Cannot decode worker probe"));
      });
      worker.postMessage(buffer);
      assert.deepEqual(await reply, { isolated: true, node: "function" });
      assert.equal(Atomics.load(new Int32Array(buffer), 0), 17);
    } finally {
      worker?.terminate();
      URL.revokeObjectURL(url);
    }
  },
);
