"use strict";

const factories = [
  require("./overlay/controls"),
  require("./overlay/controller"),
  require("./overlay/manager"),
];

// The editor and each isolated output document need their own element
// ownership map, anchor IDs and constructors. Both use this assembly order.
function assemble(createControls, createController, createManager) {
  const controls = createControls();
  const { ScrollbarActivity, OverlayScrollbar, scrollbarSize, scrollbarPresentation } = controls;
  const DOMScrollbarManager = createManager(createController(controls));
  return {
    ScrollbarActivity,
    OverlayScrollbar,
    DOMScrollbarManager,
    scrollbarSize,
    scrollbarPresentation,
  };
}

function createScrollbarRuntime() {
  return assemble(...factories);
}

function scrollbarRuntimeSource() {
  return `(${assemble})(${factories.join(",\n")})`;
}

module.exports = { ...createScrollbarRuntime(), createScrollbarRuntime, scrollbarRuntimeSource };
