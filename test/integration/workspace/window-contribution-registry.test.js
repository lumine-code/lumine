const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const WindowContributionRegistry = require("../../../src/workspace/windows/window-contribution-registry");
const EditorWindow = require("../../../src/workspace/windows/editor-window");

describe("WindowContributionRegistry", () => {
  let registry, windows;
  beforeEach(() => {
    windows = [];
  });
  afterEach(() => {
    registry?.dispose();
    for (const presentation of windows) presentation.destroy();
  });

  function addWindow() {
    const presentation = new EditorWindow({
      workspace: lumine.workspace,
      editorContainer: {},
      windowService: { getId: () => 100 + windows.length },
    });
    presentation.setPresentation(window, document.createElement("div"));
    windows.push(presentation);
    lumine.workspace.registerEditorWindow(presentation);
    return presentation;
  }

  it("defaults to main and gives all-window factories independent current and future instances", () => {
    const mounted = [];
    registry = new WindowContributionRegistry({
      workspace: lumine.workspace,
      mount: (presentation, options) => {
        mounted.push({ presentation, element: options.item });
        return { destroy() {} };
      },
    });
    registry.add({
      create: ({ document }) => ({ element: document.createElement("div"), dispose() {} }),
    });
    const defaultMounts = mounted.length;
    addWindow();
    assert.equal(mounted.length, defaultMounts);
    registry.add({
      windows: "all",
      create: ({ document }) => ({ element: document.createElement("span"), dispose() {} }),
    });
    const future = addWindow();
    assert.equal(mounted.filter(({ presentation }) => presentation === future).length, 1);
    assert.equal(new Set(mounted.map(({ element }) => element)).size, mounted.length);
  });

  it("disposes only the closed window instance and then stops future mounts on registration disposal", () => {
    const releases = [];
    registry = new WindowContributionRegistry({
      workspace: lumine.workspace,
      mount: () => ({ destroy() {} }),
    });
    const registration = registry.add({
      windows: "all",
      create: ({ window, document }) => ({
        element: document.createElement("div"),
        dispose: () => releases.push(window),
      }),
    });
    const extra = addWindow();
    extra.destroy();
    assert.deepEqual(releases, [extra]);
    registration.dispose();
    assert.deepEqual(releases, [extra, lumine.workspace.getMainWindow()]);
    addWindow();
    assert.equal(releases.length, 2);
  });

  it("cleans every factory instance even when a closed window client throws", (t) => {
    const released = t.mock.fn();
    registry = new WindowContributionRegistry({
      workspace: lumine.workspace,
      mount: () => ({ destroy() {} }),
    });
    registry.add({
      windows: "all",
      create: ({ document }) => ({
        element: document.createElement("div"),
        dispose() {
          throw new Error("cleanup failed");
        },
      }),
    });
    registry.add({
      windows: "all",
      create: ({ document }) => ({
        element: document.createElement("span"),
        dispose: released,
      }),
    });
    const extra = addWindow();
    assert.throws(() => extra.destroy(), AggregateError);
    assert.equal(released.mock.callCount(), 1);
    assert.ok(!lumine.workspace.getWindows().includes(extra));
    assert.throws(() => registry.dispose(), AggregateError);
    assert.equal(released.mock.callCount(), 2);
  });
});
