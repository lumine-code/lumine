const {
  keyBindingLabelForCommand,
  resolveKeyBindingTarget,
} = require("../presentation/key-bindings");
const { validateSelector } = require("../css-selectors");
const { inactiveEditorTarget } = require("../inactive-editor-target");

const ItemSpecificities = new WeakMap();
const reportedStateErrors = new WeakSet();

// Add an item to a menu, ensuring separators are not duplicated.
function addItemToMenu(item, menu) {
  if (item.type === "separator" && menu.at(-1)?.type === "separator") return;
  menu.push(item);
}

// An application registration owns only supported fields. Its disposable
// needs just the authored identities: the live submenu can acquire children
// from other packages before this registration is removed.
function addApplicationItem(menu, source) {
  const item = copyMenuItem(source, true);
  mergeItem(menu, item, Infinity);
  return removalKey(item);
}

function removalKey({ id, type, submenu }) {
  return { id, type, submenu: submenu?.map(removalKey) };
}

function merge(menu, item, itemSpecificity = Infinity) {
  mergeItem(menu, cloneMenuItem(item), itemSpecificity);
}

// cloneMenuItem already validated and copied the whole contribution. Only
// recurse into matching submenus, without copying their descendants again.
function mergeItem(menu, item, itemSpecificity, index) {
  ItemSpecificities.set(item, itemSpecificity);
  const positions = item.submenu == null ? index?.actions : index?.submenus;
  const matchingItemIndex =
    positions && item.type !== "separator" && !Number.isNaN(item.id)
      ? (positions.get(item.id) ?? -1)
      : findMatchingItemIndex(menu, item);

  if (matchingItemIndex === -1) {
    const at = menu.length;
    addItemToMenu(item, menu);
    if (positions && at !== menu.length && !positions.has(item.id)) positions.set(item.id, at);
    return;
  }

  const matchingItem = menu[matchingItemIndex];
  if (item.submenu != null) {
    if (itemSpecificity !== false && itemSpecificity >= ItemSpecificities.get(matchingItem)) {
      for (const key of LAYOUT_KEYS) {
        if (Object.hasOwn(item, key)) matchingItem[key] = item[key];
      }
      ItemSpecificities.set(matchingItem, itemSpecificity);
    }
    // A wide contribution would rescan every previous sibling for every
    // inserted command. Keep this index local to one synchronous merge.
    const children = item.submenu.length >= 32 ? indexItems(matchingItem.submenu) : null;
    for (const submenuItem of item.submenu) {
      mergeItem(matchingItem.submenu, submenuItem, itemSpecificity, children);
    }
  } else if (itemSpecificity !== false && itemSpecificity >= ItemSpecificities.get(matchingItem)) {
    // `false` is the caller's "never override" sentinel — see
    // ContextMenuManager::templateForEvent, where an item arriving from a
    // shallower element must not replace one a deeper element contributed. A
    // specificity of 0 is not that: `calculateSpecificity` returns it for `*`,
    // for a selector whose first comma-branch is empty, and for a bare
    // combinator, and such an item should still beat another scoring 0.
    menu[matchingItemIndex] = item;
  }
}

// Remove an item previously added by `merge`.
//
// * `structuralIds` (optional) A `Set` of ids the caller declared itself and
//   which must survive even when nothing is left inside them. Nested ids are
//   qualified by their parent path, so View/Toggle View survives without
//   protecting a package's own submenu with the same label. Otherwise an empty
//   submenu reappears at the end when its package activates again.
function unmerge(menu, item, structuralIds, parentPath = "") {
  unmergeItem(menu, cloneMenuItem(item), structuralIds, parentPath);
}

function unmergeItem(menu, item, structuralIds, parentPath) {
  const matchingItemIndex = findMatchingItemIndex(menu, item);
  if (matchingItemIndex === -1) {
    return;
  }

  const matchingItem = menu[matchingItemIndex];
  const itemPath = parentPath ? `${parentPath}/${matchingItem.id}` : matchingItem.id;
  if (item.submenu != null) {
    for (let submenuItem of item.submenu) {
      unmergeItem(matchingItem.submenu, submenuItem, structuralIds, itemPath);
    }
  }

  if (structuralIds != null && structuralIds.has(itemPath)) {
    return;
  }

  if (
    matchingItem.submenu == null ||
    !matchingItem.submenu.some(({ type }) => type !== "separator")
  ) {
    menu.splice(matchingItemIndex, 1);
  }
}

function indexItems(menu) {
  const actions = new Map(),
    submenus = new Map();
  // The linear search chooses the first occurrence when an authored menu
  // contains duplicates. An action and submenu may share the same label.
  for (let i = menu.length - 1; i >= 0; i--) {
    const item = menu[i];
    (item.submenu == null ? actions : submenus).set(item.id, i);
  }
  return { actions, submenus };
}

function findMatchingItemIndex(menu, { type, id, submenu }) {
  if (type === "separator") {
    return -1;
  }
  for (let index = 0; index < menu.length; index++) {
    const item = menu[index];
    if (item.id === id && (item.submenu != null) === (submenu != null)) {
      return index;
    }
  }
  return -1;
}

function normalizeLabel(label) {
  if (label == null) {
    return;
  }
  return process.platform === "darwin" ? label : label.replace(/&/g, "");
}

// Menu records contain callbacks alongside serializable data. Copy the
// records and arrays at each ownership boundary, preserving function identity.
function copyMenuData(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(copyMenuData);
  const copy = { ...value };
  for (const key of Object.keys(copy)) {
    if (typeof copy[key] === "object" && copy[key] !== null) copy[key] = copyMenuData(copy[key]);
  }
  return copy;
}

function cloneMenuItem(source) {
  return copyMenuItem(source, false);
}

function copyMenuItem(source, application) {
  const item = {};
  for (const key of application ? APPLICATION_FIELDS : ITEM_FIELDS) {
    if (application ? !Object.hasOwn(source, key) : !(key in source)) continue;
    const value = source[key];
    if (key === "submenu" && value != null)
      item.submenu = value.map((child) => copyMenuItem(child, application));
    else item[key] = application ? copyMenuData(value) : value;
  }
  if (item.scope != null) {
    if (typeof item.scope !== "string")
      throw new TypeError("Menu item scope must be a CSS selector");
    validateSelector(item.scope);
  }
  if (item.commandTarget != null && !["focus", "context"].includes(item.commandTarget)) {
    throw new TypeError("Menu commandTarget must be 'focus' or 'context'");
  }
  item.id ??= normalizeLabel(item.label);
  return item;
}

// Lumine's own positioning keys. `sortMenuItems` reads strings as commands and
// `{id}` objects as item ids. Electron's `Menu.buildFromTemplate` reads strings
// as ids, which `cloneMenuItem` fills in from the label. A key that outlives
// Lumine's pass therefore gives the menu a second, differently keyed pass —
// and an item written as `after: ["Copy"]` would be ignored by Lumine and moved
// by Electron.
const POSITIONING_KEYS = ["before", "after", "beforeGroupContaining", "afterGroupContaining"];

const LAYOUT_KEYS = Object.freeze(["group", "order", "groupOrder", "sortBy"]);
const APPLICATION_FIELDS = [
  "type",
  "label",
  "mnemonic",
  "id",
  "enabled",
  "checked",
  "visible",
  "command",
  "scope",
  "commandTarget",
  "submenu",
  "commandDetail",
  "keyBindingCommand",
  "keyBindingTarget",
  "keyBindingLabel",
  "role",
  "accelerator",
  ...LAYOUT_KEYS,
];
const ITEM_FIELDS = [...APPLICATION_FIELDS, ...POSITIONING_KEYS];

// Remove them once they have done their work, or could never do any.
function stripPositioningKeys(items) {
  for (const item of items) {
    for (const key of POSITIONING_KEYS) {
      delete item[key];
    }
    if (Array.isArray(item.submenu)) {
      stripPositioningKeys(item.submenu);
    }
  }
  return items;
}

// Determine the Electron accelerator for a given editor keystroke.
//
// keystroke - The keystroke.
//
// Returns a String containing the keystroke in a format that can be interpreted
//   by Electron to provide nice icons where available.
// Keystroke key names that differ from Electron's accelerator key codes.
// https://www.electronjs.org/docs/latest/api/accelerator#available-key-codes
const ACCELERATOR_KEYS_BY_KEYSTROKE_KEY = {
  numpad0: "num0",
  numpad1: "num1",
  numpad2: "num2",
  numpad3: "num3",
  numpad4: "num4",
  numpad5: "num5",
  numpad6: "num6",
  numpad7: "num7",
  numpad8: "num8",
  numpad9: "num9",
};

// Keystrokes made up solely of modifiers (e.g. `ctrl-alt-shift`) have no "real"
// key, so they can't be expressed as an Electron accelerator.
const MODIFIER_KEYS = new Set([
  "ctrl",
  "control",
  "cmd",
  "command",
  "alt",
  "option",
  "shift",
  "super",
  "meta",
]);

// Contextual wrappers can name the equivalent keyboard command without changing
// their dispatch target or details. A behavior-changing variant has no inferred
// binding unless its owner explicitly identifies such a command.
function keyBindingCommandForMenuItem(item) {
  if (item.keyBindingCommand !== undefined) return item.keyBindingCommand;
  return item.commandDetail == null ? item.command : null;
}

function keyBindingLabelForMenuItem(
  item,
  target,
  keymapManager,
  invokingElement = target,
  bindingsByTarget,
) {
  const explicitCommand = item.keyBindingCommand !== undefined;
  const explicitTarget = item.keyBindingTarget !== undefined;
  const command = keyBindingCommandForMenuItem(item);
  const emptyLabel = explicitCommand || explicitTarget ? "" : undefined;
  if (!command || !keymapManager) return emptyLabel;
  const bindingTarget = resolveKeyBindingTarget(item.keyBindingTarget, invokingElement, target);
  if (explicitTarget && bindingTarget == null) return "";
  return (
    keyBindingLabelForCommand(keymapManager, command, bindingTarget, bindingsByTarget) ?? emptyLabel
  );
}

// A menu scope narrows this row's context without choosing another dispatch
// target or a particular registration of its command.
function matchesScope(target, scope) {
  if (scope == null) return true;
  for (let element = target; element != null; element = element.parentElement) {
    const matches = element.matches ?? element.webkitMatchesSelector;
    if (matches?.call(element, scope)) return true;
  }
  return false;
}

function normalizeCommandTarget(target, document = target?.ownerDocument) {
  return document && target === document.body
    ? (document.body.querySelector("lumine-workspace") ?? target)
    : target;
}

function rowAllowsCommand(item, target) {
  return item.enabled !== false && matchesScope(target, item.scope);
}

// Recheck at activation, after the menu has restored focus.
function isMenuItemEnabled(item, target, commandRegistry = globalThis.lumine?.commands) {
  if (!rowAllowsCommand(item, target)) return false;
  return (
    !item.command || commandRegistry?.canDispatch(target, item.command, item.commandDetail) === true
  );
}

// Share selector matches within one render. Each alias still supplies its own
// target, arguments, scope and optional override of the command's choice state.
function createMenuItemReader(commandRegistry) {
  const readCommand = (commandRegistry ?? globalThis.lumine?.commands)?.createCommandStateReader();
  return (item, target, { native = false, targetAvailable = true, includeState = true } = {}) => {
    const showChoice = includeState && item.type !== "separator" && !Array.isArray(item.submenu);
    const inheritChoice = showChoice && item.checked == null;
    let enabled = (!item.command || targetAvailable) && rowAllowsCommand(item, target);
    const includeAvailability = enabled && !native;
    let command;
    if (item.command && (inheritChoice || includeAvailability)) {
      command = readCommand?.(item.command, {
        target,
        detail: item.commandDetail,
        includeState: inheritChoice,
        includeAvailability,
      });
      if (includeAvailability) enabled = command?.enabled === true;
    }
    return {
      enabled,
      state: showChoice ? (command?.state ?? rowChoiceState(item, target)) : null,
    };
  };
}

function readRowChoiceState(item, target) {
  if (item.checked == null && item.type !== "checkbox" && item.type !== "radio") return null;
  const type = item.type === "radio" ? "radio" : "checkbox";
  if (typeof item.checked === "function" && inactiveEditorTarget(target))
    return { type, checked: false };
  const checked =
    typeof item.checked === "function"
      ? item.checked(Object.freeze({ target, detail: item.commandDetail ?? null }))
      : (item.checked ?? false);
  if (typeof checked !== "boolean" && !(type === "checkbox" && checked === "mixed")) {
    if (typeof checked?.then === "function") Promise.resolve(checked).catch(() => {});
    throw new TypeError(
      "Menu checked must return a Boolean, or 'mixed' for a checkbox, synchronously.",
    );
  }
  return { type, checked };
}

function rowChoiceState(item, target) {
  try {
    return readRowChoiceState(item, target);
  } catch (error) {
    const source = typeof item.checked === "function" ? item.checked : item;
    if (!reportedStateErrors.has(source)) {
      reportedStateErrors.add(source);
      console.error(
        `Unable to evaluate menu '${item.label ?? item.command ?? ""}' choice state`,
        error,
      );
    }
    return { type: item.type === "radio" ? "radio" : "checkbox", checked: false };
  }
}

function acceleratorForKeystroke(keystroke) {
  if (!keystroke) {
    return null;
  }
  let modifiers = keystroke.split(/-(?=.)/);
  const rawKey = modifiers.pop();

  // A keystroke that ends in a modifier isn't a valid accelerator, and Electron
  // will warn about it, so bail out.
  if (MODIFIER_KEYS.has(rawKey.toLowerCase())) {
    return null;
  }

  const key =
    ACCELERATOR_KEYS_BY_KEYSTROKE_KEY[rawKey.toLowerCase()] ||
    rawKey.toUpperCase().replace("+", "Plus");

  modifiers = modifiers.map((modifier) =>
    modifier
      .replace(/shift/gi, "Shift")
      .replace(/cmd/gi, "Command")
      .replace(/ctrl/gi, "Ctrl")
      .replace(/alt/gi, "Alt"),
  );

  const keys = [...modifiers, key];
  return keys.join("+");
}

module.exports = {
  LAYOUT_KEYS,
  addApplicationItem,
  copyMenuData,
  merge,
  unmerge,
  normalizeLabel,
  cloneMenuItem,
  stripPositioningKeys,
  acceleratorForKeystroke,
  keyBindingCommandForMenuItem,
  keyBindingLabelForMenuItem,
  matchesScope,
  normalizeCommandTarget,
  isMenuItemEnabled,
  createMenuItemReader,
};
