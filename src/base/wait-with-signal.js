/**
 * @public
 * @status extended
 *
 * Wait for a value while the caller still needs it. Cancellation ends this
 * wait without cancelling work shared with other callers. A later rejection
 * of the original promise is observed even if the signal was already aborted.
 *
 * @memberof require('lumine')
 * @param {*} value - A result, promise or thenable.
 * @param {AbortSignal} [signal] - The lifetime of this wait.
 * @param {Function} [onAbort] - Called synchronously with the abort reason.
 *   Its return value settles the wait. Throw to reject with a different error.
 * @returns {Promise} The result, or a rejection with the signal's reason
 *   when cancelled without an `onAbort` callback.
 */
function waitWithSignal(value, signal, onAbort) {
  const pending = Promise.resolve(value);
  if (!signal) return pending;

  return new Promise((resolve, reject) => {
    const abort = () => {
      const { reason } = signal;
      try {
        if (onAbort) resolve(onAbort(reason));
        else reject(reason);
      } catch (error) {
        reject(error);
      } finally {
        // A non-cooperative provider can keep the promise handlers alive.
        // Release the caller's signal and callback as soon as it leaves.
        signal = null;
        onAbort = null;
      }
    };
    if (signal.aborted) {
      pending.catch(() => {});
      abort();
      return;
    }

    signal.addEventListener("abort", abort, { once: true });
    const finish = (settle, result) => {
      if (!signal) return;
      signal.removeEventListener("abort", abort);
      settle(result);
    };
    pending.then(
      (result) => finish(resolve, result),
      (error) => finish(reject, error),
    );
  });
}

module.exports = waitWithSignal;
