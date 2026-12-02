const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const { defaultLocationForItem, allowedLocationsForItem } = require("./pane-item-locations");

const DOCK_LOCATIONS = ["left", "right", "bottom"];

module.exports = class DefaultDockItems {
  #registrations = new Set();
  #prepared = false;
  #applied = false;
  #generation = 0;
  #restoreLocations = null;
  #isAlive;
  #getDock;
  #isItemOpen;
  #openItem;
  #notifications;

  constructor({ isAlive, getDock, isItemOpen, openItem, notifications }) {
    this.#isAlive = isAlive;
    this.#getDock = getDock;
    this.#isItemOpen = isItemOpen;
    this.#openItem = openItem;
    this.#notifications = notifications;
  }

  add(getItem, placement) {
    if (typeof getItem !== "function") throw new TypeError("Expected a dock item factory");
    if (!this.#isAlive() || this.#prepared) return new Disposable();
    const registration = { getItem, placement, controller: new AbortController() };
    this.#registrations.add(registration);
    return new Disposable(() => {
      this.#registrations.delete(registration);
      registration.controller.abort();
    });
  }

  // Package bootstraps are synchronous. Reserve new default docks before
  // awaiting their resources so the first center frame has its final width.
  prepare({ hasProject, hasOpenFiles, hasPaneItemTransfer } = {}) {
    if (this.#prepared || !this.#isAlive()) return;
    this.#prepared = true;
    const generation = this.#generation;
    const savedLocations = new Set(this.#restoreLocations);
    // Launch intent stays empty even when a package opens its welcome page
    // during activation. Requested files may not have arrived in center yet.
    const projectOrEmpty = hasProject || (!hasOpenFiles && !hasPaneItemTransfer);
    const isEligible = (item) => {
      const visibility = item.getDefaultVisibility?.();
      if (visibility == null || visibility === false || visibility === "manual") return false;
      if (visibility !== "visible" && visibility !== "project-or-empty")
        throw new TypeError(`Unknown default dock visibility: ${visibility}`);
      return visibility === "visible" || projectOrEmpty;
    };
    const availableDockFor = (item, isCurrent) => {
      const preferredLocation = defaultLocationForItem(item);
      const allowedLocations = allowedLocationsForItem(item);
      const location = allowedLocations.includes(preferredLocation)
        ? preferredLocation
        : allowedLocations[0];
      if (!DOCK_LOCATIONS.includes(location))
        throw new TypeError("Default dock items must open in a dock");
      const dock = this.#getDock(location);
      if (
        isCurrent() &&
        !savedLocations.has(location) &&
        dock.getPaneItems().length === 0 &&
        !dock.isVisible()
      ) {
        return dock;
      }
    };
    for (const registration of [...this.#registrations]) {
      const isCurrent = () => this.#isCurrent(registration, generation);
      try {
        if (!isCurrent() || DOCK_LOCATIONS.every((location) => savedLocations.has(location)))
          continue;
        const { placement } = registration;
        if (placement && (!isEligible(placement) || !availableDockFor(placement, isCurrent)))
          continue;
        const item = registration.getItem();
        if (!isCurrent() || !item || item.isDestroyed?.()) continue;
        if (typeof item.then === "function")
          throw new TypeError("Default dock item factories must return synchronously");
        if (!isEligible(item)) continue;
        const uri = item.getURI?.();
        if (this.#isItemOpen(item, uri)) continue;
        const dock = availableDockFor(item, isCurrent);
        if (!dock) continue;
        const previousSize = dock.state.size;
        dock.reserveSpaceForItem(item);
        registration.item = item;
        registration.dock = dock;
        // A user opening another item or changing visibility while resources
        // or the default opening are pending takes precedence over the default.
        const presentation = new CompositeDisposable(
          dock.onDidChangeVisible(() => registration.controller.abort()),
          dock.onDidAddPaneItem(({ item: added }) => {
            if (added !== item) registration.controller.abort();
          }),
        );
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          presentation.dispose();
          registration.controller.signal.removeEventListener("abort", release);
          if (!dock.destroyed) {
            dock.setState({
              defaultItemLoading: null,
              ...(dock.getPaneItems().length === 0 ? { visible: false, size: previousSize } : {}),
            });
          }
        };
        registration.release = release;
        registration.controller.signal.addEventListener("abort", release, { once: true });
        if (!isCurrent()) release();
      } catch (error) {
        if (isCurrent()) this.#reportError(error);
      }
    }
  }

  // Only the content waits for deserialization. Geometry was already reserved
  // synchronously, and explicit user choices keep priority throughout startup.
  async open(context) {
    if (this.#applied || !this.#isAlive()) return;
    this.prepare(context);
    this.#applied = true;
    const generation = this.#generation;
    for (const registration of [...this.#registrations]) {
      const { item, dock, controller } = registration;
      const isCurrent = () => this.#isCurrent(registration, generation);
      try {
        if (!isCurrent() || !item || item.isDestroyed?.()) continue;
        const uri = item.getURI?.();
        if (this.#isItemOpen(item, uri)) continue;
        if (dock.destroyed || this.#getDock(dock.getLocation()) !== dock) continue;
        if (dock.getPaneItems().length > 0) continue;
        await this.#openItem(item, {
          searchAllPanes: true,
          activatePane: false,
          activateItem: false,
          signal: controller.signal,
        });
      } catch (error) {
        if (isCurrent()) this.#reportError(error);
      } finally {
        registration.release?.();
        this.#registrations.delete(registration);
      }
    }
  }

  #isCurrent(registration, generation) {
    return (
      this.#isAlive() &&
      generation === this.#generation &&
      this.#registrations.has(registration) &&
      !registration.controller.signal.aborted
    );
  }

  #reportError(error) {
    this.#notifications.addError("Unable to open default dock item", {
      detail: error.message,
      stack: error.stack,
    });
  }

  reset() {
    this.#generation++;
    this.clear();
    this.#prepared = false;
    this.#applied = false;
  }

  clear() {
    for (const registration of this.#registrations) registration.controller.abort();
    this.#registrations.clear();
    this.#restoreLocations = null;
  }

  // Apply only the saved dock shell before package activation: its size and
  // place in the workspace are visible immediately, while its pane contents
  // remain hidden until deserialization selects the final active item.
  beginRestore(state) {
    this.endRestore();
    this.#restoreLocations = [];
    if (!state?.paneContainers) return;

    for (const location of DOCK_LOCATIONS) {
      const dockState = state.paneContainers[location];
      if (!dockState) continue;
      this.#getDock(location).beginInitialRestore(dockState);
      this.#restoreLocations.push(location);
    }
  }

  endRestore() {
    if (!this.#restoreLocations) return;
    for (const location of this.#restoreLocations) {
      this.#getDock(location).endInitialRestore();
    }
    this.#restoreLocations = null;
  }
};
