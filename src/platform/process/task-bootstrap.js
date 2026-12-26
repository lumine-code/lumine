require("../electron-rm-sync-compatibility");
const { userAgent } = process.env;
const [compileCachePath, taskPath] = process.argv.slice(2);

const CompileCache = require("../loader/compile-cache");
CompileCache.setCacheDirectory(compileCachePath);
CompileCache.install(`${process.resourcesPath}`, require);

const setupGlobals = function () {
  global.attachEvent = function () {};
  const console = {
    warn() {
      return global.emit("task:warn", ...arguments);
    },
    log() {
      return global.emit("task:log", ...arguments);
    },
    error() {
      return global.emit("task:error", ...arguments);
    },
    trace() {},
  };
  global.__defineGetter__("console", () => console);

  global.document = {
    createElement() {
      return {
        setAttribute() {},
        getElementsByTagName() {
          return [];
        },
        appendChild() {},
      };
    },
    documentElement: {
      insertBefore() {},
      removeChild() {},
    },
    getElementById() {
      return {};
    },
    createComment() {
      return {};
    },
    createDocumentFragment() {
      return {};
    },
  };

  // The window can close before or during a send. There is no receiver left
  // to notify if the send fails.
  global.emit = (event, ...args) => {
    if (process.connected) process.send({ event, args }, () => {});
  };
  global.navigator = { userAgent };
  return (global.window = global);
};

const handleEvents = function (handler) {
  process.on("uncaughtException", (error) => console.error(error.message, error.stack));

  // The uncaughtException handler above keeps this process alive; without
  // this, a task whose window closed would linger forever as a zombie.
  process.on("disconnect", () => process.exit(0));

  return process.on("message", function ({ event, args } = {}) {
    if (event !== "start") {
      return;
    }

    let isAsync = false;
    const async = function () {
      isAsync = true;
      return (result) => global.emit("task:completed", result);
    };
    const result = handler.bind({ async })(...args);
    if (!isAsync) {
      return global.emit("task:completed", result);
    }
  });
};

const setupDeprecations = function () {
  const Grim = require("@lumine-code/grim");
  return Grim.on("updated", function () {
    const deprecations = Grim.getDeprecations().map((deprecation) => deprecation.serialize());
    Grim.clearDeprecations();
    return global.emit("task:deprecations", deprecations);
  });
};

setupGlobals();
try {
  setupDeprecations();
  const handler = require("../loader/require-module").requireModule(taskPath);
  if (typeof handler !== "function") throw new TypeError("Task handler must export a function.");
  handleEvents(handler);
} catch (error) {
  // Deliver the normal diagnostic before exiting. A partly loaded module may
  // already own resources, so letting the event loop drain can leave it alive.
  const exit = () => process.exit(1);
  if (process.connected) {
    process.send(
      { event: "task:error", args: [error?.message ?? String(error), error?.stack] },
      exit,
    );
  } else {
    exit();
  }
}
