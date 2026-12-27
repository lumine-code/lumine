"use strict";

// A source can announce status, empty pages and partial results before
// publishing selectable items. Only the first meaningful page gets the
// initial selection of this opening.
module.exports = class SourceSelection {
  #pending = null;

  reset(source) {
    this.#pending = source ? Symbol() : null;
  }

  cancel() {
    this.#pending = null;
  }

  takeInitial(publication) {
    if (this.#pending === null) return false;
    if (Array.isArray(publication)) {
      if (!publication.length) return false;
      this.#pending = null;
      return true;
    }

    const items = Array.isArray(publication?.items) ? publication.items : null;
    const sections = Array.isArray(publication?.sections) ? publication.sections : null;
    if (!items && !sections) return false;
    const explicit =
      Object.hasOwn(publication, "selection") || publication.itemUpdateOptions?.selection != null;
    if (!explicit && !items?.length && !sections?.some((section) => section?.items?.length))
      return false;
    this.#pending = null;
    return !explicit;
  }

  open(start) {
    const pending = this.#pending;
    const finish = () => {
      if (this.#pending === pending) this.#pending = null;
    };
    let result;
    try {
      result = start();
    } catch (error) {
      finish();
      throw error;
    }
    return Promise.resolve(result).then(
      (value) => {
        finish();
        return value;
      },
      (error) => {
        finish();
        throw error;
      },
    );
  }
};
