// Starting a child process can itself block the renderer for several ms.
// Share the budget across calls (the file index crawls one root per call)
// and start at most one directory per turn. Interactive text searches and
// background file discovery have separate queues.
const MAX_ACTIVE = 4;
const OUTPUT_SLICE_MS = 4;

module.exports = class RipgrepProcessQueue {
  #pending = new Set();
  #active = 0;
  #scheduled = false;
  #deadline = 0;
  #pause;

  // A fast pipe can deliver many chunks before the next browser frame.
  // Concurrent roots share one slice and resume together on a later turn.
  checkpoint(force = false) {
    const now = performance.now();
    if (!this.#deadline) this.#deadline = now + OUTPUT_SLICE_MS;
    if (!force && now < this.#deadline) return;
    return (this.#pause ??= new Promise((resolve) => {
      setImmediate(() => {
        this.#deadline = performance.now() + OUTPUT_SLICE_MS;
        this.#pause = null;
        resolve();
      });
    }));
  }

  run(directories, start) {
    const jobs = directories.map((directory) => this.#enqueue(() => start(directory)));
    const cancel = () => {
      for (const job of jobs) job.cancel();
    };
    const result = Promise.all(jobs).then(
      () => undefined,
      async (error) => {
        cancel();
        await Promise.allSettled(jobs);
        throw error;
      },
    );
    result.cancel = cancel;
    return result;
  }

  #enqueue(start) {
    const { promise, resolve, reject } = Promise.withResolvers();
    let active;
    const run = async () => {
      this.#active++;
      try {
        active = start();
        resolve(await active);
      } catch (error) {
        reject(error);
      } finally {
        active = null;
        this.#active--;
        this.#schedule();
      }
    };
    promise.cancel = () => {
      if (this.#pending.delete(run)) resolve();
      else if (active) {
        active.cancel();
        active = null;
      }
    };
    this.#pending.add(run);
    this.#schedule();
    return promise;
  }

  #schedule() {
    if (this.#scheduled || this.#active >= MAX_ACTIVE || !this.#pending.size) return;
    this.#scheduled = true;
    setImmediate(() => {
      this.#scheduled = false;
      const next = this.#pending.values().next().value;
      if (!next) return;
      this.#pending.delete(next);
      next();
      this.#schedule();
    });
  }
};
