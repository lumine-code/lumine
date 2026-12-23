"use strict";

const { CompositeDisposable } = require("@lumine-code/event-kit");
const { PieceTree } = require("./text-model");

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
  return props.fields.map(({ id, placeholderText, infoMessage, maxLength }) => {
    if (typeof id !== "string" || !id.trim() || ids.has(id))
      throw new TypeError("Each field needs a unique non-empty string id.");
    ids.add(id);
    return { id, placeholderText, infoMessage, maxLength: limit(maxLength) };
  });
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
      const editor = services.textEditorFactory.build({ mini: true });
      field.editor = editor;
      this.subscriptions.add(services.textEditorFactory.maintainConfig(editor));
      if (field.placeholderText) editor.setPlaceholderText(field.placeholderText);
      if (Object.hasOwn(values, field.id) && values[field.id] != null)
        editor.setText(text(values[field.id]));
      if (this.named) field.messageId = `dialog-field-message-${++nextMessageId}`;
      // Font and geometry changes also update TextEditor. Only buffer edits
      // invalidate a field's validation and the submitted values.
      this.subscriptions.add(
        editor.getBuffer().onDidChangeText(() => {
          field.status = null;
          if (!this.updating) this.onChange();
        }),
      );
    }
  }

  validateOptions(options) {
    if (!this.named) {
      if ("maxQueryLength" in options) limit(options.maxQueryLength, "maxQueryLength");
      if ("values" in options) throw new TypeError("values requires named fields.");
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
    const element = target?.closest?.("lumine-text-editor");
    if (!element) return;
    for (const field of this.fields.values()) {
      if (field.editor.getElement() === element) return field;
    }
  }

  move(event, direction) {
    const field = this.forTarget(event.target);
    if (!field) return;
    event.stopPropagation();
    const fields = [...this.fields.values()];
    const index = (fields.indexOf(field) + direction + fields.length) % fields.length;
    fields[index].editor.getElement().focus();
  }

  validateValues(values) {
    if (!values || typeof values !== "object" || Array.isArray(values))
      throw new TypeError("Field values must be an object.");
    for (const [id, value] of Object.entries(values)) {
      this.field(id);
      if (typeof value !== "string" && !(value instanceof PieceTree))
        throw new TypeError(`Field '${id}' requires text or a snapshot.`);
    }
  }

  replace(values) {
    this.updating = true;
    try {
      for (const field of this.fields.values()) {
        const value = Object.hasOwn(values, field.id) ? values[field.id] : "";
        field.editor.setText(value);
        field.editor.clearSelections();
        field.status = null;
      }
    } finally {
      this.updating = false;
    }
    this.onChange();
  }

  snapshot() {
    return Object.fromEntries(
      Array.from(this.fields, ([id, field]) => [id, field.editor.getBuffer().getTextSnapshot()]),
    );
  }

  values() {
    return Object.freeze(
      Object.fromEntries(Array.from(this.fields, ([id, field]) => [id, field.editor.getText()])),
    );
  }

  overLimit() {
    for (const field of this.fields.values()) {
      if (field.editor.getBuffer().getLength() > field.maxLength) return field;
    }
    return null;
  }

  attach() {
    if (this.registration) return;
    this.registration = new CompositeDisposable();
    for (const field of this.fields.values()) {
      this.registration.add(this.services.textEditorRegistry.add(field.editor, { role: "input" }));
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
        field.editor.destroy();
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
