/**
 * @public
 * @status extended
 *
 * A single pending animation frame owned by a view. Repeated requests in the
 * same window keep the frame and replace its callback. Scheduling in another
 * window cancels the previous frame before requesting one there.
 */
module.exports = class AnimationFrame {
  #request = null;
  #disposed = false;

  /**
   * @public
   * @status extended
   *
   * Check whether a frame has been requested.
   * @returns {Boolean} Whether a callback is waiting for its frame.
   */
  get pending() {
    return this.#request !== null;
  }

  /**
   * @public
   * @status extended
   *
   * Schedule the latest callback for the next frame. The callback may schedule
   * another frame, including in the same window.
   * @param {Window|null} ownerWindow - The view's window, or null to cancel.
   * @param {Function} callback - Receives the animation frame timestamp.
   */
  schedule(ownerWindow, callback) {
    if (this.#disposed) return;
    if (!ownerWindow) return this.cancel();
    if (this.#request?.window === ownerWindow) {
      this.#request.callback = callback;
      return;
    }

    this.cancel();
    const request = {
      window: ownerWindow,
      callback,
      cancel: ownerWindow.cancelAnimationFrame.bind(ownerWindow),
    };
    this.#request = request;
    try {
      request.id = ownerWindow.requestAnimationFrame((timestamp) => {
        // Frame IDs can be reused. A callback already copied by the browser
        // must never consume the replacement request.
        if (this.#request !== request) return;
        this.#request = null;
        const run = request.callback;
        run(timestamp);
      });
    } catch (error) {
      if (this.#request === request) this.#request = null;
      throw error;
    }
  }

  /**
   * @public
   * @status extended
   *
   * Cancel pending work while keeping this frame available for reuse.
   */
  cancel() {
    const request = this.#request;
    if (!request) return;
    this.#request = null;
    request.cancel(request.id);
  }

  /**
   * @public
   * @status extended
   *
   * Cancel pending work and ignore all future requests.
   */
  dispose() {
    this.#disposed = true;
    this.cancel();
  }
};
