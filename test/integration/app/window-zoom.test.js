const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { webFrame } = require("electron");
const { conditionPromise } = require("../../../spec/helpers/async-spec-helpers");

describe("Window zoom", () => {
  let main;
  let originalFontSize;

  beforeEach(async () => {
    main = lumine.workspace.getMainWindow();
    originalFontSize = lumine.config.get("editor.fontSize");
    globalThis.attachToDOM(main.getElement());
    await main.resetZoom();
    await conditionPromise(
      () => Math.abs(webFrame.getZoomFactor() - 1) < 1e-9,
      "the renderer's default page scale",
    );
  });

  afterEach(async () => {
    await main.resetZoom();
    await lumine.workspace.discardEditorWindows();
    lumine.config.set("editor.fontSize", originalFontSize);
  });

  it("scales the page through commands while preserving the configured editor font", async () => {
    lumine.config.set("editor.fontSize", 21);
    const editor = await lumine.workspace.open();

    await lumine.commands.dispatch(editor.getElement(), "window:zoom-in");
    assert.ok(Math.abs((await main.getZoomFactor()) - 1.05) < 0.5 * 10 ** -8);
    // Other suites replace devicePixelRatio with fixed display-density mocks.
    // Read Chromium's renderer scale directly instead of that global property.
    await conditionPromise(
      () => Math.abs(webFrame.getZoomFactor() - 1.05) < 1e-9,
      "the page scale to update",
    );
    assert.equal(lumine.config.get("editor.fontSize"), 21);
    assert.equal(parseFloat(getComputedStyle(editor.getElement()).fontSize), 21);

    await lumine.commands.dispatch(editor.getElement(), "window:zoom-out");
    assert.ok(Math.abs((await main.getZoomFactor()) - 1) < 0.5 * 10 ** -8);
    await main.zoomIn();
    await lumine.commands.dispatch(editor.getElement(), "window:reset-zoom");
    assert.ok(Math.abs((await main.getZoomFactor()) - 1) < 0.5 * 10 ** -8);
    assert.equal(lumine.config.get("editor.fontSize"), 21);
  });

  it("routes each command to its own presentation without changing another window", async () => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    assert.ok(Math.abs((await extra.getZoomFactor()) - 1) < 0.5 * 10 ** -8);

    await lumine.commands.dispatch(extra.getElement(), "window:zoom-in");
    assert.ok(Math.abs((await extra.getZoomFactor()) - 1.05) < 0.5 * 10 ** -8);
    assert.ok(Math.abs((await main.getZoomFactor()) - 1) < 0.5 * 10 ** -8);

    await lumine.commands.dispatch(main.getElement(), "window:zoom-out");
    assert.ok(Math.abs((await main.getZoomFactor()) - 0.95) < 0.5 * 10 ** -8);
    assert.ok(Math.abs((await extra.getZoomFactor()) - 1.05) < 0.5 * 10 ** -8);

    await lumine.commands.dispatch(extra.getElement(), "window:reset-zoom");
    assert.ok(Math.abs((await extra.getZoomFactor()) - 1) < 0.5 * 10 ** -8);
    assert.ok(Math.abs((await main.getZoomFactor()) - 0.95) < 0.5 * 10 ** -8);
  });

  it("reports zoom changes only to the affected presentation and supports disposal", async () => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const mainChanges = [];
    const extraChanges = [];
    const mainSubscription = main.onDidChangeZoomFactor((factor) => mainChanges.push(factor));
    const extraSubscription = extra.onDidChangeZoomFactor((factor) => extraChanges.push(factor));
    try {
      await lumine.commands.dispatch(main.getElement(), "window:zoom-in");
      await lumine.commands.dispatch(extra.getElement(), "window:zoom-out");
      await conditionPromise(
        () => mainChanges.length === 1 && extraChanges.length === 1,
        "both presentations to report their own zoom changes",
      );
      assert.deepEqual(mainChanges, [1.05]);
      assert.deepEqual(extraChanges, [0.95]);

      await extra.resetZoom();
      await conditionPromise(() => extraChanges.length === 2, "the reset zoom notification");
      assert.deepEqual(extraChanges, [0.95, 1]);
      await extra.resetZoom();
      await extra.getZoomFactor();
      assert.deepEqual(extraChanges, [0.95, 1]);

      mainSubscription.dispose();
      extraSubscription.dispose();
      await main.resetZoom();
      await extra.zoomIn();
      await extra.getZoomFactor();
      assert.deepEqual(mainChanges, [1.05]);
      assert.deepEqual(extraChanges, [0.95, 1]);
    } finally {
      mainSubscription.dispose();
      extraSubscription.dispose();
    }
  });

  it("snapshots and observes applied zoom state independently for each presentation", async () => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    assert.deepEqual(await main.getZoomState(), { factor: 1, defaultFactor: 1 });
    assert.deepEqual(await extra.getZoomState(), { factor: 1, defaultFactor: 1 });
    const mainChanges = [];
    const extraChanges = [];
    const mainSubscription = main.onDidChangeZoomState((state) => mainChanges.push(state));
    const extraSubscription = extra.onDidChangeZoomState((state) => extraChanges.push(state));
    try {
      await main.zoomIn();
      await extra.zoomOut();
      await conditionPromise(
        () => mainChanges.length === 1 && extraChanges.length === 1,
        "both presentations to report their own applied zoom state",
      );
      assert.deepEqual(mainChanges, [{ factor: 1.05, defaultFactor: 1 }]);
      assert.deepEqual(extraChanges, [{ factor: 0.95, defaultFactor: 1 }]);
      assert.deepEqual(await main.getZoomState(), { factor: 1.05, defaultFactor: 1 });
      assert.deepEqual(await extra.getZoomState(), { factor: 0.95, defaultFactor: 1 });
      mainSubscription.dispose();
      extraSubscription.dispose();
      await main.resetZoom();
      await extra.resetZoom();
      await extra.getZoomState();
      assert.deepEqual(mainChanges, [{ factor: 1.05, defaultFactor: 1 }]);
      assert.deepEqual(extraChanges, [{ factor: 0.95, defaultFactor: 1 }]);
    } finally {
      mainSubscription.dispose();
      extraSubscription.dispose();
    }
  });

  it("opens and reopens presentations at 100 percent while another window is zoomed", async () => {
    await main.zoomIn();
    const first = await lumine.workspace.openEditorWindow({ show: false });
    const persistentId = first.persistentId;
    assert.ok(Math.abs((await first.getZoomFactor()) - 1) < 0.5 * 10 ** -8);
    await first.zoomOut();
    assert.ok(Math.abs((await first.getZoomFactor()) - 0.95) < 0.5 * 10 ** -8);
    await lumine.workspace.closeEditorWindow(first);

    const reopened = await lumine.workspace.openEditorWindow({ show: false, persistentId });
    assert.ok(Math.abs((await reopened.getZoomFactor()) - 1) < 0.5 * 10 ** -8);
    assert.ok(Math.abs((await main.getZoomFactor()) - 1.05) < 0.5 * 10 ** -8);
  });
});
