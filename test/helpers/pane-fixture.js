const { afterEach } = require("node:test");
const { Emitter } = require("@lumine-code/event-kit");
const Pane = require("../../src/workspace/panes/pane");
const PaneContainer = require("../../src/workspace/panes/pane-container");

class Item {
  static deserialize({ name, uri }) {
    return new Item(name, uri);
  }

  constructor(name, uri) {
    this.name = name;
    this.uri = uri;
    this.emitter = new Emitter();
    this.destroyed = false;
  }

  getURI() {
    return this.uri;
  }
  getPath() {
    return this.path;
  }
  isEqual(other) {
    return this.name === (other && other.name);
  }
  isPermanentDockItem() {
    return false;
  }
  isDestroyed() {
    return this.destroyed;
  }

  serialize() {
    return { deserializer: "Item", name: this.name, uri: this.uri };
  }

  copy() {
    return new Item(this.name, this.uri);
  }

  destroy() {
    this.destroyed = true;
    return this.emitter.emit("did-destroy");
  }

  onDidDestroy(fn) {
    return this.emitter.on("did-destroy", fn);
  }

  onDidTerminatePendingState(callback) {
    return this.emitter.on("terminate-pending-state", callback);
  }

  terminatePendingState() {
    return this.emitter.emit("terminate-pending-state");
  }

  onDidChange(callback) {
    return this.emitter.on("did-change", callback);
  }

  change() {
    return this.emitter.emit("did-change");
  }
}

function paneParams(params) {
  return {
    applicationDelegate: lumine.applicationDelegate,
    config: lumine.config,
    deserializerManager: lumine.deserializers,
    notificationManager: lumine.notifications,
    ...params,
  };
}

// Detached panes and containers do not participate in workspace.reset().
function usePanes() {
  const panes = new Set();
  const containers = new Set();
  afterEach(() => {
    try {
      for (const container of containers) if (container.isAlive()) container.destroy();
      for (const pane of panes) if (pane.isAlive() && !pane.getContainer()) pane.destroy();
    } finally {
      containers.clear();
      panes.clear();
    }
  });
  function createPane(params) {
    const pane = new Pane(paneParams(params));
    panes.add(pane);
    return pane;
  }
  function createContainer(params = paneParams()) {
    const container = new PaneContainer(params);
    containers.add(container);
    return container;
  }
  function restorePane(state) {
    const pane = Pane.deserialize(state, lumine);
    panes.add(pane);
    return pane;
  }
  return { createPane, createContainer, restorePane };
}

module.exports = { Item, usePanes };
