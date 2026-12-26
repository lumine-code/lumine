"use strict";

let tracker;
let platform;
const appended = new Set();

// Scope DOM nodes and platform changes to the current sequential renderer case.
// Keep the original descriptor: Electron and Node may expose different flags.
function installHooks({ beforeEach, afterEach }) {
  beforeEach((t) => {
    tracker = t.mock;
    platform = Object.getOwnPropertyDescriptor(process, "platform");
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    tracker = null;
    for (const element of appended) element.remove();
    appended.clear();
  });
}

function mockProcessPlatform(value) {
  Object.defineProperty(process, "platform", { value, configurable: true, enumerable: true });
}

function appendContent(element) {
  appended.add(element);
  return document.body.appendChild(element);
}

function stub(object, method, replacement) {
  return tracker.method(object, method, replacement);
}

function buildElement(html) {
  const wrapper = document.createElement("div");
  wrapper.innerHTML = html;
  return wrapper.firstChild;
}

function buildKeydownEvent(props) {
  return buildKeyboardEvent("keydown", props);
}

function buildKeyupEvent(props) {
  return buildKeyboardEvent("keyup", props);
}

function buildKeyboardEvent(type, props) {
  let { key, code, ctrlKey, shiftKey, altKey, metaKey, target, modifierState } = props;
  if (!modifierState) modifierState = {};

  if (process.platform === "darwin") {
    if (modifierState.AltGraph) {
      altKey = true;
    }
  } else if (process.platform === "win32") {
    if (modifierState.AltGraph) {
      ctrlKey = true;
      altKey = true;
    } else if (ctrlKey && altKey) {
      modifierState.AltGraph = true;
    }
  }

  const event = new KeyboardEvent(type, {
    key,
    code,
    ctrlKey,
    shiftKey,
    altKey,
    metaKey,
    cancelable: true,
    bubbles: true,
  });

  if (target) {
    Object.defineProperty(event, "target", { get: () => target });
    Object.defineProperty(event, "path", { get: () => [target] });
  }

  Object.defineProperty(event, "getModifierState", {
    value: (key) => {
      return !!modifierState[key];
    },
  });

  return event;
}

module.exports = {
  installHooks,
  appendContent,
  buildElement,
  stub,
  mockProcessPlatform,
  buildKeydownEvent,
  buildKeyupEvent,
};
