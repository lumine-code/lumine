// Linked worktrees have separate indexes but share refs, configuration and
// objects. Reserve the common metadata domain for a complete write/workflow.
// Distinct repositories retain independent queues.
module.exports = class RepositoryResourceQueue {
  constructor({ errorForPending } = {}) {
    this.tails = new Map();
    this.errorForPending = errorForPending;
  }

  async run(key, callback) {
    const previous = this.tails.get(key);
    const turn = Promise.withResolvers();
    this.tails.set(key, turn);
    try {
      if (previous) {
        await previous.promise;
        const error = previous.failure && this.errorForPending?.(previous.failure);
        if (error) {
          // Propagate the original failure only through this queue. A new
          // request after it drains gets its own independent turn.
          turn.failure = previous.failure;
          throw error;
        }
      }
      return await callback();
    } catch (error) {
      turn.failure ??= error;
      throw error;
    } finally {
      turn.resolve();
      if (this.tails.get(key) === turn) this.tails.delete(key);
    }
  }
};
