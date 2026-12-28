"use strict";

// A retained input may still match the editor selector during destruction
// or after the component was released. Package predicates can call getModel(),
// which would create a new editor. A detached but live editor remains valid.
function commandEditorElement(target) {
  const element = target?.nodeType === 1 ? target : target?.parentElement;
  const owner = element?.closest?.("lumine-text-editor");
  return typeof owner?.getModelIfCreated === "function" ? owner : null;
}

function inactiveEditorTarget(target) {
  const owner = commandEditorElement(target);
  if (!owner) return false;
  const model = owner.getModelIfCreated();
  return !model || model.isDestroyed();
}

module.exports = { commandEditorElement, inactiveEditorTarget };
