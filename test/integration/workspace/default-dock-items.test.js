const { describe, beforeEach, afterEach, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");

function isCloseTo(actual, expected, precision = 2) {
  if (actual === null || expected === null) throw new TypeError("Expected numbers");
  if (Math.abs(expected) === Infinity) return actual === expected;
  const scale = 10 ** (precision + 1);
  return Math.round(Math.abs(expected - actual) * scale) <= (10 ** -precision / 2) * scale;
}
const Environment = require("../../../src/app/renderer/environment");
const { copyableElement } = require("../../../spec/helpers/pane-item-fixtures");

describe("default dock items", () => {
  let environment, workspace, items, nextId;

  beforeEach(() => {
    environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
    environment.configDirPath = lumine.getConfigDirPath();
    workspace = environment.workspace;
    workspace.initialize({ configDirPath: environment.configDirPath });
    items = new Map();
    nextId = 1;
    environment.deserializers.add({
      name: "DefaultDockItemSpec",
      deserialize: (state) => buildItem(state),
    });
  });

  afterEach(() => {
    workspace.endInitialDockRestore();
    environment.destroy();
    for (const item of items.values()) {
      if (!item.isDestroyed()) item.destroy();
    }
  });

  function buildItem({
    uri = `lumine://default-dock-item-spec/${nextId++}`,
    title = "Default dock item",
    visibility = "project-or-empty",
    location = "left",
  } = {}) {
    let destroyed = false;
    const item = {
      canCopy: () => false,
      element: document.createElement("div"),
      getURI: () => uri,
      getTitle: () => title,
      getDefaultLocation: () => location,
      getAllowedLocations: () => ["left", "right", "bottom"],
      getDefaultVisibility: () => visibility,
      isDestroyed: () => destroyed,
      destroy: mock.fn(() => (destroyed = true)),
      serialize: () => ({
        deserializer: "DefaultDockItemSpec",
        uri,
        title,
        visibility,
        location,
      }),
    };
    items.set(uri, item);
    return item;
  }

  function registerItem(item = buildItem(), placement) {
    const getItem = mock.fn(mockResults.returns(item));
    const registration = workspace.addDefaultDockItem(getItem, placement);
    return { item, getItem, registration };
  }

  async function openDefaults(context = {}) {
    await workspace.openDefaultDockItems({
      hasProject: false,
      hasOpenFiles: false,
      hasPaneItemTransfer: false,
      ...context,
    });
    workspace.endInitialDockRestore();
  }

  function restoreInitialState(state) {
    workspace.beginInitialDockRestore(state);
    workspace.deserialize(structuredClone(state), environment.deserializers, {
      locations: Object.keys(state.paneContainers),
    });
  }

  function attachWorkspace() {
    const element = workspace.getElement();
    element.style.width = "1000px";
    element.style.height = "600px";
    attachToDOM(element);
    const dock = workspace.getLeftDock();
    const center = workspace.getCenter().getActivePane().getElement();
    return {
      dock,
      measure: () => ({
        dock: dock.getElement().getBoundingClientRect().width,
        center: center.getBoundingClientRect().width,
        centerLeft: center.getBoundingClientRect().left,
      }),
    };
  }

  it("reserves the final dock width synchronously before mounting the default item", async () => {
    const { dock, measure } = attachWorkspace();
    const before = measure();
    const { item, getItem } = registerItem();
    item.getPreferredWidth = () => 214;

    workspace.prepareDefaultDockItems({ hasProject: true });

    const prepared = measure();
    assert.equal(prepared.dock, 214);
    assert.ok(isCloseTo(prepared.center, before.center - 214, 1));
    assert.ok(isCloseTo(prepared.centerLeft, before.centerLeft + 214, 1));
    assert.equal(dock.state.size, 214);
    assert.equal(dock.isVisible(), true);
    assert.ok(!dock.state.restoring);
    assert.deepEqual(dock.getPaneItems(), []);
    assert.equal(workspace.paneForItem(item), undefined);

    await openDefaults({ hasProject: true });

    assert.deepEqual(measure(), prepared);
    assert.equal(getItem.mock.callCount(), 1);
    assert.deepEqual(dock.getPaneItems(), [item]);
  });

  it("holds the reserved center geometry while activation and the default opening are pending", async (t) => {
    const { dock, measure } = attachWorkspace();
    const { item, getItem } = registerItem();
    item.getPreferredWidth = () => 226;
    const open = workspace.open.bind(workspace);
    let releaseActivation, releaseOpen, entered;
    const activation = new Promise((resolve) => (releaseActivation = resolve));
    const openGate = new Promise((resolve) => (releaseOpen = resolve));
    const started = new Promise((resolve) => (entered = resolve));
    t.mock.method(workspace, "open", async (openingItem, options) => {
      entered();
      await openGate;
      return open(openingItem, options);
    });
    workspace.prepareDefaultDockItems({ hasProject: true });
    const prepared = measure();
    const opening = activation.then(() => openDefaults({ hasProject: true }));
    try {
      await Promise.resolve();
      assert.deepEqual(measure(), prepared);
      assert.deepEqual(dock.getPaneItems(), []);
      releaseActivation();
      await started;
      assert.deepEqual(measure(), prepared);
      assert.deepEqual(dock.getPaneItems(), []);
    } finally {
      releaseActivation();
      releaseOpen();
      await opening;
    }

    assert.equal(prepared.dock, 226);
    assert.deepEqual(measure(), prepared);
    assert.equal(getItem.mock.callCount(), 1);
    assert.deepEqual(dock.getPaneItems(), [item]);
  });

  it("reserves no dock width for a standalone file launch", async () => {
    const { dock, measure } = attachWorkspace();
    const before = measure();
    registerItem();

    workspace.prepareDefaultDockItems({ hasOpenFiles: true });

    assert.deepEqual(measure(), before);
    assert.equal(measure().dock, 0);
    assert.equal(dock.isVisible(), false);
    await openDefaults({ hasOpenFiles: true });
    assert.deepEqual(measure(), before);
  });

  it("skips a declared project-or-empty factory on a standalone file launch", async () => {
    const { getItem } = registerItem(buildItem(), {
      getDefaultVisibility: () => "project-or-empty",
      getDefaultLocation: () => "left",
    });

    await openDefaults({ hasOpenFiles: true });

    assert.equal(getItem.mock.callCount(), 0);
    assert.equal(workspace.getLeftDock().isVisible(), false);
  });

  it("still checks the real item's visibility after a declared placement qualifies", async () => {
    const { getItem } = registerItem(buildItem({ visibility: "manual" }), {
      getDefaultVisibility: () => "visible",
      getDefaultLocation: () => "left",
    });

    await openDefaults({ hasProject: true });

    assert.equal(getItem.mock.callCount(), 1);
    assert.deepEqual(workspace.getLeftDock().getPaneItems(), []);
    assert.equal(workspace.getLeftDock().isVisible(), false);
  });

  it("keeps a saved hidden dock out of the first layout frame", async () => {
    const { dock, measure } = attachWorkspace();
    const saved = dock.serialize();
    saved.size = 241;
    workspace.beginInitialDockRestore({ paneContainers: { left: saved } });
    const before = measure();
    const { item } = registerItem();

    workspace.prepareDefaultDockItems({ hasProject: true });

    assert.equal(dock.state.size, 241);
    assert.equal(dock.isVisible(), false);
    assert.deepEqual(measure(), before);
    assert.equal(measure().dock, 0);
    await openDefaults({ hasProject: true });
    assert.equal(workspace.paneForItem(item), undefined);
    assert.deepEqual(measure(), before);
  });

  it("releases an empty reservation when its registration is disposed", async (t) => {
    const { dock, measure } = attachWorkspace();
    const before = measure();
    const { registration, item } = registerItem();
    const snapshot = t.mock.method(dock, "getPaneItems");
    workspace.prepareDefaultDockItems({ hasProject: true });
    assert.ok(measure().dock > 0);

    registration.dispose();

    assert.equal(snapshot.mock.callCount(), 0);
    assert.equal(dock.isVisible(), false);
    assert.deepEqual(measure(), before);
    await openDefaults({ hasProject: true });
    assert.equal(workspace.paneForItem(item), undefined);
    assert.deepEqual(measure(), before);
  });

  it("preserves an explicit item and its geometry when a prepared registration is disposed", async () => {
    const { dock, measure } = attachWorkspace();
    const { registration, item } = registerItem();
    workspace.prepareDefaultDockItems({ hasProject: true });
    const explicit = buildItem({ title: "Explicit item after preparation" });
    await workspace.open(explicit);
    const explicitGeometry = measure();

    registration.dispose();
    await openDefaults({ hasProject: true });

    assert.deepEqual(dock.getPaneItems(), [explicit]);
    assert.equal(dock.getActivePaneItem(), explicit);
    assert.equal(dock.isVisible(), true);
    assert.deepEqual(measure(), explicitGeometry);
    assert.equal(workspace.paneForItem(item), undefined);
  });

  it("honors a user hiding a prepared dock before its item opens", async () => {
    const { dock, measure } = attachWorkspace();
    const before = measure();
    const { item, registration } = registerItem();
    workspace.prepareDefaultDockItems({ hasProject: true });
    dock.hide();
    registration.dispose();

    await openDefaults({ hasProject: true });

    assert.equal(dock.isVisible(), false);
    assert.deepEqual(measure(), before);
    assert.equal(workspace.paneForItem(item), undefined);
  });

  it("preserves an empty dock the user reopens after canceling its reservation", async () => {
    const { dock, measure } = attachWorkspace();
    const { item } = registerItem();
    workspace.prepareDefaultDockItems({ hasProject: true });
    dock.hide();
    dock.show();
    const reopened = measure();

    await openDefaults({ hasProject: true });

    assert.equal(dock.isVisible(), true);
    assert.deepEqual(dock.getPaneItems(), []);
    assert.deepEqual(measure(), reopened);
    assert.equal(workspace.paneForItem(item), undefined);
  });

  it("ignores registrations made after the initial geometry was prepared", async () => {
    workspace.prepareDefaultDockItems({ hasOpenFiles: true });
    const { item, getItem } = registerItem();

    await openDefaults({ hasProject: true });

    assert.equal(getItem.mock.callCount(), 0);
    assert.equal(workspace.paneForItem(item), undefined);
    assert.equal(workspace.getLeftDock().isVisible(), false);
  });

  it("registers the item factory without constructing or opening its view", async (t) => {
    const getItem = t.mock.fn(() => buildItem());
    workspace.addDefaultDockItem(getItem);

    assert.equal(getItem.mock.callCount(), 0);
    assert.deepEqual(workspace.getPaneItems(), []);

    await openDefaults();

    assert.equal(getItem.mock.callCount(), 1);
    assert.deepEqual(workspace.getLeftDock().getPaneItems(), [getItem.mock.calls.at(0).result]);
    assert.equal(workspace.getLeftDock().isVisible(), true);
  });

  for (const hasOpenFiles of [false, true]) {
    it(`shows project-or-empty for a new project ${hasOpenFiles ? "with an initial file" : "without initial files"}`, async () => {
      const { item } = registerItem();

      await openDefaults({ hasProject: true, hasOpenFiles });

      assert.equal(workspace.getLeftDock().getActivePaneItem(), item);
      assert.equal(workspace.getLeftDock().isVisible(), true);
    });
  }

  it("shows project-or-empty for an empty start", async () => {
    const { item } = registerItem();

    await openDefaults();

    assert.equal(workspace.getLeftDock().getActivePaneItem(), item);
    assert.equal(workspace.getLeftDock().isVisible(), true);
  });

  for (const context of [{ hasOpenFiles: true }, { hasPaneItemTransfer: true }]) {
    it(`does not treat a pending ${context.hasOpenFiles ? "file" : "pane item transfer"} as an empty start`, async () => {
      const { item } = registerItem();

      await openDefaults(context);

      assert.equal(workspace.paneForItem(item), undefined);
      assert.equal(workspace.getLeftDock().isVisible(), false);
    });
  }

  it("keeps an empty launch's default visible when a package opens a welcome item", async () => {
    const center = workspace.getCenter().getActivePane();
    const document = copyableElement();
    center.addItem(document);
    const { item } = registerItem();

    await openDefaults();

    assert.deepEqual(center.getItems(), [document]);
    assert.equal(workspace.getLeftDock().getActivePaneItem(), item);
    assert.equal(workspace.getLeftDock().isVisible(), true);
  });

  for (const visibility of ["missing", undefined, false, "manual"]) {
    it(`keeps ${String(visibility)} visibility on demand`, async () => {
      const item = buildItem();
      if (visibility === "missing") delete item.getDefaultVisibility;
      else item.getDefaultVisibility = () => visibility;
      registerItem(item);

      await openDefaults({ hasProject: true });

      assert.equal(workspace.paneForItem(item), undefined);
      assert.equal(workspace.getLeftDock().isVisible(), false);
      await workspace.open(item);
      assert.equal(workspace.getLeftDock().getActivePaneItem(), item);
      assert.equal(workspace.getLeftDock().isVisible(), true);
    });
  }

  it("shows visible defaults when opening standalone files", async () => {
    const { item } = registerItem(buildItem({ visibility: "visible", location: "right" }));

    await openDefaults({ hasOpenFiles: true });

    assert.equal(workspace.getRightDock().getActivePaneItem(), item);
    assert.equal(workspace.getRightDock().isVisible(), true);
    assert.equal(workspace.getLeftDock().isVisible(), false);
  });

  it("preserves center focus while showing a default dock", async () => {
    attachToDOM(workspace.getElement());
    const center = workspace.getCenter().getActivePane();
    center.activate();
    center.getElement().focus();
    const focusedElement = document.activeElement;
    assert.equal(focusedElement, center.getElement());
    registerItem();

    await openDefaults({ hasProject: true, hasOpenFiles: true });

    assert.equal(workspace.getLeftDock().isVisible(), true);
    assert.equal(workspace.getActivePane(), center);
    assert.equal(document.activeElement, focusedElement);
  });

  it("respects a saved layout in which the default item was closed", async () => {
    const state = workspace.serialize();
    const { item, getItem } = registerItem();
    restoreInitialState(state);

    await openDefaults({ hasProject: true });

    assert.equal(getItem.mock.callCount(), 0);
    assert.equal(workspace.paneForItem(item), undefined);
    assert.deepEqual(workspace.getLeftDock().getPaneItems(), []);
    assert.equal(workspace.getLeftDock().isVisible(), false);
  });

  it("respects a saved empty dock even when other dock state is absent", async () => {
    const state = { paneContainers: { left: workspace.getLeftDock().serialize() } };
    const { item, getItem } = registerItem(buildItem({ visibility: "visible" }), {
      getDefaultVisibility: () => "visible",
      getDefaultLocation: () => "left",
    });
    restoreInitialState(state);

    await openDefaults({ hasProject: true });

    assert.equal(getItem.mock.callCount(), 0);
    assert.equal(workspace.paneForItem(item), undefined);
    assert.deepEqual(workspace.getLeftDock().getPaneItems(), []);
    assert.equal(workspace.getLeftDock().isVisible(), false);
  });

  for (const visible of [false, true]) {
    it(`preserves a saved ${visible ? "visible" : "hidden"} item, its side, tab order and another active item`, async () => {
      const dock = workspace.getRightDock();
      const pane = dock.getActivePane();
      const first = buildItem({ title: "First" });
      const candidate = buildItem({ title: "Project tree" });
      const active = buildItem({ title: "Active item" });
      pane.addItems([first, candidate, active]);
      pane.activateItem(active);
      dock.setState({ visible, size: 231 });
      const state = { paneContainers: { right: dock.serialize() } };
      restoreInitialState(state);
      const restoredCandidate = items.get(candidate.getURI());
      registerItem(restoredCandidate);
      const expectedOrder = dock.getPaneItems().slice();
      const expectedActive = dock.getActivePaneItem();

      await openDefaults({ hasProject: true });

      assert.deepEqual(dock.getPaneItems(), expectedOrder);
      assert.deepEqual(
        dock.getPaneItems().map((item) => item.getTitle()),
        ["First", "Project tree", "Active item"],
      );
      assert.equal(dock.getActivePaneItem(), expectedActive);
      assert.equal(dock.getActivePaneItem().getTitle(), "Active item");
      assert.equal(dock.isVisible(), visible);
      assert.equal(dock.state.size, 231);
      assert.equal(workspace.paneContainerForItem(restoredCandidate), dock);
      assert.deepEqual(workspace.getLeftDock().getPaneItems(), []);
    });
  }

  it("leaves an explicitly opened dock and its active item alone", async () => {
    const candidate = buildItem();
    const explicit = buildItem({ title: "Explicitly opened" });
    registerItem(candidate);
    await workspace.open(explicit);
    const dock = workspace.getLeftDock();
    dock.hide();

    await openDefaults({ hasProject: true });

    assert.deepEqual(dock.getPaneItems(), [explicit]);
    assert.equal(dock.getActivePaneItem(), explicit);
    assert.equal(dock.isVisible(), false);
    assert.equal(workspace.paneForItem(candidate), undefined);
  });

  it("evaluates the startup context once and ignores later registrations", async () => {
    const first = registerItem();
    await openDefaults({ hasOpenFiles: true });
    const late = registerItem();

    await openDefaults({ hasProject: true });

    assert.equal(first.getItem.mock.callCount(), 1);
    assert.equal(late.getItem.mock.callCount(), 0);
    assert.deepEqual(workspace.getPaneItems(), []);
    assert.equal(workspace.getLeftDock().isVisible(), false);
  });

  it("does not reopen a default dock after the user hides it", async () => {
    const { item, getItem } = registerItem();
    await openDefaults({ hasProject: true });
    workspace.getLeftDock().hide();

    await openDefaults({ hasProject: true });

    assert.equal(getItem.mock.callCount(), 1);
    assert.equal(workspace.getLeftDock().getActivePaneItem(), item);
    assert.equal(workspace.getLeftDock().isVisible(), false);
  });

  it("does not evaluate a disposed registration", async () => {
    const { registration, getItem, item } = registerItem();
    registration.dispose();

    await openDefaults({ hasProject: true });

    assert.equal(getItem.mock.callCount(), 0);
    assert.equal(workspace.paneForItem(item), undefined);
    assert.equal(workspace.getLeftDock().isVisible(), false);
  });

  it("cancels a pending default opening when its registration is disposed", async (t) => {
    const { registration, item } = registerItem();
    const open = workspace.open.bind(workspace);
    let release, entered, signal;
    const gate = new Promise((resolve) => (release = resolve));
    const started = new Promise((resolve) => (entered = resolve));
    t.mock.method(workspace, "open", async (openingItem, options) => {
      signal = options.signal;
      entered();
      await gate;
      return open(openingItem, options);
    });
    const opening = openDefaults({ hasProject: true });
    try {
      await started;
      registration.dispose();
      assert.equal(signal.aborted, true);
    } finally {
      release();
      await opening;
    }

    assert.equal(workspace.paneForItem(item), undefined);
    assert.equal(workspace.getLeftDock().isVisible(), false);
  });

  for (const visible of [false, true]) {
    it(`preserves an explicit item opened into a ${visible ? "visible" : "subsequently hidden"} dock while a default is pending`, async (t) => {
      const { item } = registerItem();
      const explicit = buildItem({ title: "Explicitly opened while starting" });
      const dock = workspace.getLeftDock();
      const open = workspace.open.bind(workspace);
      let release, entered, signal;
      const gate = new Promise((resolve) => (release = resolve));
      const started = new Promise((resolve) => (entered = resolve));
      t.mock.method(workspace, "open", async (openingItem, options) => {
        if (openingItem === item) {
          signal = options.signal;
          entered();
          await gate;
        }
        return open(openingItem, options);
      });
      const opening = openDefaults({ hasProject: true });
      try {
        await started;
        await workspace.open(explicit);
        if (!visible) dock.hide();
        assert.equal(signal.aborted, true);
      } finally {
        release();
        await opening;
      }

      assert.deepEqual(dock.getPaneItems(), [explicit]);
      assert.equal(dock.getActivePaneItem(), explicit);
      assert.equal(dock.isVisible(), visible);
      assert.equal(workspace.paneForItem(item), undefined);
    });
  }

  it("honors an explicit dock visibility change while its default opening is pending", async (t) => {
    const { item } = registerItem();
    const dock = workspace.getLeftDock();
    const open = workspace.open.bind(workspace);
    let release, entered, signal;
    const gate = new Promise((resolve) => (release = resolve));
    const started = new Promise((resolve) => (entered = resolve));
    t.mock.method(workspace, "open", async (openingItem, options) => {
      signal = options.signal;
      entered();
      await gate;
      return open(openingItem, options);
    });
    const opening = openDefaults({ hasProject: true });
    try {
      await started;
      dock.show();
      dock.hide();
      assert.equal(signal.aborted, true);
    } finally {
      release();
      await opening;
    }

    assert.equal(workspace.paneForItem(item), undefined);
    assert.equal(dock.isVisible(), false);
  });

  for (const transition of ["reset", "destroy"]) {
    it(`cancels a pending default opening when the workspace ${transition}s`, async (t) => {
      const { item } = registerItem();
      const open = workspace.open.bind(workspace);
      let release, entered, signal;
      const gate = new Promise((resolve) => (release = resolve));
      const started = new Promise((resolve) => (entered = resolve));
      t.mock.method(workspace, "open", async (openingItem, options) => {
        signal = options.signal;
        entered();
        await gate;
        return open(openingItem, options);
      });
      const opening = openDefaults({ hasProject: true });
      try {
        await started;
        if (transition === "reset") workspace.reset(environment.packages);
        else workspace.destroy();
        assert.equal(signal.aborted, true);
      } finally {
        release();
        await opening;
      }

      assert.equal(workspace.isAlive(), transition === "reset");
      if (transition === "reset") {
        assert.equal(workspace.paneForItem(item), undefined);
        assert.deepEqual(workspace.getLeftDock().getPaneItems(), []);
        assert.equal(workspace.getLeftDock().isVisible(), false);
      }
    });
  }

  for (const failureSource of ["factory", "visibility hook", "invalid visibility"]) {
    it(`reports a failing ${failureSource} and continues with the next default item`, async (t) => {
      const report = t.mock.method(environment.notifications, "addError", () => {});
      const failure = new Error(`${failureSource} failed`);
      if (failureSource === "factory") {
        workspace.addDefaultDockItem(() => {
          throw failure;
        });
      } else {
        const broken = buildItem({ title: "Broken default" });
        broken.getDefaultVisibility = () => {
          if (failureSource === "visibility hook") throw failure;
          return "sometimes";
        };
        registerItem(broken);
      }
      const { item } = registerItem();

      await openDefaults({ hasProject: true });

      assert.equal(report.mock.callCount(), 1);
      assert.equal(report.mock.calls.at(0).arguments[0], "Unable to open default dock item");
      assert.ok(
        report.mock.calls
          .at(0)
          .arguments[1].detail.includes(
            failureSource === "invalid visibility" ? "sometimes" : failure.message,
          ),
      );
      assert.deepEqual(workspace.getLeftDock().getPaneItems(), [item]);
      assert.equal(workspace.getLeftDock().isVisible(), true);
    });
  }
});
