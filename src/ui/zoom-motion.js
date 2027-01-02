/**
 * @public
 * @status extended
 *
 * Time-based zoom for a viewer that draws its own frames. Accumulate wheel
 * factors against the target, but start each segment at the displayed scale.
 * Times are milliseconds on a single animation clock.
 */
module.exports = class ZoomMotion {
  static get duration() {
    return 132;
  }

  /**
   * @public
   * @status extended
   *
   * Convert a wheel pulse to a zoom factor. Negative deltas zoom in, and
   * positive deltas zoom out. A pixel delta of 100 or more in either
   * direction counts as one full step.
   *
   * @param {Number} deltaY - Vertical wheel delta.
   * @param {Number} [deltaMode] - WheelEvent units (pixels by default).
   * @returns {Number} Multiplier for one pulse, including fractional pixel input.
   */
  static factor(deltaY, deltaMode = 0) {
    if (!Number.isFinite(deltaY) || !deltaY) return 1;
    const steps = deltaMode === 0 ? Math.min(1, Math.abs(deltaY) / 100) : 1;
    return 1.2 ** (-Math.sign(deltaY) * steps);
  }

  #from;
  #to;
  #distance;
  #slope;
  #velocity;

  /**
   * @public
   * @status extended
   *
   * Start a zoom from the displayed scale. Pass the previous segment to
   * preserve its last frame and carry speed into a new target in the same direction.
   *
   * @param {Object} options - Positive displayed and target scales, the input
   *   timestamp and an optional unfinished segment. An absolute deadline can
   *   preserve the finish time when only the pointer anchor changes.
   */
  constructor({ from, to, now, previous, duration = ZoomMotion.duration, deadline }) {
    this.#from = from;
    this.#to = to;
    this.#distance = Math.log(to / from);
    this.startTime = this.lastFrame = previous?.lastFrame ?? now;
    this.endTime = deadline ?? now + duration;

    // A Hermite curve in log scale preserves relative speed on retarget.
    // Slopes in [0, 3] with a flat end keep the scale between the endpoints.
    const span = this.endTime - this.startTime;
    const slope = previous && this.#distance ? (previous.#velocity * span) / this.#distance : 0;
    this.#slope = slope > 0 ? Math.min(3, slope) : 1.25;
    this.#velocity = span > 0 ? (this.#slope * this.#distance) / span : 0;
  }

  /**
   * @public
   * @status extended
   *
   * Advance the zoom to a frame timestamp. Earlier timestamps keep the
   * current frame, and the final frame lands exactly on the target scale.
   *
   * @param {Number} now - Frame timestamp.
   * @returns {Object} The displayed scale, linear progress between the two
   *   scales for interpolating offsets around a fixed point, and a done flag.
   */
  sample(now) {
    this.lastFrame = Math.max(this.lastFrame, now);
    if (this.lastFrame >= this.endTime) {
      this.#velocity = 0;
      return { scale: this.#to, progress: 1, done: true };
    }
    const span = this.endTime - this.startTime;
    const t = (this.lastFrame - this.startTime) / span;
    const left = 1 - t;
    const eased = t * (t * (3 - 2 * t) + this.#slope * left * left);
    const derivative = left * (6 * t + this.#slope * (1 - 3 * t));
    this.#velocity = (this.#distance * derivative) / span;
    const scale = this.#from * Math.exp(this.#distance * eased);
    const progress =
      this.#from === this.#to ? eased : (scale - this.#from) / (this.#to - this.#from);
    return { scale, progress, done: false };
  }
};
