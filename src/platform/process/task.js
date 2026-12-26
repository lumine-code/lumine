const _ = require("@lumine-code/underscore-plus");
const ChildProcess = require("child_process");
const { clearTimeout, setTimeout } = require("node:timers");
const { Emitter } = require("@lumine-code/event-kit");
const Grim = require("@lumine-code/grim");

const DISCONNECT_EXIT_GRACE_MS = 25;

function exitFailure(exitCode, signal) {
  const status = signal ? `signal ${signal}` : `code ${exitCode}`;
  return Object.assign(new Error(`Task process exited unexpectedly (${status}).`), {
    code: "ERR_TASK_EXIT",
    exitCode,
    signal,
  });
}

function disconnectFailure() {
  return Object.assign(new Error("Task process disconnected unexpectedly."), {
    code: "ERR_IPC_CHANNEL_CLOSED",
  });
}

// Node can emit another native error after the task has retired this child.
function ignoreRetiredChildError() {}

/**
 * @public
 * @status extended
 *
 * Run a node script in a separate process.
 *
 * Used by fuzzy file search and find-and-replace in project.
 *
 * For a real-world example, see the [replace-handler](https://github.com/lumine-code/lumine/blob/master/src/project/search/replace-handler.js).
 *
 * ## Examples
 *
 * In your package code:
 *
 * ```javascript
 * const {Task} = require('lumine');
 *
 * let task = Task.once('/path/to/task-file.js', parameter1, parameter2, function() {
 *   console.log('task has finished');
 * });
 *
 * task.on('some-event-from-the-task', (data) => {
 *   console.log(data.someString); // prints 'yep this is it'
 * });
 * ```
 *
 * In `'/path/to/task-file.js'`:
 *
 * ```javascript
 * module.exports = function(parameter1, parameter2) {
 *   // Indicates that this task will be async.
 *   // Call the `callback` to finish the task
 *   const callback = this.async();
 *   emit('some-event-from-the-task', {
 *     someString: 'yep this is it'
 *   });
 *   return callback();
 * };
 * ```
 */
module.exports = class Task {
  #detachChildEvents;

  /** @category Construction */

  /**
   * @public
   * @status public
   *
   * Create and start a task that terminates after its completion event.
   *
   * @param {String} taskPath - The JavaScript module path exporting the task function.
   * @param {...*} args - Arguments passed to the task function; an optional final Function receives the completion result.
   * @returns {Task} The started task.
   */

  // Returns the created {@link Task}.
  static once(taskPath, ...args) {
    const task = new Task(taskPath);
    task.once("task:completed", () => task.terminate());
    try {
      task.start(...args);
    } catch (error) {
      const child = task.childProcess;
      try {
        if (child) task.#retireChild(child);
      } catch {
        // The caller needs the original start error even if cleanup failed.
      }
      throw error;
    }
    return task;
  }

  // Called upon task completion.
  //
  // It receives the same arguments that were passed to the task.
  //
  // If subclassed, this is intended to be overridden. However if {@link #start}
  // receives a completion callback, this is overridden.
  callback = null;

  /**
   * @public
   * @status public
   *
   * Create a task process without starting its exported function. Use {@link .once} to create and run it in one call.
   *
   * @param {String} taskPath - The JavaScript module path exporting the task function.
   */
  constructor(taskPath) {
    this.emitter = new Emitter();
    const compileCachePath = require("../loader/compile-cache").getCacheDirectory();
    taskPath = require.resolve(taskPath);
    const env = Object.assign({}, process.env, { userAgent: navigator.userAgent });

    if (lumine.unloading) {
      this.childProcess = null;
    } else {
      this.childProcess = ChildProcess.fork(
        require.resolve("./task-bootstrap"),
        [compileCachePath, taskPath],
        { env, silent: true },
      );
    }

    this.on("task:log", (...args) => console.log(...args));
    this.on("task:warn", (...args) => console.warn(...args));
    this.on("task:error", (...args) => console.error(...args));

    this.on("task:deprecations", (deprecations) => {
      for (let i = 0; i < deprecations.length; i++) {
        Grim.addSerializedDeprecation(deprecations[i]);
      }
    });
    this.on("task:completed", (...args) => {
      if (typeof this.callback === "function") {
        this.callback(...args);
      }
    });
    this.handleEvents();
  }

  // Routes messages from the child to the appropriate event.
  handleEvents() {
    const child = this.childProcess;
    if (!child) return;
    this.#detachChildEvents?.();
    let disconnectCheck;
    const onMessage = ({ event, args }) => {
      if (this.childProcess === child && event !== "task:failed") this.emitter.emit(event, args);
    };
    const onError = (error) => this.#retireChild(child, error);
    const onExit = (code, signal) => this.#retireChild(child, exitFailure(code, signal), false);
    const onDisconnect = () => {
      // The IPC channel can report disconnect before Windows reports exit.
      // Give a native send error or exit time to supply the more specific failure.
      disconnectCheck = setTimeout(() => {
        if (child.exitCode != null || child.signalCode != null)
          onExit(child.exitCode, child.signalCode);
        else onError(disconnectFailure());
      }, DISCONNECT_EXIT_GRACE_MS);
    };
    // Catch the errors that happened before task-bootstrap.
    const onStdout = (data) => console.log(data.toString());
    const onStderr = (data) => console.error(data.toString());
    child.on("message", onMessage);
    child.on("error", onError);
    child.once("exit", onExit);
    child.once("disconnect", onDisconnect);
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    this.#detachChildEvents = () => {
      clearTimeout(disconnectCheck);
      child.removeListener("message", onMessage);
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      child.removeListener("disconnect", onDisconnect);
      child.stdout?.removeListener("data", onStdout);
      child.stderr?.removeListener("data", onStderr);
    };
  }

  #retireChild(child, error, kill = true) {
    if (this.childProcess !== child) return;
    this.childProcess = null;
    this.callback = null;
    this.#detachChildEvents?.();
    this.#detachChildEvents = null;
    child.on("error", ignoreRetiredChildError);
    try {
      if (kill) child.kill("SIGKILL");
    } catch (cleanupError) {
      if (!error) throw cleanupError;
      error = Object.assign(
        new AggregateError([error, cleanupError], error.message, { cause: error }),
        { code: error.code },
      );
    }
    if (error) this.emitter.emit("task:failed", [error]);
  }

  /** @category Task Execution */

  /**
   * @public
   * @status public
   *
   * Starts the task.
   *
   * Throws an error if this task has already been terminated or if sending a
   * message to the child process fails.
   *
   * @param {...*} args - Arguments passed to the function exported by the task script.
   * @param {Function} [callback] - Called when the task completes.
   */
  start(...args) {
    // Don't spawn any new tasks during shutdown.
    if (lumine.unloading) return;
    const [callback] = args.splice(-1);
    if (this.childProcess == null) {
      throw new Error("Cannot start terminated process");
    }
    if (_.isFunction(callback)) {
      this.callback = callback;
    } else {
      args.push(callback);
    }
    this.send({ event: "start", args });
    return undefined;
  }

  /** @category Messaging */

  /**
   * @public
   * @status public
   *
   * Send message to the task.
   *
   * Throws an error if this task has already been terminated or if sending a
   * message to the child process fails.
   *
   * @param {*} message - A value serializable by the child-process IPC channel.
   */
  send(message) {
    const child = this.childProcess;
    if (!child) throw new Error("Cannot send message to terminated process");
    if (!this.isChildRunning()) {
      this.#retireChild(child);
      throw new Error("Cannot send message to terminated process");
    }
    child.send(message, (error) => {
      // A late send error must not reach a child whose listeners were removed.
      if (error && this.childProcess === child) child.emit("error", error);
    });
    return undefined;
  }

  // A dead child keeps reporting `connected: true` until the last of its stdio
  // streams closes, and on Linux that lands well after `exit`, so the exit
  // status has to be consulted as well.
  isChildRunning() {
    const child = this.childProcess;
    return child.connected !== false && child.exitCode == null && child.signalCode == null;
  }

  /** @category Event Subscription */

  /**
   * @public
   * @status public
   *
   * Subscribe to an event emitted by the task process.
   *
   * The local `task:failed` event receives an Error when the child process or
   * its connection stops unexpectedly. The task has already retired that
   * child when the callback runs.
   *
   * @param {String} eventName - The `String` name of the event to handle.
   * @param {Function} callback - The `Function` to call when the event is emitted.
   * @returns {Disposable} that can be used to stop listening for the event.
   */
  on(eventName, callback) {
    return this.emitter.on(eventName, (args) => callback(...(args || [])));
  }

  once(eventName, callback) {
    var disposable = this.on(eventName, function (...args) {
      disposable.dispose();
      callback(...args);
    });
  }

  /** @category Task Execution */

  /**
   * @public
   * @status public
   *
   * Forcefully stop the running task.
   *
   * Child-process events stop after termination. Calling {@link #cancel} can still emit the local task:cancelled event.
   *
   * @returns {Boolean} indicating whether the task was terminated.
   */
  terminate() {
    if (this.childProcess == null) {
      return false;
    }
    this.#detachChildEvents?.();
    this.#detachChildEvents = null;
    this.childProcess.removeAllListeners();
    this.childProcess.stdout?.removeAllListeners();
    this.childProcess.stderr?.removeAllListeners();
    this.childProcess.kill();
    this.childProcess = null;
    return true;
  }

  /**
   * @public
   * @status public
   *
   * Cancel the running task and emit an event if it was canceled.
   *
   * @returns {Boolean} indicating whether the task was terminated.
   */
  cancel() {
    const didForcefullyTerminate = this.terminate();
    if (didForcefullyTerminate) {
      this.emitter.emit("task:cancelled");
    }
    return didForcefullyTerminate;
  }
};
