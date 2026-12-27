"use strict";

// Wrap only didDispatch so availability and palette metadata stay on the descriptor.
function rewrapCommandListener(listener, wrap) {
  const didDispatch = typeof listener === "function" ? listener : listener.didDispatch;
  const wrapped = wrap(didDispatch);
  return typeof listener === "function" ? wrapped : { ...listener, didDispatch: wrapped };
}

function stopEventPropagation(notificationManager, commandListeners) {
  const newCommandListeners = {};
  for (const commandName in commandListeners) {
    const newline = /^editor:newline(?:-above|-below)?$/.test(commandName);
    const scrollPage = /^editor:scroll-(?:up|down)(?:-precisely)?$/.test(commandName);
    const keyboardScroll =
      scrollPage || commandName === "core:move-up" || commandName === "core:move-down";
    const scrollbarNavigation =
      scrollPage ||
      /^(?:core:(?:move-|select-|page-)|editor:(?:move-|select-|add-selection-))/.test(
        commandName,
      ) ||
      /^editor:scroll-(?:to-cursor|to-zone)$/.test(commandName);
    newCommandListeners[commandName] = rewrapCommandListener(
      commandListeners[commandName],
      (didDispatch) =>
        function (event) {
          event.stopPropagation();
          if (scrollbarNavigation) this.getComponent?.()?.revealScrollbars();
          return require("../../editor/input/settle-editor-command")(
            () => {
              const model = this.getModel();
              const component = model.component;
              if (scrollPage)
                component?.keyboardScroll.claimPageKey(event.originalEvent, commandName);
              const scrollVersion = keyboardScroll && component?.keyboardScroll.inputVersion;
              const operation = () => {
                // A queued command belongs to the original view and model.
                if (
                  keyboardScroll &&
                  (!component ||
                    model.component !== component ||
                    component.props.model !== model ||
                    component.keyboardScroll.inputVersion !== scrollVersion)
                )
                  return;
                return didDispatch.call(model, event);
              };
              return newline
                ? model.dispatchTextInput({ kind: "insert", text: "\n" }, operation)
                : require("../../editor/input/input-queue")(model, operation);
            },
            notificationManager,
            commandName,
          );
        },
    );
  }
  return newCommandListeners;
}

function stopEventPropagationAndGroupUndo(notificationManager, commandListeners) {
  const newCommandListeners = {};
  for (const commandName in commandListeners) {
    const paste =
      commandName === "core:paste" || commandName === "editor:paste-without-reformatting";
    const remove = /^(?:core:(?:backspace|delete)$|editor:delete-)/.test(commandName);
    newCommandListeners[commandName] = rewrapCommandListener(
      commandListeners[commandName],
      (didDispatch) =>
        function (event) {
          event.stopPropagation();
          const model = this.getModel();
          return require("../../editor/input/settle-editor-command")(
            () => {
              if (paste) return didDispatch.call(model, event);
              const operation = () =>
                model.transact(model.getUndoGroupingInterval(), () =>
                  didDispatch.call(model, event),
                );
              return remove
                ? model.dispatchTextInput({ kind: "delete" }, operation)
                : require("../../editor/input/input-queue")(model, operation);
            },
            notificationManager,
            commandName,
          );
        },
    );
  }
  return newCommandListeners;
}

module.exports = { stopEventPropagation, stopEventPropagationAndGroupUndo };
