const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { constant } = require("@lumine-code/underscore-plus");
const { setTimeout: waitForTask } = require("node:timers/promises");
const ViewRegistry = require("../../src/view-registry");

describe("ViewRegistry", () => {
  let registry = null;

  beforeEach(() => {
    registry = new ViewRegistry();
  });

  afterEach(() => {
    registry.clearDocumentRequests();
  });

  describe("::getView(object)", () => {
    describe("when passed a DOM node", () => {
      it("returns the given DOM node", () => {
        const node = document.createElement("div");
        assert.equal(registry.getView(node), node);
      });
    });

    describe("when passed an object with an element property", () => {
      it("returns the element property if it's an instance of HTMLElement", () => {
        class TestComponent {
          constructor() {
            this.element = document.createElement("div");
          }
        }

        const component = new TestComponent();
        assert.equal(registry.getView(component), component.element);
      });
    });

    describe("when passed an object with a getElement function", () => {
      it("returns the return value of getElement if it's an instance of HTMLElement", () => {
        class TestComponent {
          getElement() {
            if (this.myElement == null) {
              this.myElement = document.createElement("div");
            }
            return this.myElement;
          }
        }

        const component = new TestComponent();
        assert.equal(registry.getView(component), component.myElement);
      });
    });

    describe("when passed a model object", () => {
      describe("when a view provider is registered matching the object's constructor", () => {
        it("constructs a view element and assigns the model on it", () => {
          class TestModel {}

          class TestModelSubclass extends TestModel {}

          class TestView {
            initialize(model) {
              this.model = model;
              return this;
            }
          }

          const model = new TestModel();

          registry.addViewProvider(TestModel, (model) => new TestView().initialize(model));

          const view = registry.getView(model);
          assert.equal(view instanceof TestView, true);
          assert.equal(view.model, model);

          const subclassModel = new TestModelSubclass();
          const view2 = registry.getView(subclassModel);
          assert.equal(view2 instanceof TestView, true);
          assert.equal(view2.model, subclassModel);
        });
      });

      describe("when a view provider is registered generically, and works with the object", () => {
        it("constructs a view element and assigns the model on it", () => {
          registry.addViewProvider((model) => {
            if (model.a === "b") {
              const element = document.createElement("div");
              element.className = "test-element";
              return element;
            }
          });

          const view = registry.getView({ a: "b" });
          assert.equal(view.className, "test-element");

          assert.throws(() => registry.getView({ a: "c" }));
        });
      });

      describe("when no view provider is registered for the object's constructor", () => {
        it("throws an exception", () => {
          assert.throws(() => registry.getView({}));
        });
      });
    });
  });

  describe("::addViewProvider(providerSpec)", () => {
    it("returns a disposable that can be used to remove the provider", () => {
      class TestModel {}
      class TestView {
        initialize(model) {
          this.model = model;
          return this;
        }
      }

      const disposable = registry.addViewProvider(TestModel, (model) =>
        new TestView().initialize(model),
      );

      assert.equal(registry.getView(new TestModel()) instanceof TestView, true);
      disposable.dispose();
      assert.throws(() => registry.getView(new TestModel()));
    });
  });

  describe("::updateDocument(fn) and ::readDocument(fn)", () => {
    let frameRequests = null;

    beforeEach((t) => {
      frameRequests = [];
      t.mock.method(window, "requestAnimationFrame", (fn) => frameRequests.push(fn));
    });

    it("performs all pending writes before all pending reads on the next animation frame", () => {
      let events = [];

      registry.updateDocument(() => events.push("write 1"));
      registry.readDocument(() => events.push("read 1"));
      registry.readDocument(() => events.push("read 2"));
      registry.updateDocument(() => events.push("write 2"));

      assert.deepEqual(events, []);

      assert.equal(frameRequests.length, 1);
      frameRequests[0]();
      assert.deepEqual(events, ["write 1", "write 2", "read 1", "read 2"]);

      frameRequests = [];
      events = [];
      const disposable = registry.updateDocument(() => events.push("write 3"));
      registry.updateDocument(() => events.push("write 4"));
      registry.readDocument(() => events.push("read 3"));

      disposable.dispose();

      assert.equal(frameRequests.length, 1);
      frameRequests[0]();
      assert.deepEqual(events, ["write 4", "read 3"]);
    });

    it("performs writes requested from read callbacks in the same animation frame", () => {
      const events = [];

      registry.updateDocument(() => events.push("write 1"));
      registry.readDocument(() => {
        registry.updateDocument(() => events.push("write from read 1"));
        events.push("read 1");
      });
      registry.readDocument(() => {
        registry.updateDocument(() => events.push("write from read 2"));
        events.push("read 2");
      });
      registry.updateDocument(() => events.push("write 2"));

      assert.equal(frameRequests.length, 1);
      frameRequests[0]();
      assert.equal(frameRequests.length, 1);

      assert.deepEqual(events, [
        "write 1",
        "write 2",
        "read 1",
        "read 2",
        "write from read 1",
        "write from read 2",
      ]);
    });

    it("runs deferred work outside the document update after a frame opportunity", async (t) => {
      const callback = t.mock.fn();
      const readDocument = t.mock.fn();
      registry.afterNextPaint(callback);

      assert.equal(frameRequests.length, 1);
      frameRequests[0]();
      assert.equal(callback.mock.callCount(), 0);
      await Promise.resolve();

      assert.equal(frameRequests.length, 2);
      registry.readDocument(readDocument);
      frameRequests[1]();
      assert.equal(readDocument.mock.callCount(), 1);
      assert.equal(callback.mock.callCount(), 0);
      await waitForTask(0);
      assert.equal(callback.mock.callCount(), 1);
    });

    it("cancels work while it is waiting for the paint opportunity", async (t) => {
      const callback = t.mock.fn();
      const pending = registry.afterNextPaint(callback);

      frameRequests[0]();
      pending.dispose();
      await Promise.resolve();

      assert.equal(frameRequests.length, 1);
      assert.equal(callback.mock.callCount(), 0);
    });

    it("does not requeue paint work when document requests are cleared between cycles", async (t) => {
      const callback = t.mock.fn();
      registry.afterNextPaint(callback);

      frameRequests[0]();
      registry.clearDocumentRequests();
      await Promise.resolve();

      assert.equal(frameRequests.length, 1);
      assert.equal(callback.mock.callCount(), 0);
    });

    it("cancels the deferred callback when document requests are cleared after both cycles", async (t) => {
      const callback = t.mock.fn();
      registry.afterNextPaint(callback);

      frameRequests[0]();
      await Promise.resolve();
      frameRequests[1]();
      registry.clearDocumentRequests();
      await waitForTask(0);

      assert.equal(callback.mock.callCount(), 0);
    });
  });

  describe("::getNextUpdatePromise()", () => {
    it("returns a promise that resolves at the end of the next update cycle", async (t) => {
      let updateDocumentSpy = t.mock.fn();
      let readDocumentSpy = t.mock.fn();

      registry.updateDocument(updateDocumentSpy);
      registry.readDocument(readDocumentSpy);

      await registry.getNextUpdatePromise();

      assert.notEqual(updateDocumentSpy.mock.callCount(), 0);
      assert.notEqual(readDocumentSpy.mock.callCount(), 0);
    });
  });
  describe("presentation scheduling", () => {
    const hiddenWindow = () => ({
      closed: false,
      document: { visibilityState: "hidden" },
      requestAnimationFrame: mock.fn(),
      cancelAnimationFrame() {},
    });
    function withWindows(windows) {
      const presentations = windows.map((window) => ({ getDOMWindow: () => window }));
      return new ViewRegistry({
        workspace: { getWindows: () => presentations, getFocusedWindow: () => presentations[0] },
      });
    }

    it("does not leave shared DOM work on an unregistered focused presentation", async (t) => {
      let fire;
      const registered = {
        closed: false,
        document: { visibilityState: "visible" },
        requestAnimationFrame: (callback) => {
          fire = callback;
          return 7;
        },
        cancelAnimationFrame() {},
      };
      const unregistered = {
        closed: false,
        document: { visibilityState: "visible" },
        requestAnimationFrame: t.mock.fn(),
        cancelAnimationFrame() {},
      };
      registry = withWindows([registered]);
      t.mock.method(
        registry.lumineEnvironment.workspace,
        "getFocusedWindow",
        constant({
          getDOMWindow: () => unregistered,
        }),
      );
      const updated = t.mock.fn();
      registry.updateDocument(updated);
      const done = registry.getNextUpdatePromise();
      fire();
      await done;
      assert.equal(updated.mock.callCount(), 1);
      assert.equal(unregistered.requestAnimationFrame.mock.callCount(), 0);
    });

    it("uses the document window when presentation metadata has no DOM access", async (t) => {
      registry = new ViewRegistry({
        document,
        workspace: {
          getWindows: () => [{ getDocument: () => document }],
          getFocusedWindow: () => ({ getDocument: () => document }),
        },
      });
      const updated = t.mock.fn();
      registry.updateDocument(updated);
      await registry.getNextUpdatePromise();
      assert.equal(updated.mock.callCount(), 1);
    });

    it("skips partial presentation objects without a DOM document or animation frame", async (t) => {
      registry = withWindows([{ requestIdleCallback() {} }]);
      registry.lumineEnvironment.document = document;
      const updated = t.mock.fn();
      registry.updateDocument(updated);
      await registry.getNextUpdatePromise();
      assert.equal(updated.mock.callCount(), 1);
    });

    it("moves an already queued frame off a presentation that becomes hidden", async (t) => {
      const presentationDocument = document.implementation.createHTMLDocument();
      let visibility = "visible";
      Object.defineProperty(presentationDocument, "visibilityState", { get: () => visibility });
      const presentation = {
        closed: false,
        document: presentationDocument,
        requestAnimationFrame: t.mock.fn(() => 51),
        cancelAnimationFrame: t.mock.fn(),
      };
      registry = withWindows([presentation]);
      const update = t.mock.fn();
      registry.updateDocument(update);
      const done = registry.getNextUpdatePromise();
      visibility = "hidden";
      presentationDocument.dispatchEvent(new Event("visibilitychange"));
      await done;
      assert.ok(
        presentation.cancelAnimationFrame.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [51]),
        ),
      );
      assert.equal(presentation.requestAnimationFrame.mock.callCount(), 1);
      assert.equal(update.mock.callCount(), 1);
    });

    it("uses a visible presentation when the focused or preferred document is hidden", async (t) => {
      const hidden = hiddenWindow();
      let fire;
      const visible = {
        closed: false,
        document: { visibilityState: "visible" },
        requestAnimationFrame: (callback) => {
          fire = callback;
          return 1;
        },
        cancelAnimationFrame() {},
      };
      registry = withWindows([hidden, visible]);
      registry.setAnimationFrameWindow(hidden);
      const updated = t.mock.fn();
      registry.updateDocument(updated);
      const done = registry.getNextUpdatePromise();
      fire();
      await done;
      assert.equal(updated.mock.callCount(), 1);
      assert.equal(hidden.requestAnimationFrame.mock.callCount(), 0);
    });

    it("keeps shared model updates running when every native window is hidden", async (t) => {
      const hidden = hiddenWindow();
      registry = withWindows([hidden]);
      const updated = t.mock.fn();
      registry.updateDocument(updated);
      await registry.getNextUpdatePromise();
      assert.equal(updated.mock.callCount(), 1);
      assert.equal(hidden.requestAnimationFrame.mock.callCount(), 0);
    });

    it("cancels the fallback timer before switching to a visible window's frame", async (t) => {
      const hidden = hiddenWindow();
      registry = withWindows([hidden]);
      const updated = t.mock.fn();
      registry.updateDocument(updated);
      let fire;
      registry.setAnimationFrameWindow({
        closed: false,
        document: { visibilityState: "visible" },
        requestAnimationFrame: (callback) => {
          fire = callback;
          return 1;
        },
        cancelAnimationFrame() {},
      });
      const done = registry.getNextUpdatePromise();
      fire();
      await done;
      await globalThis.timeoutPromise(30);
      assert.equal(updated.mock.callCount(), 1);
    });
  });
});
