const fs = require("fs/promises");

class ShellInvoker {
  constructor(shell, { timeout = 60_000, accessPath = (target) => fs.access(target) } = {}) {
    this.shell = shell;
    this.timeout = timeout;
    this.accessPath = accessPath;
  }

  invoke(action, target) {
    if (action !== "openPath" && action !== "openExternal") {
      return this.shell[action](target);
    }
    return this.invokeOpen(action, target);
  }

  async invokeOpen(action, target) {
    let timedOut = false;
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const error = new Error(
          "Timed out waiting for the system to open the target; the operation may still complete.",
        );
        error.code = "ETIMEDOUT";
        reject(error);
      }, this.timeout);
    });
    const operation = async () => {
      // Missing paths can make Windows display a modal error before returning.
      // An asynchronous preflight also leaves the deadline effective for slow disks.
      if (action === "openPath") await this.accessPath(target);
      if (timedOut) return;
      const message = await this.shell[action](target);
      if (action === "openPath" && message) {
        const error = new Error(message);
        error.code = "EOPENFAILED";
        throw error;
      }
    };
    try {
      // The deadline settles our request; it cannot cancel an operating-system dialog.
      return await Promise.race([operation(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = ShellInvoker;
