// A key path is a dot-separated string addressing a nested property, where a
// literal dot inside a key is escaped as `\.`. That escaping is what lets a
// scoped setting name such as `editor.invisibles.cr` be told apart from a key
// that genuinely contains a dot, like a `core.customFileTypes` entry keyed by
// the scope name `source.js`.
//
// Inlined from the archived atom/key-path-helpers. `hasKeyPath` is left out:
// nothing here uses it.

function splitKeyPath(keyPath) {
  if (keyPath == null) return [];
  if (!keyPath.includes("\\.")) return keyPath.split(".");
  return keyPath.split(/(?<!\\)\./).map((part) => part.replaceAll("\\.", "."));
}

function getOwn(object, key) {
  return object != null && Object.hasOwn(object, key) ? object[key] : undefined;
}

// Keep ordinary objects for callers, including when a setting shadows an
// inherited accessor such as __proto__.
function setOwn(object, key, value) {
  if (key in object && !Object.hasOwn(object, key)) {
    Object.defineProperty(object, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  } else {
    object[key] = value;
  }
}

function getValueAtKeyPath(object, keyPath) {
  if (!keyPath) return object;
  if (!keyPath.includes(".")) return getOwn(object, keyPath);

  for (const key of splitKeyPath(keyPath)) {
    object = getOwn(object, key);
    if (object == null) {
      return object;
    }
  }
  return object;
}

function setValueAtKeyPath(object, keyPath, value) {
  const keys = splitKeyPath(keyPath);
  if (!keys.length) return;
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i];
    let child = getOwn(object, key);
    if (child === null || typeof child !== "object") {
      child = {};
      setOwn(object, key, child);
    }
    object = child;
  }
  setOwn(object, keys.at(-1), value);
}

function deleteValueAtKeyPath(object, keyPath) {
  const keys = splitKeyPath(keyPath);
  if (!keys.length) return;
  for (let i = 0; i < keys.length - 1; i++) {
    object = getOwn(object, keys[i]);
    if (object === null || typeof object !== "object") return;
  }
  delete object[keys.at(-1)];
}

function pushKeyPath(keyPath, key) {
  if (key.includes(".")) key = key.replaceAll(".", "\\.");
  return keyPath && keyPath.length > 0 ? `${keyPath}.${key}` : key;
}

module.exports = {
  getOwn,
  setOwn,
  splitKeyPath,
  getValueAtKeyPath,
  setValueAtKeyPath,
  deleteValueAtKeyPath,
  pushKeyPath,
};
