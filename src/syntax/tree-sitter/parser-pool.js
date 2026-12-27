"use strict";

const { captureLifecycleError, throwLifecycleErrors } = require("../../base/lifecycle-errors");

// A parser may stay active while its language mode is being destroyed.
// Closing cancels that work. Its finalizer releases the last active entry.
module.exports = class ParserPool {
  #create;
  #closed = false;
  byLanguage = new Map();

  constructor(create) {
    this.#create = create;
  }

  forLanguage(language) {
    if (this.#closed) throw new Error("Cannot acquire a parser from a closed language mode");
    let pool = this.byLanguage.get(language);
    if (!pool) {
      pool = { idle: [], active: new Set() };
      this.byLanguage.set(language, pool);
    }
    return pool;
  }

  peek(language) {
    const pool = this.forLanguage(language);
    if (!pool.idle.length) pool.idle.push(this.#create(language));
    return pool.idle.at(-1);
  }

  acquire(language) {
    const pool = this.forLanguage(language);
    const parser = pool.idle.pop() ?? this.#create(language);
    pool.active.add(parser);
    return parser;
  }

  release(language, parser, limit) {
    const pool = this.byLanguage.get(language);
    if (!pool?.active.delete(parser)) return;
    if (!this.#closed && !parser.closed && !parser.pending && pool.idle.length < limit) {
      pool.idle.push(parser);
      return;
    }
    if (!pool.idle.length && !pool.active.size) this.byLanguage.delete(language);
    if (!this.#closed) parser.close();
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    const failures = [];
    for (const [language, pool] of this.byLanguage) {
      for (const parser of [...pool.active, ...pool.idle]) {
        captureLifecycleError(failures, () => parser.close());
      }
      pool.idle.length = 0;
      if (!pool.active.size) this.byLanguage.delete(language);
    }
    throwLifecycleErrors(failures, "Unable to close all syntax parsers");
  }
};
