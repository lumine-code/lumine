const path = require("path");
const { fileURLToPath } = require("url");
const { Disposable } = require("@lumine-code/event-kit");
const fs = require("@lumine-code/fs-plus");

const PATH_KINDS = ["file", "directory"];
const OPEN_DESTINATIONS = ["current", "new-window", "detached-window"];

function isPathURI(uri) {
  if (typeof uri !== "string" || !uri) return false;
  if (path.isAbsolute(uri)) return true;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(uri)?.[1].toLowerCase();
  return !scheme || scheme === "file";
}

function pathOpenerPredicate(callback, uri, options) {
  const result = callback(uri, options);
  if (typeof result !== "boolean") {
    throw new TypeError("Path opener predicates must return a boolean synchronously");
  }
  return result;
}

function normalizePathOpening(uri, options = {}) {
  if (typeof uri === "string" && /^file:/i.test(uri)) {
    const url = new URL(uri);
    if (url.hash && options.uriFragment == null) options = { ...options, uriFragment: url.hash };
    uri = fileURLToPath(url);
  }
  return { uri, options };
}

class PathOpenerRegistry {
  #project;
  #isItemOpen;
  #getItemURI;
  #textOpener;
  #projectOpener;
  #pathOpeners = [];
  #items = new WeakMap();
  #resolutionListeners = new Set();

  constructor({ project, isTextEditor, isItemOpen, getItemURI }) {
    this.#project = project;
    this.#isItemOpen = isItemOpen;
    this.#getItemURI = getItemURI;
    this.openers = [];
    this.openerReuseCapabilities = new Map();
    this.#textOpener = {
      id: "text-editor",
      label: "Text Editor",
      pathKinds: ["file"],
      destinations: [...OPEN_DESTINATIONS],
      handlesItem: isTextEditor,
    };
    this.#projectOpener = {
      id: "project-folder",
      label: "Project Root",
      pathKinds: ["directory"],
      destinations: ["current", "new-window"],
      opener: async (uri) => {
        await project.setState([uri]);
        return "";
      },
    };
  }

  reset() {
    this.openers = [];
    this.openerReuseCapabilities.clear();
    this.#pathOpeners = [];
    this.clearResolutionListeners();
    this.#items = new WeakMap();
  }

  clearResolutionListeners() {
    this.#resolutionListeners.clear();
  }

  callbacksFor(pathOpener) {
    return pathOpener === this.#textOpener ? [] : [pathOpener.opener];
  }

  canOpenAsText(pathOpener) {
    return !pathOpener || pathOpener === this.#textOpener;
  }

  addOpener(opener, options = {}) {
    if (options.canReusePendingItem && typeof options.reusePendingItem !== "function") {
      throw new TypeError("A reusable opener must provide reusePendingItem");
    }
    this.openers.push(opener);
    this.openerReuseCapabilities.set(opener, options);
    return new Disposable(() => {
      const index = this.openers.indexOf(opener);
      if (index >= 0) this.openers.splice(index, 1);
      this.openerReuseCapabilities.delete(opener);
    });
  }

  onWillResolvePathOpeners(callback) {
    if (typeof callback !== "function")
      throw new TypeError("A path opener resolution callback must be a function");
    const listener = { callback, invoking: false };
    this.#resolutionListeners.add(listener);
    return new Disposable(() => this.#resolutionListeners.delete(listener));
  }

  // Discover package openers before checking availability or resolving a named opener.
  #preparePathOpeners(uri, options) {
    for (const listener of [...this.#resolutionListeners]) {
      if (listener.invoking || !this.#resolutionListeners.has(listener)) continue;
      listener.invoking = true;
      try {
        const result = listener.callback({ uri, options });
        if (result && typeof result.then === "function")
          throw new TypeError("Path opener resolution callbacks must finish synchronously");
      } finally {
        listener.invoking = false;
      }
    }
  }

  addPathOpener(descriptor) {
    if (
      !descriptor ||
      typeof descriptor.id !== "string" ||
      !descriptor.id ||
      typeof descriptor.label !== "string" ||
      !descriptor.label ||
      typeof descriptor.canOpen !== "function" ||
      typeof descriptor.open !== "function"
    ) {
      throw new TypeError("A path opener requires id, label, canOpen and open");
    }
    if (
      descriptor.id === this.#textOpener.id ||
      descriptor.id === this.#projectOpener.id ||
      this.#pathOpeners.some((entry) => entry.id === descriptor.id)
    ) {
      throw new Error(`A path opener with ID '${descriptor.id}' is already registered`);
    }
    for (const key of [
      "isDefaultEligible",
      "handlesItem",
      "canReusePendingItem",
      "reusePendingItem",
    ]) {
      if (descriptor[key] != null && typeof descriptor[key] !== "function") {
        throw new TypeError(`Path opener ${key} must be a function`);
      }
    }
    for (const key of ["description", "defaultRole", "fallbackFor"]) {
      if (
        descriptor[key] != null &&
        (typeof descriptor[key] !== "string" || !descriptor[key].trim())
      ) {
        throw new TypeError(`Path opener ${key} must be a non-empty string`);
      }
    }
    if (descriptor.defaultRole && descriptor.fallbackFor) {
      throw new TypeError("A path opener can declare either defaultRole or fallbackFor");
    }
    if (descriptor.presentsItem != null && typeof descriptor.presentsItem !== "boolean")
      throw new TypeError("Path opener presentsItem must be a boolean");
    if (
      descriptor.presentsItem &&
      (descriptor.sideEffect ||
        descriptor.handlesItem ||
        descriptor.canReusePendingItem ||
        descriptor.reusePendingItem)
    )
      throw new TypeError(
        "An opener that presents its own item cannot declare side effects or item reuse",
      );
    const pathKinds = descriptor.pathKinds ?? ["file"];
    const destinations = descriptor.destinations ?? OPEN_DESTINATIONS;
    for (const [key, values, allowed] of [
      ["pathKinds", pathKinds, PATH_KINDS],
      ["destinations", destinations, OPEN_DESTINATIONS],
    ]) {
      if (
        !Array.isArray(values) ||
        values.length === 0 ||
        values.some((value) => !allowed.includes(value)) ||
        new Set(values).size !== values.length
      ) {
        throw new TypeError(`Path opener ${key} must list supported values without duplicates`);
      }
    }
    if (!destinations.includes("current")) {
      throw new TypeError("Path openers must support the current destination");
    }
    const record = { ...descriptor, pathKinds: [...pathKinds], destinations: [...destinations] };
    const remember = (item) => {
      if (!this.#pathOpeners.includes(record)) {
        if (item && typeof item === "object" && !this.#isItemOpen(item)) item.destroy?.();
        return;
      }
      // A delegated open belongs to the actual file's registration.
      if (!record.presentsItem && item && typeof item === "object") this.#items.set(item, record);
      return item;
    };
    record.opener = (uri, options = {}) => {
      if (!this.#pathOpeners.includes(record) || !isPathURI(uri)) return;
      const predicateOptions = this.#pathOpenerOptions(uri, options);
      if (!this.#pathOpenerAvailable(record, uri, predicateOptions)) return;
      if (options.opener !== record.id) {
        if (!this.#isDefaultEligible(record, uri, predicateOptions)) return;
        if (
          this.#hasPreferredDefault(
            record,
            this.#pathOpeners,
            (entry) =>
              this.#pathOpenerAvailable(entry, uri, predicateOptions) &&
              this.#isDefaultEligible(entry, uri, predicateOptions),
          )
        )
          return;
      }
      const item = record.open(uri, options);
      return item?.then ? item.then(remember) : remember(item);
    };
    const registration = this.addOpener(record.opener, record);
    this.#pathOpeners.push(record);
    return new Disposable(() => {
      registration.dispose();
      const index = this.#pathOpeners.indexOf(record);
      if (index !== -1) this.#pathOpeners.splice(index, 1);
    });
  }

  getAvailablePathOpeners(uri, options = {}) {
    ({ uri, options } = normalizePathOpening(this.#project.resolvePath(uri), options));
    if (!uri || !isPathURI(uri)) return [];
    options = this.#pathOpenerOptions(uri, options);
    this.#preparePathOpeners(uri, options);
    const available = this.#pathOpeners.filter((entry) =>
      this.#pathOpenerAvailable(entry, uri, options),
    );
    const defaultOpener = this.#defaultPathOpener(available, uri, options);
    const fallback = this.#builtinPathOpener(uri, options);
    return [defaultOpener, ...available, fallback]
      .filter((entry, index, entries) => entries.indexOf(entry) === index)
      .map(({ id, label, description, destinations, sideEffect }) => ({
        id,
        label,
        ...(description && { description }),
        isDefault: id === defaultOpener.id,
        destinations: [...destinations],
        ...(sideEffect === true ? { sideEffect } : {}),
      }));
  }

  pathKind(uri, options = {}) {
    if (options.pathKind != null) {
      if (!PATH_KINDS.includes(options.pathKind)) {
        throw new TypeError("A path kind must be 'file' or 'directory'");
      }
      return options.pathKind;
    }
    return fs.isDirectorySync(uri) ? "directory" : "file";
  }

  #builtinPathOpener(uri, options) {
    return this.pathKind(uri, options) === "directory" ? this.#projectOpener : this.#textOpener;
  }

  #pathOpenerOptions(uri, options) {
    const pathKind = this.pathKind(uri, options);
    return options.pathKind == null ? { ...options, pathKind } : options;
  }

  #pathOpenerAvailable(entry, uri, options) {
    return (
      entry.pathKinds.includes(this.pathKind(uri, options)) &&
      (!entry.canOpen ||
        pathOpenerPredicate(entry.canOpen, uri, this.#pathOpenerOptions(uri, options)))
    );
  }

  #isDefaultEligible(entry, uri, options) {
    return !entry.isDefaultEligible || pathOpenerPredicate(entry.isDefaultEligible, uri, options);
  }

  #hasPreferredDefault(entry, candidates, isEligible) {
    return (
      entry.fallbackFor != null &&
      candidates.some(
        (candidate) => candidate.defaultRole === entry.fallbackFor && isEligible(candidate),
      )
    );
  }

  #defaultPathOpener(available, uri, options) {
    const eligibility = new Map();
    const isEligible = (entry) => {
      if (!eligibility.has(entry)) {
        eligibility.set(entry, this.#isDefaultEligible(entry, uri, options));
      }
      return eligibility.get(entry);
    };
    return (
      available.find(
        (entry) => isEligible(entry) && !this.#hasPreferredDefault(entry, available, isEligible),
      ) ?? this.#builtinPathOpener(uri, options)
    );
  }

  resolvePathOpener(uri, options = {}) {
    ({ uri, options } = normalizePathOpening(this.#project.resolvePath(uri), options));
    if (uri && isPathURI(uri)) {
      options = this.#pathOpenerOptions(uri, options);
      this.#preparePathOpeners(uri, options);
    }
    let entry;
    if (options.opener != null) {
      entry = [this.#textOpener, this.#projectOpener, ...this.#pathOpeners].find(
        (candidate) => candidate.id === options.opener,
      );
      if (!entry || !isPathURI(uri) || !this.#pathOpenerAvailable(entry, uri, options)) {
        throw new Error(`The '${options.opener}' opener is not available for this path`);
      }
    } else {
      if (!uri || !isPathURI(uri)) return null;
      const available = this.#pathOpeners.filter((candidate) =>
        this.#pathOpenerAvailable(candidate, uri, options),
      );
      entry = this.#defaultPathOpener(available, uri, options);
    }
    const destination = options.destination ?? "current";
    if (!entry.destinations.includes(destination)) {
      throw new Error(`The '${entry.id}' opener does not support the '${destination}' destination`);
    }
    return entry;
  }

  #matchesTarget(pane, item, uri, opener) {
    return (
      pane.hasItem(item) &&
      !item.isDestroyed?.() &&
      (this.#getItemURI(item) === uri || (opener && item.getPath?.() === uri))
    );
  }

  itemForPathOpener(pane, uri, opener, options = {}, candidates) {
    if (!pane) return;
    if (!opener && !candidates) return pane.itemForURI(uri);
    // The workspace supplies the ordered union of URI and path hits. A pane
    // outside that layout still owns its local items during restoration.
    for (const item of candidates ?? pane.getItems()) {
      if (!this.#matchesTarget(pane, item, uri, opener)) continue;
      if (!opener) return item;
      if (opener === this.#textOpener) {
        if (opener.handlesItem(item, uri, options)) return item;
        continue;
      }
      if (!this.#pathOpeners.includes(opener)) return;
      if (!opener.handlesItem) {
        if (this.#items.get(item) === opener) return item;
        continue;
      }
      // Package code may synchronously close or retarget the candidate.
      if (!opener.handlesItem(item, uri, options)) continue;
      if (!this.#pathOpeners.includes(opener)) return;
      if (this.#matchesTarget(pane, item, uri, opener)) return item;
    }
  }
}

module.exports = { PathOpenerRegistry, isPathURI, normalizePathOpening };
