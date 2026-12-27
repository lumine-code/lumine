const { CompositeDisposable } = require("@lumine-code/event-kit");
const { environment, configuration } = require("./environment");
const { watchFile } = require("../../platform/file-watch/file-watch");

const yieldTask = () => new Promise((resolve) => setImmediate(resolve));

// Owns one worker connection and resources that must be replaced with it.
module.exports = class SyntaxWorkerConnection {
  #service;
  #onWatchChange;
  #eventSubscription;
  #closeSubscription;
  #watches = new Map();
  #environmentVersion = 0;
  #environmentReady = Promise.resolve();
  #environmentDirty = true;
  #configurationChanges = [];
  #configuring;
  #syncing;
  #warming;

  constructor(service, onWatchChange) {
    this.#service = service;
    this.#onWatchChange = onWatchChange;
  }

  get environmentDirty() {
    return this.#environmentDirty;
  }

  get configurationPending() {
    return this.#configurationChanges.length > 0 || Boolean(this.#configuring);
  }

  // The host queues document messages behind its environment promise.
  // Only a cold, already posted environment can use that ordering.
  get warming() {
    return (
      this.#warming === this.#service.client &&
      !!this.#warming &&
      !this.#environmentDirty &&
      !this.configurationPending
    );
  }

  invalidateEnvironment() {
    this.#environmentDirty = true;
  }

  invalidateConfiguration(changes) {
    if (!this.#service.client || this.#environmentDirty) return;
    for (const change of changes) this.#configurationChanges.push(change);
  }

  connect() {
    const service = this.#service;
    if (!service.client) {
      service.client = service.clientFactory();
      this.#eventSubscription = service.client.onDidReceiveEvent((event) => service.receive(event));
      const client = service.client;
      this.#closeSubscription = client.onDidClose((error) => service.recover(client, error));
      this.#environmentDirty = true;
      this.#environmentReady = Promise.resolve();
      this.#syncing = null;
    }
    return service.client;
  }

  ensureEnvironment(client, warmPath) {
    const service = this.#service;
    if (!this.#syncing) {
      this.#syncing = client;
      this.#environmentReady = this.#environmentReady
        .catch(() => {})
        .then(async () => {
          try {
            while (
              (this.#environmentDirty || this.#configurationChanges.length) &&
              !service.closed &&
              service.client === client
            ) {
              await yieldTask();
              // A crash or shutdown can replace this owner during the yield.
              // Its task must not consume the replacement's dirty flags.
              if (service.closed || service.client !== client) break;
              const reload = this.#environmentDirty;
              const changes = this.#configurationChanges;
              this.#environmentDirty = false;
              this.#configurationChanges = [];
              if (changes.length) this.#configuring = client;
              const version = ++this.#environmentVersion;
              if (reload) {
                const data = environment(service.grammars, version, {
                  devMode: service.grammars.isDevMode?.() ?? false,
                  specMode: service.grammars.isSpecMode?.() ?? false,
                });
                if (warmPath) data.warmPath = warmPath;
                const ready = client.request("environment", data);
                if (warmPath) this.#warming = client;
                try {
                  await ready;
                } finally {
                  if (this.#warming === client) this.#warming = null;
                }
              } else
                await client.request("configure", {
                  version,
                  configuration: configuration(service.grammars.config),
                  changes,
                });
            }
          } catch (error) {
            if (service.client === client) this.#environmentDirty = true;
            throw error;
          } finally {
            if (this.#syncing === client) this.#syncing = null;
            if (this.#configuring === client) this.#configuring = null;
          }
        });
    }
    return this.#environmentReady;
  }

  watch(event) {
    const service = this.#service;
    const handle = service.grammars.fileWatchClient?.watchFile(event.file) ?? watchFile(event.file);
    const client = service.client;
    const send = (message) => {
      if (service.client !== client) return;
      if (message.operation === "watch-event") this.#onWatchChange();
      client.send({ type: "control", watch: event.id, ...message });
    };
    const subscriptions = new CompositeDisposable(
      handle,
      handle.onDidChange((events) => send({ operation: "watch-event", kind: "change", events })),
      handle.onDidInvalidate((events) =>
        send({ operation: "watch-event", kind: "invalidate", events }),
      ),
      handle.onDidError((error) => send({ operation: "watch-error", message: error.message })),
    );
    this.#watches.set(event.id, subscriptions);
    handle.ready.then(
      () => send({ operation: "watch-ready" }),
      (error) => send({ operation: "watch-error", message: error.message }),
    );
  }

  unwatch(id) {
    this.#watches.get(id)?.dispose();
    this.#watches.delete(id);
  }

  disconnect() {
    this.#warming = null;
    this.#eventSubscription?.dispose();
    this.#eventSubscription = null;
    this.#closeSubscription?.dispose();
    this.#closeSubscription = null;
    this.#service.client?.close();
    this.#service.client = null;
    for (const watch of this.#watches.values()) watch.dispose();
    this.#watches.clear();
    this.#environmentDirty = true;
    this.#configurationChanges = [];
    this.#configuring = undefined;
  }
};
