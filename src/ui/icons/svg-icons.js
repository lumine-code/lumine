// Each control uses a single path on the same 16 x 16 grid.
const windowFrame = "M1.5 2.5h13v11h-13Z";
// Square layout diagrams share a 14px outline at a one-pixel stroke.
const pane = "M2.5 1.5h11a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1Z";
const twoColumns = pane + "M8 1.5v13";
const threeColumns = pane + "M5.5 1.5v13M10.5 1.5v13";
const paths = {
  // Navigation and actions
  first: "M7 4 3 8l4 4M13 4 9 8l4 4",
  previous: "M10 4 6 8l4 4",
  next: "M6 4l4 4-4 4",
  last: "M3 4l4 4-4 4M9 4l4 4-4 4",
  // Zoom and history share the exact vertical center of the page controls.
  minus: "M3 8h10",
  add: "M3 8h10M8 3v10",
  undo: "M6 4 2 8l4 4M2 8h7q4 0 5 4",
  redo: "M10 4l4 4-4 4M14 8H7q-4 0-5 4",
  reload: "M13.5 6A5.75 5.75 0 1 0 13 11M13.5 2.5V6H10",
  run: "M4.5 3.5 12 8l-7.5 4.5Z",
  "run-next": "M2.5 4l5 4-5 4ZM11.5 3.5v9M9 10l2.5 2.5L14 10",
  "run-all": "M2.5 3.5 8.5 8l-6 4.5ZM8.5 3.5 14.5 8l-6 4.5Z",
  "playback-stop": "M3.5 3.5h9v9h-9Z",
  power: "M8.5 2v6M5 3.75a5.5 5.5 0 1 0 7 0",
  trash: "M2 4.5h12M5.5 4.5v-2h5v2M3.5 4.5l1 9h7l1-9M6.5 7v4M9.5 7v4",
  more: "M3 8h.25M8 8h.25M13 8h.25",
  left: "M13.5 8.5h-11M7 4 2.5 8.5 7 13",
  right: "M2.5 8.5h11M9 4l4.5 4.5L9 13",
  up: "M8.5 13.5v-11M4 7l4.5-4.5L13 7",
  down: "M8.5 2.5v11M4 9l4.5 4.5L13 9",
  "to-top": "M3.5 2.5h10M8.5 13.5v-8M4.5 9.5l4-4 4 4",
  "to-bottom": "M3.5 13.5h10M8.5 2.5v8M4.5 6.5l4 4 4-4",
  clear: "M4 4l8 8M12 4l-8 8",
  "clear-all": "M2.5 3.5h11M2.5 7.5h5M2.5 11.5h4M9 8l5 5M14 8l-5 5",

  // Windows and layout
  window: windowFrame + "M1.5 6.5h13",
  "split-pane": windowFrame + "M8.5 2.5v11",
  maximize: "M2.5 2.5h11v11h-11Z",
  restore: "M2.5 5.5h8v8h-8ZM5.5 5.5v-3h8v8h-3",
  fullscreen: "M5.5 2.5h-3v3m8-3h3v3m0 5v3h-3m-5 0h-3v-3",
  pane,
  "columns-2": twoColumns,
  "columns-3": threeColumns,
  "columns-4": twoColumns + "M4.5 1.5v13M11.5 1.5v13",
  "grid-2": twoColumns + "M1.5 8h13",
  "grid-3": threeColumns + "M1.5 5.5h13M1.5 10.5h13",
  "dock-left": pane + "M5.5 1.5v13",
  "dock-left-open": pane + "M5.5 1.5v13M2.5 1.5v13M3.5 1.5v13M4.5 1.5v13",
  "dock-right": pane + "M10.5 1.5v13",
  "dock-right-open": pane + "M10.5 1.5v13M11.5 1.5v13M12.5 1.5v13M13.5 1.5v13",
  "dock-bottom": pane + "M1.5 10.5h13",
  "dock-bottom-open": pane + "M1.5 10.5h13M1.5 11.5h13M1.5 12.5h13M1.5 13.5h13",

  // Search and editing
  find: "M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 1 1 9 0ZM10.5 10.5l3.5 3.5",
  regex: "M3.5 11.5a.75.75 0 1 1-1.5 0 .75.75 0 1 1 1.5 0ZM10.5 2.5v8M7 4.5l7 4M7 8.5l7-4",
  pcre2:
    "M1.5 11.5H2M5.5 3.5v7M2.5 5.25l6 3.5M2.5 8.75l6-3.5M10.5 7.5a2 2 0 0 1 4 0c0 1.5-2 2.5-4 5h4",
  "match-case":
    "M1 12.5 4.5 3 8 12.5M2.25 9h4.5M10 7q4-1.75 4 1.5v4M14 9.25h-2q-2.5 0-2.5 1.75c0 2.25 3.5 2 4.5 0",
  selection: "M1.5 4.5v2M4.5 4.5h10v2h-10ZM1.5 9.5h8v2h-8ZM12.5 9.5v2M14.5 9.5v2",
  "whole-word": "M1.5 3.5v5M5.5 3.5v5M8.5 3.5v5M11.5 3.5v5M14.5 3.5v5M3.5 10.5v2h9v-2",
  "context-before": "M2.5 3.5h7M2.5 7.5h7M2.5 11.5h11",
  "context-after": "M2.5 3.5h11M2.5 7.5h7M2.5 11.5h7",
  wrap: "M13.5 3.5v3q0 2-2 2h-9M6.5 4.5l-4 4 4 4",
  "wrap-off": "M13.5 3.5v2M7 8.5H2.5M6.5 4.5l-4 4 4 4M9.5 7.5l5 5M14.5 7.5l-5 5",
  branch:
    "M5.5 3.5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM5.5 12.5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM14.5 3.5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM3.5 5.5v5M12.5 5.5c0 5-9 1-9 5",
  padlock: "M2.5 7.5h11v6h-11ZM4.5 7.5V6a3.5 3.5 0 1 1 7 0v1.5M8.5 10v1.5",
  unlock: "M2.5 7.5h11v6h-11ZM4.5 7.5V6a3.5 3.5 0 0 1 6.75-1.3M8.5 10v1.5",
  "user-plus":
    "M8.5 5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0ZM1.5 13v-1a4.5 4.5 0 0 1 9 0v1M12.5 5.5v5m-2.5-2.5h5",

  // Messages and diagnostics
  information: "M14.5 8a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0ZM8.5 7.5v4m0-7v.25",
  lightbulb: "M6 11v-.5c0-1.5-2.5-2.2-2.5-5a4.5 4.5 0 0 1 9 0c0 2.8-2.5 3.5-2.5 5v.5M6 13h4m-3 2h2",
  important:
    "M3 2h10a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H8l-3 3v-3H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Zm5 3v2.5m0 2v.25",
  warning:
    "M7.1 2.5a1 1 0 0 1 1.8 0l5.7 10a1 1 0 0 1-.9 1.5H2.3a1 1 0 0 1-.9-1.5l5.7-10ZM8 6v3m0 2.5v.25",
  caution: "M5 1.5h6l3.5 3.5v6L11 14.5H5L1.5 11V5L5 1.5ZM8 4.5v4m0 2.5v.25",
  debug:
    "M4.5 6h7v4.5a3.5 3.5 0 0 1-7 0ZM6 6V5a2 2 0 1 1 4 0v1M5 2l1.5 1.5M11 2 9.5 3.5M8 9v5M2 5l2.5 2M14 5l-2.5 2M2 9h2.5M14 9h-2.5M2 13l2.5-2M14 13l-2.5-2",

  // Data and tools
  contrast: "M8 2a6 6 0 1 1 0 12 6 6 0 1 1 0-12ZM8 2v12M6 2.5v11M4 3.5v9",
  "list-plus": "M2 3.5h6M2 7.5h4M2 11.5h6M9 7.5h5M11.5 5v5",
  "list-minus": "M2 3.5h6M2 7.5h4M2 11.5h6M9 7.5h5",
  cube: "M8 1.5 14 5v6l-6 3.5L2 11V5ZM2 5l6 3.5L14 5M8 8.5v6",
  visibility: "M1.5 8Q8-2 14.5 8 8 18 1.5 8ZM10 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0",
  chart: "M2.5 2.5v11h11M5 9.5l3-3 2 2 4-5",
  table: "M1.5 2.5h13v11h-13ZM1.5 6.5h13M1.5 10.5h13M6.5 6.5v7",
  document: "M3.5 1.5h5l4 4v9h-9ZM8.5 1.5v4h4M6 8.5h4M6 11.5h3",
  "ruler-plus": "M2.5 2.5v11h11ZM5.5 9.5v1h1M11.5 1.5v5M9 4.5h5",
  "database-export":
    "M10 4a4 2 0 1 1-8 0 4 2 0 1 1 8 0ZM2 4v8c0 1.1 1.8 2 4 2M2 8c0 1.1 1.8 2 4 2M10 4v2M8 10h6M11.5 7.5 14 10l-2.5 2.5",
  "insert-above": "M6 4.5h5M8.5 2v5M2.5 9.5h11v4h-11Z",
  "insert-below": "M2.5 2.5h11v4h-11ZM6 11.5h5M8.5 9v5",
  console: "M1.5 2.5h13v11h-13ZM4.5 5.5l2 2-2 2M8.5 10.5H12",
  storage:
    "M2.5 4a5.5 2.25 0 1 0 11 0 5.5 2.25 0 1 0-11 0v8a5.5 2.25 0 0 0 11 0V4M2.5 8a5.5 2.25 0 0 0 11 0",
  signpost: "M8.5 1.5v3m0 5v5M2.5 4.5h9L14 7l-2.5 2.5h-9Z",
  sliders:
    "M2 5.5h3.5m4 0H14M2 10.5h6.5m4 0H14M5.5 5.5a2 2 0 1 0 4 0 2 2 0 1 0-4 0m3 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
  "source-code": "M5 4 1.5 8 5 12M11 4l3.5 4-3.5 4M9.25 2.5l-2.5 11",
  filter: "M2 2.5h12L9.5 8v4L6.5 14V8Z",
  "sort-ascending": "M2 3.5h6M2 7.5h4M2 11.5h2M11.5 13V3M9 5.5 11.5 3 14 5.5",
  "sort-descending": "M2 3.5h2M2 7.5h4M2 11.5h6M11.5 3v10M9 10.5l2.5 2.5 2.5-2.5",
  print: "M4.5 5.5v-4h7v4M4.5 10.5h-3v-5h13v5h-3M4.5 8.5h7v5h-7Z",
  export: "M2.5 9.5v4h11v-4M8.5 10.5v-9M5 5l3.5-3.5L12 5",
};

const attributes = Object.freeze({
  viewBox: "0 0 16 16",
  width: "16",
  height: "16",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": "1.25",
  "stroke-linecap": "round",
  "stroke-linejoin": "round",
  "aria-hidden": "true",
});
// The three short strokes read as dots at the heavier weight.
const dots = Object.freeze({ ...attributes, "stroke-width": "2" });

module.exports = new Map(
  Object.entries(paths).map(([name, d]) => [
    name,
    Object.freeze({ tag: "svg", attributes: name === "more" ? dots : attributes, d }),
  ]),
);
