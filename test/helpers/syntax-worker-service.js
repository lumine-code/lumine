const { Emitter, Disposable } = require("@lumine-code/event-kit");
const Service = require("../../src/syntax/worker/service");

module.exports = function createWorkerService(overrides = {}) {
  const subscribe = () => new Disposable();
  const configEvents = new Emitter();
  const grammars = {
    onDidAddGrammar: subscribe,
    onDidUpdateGrammar: subscribe,
    onDidRemoveGrammar: subscribe,
    onDidChangeSyntaxModules: subscribe,
    config: {
      onDidChangeConfiguration: (callback) => configEvents.on("configuration", callback),
      schema: {},
      get: () => ({}),
      getScopedSettingsStore: () => ({ propertySets: [] }),
    },
    getGrammars: () => [],
    syntaxModules: new Map(),
    rootLanguageRangesByBuffer: new WeakMap(),
    ...overrides,
  };
  const clients = [];
  const service = new Service(grammars, {
    clientFactory() {
      const emitter = new Emitter();
      const client = {
        closed: false,
        operations: [],
        controls: [],
        onDidReceiveEvent: (callback) => emitter.on("event", callback),
        onDidClose: (callback) => emitter.on("close", callback),
        send(message) {
          client.controls.push(message);
        },
        request(operation) {
          client.operations.push(operation);
          if (client.closed) return Promise.reject(new Error("Client is closed"));
          return Promise.resolve();
        },
        close() {
          if (client.closed) return;
          client.closed = true;
          emitter.emit("close", new Error("Client is closed"));
          emitter.dispose();
        },
      };
      clients.push(client);
      return client;
    },
  });
  return {
    service,
    clients,
    changeConfiguration: (changes) => configEvents.emit("configuration", { changes }),
  };
};
