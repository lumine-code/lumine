"use strict";

const { CompositeDisposable } = require("@lumine-code/event-kit");
const { PieceTree } = require("../../text/model/text-model");

let nextMessageId = 0;

function limit(value = 65536, name = "maxLength") {
  if (!Number.isSafeInteger(value) || value < 1 || value > 1048576)
    throw new RangeError(`${name} must be an integer from 1 to 1048576 UTF-16 units.`);
  return value;
}

function text(value) {
  return value instanceof PieceTree ? value : String(value ?? "");
}

function definitions(props) {
  if (!Object.hasOwn(props, "fields")) {
    return [
      {
        id: "query",
        placeholderText: props.placeholderText,
        maxLength: limit(props.maxQueryLength, "maxQueryLength"),
      },
    ];
  }
  if (!Array.isArray(props.fields) || !props.fields.length)
    throw new TypeError("fields must be a non-empty array.");
  const ids = new Set();
  return props.fields.map(
    ({ id, type = "text", items, validate, placeholderText, infoMessage, maxLength }) => {
      if (typeof id !== "string" || !id.trim() || ids.has(id))
        throw new TypeError("Each field needs a unique non-empty string id.");
      ids.add(id);
      if (validate != null && typeof validate !== "function")
        throw new TypeError("Field validation must be a function.");
      const field = { id, placeholderText, infoMessage, validate };
      if (type === "text") return { ...field, maxLength: limit(maxLength) };
      if (type !== "select" || !Array.isArray(items))
        throw new TypeError("Expected a text field or a select field with items.");
      const choices = items.map((item) =>
        typeof item === "string" ? { value: item } : { ...item },
      );
      const values = new Set();
      for (const { value } of choices) {
        if (typeof value !== "string" || values.has(value))
          throw new TypeError("Select values must be unique strings.");
        values.add(value);
      }
      const first = choices.find((item) => !item.disabled);
      if (!first) throw new TypeError("A select field needs an enabled item.");
      return { ...field, items: choices, initial: first.value };
    },
  );
}

// Ordered inputs own their editors for the lifetime of a dialog. Only their
// registry leases depend on whether the view is connected.
class DialogInputs {
  constructor(props, services, onChange) {
    this.named = Object.hasOwn(props, "fields");
    this.fields = new Map(definitions(props).map((definition) => [definition.id, definition]));
    this.validateOptions(props);
    this.first = this.fields.values().next().value;
    this.active = this.first;
    this.services = services;
    this.onChange = onChange;
    this.subscriptions = new CompositeDisposable();
    const values = this.named ? (props.values ?? {}) : { query: props.query };
    for (const field of this.fields.values()) {
      if (this.named) field.messageId = `dialog-field-message-${++nextMessageId}`;
      if (field.items) {
        field.value = Object.hasOwn(values, field.id) ? values[field.id] : field.initial;
        continue;
      }
      const editor = services.textEditorFactory.build({ mini: true });
      field.editor = editor;
      this.subscriptions.add(services.textEditorFactory.maintainConfig(editor));
      if (field.placeholderText) editor.setPlaceholderText(field.placeholderText);
      if (Object.hasOwn(values, field.id) && values[field.id] != null)
        editor.setText(text(values[field.id]));
      // Font and geometry changes also update TextEditor. Only buffer edits
      // invalidate a field's validation and the submitted values.
      this.subscriptions.add(
        editor.getBuffer().onDidChangeText(() => {
          field.status = null;
          if (!this.updating) this.onChange(field.id);
        }),
      );
    }
    if (props.readOnly) this.setReadOnly(true);
  }

  element(field = this.active) {
    if (field.editor) return field.editor.getElement();
    if (!field.select) {
      field.select = this.services.menuManager.createSelectBox({
        items: field.items,
        value: field.value,
        disabled: this.readOnly,
      });
      this.subscriptions.add(
        field.select.onDidChange(({ value }) => {
          field.value = value;
          field.status = null;
          this.onChange(field.id);
        }),
      );
    }
    return field.select.element;
  }

  setReadOnly(value) {
    this.requireNamed();
    if (typeof value !== "boolean") throw new TypeError("readOnly must be a boolean.");
    this.readOnly = value;
    for (const field of this.fields.values()) {
      field.editor?.setReadOnly(value);
      field.select?.setEnabled(!value);
    }
  }

  validateOptions(options) {
    if ("readOnly" in options && typeof options.readOnly !== "boolean")
      throw new TypeError("readOnly must be a boolean.");
    if (!this.named) {
      if ("maxQueryLength" in options) limit(options.maxQueryLength, "maxQueryLength");
      if ("values" in options) throw new TypeError("values requires named fields.");
      if ("readOnly" in options) throw new TypeError("readOnly requires named fields.");
      return;
    }
    for (const key of ["query", "selectQuery", "maxQueryLength", "placeholderText", "source"]) {
      if (key in options)
        throw new TypeError(`${key} is a query option and cannot be used with fields.`);
    }
    if ("values" in options) this.validateValues(options.values);
  }

  updateQuery(options) {
    if ("maxQueryLength" in options)
      this.first.maxLength = limit(options.maxQueryLength, "maxQueryLength");
    if ("query" in options) this.first.editor.setText(text(options.query));
  }

  field(id) {
    const field = this.fields.get(id);
    if (!field) throw new RangeError(`Unknown dialog field '${id}'.`);
    return field;
  }

  requireNamed() {
    if (!this.named) throw new TypeError("This dialog has no named fields.");
  }

  forTarget(target) {
    const element = target?.closest?.("lumine-text-editor, .select-box");
    if (!element) return;
    for (const field of this.fields.values()) {
      if (this.element(field) === element) return field;
    }
  }

  move(event, direction, content) {
    const controls = Array.from(this.fields.values(), (field) => this.element(field));
    if (content) controls.push(...content.querySelectorAll("button:not([hidden])"));
    const enabled = controls.filter((control) => !control.disabled);
    const index = enabled.findIndex((control) => control.contains(event.target));
    if (index < 0) return;
    event.stopPropagation();
    enabled[(index + direction + enabled.length) % enabled.length].focus();
  }

  validateValues(values) {
    if (!values || typeof values !== "object" || Array.isArray(values))
      throw new TypeError("Field values must be an object.");
    for (const [id, value] of Object.entries(values)) {
      const field = this.field(id);
      if (field.items && !field.items.some((item) => !item.disabled && item.value === value))
        throw new RangeError(`Invalid choice for field '${id}'.`);
      if (typeof value !== "string" && !(value instanceof PieceTree))
        throw new TypeError(`Field '${id}' requires text or a snapshot.`);
    }
  }

  replace(values) {
    this.updating = true;
    try {
      for (const field of this.fields.values()) {
        const value = Object.hasOwn(values, field.id) ? values[field.id] : (field.initial ?? "");
        if (field.editor) {
          field.editor.setText(value);
          field.editor.clearSelections();
        } else {
          field.value = value;
          field.select?.setValue(value);
        }
        field.status = null;
      }
    } finally {
      this.updating = false;
    }
    this.onChange();
  }

  snapshot() {
    return Object.fromEntries(
      Array.from(this.fields, ([id, field]) => [
        id,
        field.editor?.getBuffer().getTextSnapshot() ?? field.value,
      ]),
    );
  }

  values() {
    return Object.freeze(
      Object.fromEntries(
        Array.from(this.fields, ([id, field]) => [id, field.editor?.getText() ?? field.value]),
      ),
    );
  }

  overLimit() {
    for (const field of this.fields.values()) {
      if (field.editor && field.editor.getBuffer().getLength() > field.maxLength) return field;
    }
    return null;
  }

  attach() {
    if (this.registration) return;
    this.registration = new CompositeDisposable();
    for (const field of this.fields.values()) {
      if (field.editor)
        this.registration.add(
          this.services.textEditorRegistry.add(field.editor, { role: "input" }),
        );
    }
  }

  detach() {
    this.registration?.dispose();
    this.registration = null;
  }

  destroy() {
    this.detach();
    this.subscriptions.dispose();
    const errors = [];
    for (const field of this.fields.values()) {
      try {
        field.editor?.destroy();
        field.select?.destroy();
      } catch (error) {
        errors.push(error);
      }
    }
    this.fields.clear();
    this.first = this.active = null;
    if (errors.length) throw new AggregateError(errors, "Failed to destroy dialog inputs.");
  }
}

module.exports = DialogInputs;
