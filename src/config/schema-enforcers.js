const valuesEqual = require("../base/values-equal");
const Color = require("./color");
const { getOwn, setOwn, pushKeyPath } = require("./key-path");

const SCOPE_RESOLUTIONS = new Set(["base", "grammar", "syntax"]);

const isPlainObject = (value) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  !(value instanceof String) &&
  !(value instanceof Color);

function validateScopeResolutionMetadata(keyPath, schema) {
  if (Object.hasOwn(schema, "allowLocal") && typeof schema.allowLocal !== "boolean") {
    throw new Error(
      `Error loading schema for ${keyPath || "<root>"}: allowLocal must be a boolean`,
    );
  }
  if (Object.hasOwn(schema, "scopeResolution") && !SCOPE_RESOLUTIONS.has(schema.scopeResolution)) {
    throw new Error(
      `Error loading schema for ${keyPath || "<root>"}: scopeResolution must be ` +
        '"base", "grammar", or "syntax"',
    );
  }
  for (const [name, childSchema] of Object.entries(schema.properties || {})) {
    validateScopeResolutionMetadata(pushKeyPath(keyPath, name), childSchema);
  }
  if (isPlainObject(schema.items)) {
    validateScopeResolutionMetadata(`${keyPath}[]`, schema.items);
  }
}

// Base schema enforcers. These will coerce raw input into the specified type,
// and will throw an error when the value cannot be coerced. Throwing the error
// will indicate that the value should not be set.
//
// Enforcers are run from most specific to least. For a schema with type
// `integer`, all the enforcers for the `integer` type will be run first, in
// order of specification. Then the `*` enforcers will be run, in order of
// specification.
const defaultEnforcers = {
  any: {
    coerce(keyPath, value, _schema) {
      return value;
    },
  },

  integer: {
    coerce(keyPath, value, _schema) {
      value = parseInt(value);
      if (isNaN(value) || !isFinite(value)) {
        throw new Error(
          `Validation failed at ${keyPath}, ${JSON.stringify(value)} cannot be coerced into an int`,
        );
      }
      return value;
    },
  },

  number: {
    coerce(keyPath, value, _schema) {
      value = parseFloat(value);
      if (isNaN(value) || !isFinite(value)) {
        throw new Error(
          `Validation failed at ${keyPath}, ${JSON.stringify(
            value,
          )} cannot be coerced into a number`,
        );
      }
      return value;
    },
  },

  boolean: {
    coerce(keyPath, value, _schema) {
      switch (typeof value) {
        case "string":
          if (value.toLowerCase() === "true") {
            return true;
          } else if (value.toLowerCase() === "false") {
            return false;
          } else {
            throw new Error(
              `Validation failed at ${keyPath}, ${JSON.stringify(
                value,
              )} must be a boolean or the string 'true' or 'false'`,
            );
          }
        case "boolean":
          return value;
        default:
          throw new Error(
            `Validation failed at ${keyPath}, ${JSON.stringify(
              value,
            )} must be a boolean or the string 'true' or 'false'`,
          );
      }
    },
  },

  string: {
    validate(keyPath, value, _schema) {
      if (typeof value !== "string") {
        throw new Error(
          `Validation failed at ${keyPath}, ${JSON.stringify(value)} must be a string`,
        );
      }
      return value;
    },

    validateMaximumLength(keyPath, value, schema) {
      if (typeof schema.maximumLength === "number" && value.length > schema.maximumLength) {
        return value.slice(0, schema.maximumLength);
      } else {
        return value;
      }
    },
  },

  null: {
    // null sort of isnt supported. It will just unset in this case
    coerce(keyPath, value, _schema) {
      if (![undefined, null].includes(value)) {
        throw new Error(`Validation failed at ${keyPath}, ${JSON.stringify(value)} must be null`);
      }
      return value;
    },
  },

  object: {
    coerce(keyPath, value, schema) {
      if (!isPlainObject(value)) {
        throw new Error(
          `Validation failed at ${keyPath}, ${JSON.stringify(value)} must be an object`,
        );
      }
      if (schema.properties == null && schema.additionalProperties == null) {
        return value;
      }

      let defaultChildSchema = null;
      let allowsAdditionalProperties = true;
      if (isPlainObject(schema.additionalProperties)) {
        defaultChildSchema = schema.additionalProperties;
      }
      if (schema.additionalProperties === false) {
        allowsAdditionalProperties = false;
      }

      const newValue = {};
      for (const prop of Object.keys(value)) {
        const propValue = value[prop];
        const childSchema = getOwn(schema.properties, prop) ?? defaultChildSchema;
        if (childSchema != null) {
          try {
            const conformed = this.executeSchemaEnforcers(
              pushKeyPath(keyPath, prop),
              propValue,
              childSchema,
            );
            setOwn(newValue, prop, conformed);
          } catch (error) {
            console.warn(`Error setting item in object: ${error.message}`);
          }
        } else if (allowsAdditionalProperties) {
          // Just pass through un-schema'd values
          setOwn(newValue, prop, propValue);
        } else {
          console.warn(`Illegal object key: ${pushKeyPath(keyPath, prop)}`);
        }
      }

      return newValue;
    },
  },

  array: {
    coerce(keyPath, value, schema) {
      if (!Array.isArray(value)) {
        throw new Error(
          `Validation failed at ${keyPath}, ${JSON.stringify(value)} must be an array`,
        );
      }
      const itemSchema = schema.items;
      if (itemSchema != null) {
        const newValue = [];
        for (let item of value) {
          try {
            newValue.push(this.executeSchemaEnforcers(keyPath, item, itemSchema));
          } catch (error) {
            console.warn(`Error setting item in array: ${error.message}`);
          }
        }
        return newValue;
      } else {
        return value;
      }
    },

    // Runs after `coerce`, so the length being bounded is the one the setting
    // would actually take: an item the subschema rejected is already gone.
    // Unlike `minimum`/`maximum` on a number this rejects rather than clamps —
    // there is no answer to which of the surplus items the user meant to keep.
    validateItemCount(keyPath, value, schema) {
      const { minItems, maxItems } = schema;
      if (typeof minItems === "number" && value.length < minItems) {
        throw new Error(
          `Validation failed at ${keyPath}, ${JSON.stringify(
            value,
          )} must have at least ${minItems} item(s)`,
        );
      }
      if (typeof maxItems === "number" && value.length > maxItems) {
        throw new Error(
          `Validation failed at ${keyPath}, ${JSON.stringify(
            value,
          )} must have at most ${maxItems} item(s)`,
        );
      }
      return value;
    },
  },

  color: {
    coerce(keyPath, value, _schema) {
      const color = Color.parse(value);
      if (color == null) {
        throw new Error(
          `Validation failed at ${keyPath}, ${JSON.stringify(
            value,
          )} cannot be coerced into a color`,
        );
      }
      return color;
    },
  },

  "*": {
    coerceMinimumAndMaximum(keyPath, value, schema) {
      if (typeof value !== "number") {
        return value;
      }
      if (schema.minimum != null && typeof schema.minimum === "number") {
        value = Math.max(value, schema.minimum);
      }
      if (schema.maximum != null && typeof schema.maximum === "number") {
        value = Math.min(value, schema.maximum);
      }
      return value;
    },

    validateEnum(keyPath, value, schema) {
      let possibleValues = schema.enum;

      if (Array.isArray(possibleValues)) {
        possibleValues = possibleValues.map((value) => {
          if (Object.hasOwn(value, "value")) {
            return value.value;
          } else {
            return value;
          }
        });
      }

      if (possibleValues == null || !Array.isArray(possibleValues) || !possibleValues.length) {
        return value;
      }

      for (let possibleValue of possibleValues) {
        // Using `isEqual` for possibility of placing enums on array and object schemas
        if (valuesEqual(possibleValue, value)) {
          return value;
        }
      }

      throw new Error(
        `Validation failed at ${keyPath}, ${JSON.stringify(
          value,
        )} is not one of ${JSON.stringify(possibleValues)}`,
      );
    },
  },
};

const schemaEnforcers = new Map(
  Object.entries(defaultEnforcers).map(([type, enforcers]) => [type, Object.values(enforcers)]),
);

function addSchemaEnforcer(typeName, enforcerFunction) {
  if (!schemaEnforcers.has(typeName)) schemaEnforcers.set(typeName, []);
  return schemaEnforcers.get(typeName).push(enforcerFunction);
}

function executeSchemaEnforcers(receiver, keyPath, value, schema) {
  let error = null;
  let types = schema.type;
  if (!Array.isArray(types)) {
    types = [types];
  }
  for (let type of types) {
    try {
      const enforcerFunctions = schemaEnforcers.get(type).concat(schemaEnforcers.get("*"));
      for (let enforcer of enforcerFunctions) {
        value = enforcer.call(receiver, keyPath, value, schema);
      }
      error = null;
      break;
    } catch (e) {
      error = e;
    }
  }

  if (error != null) {
    throw error;
  }
  return value;
}

module.exports = {
  addSchemaEnforcer,
  executeSchemaEnforcers,
  isPlainObject,
  validateScopeResolutionMetadata,
};
