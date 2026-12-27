/**
 * @public
 * @status public
 *
 * Renderer readiness, compilation statistics and unhandled-error events.
 */
class RuntimeService {
  constructor(lumineEnvironment) {
    this.lumineEnvironment = lumineEnvironment;
  }

  /** @category Compilation */

  /**
   * @public
   * @status extended
   *
   * Get a snapshot of the current renderer's compile cache counters.
   *
   * @returns {Object} Entries keyed by file extension (`.js`, `.jsx`, `.ts` and `.tsx`), each with numeric `hits` and `misses`. A miss means the renderer compiled the file.
   */
  getCompileCacheStats() {
    return structuredClone(require("../../platform/loader/compile-cache").getCacheStats());
  }

  /**
   * @public
   * @status extended
   *
   * Get renderer module syntax cache counts and V8 compile cache availability.
   * Hits include both in-memory and on-disk analysis. V8 exposes its enabled
   * state independently of the syntax analysis and compiler counters.
   *
   * @returns {Object} A snapshot with analysisHits, analysisMisses and v8Enabled.
   */
  getModuleCacheStats() {
    return require("../../platform/loader/module-loader").getCacheStats();
  }

  /** @category Event Subscription */

  /**
   * @public
   * @status extended
   *
   * Subscribe before an unhandled renderer error is reported.
   *
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   * @param {Function} callback - Receives error details and preventDefault(), which suppresses opening the developer tools.
   */
  onWillThrowError(callback) {
    return this.lumineEnvironment.emitter.on("will-throw-error", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Subscribe after an unhandled renderer error is reported.
   *
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   * @param {Function} callback - Receives the reported renderer error details.
   */
  onDidThrowError(callback) {
    return this.lumineEnvironment.emitter.on("did-throw-error", callback);
  }

  /** @category Shell Environment */

  /**
   * @public
   * @status extended
   *
   * Wait until the current renderer has loaded its shell environment.
   *
   * @returns {Promise<void>} that resolves once environment loading is complete.
   */
  whenShellEnvironmentLoaded() {
    if (this.lumineEnvironment.shellEnvironmentLoaded) return Promise.resolve();
    return new Promise((resolve) =>
      this.lumineEnvironment.emitter.once("loaded-shell-environment", resolve),
    );
  }

  /**
   * @public
   * @status extended
   *
   * Get the time taken to load the shell environment.
   *
   * @returns {Number|null} The shell-environment load time captured at bootstrap, or `null` when no timing was recorded.
   */
  getShellLoadTime() {
    return this.lumineEnvironment.applicationDelegate.getWindowLoadSettings().shellLoadTime ?? null;
  }
}

module.exports = RuntimeService;
