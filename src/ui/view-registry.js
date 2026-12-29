const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const {
  setTimeout: scheduleBackgroundUpdate,
  clearTimeout: cancelBackgroundUpdate,
} = require("node:timers");
const AnimationFrame = require("./animation-frame");
const { captureLifecycleError, throwLifecycleErrors } = require("../base/lifecycle-errors");

const AnyConstructor = Symbol("any-constructor");

function* connectedAdditions(records) {
  for (const record of records) {
    for (const node of record.addedNodes) {
      if (node.nodeType === 1 && node.isConnected) yield node;
    }
  }
}

const backgroundFrameOwner = {
  requestAnimationFrame: (callback) => scheduleBackgroundUpdate(callback, 16),
  cancelAnimationFrame: cancelBackgroundUpdate,
};

/**
 * @public
 * @status essential
 *
 * `ViewRegistry` handles the association between model and view
 * types in Lumine. We call this association a View Provider. As in, for a given
 * model, this class can provide a view via {@link #getView}, as long as the
 * model/view association was registered via {@link #addViewProvider}
 *
 * If you're adding your own kind of pane item, a good strategy for all but the
 * simplest items is to separate the model and the view. The model handles
 * application logic and is the primary point of API interaction. The view
 * just handles presentation.
 *
 * Note: Models can be any object, but must implement a `getTitle()` function
 * if they are to be displayed in a {@link Pane}
 *
 * View providers inform the workspace how your model objects should be
 * presented in the DOM. A view provider must always return a DOM node, which
 * makes [HTML 5 custom elements](http://www.html5rocks.com/en/tutorials/webcomponents/customelements/)
 * an ideal tool for implementing views in Lumine.
 *
 * You can access the `ViewRegistry` object via `lumine.views`.
 */
module.exports = class ViewRegistry {
  #participantGeneration = null;
  #boundCounts;
  #pendingPaintWork = new Set();
  #documentFrame = new AnimationFrame();
  #documentPresentation = null;
  #documentReaders = new Set();
  #documentWriters = new Set();
  #nextDocumentUpdate = null;
  #updatingDocument = false;

  constructor(lumineEnvironment) {
    this.performDocumentUpdate = this.performDocumentUpdate.bind(this);
    this.lumineEnvironment = lumineEnvironment;
    this.clear();
  }

  clear() {
    for (const observer of this.participantObservers?.values() ?? []) observer.disconnect();
    this.views = new WeakMap();
    this.paneItemDocuments = new WeakMap();
    this.windowParticipants = new Map();
    this.#participantGeneration = {};
    this.participantDocuments = new WeakMap();
    this.#boundCounts = new WeakMap();
    this.participantObservers = new Map();
    this.retiredPresentationWindows = new WeakSet();
    this.providers = [];
    this.clearDocumentRequests();
  }

  /** @private Rebind presentation-only listeners after initial mounting or DOM adoption. */
  didAttachPaneItem(item, pane, element) {
    const documents = this.paneItemDocuments;
    const document = element.ownerDocument;
    const previous = documents.get(item);
    if (previous === document) return;
    const window = pane.getContainer()?.getWindow();
    if (!window || window.getDocument() !== document) return;
    // A hook can activate another tab and return here before the first
    // attachment completes. Claim this document before invoking the hook.
    documents.set(item, document);
    try {
      const result = item.didAttachToWindow?.({ window, document });
      if (result?.then)
        throw new TypeError("didAttachToWindow must bind presentation listeners synchronously.");
    } catch (error) {
      if (documents.get(item) === document) {
        if (previous) documents.set(item, previous);
        else documents.delete(item);
      }
      throw error;
    }
    if (
      documents !== this.paneItemDocuments ||
      document !== element.ownerDocument ||
      !this.#mayNeedBindings(document, [element])
    )
      return;
    for (const [root, participant] of this.windowParticipants)
      if (root === element || element.contains(root))
        this.bindWindowParticipant(root, participant, window);
  }

  /**
   * @public
   * @status public
   *
   * Register a presentation component that needs state preparation across documents.
   * Disposing its registration allows the same DOM root to be registered again.
   * @param {Element} root - The component's DOM root within a pane item.
   * @param {Object} participant - prepareWindowChange, didAttachToWindow, didChangeWindow and cancelWindowChange callbacks.
   * @returns {Disposable} Removes this component's lifecycle participation.
   * @category Window Participants
   */
  addWindowParticipant(root, participant) {
    if (this.windowParticipants.has(root))
      throw new Error("The presentation component is already registered.");
    const generation = this.#participantGeneration;
    this.windowParticipants.set(root, participant);
    this.participantDocuments.delete(root);
    const unregister = () => {
      // clear() starts a new generation, even when it reuses this root and participant.
      if (this.#participantGeneration !== generation) return;
      if (this.windowParticipants.get(root) !== participant) return;
      this.windowParticipants.delete(root);
      this.#setParticipantDocument(root, null);
    };
    try {
      this.attachPresentationDocument(root.ownerDocument);
      if (root.isConnected) {
        const window = this.lumineEnvironment.workspace.getWindowForElement(root);
        if (window) this.bindWindowParticipant(root, participant, window);
      }
    } catch (error) {
      unregister();
      throw error;
    }
    return new Disposable(unregister);
  }

  /** @private Rebind embedded components created or adopted after their pane first mounted. */
  attachPresentationDocument(document) {
    if (this.participantObservers.has(document)) return new Disposable();
    const refresh = (records) => {
      // Editing text and scrolling a list also produce child-list mutations.
      // Already bound components need no work unless their document changes.
      if (!this.#mayNeedBindings(document, connectedAdditions(records))) return;
      const workspace = this.lumineEnvironment?.workspace;
      if (!workspace || workspace.isAlive?.() === false) return;
      const window = workspace.getWindows().find((window) => window.getDocument() === document);
      if (!window) return;
      for (const [root, participant] of this.windowParticipants)
        if (root.isConnected && root.ownerDocument === document)
          this.bindWindowParticipant(root, participant, window);
    };
    const observer = new document.defaultView.MutationObserver(refresh);
    observer.observe(document.body, { childList: true, subtree: true });
    this.participantObservers.set(document, observer);
    return new Disposable(() => {
      observer.disconnect();
      if (this.participantObservers.get(document) === observer)
        this.participantObservers.delete(document);
    });
  }

  #mayNeedBindings(document, additions) {
    let remaining = this.windowParticipants.size;
    if (remaining === (this.#boundCounts.get(document) ?? 0)) return false;
    // A second window or a detached participant keeps the fast count open.
    // Inspect small insertions first. For large ones fall back to the normal
    // registration-order pass instead of walking an entire document.
    for (const root of additions) {
      if (root.ownerDocument !== document) continue;
      const walker = root.firstElementChild
        ? document.createTreeWalker(root, document.defaultView.NodeFilter.SHOW_ELEMENT)
        : null;
      for (let node = root; node; node = walker?.nextNode()) {
        if (--remaining < 0 || node.shadowRoot) return true;
        if (this.windowParticipants.has(node) && this.participantDocuments.get(node) !== document)
          return true;
      }
    }
    return false;
  }

  #setParticipantDocument(root, document) {
    const previous = this.participantDocuments.get(root);
    if (previous) this.#boundCounts.set(previous, this.#boundCounts.get(previous) - 1);
    if (document) {
      this.participantDocuments.set(root, document);
      this.#boundCounts.set(document, (this.#boundCounts.get(document) ?? 0) + 1);
    } else {
      this.participantDocuments.delete(root);
    }
  }

  bindWindowParticipant(root, participant, window) {
    const document = root.ownerDocument;
    if (this.participantDocuments.get(root) === document) return;
    const registrations = this.windowParticipants;
    participant.didAttachToWindow?.({ window, document });
    if (
      registrations === this.windowParticipants &&
      registrations.get(root) === participant &&
      root.ownerDocument === document
    ) {
      this.#setParticipantDocument(root, document);
    }
  }

  /** @private Capture an item and its registered embedded presentation components together. */
  async preparePaneItemWindowChange(item, context) {
    const view = this.getView(item);
    const entries = new Set([
      item,
      ...[...this.windowParticipants]
        .filter(([root]) => root === view || view.contains(root))
        .map(([, participant]) => participant),
    ]);
    const states = [];
    const {
      awaitLifecycleCleanup,
      captureLifecycleError,
      throwLifecycleErrors,
    } = require("../base/lifecycle-errors");
    try {
      for (const participant of entries) {
        try {
          states.push({ participant, state: await participant.prepareWindowChange?.(context) });
        } catch (error) {
          if (!context.sourceUnavailable) throw error;
          context.onRecoveryError?.(error);
          states.push({ participant, skip: true });
        }
      }
    } catch (error) {
      const errors = [error];
      for (const { participant, state } of states) {
        await awaitLifecycleCleanup(errors, () =>
          participant.cancelWindowChange?.({ ...context, state }),
        );
        captureLifecycleError(errors, () => {
          if (typeof state?.dispose === "function") state.dispose();
        });
      }
      throwLifecycleErrors(errors, "Unable to prepare the pane item's presentation components.");
    }
    return {
      async didChange(context) {
        const errors = [];
        for (const { participant, state, skip } of states) {
          if (skip) continue;
          if (context.rollback)
            await awaitLifecycleCleanup(errors, () =>
              participant.didChangeWindow?.({ ...context, state }),
            );
          else await participant.didChangeWindow?.({ ...context, state });
        }
        throwLifecycleErrors(errors, "Unable to restore the pane item's presentation components.");
      },
      async cancel() {
        const errors = [];
        for (const { participant, state } of states)
          await awaitLifecycleCleanup(errors, () =>
            participant.cancelWindowChange?.({ ...context, state }),
          );
        throwLifecycleErrors(errors, "Unable to cancel the presentation preparations.");
      },
      dispose() {
        const errors = [];
        for (const { state } of states)
          captureLifecycleError(errors, () => {
            if (typeof state?.dispose === "function") state.dispose();
          });
        throwLifecycleErrors(errors, "Unable to release the presentation preparations.");
      },
    };
  }

  /**
   * @category Views
   */

  /**
   * @public
   * @status extended
   *
   * Create a dock item's initial loading view. Keep it mounted until the first
   * complete result, empty state, or action is available.
   * @param {Object} options
   * @param {String} options.message - A description of the current operation.
   * @param {String} [options.icon] - The semantic icon name used by the item.
   * @returns {HTMLElement} An accessible status with an indeterminate indicator.
   */
  createDockLoadingView({ icon = "dashboard", message }) {
    const document = this.lumineEnvironment.document ?? globalThis.document;
    const status = document.createElement("div");
    status.className = "dock-loading";
    status.setAttribute("role", "status");

    const mark = document.createElement("span");
    mark.className = "dock-loading-icon";
    mark.setAttribute("aria-hidden", "true");
    const glyph = document.createElement("span");
    glyph.className = "icon";
    this.lumineEnvironment.icons.applyTo(glyph, { name: icon || "dashboard" }, { live: false });
    mark.append(glyph);

    const label = document.createElement("span");
    label.textContent = message;
    status.append(mark, label);
    return status;
  }

  /**
   * @public
   * @status essential
   *
   * Register a factory that creates DOM views for model objects.
   *
   * ## Examples
   *
   * ```js
   * class Message {
   *   constructor(text) { this.text = text; }
   * }
   * const subscription = lumine.views.addViewProvider(Message, (model) => {
   *   const element = document.createElement('div');
   *   element.textContent = model.text;
   *   return element;
   * });
   * const view = lumine.views.getView(new Message('Hello'));
   * ```
   *
   * @param {Function} [modelConstructor] - Constructor `Function` for your model. If a constructor is given, the `createView` function will only be used for model objects inheriting from that constructor. Otherwise, it will be called for any object.
   * @param {Function} createView - Factory `Function` that is passed an instance of your model and must return a DOM element or `undefined`. If it returns `undefined`, then the registry will continue to search for other view providers.
   * @returns {Disposable} Dispose to remove the added provider.
   */
  addViewProvider(modelConstructor, createView) {
    let provider;
    if (arguments.length === 1) {
      switch (typeof modelConstructor) {
        case "function":
          provider = {
            createView: modelConstructor,
            modelConstructor: AnyConstructor,
          };
          break;
        default:
          throw new TypeError("Arguments to addViewProvider must be functions");
      }
    } else {
      provider = { modelConstructor, createView };
    }

    this.providers.push(provider);
    return new Disposable(() => {
      this.providers = this.providers.filter((p) => p !== provider);
    });
  }

  getViewProviderCount() {
    return this.providers.length;
  }

  /**
   * @public
   * @status essential
   *
   * Get the view associated with an object in the workspace.
   *
   * If you're just *using* the workspace, you shouldn't need to access the view
   * layer, but view layer access may be necessary if you want to perform DOM
   * manipulation that isn't supported via the model API.
   *
   * ## View Resolution Algorithm
   *
   * The view associated with the object is resolved using the following
   * sequence
   *
   *  1. Is the object an instance of `HTMLElement`? If true, return the object.
   *  2. Does the object have a method named `getElement` that returns an
   *     instance of `HTMLElement`? If true, return that value.
   *  3. Does the object have a property named `element` with a value which is
   *     an instance of `HTMLElement`? If true, return the property value.
   *  4. Is the object a jQuery object, indicated by the presence of a `jquery`
   *     property? If true, return the root DOM element (i.e. `object[0]`).
   *  5. Has a view provider been registered for the object? If true, use the
   *     provider to create a view associated with the object, and return the
   *     view.
   *
   * If no associated view is returned by the sequence an error is thrown.
   *
   * @param {Object|Element|null|undefined} object - A model or DOM element whose view is requested.
   * @returns {Element|undefined} The DOM element, or `undefined` for a null or undefined input.
   */
  getView(object) {
    if (object == null) {
      return;
    }

    let view = this.views.get(object);
    if (!view) {
      view = this.createView(object);
      this.views.set(object, view);
    }
    return view;
  }

  /** @private A root layout surface can outlive the axis it just presented. */
  releaseView(object, expected) {
    if (this.views.get(object) === expected) this.views.delete(object);
  }

  createView(object) {
    if (object?.nodeType === 1 && object.ownerDocument) {
      return object;
    }

    let element;
    if (object && typeof object.getElement === "function") {
      element = object.getElement();
      if (element?.nodeType === 1 && element.ownerDocument) {
        return element;
      }
    }

    if (object?.element?.nodeType === 1 && object.element.ownerDocument) {
      return object.element;
    }

    if (object && object.jquery) {
      return object[0];
    }

    for (let provider of this.providers) {
      if (provider.modelConstructor === AnyConstructor) {
        element = provider.createView(object, this.lumineEnvironment);
        if (element) {
          return element;
        }
        continue;
      }

      if (object instanceof provider.modelConstructor) {
        element = provider.createView && provider.createView(object, this.lumineEnvironment);
        if (element) {
          return element;
        }

        let ViewConstructor = provider.viewConstructor;
        if (ViewConstructor) {
          element = new ViewConstructor();
          if (element.initialize) {
            element.initialize(object);
          } else if (element.setModel) {
            element.setModel(object);
          }
          return element;
        }
      }
    }

    if (object && object.getViewClass) {
      let ViewConstructor = object.getViewClass();
      if (ViewConstructor) {
        const view = new ViewConstructor(object);
        return view[0];
      }
    }

    throw new Error(
      `Can't create a view for ${
        object.constructor.name
      } instance. Please register a view provider.`,
    );
  }

  updateDocument(fn) {
    return this.#enqueueDocumentWork(this.#documentWriters, fn);
  }

  /**
   * @public
   * @status extended
   *
   * Defer work until the shared presentation scheduler has had a frame
   * opportunity. Use this after mounting a lightweight loading view. The
   * background scheduler still advances when every presentation is hidden.
   * @param {Function} callback - Work to run after the paint opportunity.
   * @returns {Disposable} Cancels the callback before it begins.
   * @category Views
   */
  afterNextPaint(callback) {
    const pending = new CompositeDisposable(
      new Disposable(() => this.#pendingPaintWork.delete(pending)),
    );
    const enqueue = (work) => {
      if (pending.disposed) return;
      try {
        pending.add(this.updateDocument(work));
      } catch (error) {
        pending.dispose();
        throw error;
      }
    };
    const afterWrites = () => {
      // Let the document cycle finish before running expensive renderer setup.
      const timeout = scheduleBackgroundUpdate(() => {
        if (pending.disposed) return;
        pending.dispose();
        callback();
      }, 0);
      pending.add(new Disposable(() => cancelBackgroundUpdate(timeout)));
    };
    this.#pendingPaintWork.add(pending);
    // New writes drain in this cycle. Start the second one from a microtask.
    enqueue(() => queueMicrotask(() => enqueue(afterWrites)));
    return pending;
  }

  readDocument(fn) {
    return this.#enqueueDocumentWork(this.#documentReaders, fn);
  }

  #enqueueDocumentWork(queue, callback) {
    const request = { callback };
    queue.add(request);
    try {
      this.requestDocumentUpdate();
    } catch (error) {
      // No disposable will reach the caller. A later frame must not run this work.
      queue.delete(request);
      throw error;
    }
    return new Disposable(() => queue.delete(request));
  }

  getNextUpdatePromise() {
    return (this.#nextDocumentUpdate ??= Promise.withResolvers()).promise;
  }

  clearDocumentRequests() {
    this.#documentReaders.clear();
    this.#documentWriters.clear();
    this.#documentReaders = new Set();
    this.#documentWriters = new Set();
    for (const pending of this.#pendingPaintWork) pending.dispose();
    // Reset ends the old wait without carrying it into the next document cycle.
    this.#nextDocumentUpdate?.resolve();
    this.#nextDocumentUpdate = null;
    this.#cancelDocumentUpdate();
  }

  requestDocumentUpdate() {
    if (!this.#updatingDocument && !this.#documentFrame.pending)
      this.#scheduleDocumentUpdate(this.#chooseAnimationFrameWindow());
  }

  #chooseAnimationFrameWindow() {
    const workspace = this.lumineEnvironment?.workspace;
    const presentations =
      workspace
        ?.getWindows?.()
        .map((window) => window.getDOMWindow?.())
        .filter(Boolean) ?? [];
    const focused = workspace?.getFocusedWindow?.()?.getDOMWindow?.();
    const candidates = [
      presentations.includes(focused) ? focused : null,
      this.preferredAnimationFrameWindow,
      ...presentations,
      this.lumineEnvironment?.document?.defaultView,
    ];
    if (!presentations.length) candidates.push(globalThis.window);
    return (
      candidates.find(
        (window) =>
          window &&
          !window.closed &&
          !this.retiredPresentationWindows.has(window) &&
          window.document &&
          typeof window.requestAnimationFrame === "function" &&
          typeof window.cancelAnimationFrame === "function" &&
          window.document.visibilityState !== "hidden",
      ) ?? null
    );
  }

  #scheduleDocumentUpdate(window) {
    if (window) {
      const { document } = window;
      const removeWindowListener = window.removeEventListener?.bind(window);
      const moveFrame = (event) => {
        if (this.#documentPresentation !== presentation) return;
        if (event.type === "pagehide") this.retiredPresentationWindows.add(window);
        else if (document.visibilityState !== "hidden") return;
        this.#cancelDocumentUpdate();
        this.requestDocumentUpdate();
      };
      const presentation = {
        window,
        document,
        release() {
          document.removeEventListener?.("visibilitychange", moveFrame);
          removeWindowListener?.("pagehide", moveFrame);
        },
      };
      this.#documentPresentation = presentation;
      document.addEventListener?.("visibilitychange", moveFrame);
      window.addEventListener?.("pagehide", moveFrame);
    }
    try {
      this.#documentFrame.schedule(window ?? backgroundFrameOwner, this.performDocumentUpdate);
    } catch (error) {
      this.#releaseDocumentPresentation();
      throw error;
    }
  }

  #releaseDocumentPresentation() {
    const presentation = this.#documentPresentation;
    this.#documentPresentation = null;
    presentation?.release();
  }

  #cancelDocumentUpdate() {
    try {
      this.#releaseDocumentPresentation();
    } finally {
      this.#documentFrame.cancel();
    }
  }

  /** @private Keep active auxiliary presentation independent of an occluded opener. */
  setAnimationFrameWindow(domWindow) {
    this.preferredAnimationFrameWindow = domWindow;
    if (this.#documentFrame.pending) {
      const window = this.#chooseAnimationFrameWindow();
      const presentation = this.#documentPresentation;
      if (window === (presentation?.window ?? null) && window?.document === presentation?.document)
        return;
      this.#cancelDocumentUpdate();
      this.#scheduleDocumentUpdate(window);
    }
  }

  #drainDocumentWork(queue, failures) {
    for (const request of queue) {
      queue.delete(request);
      captureLifecycleError(failures, request.callback);
    }
  }

  performDocumentUpdate() {
    if (this.#updatingDocument) return;
    this.#updatingDocument = true;
    const waiter = this.#nextDocumentUpdate;
    this.#nextDocumentUpdate = null;
    const readers = this.#documentReaders;
    const writers = this.#documentWriters;
    // The frame promise is shared by independent components. Finish their
    // writes and reads before settling it, even when a sibling fails.
    const failures = [];
    try {
      this.#cancelDocumentUpdate();
      this.#drainDocumentWork(writers, failures);
      this.#drainDocumentWork(readers, failures);
      this.#drainDocumentWork(writers, failures);
    } finally {
      this.#updatingDocument = false;
      waiter?.resolve();
      if (this.#documentReaders.size || this.#documentWriters.size || this.#nextDocumentUpdate)
        captureLifecycleError(failures, () => this.requestDocumentUpdate());
    }
    throwLifecycleErrors(failures, "Document update failed");
  }
};
