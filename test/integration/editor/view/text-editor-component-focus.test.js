const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { useEditorComponents } = require("../../../helpers/editor-component");

describe("TextEditorComponent", () => {
  const { buildComponent } = useEditorComponents();

  window.describeWithDocumentFocus("focus", () => {
    it("focuses the hidden input element and adds the is-focused class when focused", async () => {
      const { component, element } = buildComponent();
      const { hiddenInput } = component.refs.cursorsAndInput.refs;

      assert.notEqual(document.activeElement, hiddenInput);
      element.focus();
      assert.equal(document.activeElement, hiddenInput);
      // element.focus() sets `focused` synchronously through the hidden input's
      // focus event, so render synchronously. An async wait here would let
      // Windows CI momentarily drop OS window focus and blur the input, clearing
      // `is-focused` before the assertion.
      component.updateSync();
      assert.equal(element.classList.contains("is-focused"), true);

      element.focus(); // focusing back to the element does not blur
      assert.equal(document.activeElement, hiddenInput);
      assert.equal(element.classList.contains("is-focused"), true);

      document.body.focus();
      assert.notEqual(document.activeElement, hiddenInput);
      await component.getNextUpdatePromise();
      assert.equal(element.classList.contains("is-focused"), false);
    });

    it("updates the component when the hidden input is focused directly", () => {
      const { component, element } = buildComponent();
      const { hiddenInput } = component.refs.cursorsAndInput.refs;
      assert.equal(element.classList.contains("is-focused"), false);
      assert.notEqual(document.activeElement, hiddenInput);

      hiddenInput.focus();
      // Focusing the hidden input sets `focused` synchronously; render
      // synchronously so no async gap lets a spurious OS-window blur clear it.
      component.updateSync();
      assert.equal(element.classList.contains("is-focused"), true);
    });

    it("gracefully handles a focus event that occurs prior to the attachedCallback of the element", () => {
      const { component, element } = buildComponent({ attach: false });
      const tag = "text-editor-component-test-element";
      if (!customElements.get(tag))
        customElements.define(
          tag,
          class extends HTMLElement {
            connectedCallback() {
              this.didAttach();
            }
          },
        );
      const parent = document.createElement(tag);
      parent.appendChild(element);
      parent.didAttach = () => element.focus();
      globalThis.attachToDOM(parent);
      assert.equal(document.activeElement, component.refs.cursorsAndInput.refs.hiddenInput);
    });

    it("respects the focus chosen by a visibility observer during the first reveal", (t) => {
      const { component, element } = buildComponent({ attach: false });
      const field = document.createElement("input");
      globalThis.attachToDOM(field);
      element.style.display = "none";
      globalThis.attachToDOM(element);
      const wasFocused = component.focused;
      const visibility = element.onDidChangeVisibility((visible) => {
        if (visible) field.focus();
      });
      t.after(() => visibility.dispose());
      element.style.display = "block";
      element.focus();
      assert.ok(document.activeElement === field, "reveal stole focus from the new field");
      assert.equal(component.focused, wasFocused);
      assert.equal(element.matches(":focus-within"), false);
      assert.ok(!component.cursorsBlinking);
      visibility.dispose();
      element.focus();
      assert.ok(document.activeElement === component.getHiddenInput());
      assert.equal(component.focused, true);
    });

    it("gracefully handles a focus event that occurs prior to detecting the element has become visible", async () => {
      const { component, element } = buildComponent({ attach: false });
      element.style.display = "none";
      globalThis.attachToDOM(element);
      element.style.display = "block";
      element.focus();
      await component.getNextUpdatePromise();

      assert.equal(document.activeElement, component.refs.cursorsAndInput.refs.hiddenInput);
    });

    it("emits blur events only when focus shifts to something other than the editor itself or its hidden input", () => {
      const { element } = buildComponent();

      let blurEventCount = 0;
      element.addEventListener("blur", () => blurEventCount++);

      element.focus();
      assert.equal(blurEventCount, 0);
      element.focus();
      assert.equal(blurEventCount, 0);
      document.body.focus();
      assert.equal(blurEventCount, 1);
    });

    it("keeps focus when a render repositions the cursors container around a foreign element", () => {
      // A package may append its own overlay into `.lines` (color-inline does),
      // which leaves the cursors container with a trailing sibling, so the
      // next render repositions it to keep it last. Re-inserting the subtree
      // that holds the focused hidden input silently dropped focus on `body`;
      // the reposition has to move it atomically instead.
      const { component, element, editor } = buildComponent();
      const { hiddenInput } = component.refs.cursorsAndInput.refs;
      element.focus();
      assert.equal(document.activeElement, hiddenInput);

      const foreign = document.createElement("div");
      component.refs.lineTiles.appendChild(foreign);
      editor.setText("changed");
      component.updateSync();

      assert.equal(component.refs.cursorsAndInput.element.nextSibling, null);
      assert.equal(document.activeElement, hiddenInput);
    });
  });
});
