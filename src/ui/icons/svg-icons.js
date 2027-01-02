// Each control uses a single path on the same 16 x 16 grid.
const windowFrame = "M2 3h12v10H2Z";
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
  minus: "M3 8h10",
  plus: "M3 8h10M8 3v10",
  undo: "M6 4 2 8l4 4M2 8h7q4 0 5 4",
  redo: "M10 4l4 4-4 4M14 8H7q-4 0-5 4",
  reload: "M13.5 6A5.75 5.75 0 1 0 13 11M13.5 2.5V6H10",
  run: "M4 3l8 5-8 5Z",
  "run-next": "M2 4l5.5 4L2 12ZM11.5 3.5v9M9 10l2.5 2.5L14 10",
  "run-all": "M2 3.5 8 8l-6 4.5ZM8 3.5 14 8l-6 4.5Z",
  stop: "M3.5 3.5h9v9h-9Z",
  power: "M8 2v6M4.5 3.8a5.75 5.75 0 1 0 7 0",
  trash: "M2 4h12M6 4V2h4v2M4 4l.75 10h6.5L12 4M7 7v4M9 7v4",
  more: "M3 8h.25M8 8h.25M13 8h.25",
  "arrow-left": "M13 8H3M7.5 3.5 3 8l4.5 4.5",
  "arrow-right": "M3 8h10M8.5 3.5 13 8l-4.5 4.5",
  "arrow-up": "M8 13V3M3.5 7.5 8 3l4.5 4.5",
  "arrow-down": "M8 3v10M3.5 8.5 8 13l4.5-4.5",
  "move-up": "M3 2h10M8 14V5M4 9l4-4 4 4",
  "move-down": "M3 14h10M8 2v9M4 7l4 4 4-4",
  clear: "M4 4l8 8M12 4l-8 8",
  "clear-all": "M2 4h12M2 8h5M2 12h4M9 8l5 5M14 8l-5 5",

  // Windows and layout
  window: windowFrame + "M2 6.5h12",
  split: windowFrame + "M8 3v10",
  maximize: "M3 3h10v10H3Z",
  restore: "M3 5.5h7.5V13H3ZM5.5 5.5V3H13v7.5h-2.5",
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
  search: "M11 6.5a4.5 4.5 0 1 1-9 0 4.5 4.5 0 1 1 9 0ZM10 10l4 4",
  regex: "M3.5 11.5a.75.75 0 1 1-1.5 0 .75.75 0 1 1 1.5 0ZM10 2v9M6 4.25l8 4.5M6 8.75l8-4.5",
  pcre2: "M1.5 11h.5M6 3v7M3 4.75l6 3.5M3 8.25l6-3.5M10.5 8a2 2 0 0 1 4 0c0 1.5-2 2.5-4 5h4",
  "match-case":
    "M1 12.5 4.5 3 8 12.5M2.25 9h4.5M10 7q4-1.75 4 1.5v4M14 9.25h-2q-2.5 0-2.5 1.75c0 2.25 3.5 2 4.5 0",
  selection: "M1.5 4v2M5 4h9.5v2H5ZM1.5 10H9v2H1.5ZM12 10v2M14.5 10v2",
  "whole-word": "M1.5 3v5M5 3v5M8 3v5M11 3v5M14.5 3v5M3.5 10.5V13h9v-2.5",
  "context-before": "M2 4h8M2 8h8M2 12h12",
  "context-after": "M2 4h12M2 8h8M2 12h8",
  wrap: "M13 3v4q0 2-2 2H2M6 5 2 9l4 4",
  "wrap-off": "M13 3v2M7 9H2M6 5 2 9l4 4M9.5 7.5l5 5M14.5 7.5l-5 5",
  "git-branch":
    "M5.5 3.5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 1 1 3.5 0ZM5.5 12.5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 1 1 3.5 0ZM14 3.5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 1 1 3.5 0ZM3.75 5.25v5.5M12.25 5.25c0 5-8.5 1-8.5 5.5",
  lock: "M3 7h10v7H3ZM5 7V5a3 3 0 1 1 6 0v2M8 10v1.5",
  unlock: "M3 7h10v7H3ZM5 7V5a3 3 0 1 1 6 0M8 10v1.5",
  "user-plus":
    "M8.5 5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0ZM1.5 13v-1a4.5 4.5 0 0 1 9 0v1M12.5 5.5v5m-2.5-2.5h5",

  // Messages and diagnostics
  info: "M14.5 8a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0ZM8 7.5v4m0-7v.25",
  lightbulb: "M6 11v-.5c0-1.5-2.5-2.2-2.5-5a4.5 4.5 0 0 1 9 0c0 2.8-2.5 3.5-2.5 5v.5M6 13h4m-3 2h2",
  important:
    "M3 2h10a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H8l-3 3v-3H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Zm5 3v2.5m0 2v.25",
  warning:
    "M7.1 2.5a1 1 0 0 1 1.8 0l5.7 10a1 1 0 0 1-.9 1.5H2.3a1 1 0 0 1-.9-1.5l5.7-10ZM8 6v3m0 2.5v.25",
  caution: "M5 1.5h6l3.5 3.5v6L11 14.5H5L1.5 11V5L5 1.5ZM8 4.5v4m0 2.5v.25",
  bug: "M4.5 6h7v4.5a3.5 3.5 0 0 1-7 0ZM6 6V5a2 2 0 1 1 4 0v1M5 2l1.5 1.5M11 2 9.5 3.5M8 9v5M2 5l2.5 2M14 5l-2.5 2M2 9h2.5M14 9h-2.5M2 13l2.5-2M14 13l-2.5-2",

  // Data and tools
  contrast: "M8 2a6 6 0 1 1 0 12 6 6 0 1 1 0-12ZM8 2v12M6 2.5v11M4 3.5v9",
  "list-plus": "M2 4h6M2 8h4M2 12h6M9 8h5M11.5 5.5v5",
  "list-minus": "M2 4h6M2 8h4M2 12h6M9 8h5",
  cube: "M8 1.5 14 5v6l-6 3.5L2 11V5ZM2 5l6 3.5L14 5M8 8.5v6",
  eye: "M1.5 8Q8-2 14.5 8 8 18 1.5 8ZM10 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0",
  chart: "M2 2v11.5h12M4.5 9.5 8 6l2 2 4-5",
  table: "M2 2.5h12v11H2ZM2 6.5h12M2 10h12M6.5 6.5v7",
  "file-text": "M3 1.5h6l4 4v9H3ZM9 1.5v4h4M6 8.5h4M6 11.5h3",
  "ruler-plus": "M2 2v12h12ZM5 9v2h2M11.5 1.5v5M9 4h5",
  "database-export":
    "M10 4a4 2 0 1 1-8 0 4 2 0 1 1 8 0ZM2 4v8c0 1.1 1.8 2 4 2M2 8c0 1.1 1.8 2 4 2M10 4v2M8 10h6M11.5 7.5 14 10l-2.5 2.5",
  "insert-above": "M5.5 4h5M8 1.5v5M2.5 9h11v5h-11Z",
  "insert-below": "M2.5 2h11v5h-11ZM5.5 12h5M8 9.5v5",
  terminal: "M2 3h12v10H2ZM4.5 6l2 2-2 2M8.5 10H11",
  database:
    "M2.5 4a5.5 2.25 0 1 0 11 0 5.5 2.25 0 1 0-11 0v8a5.5 2.25 0 0 0 11 0V4M2.5 8a5.5 2.25 0 0 0 11 0",
  milestone: "M8 1.5V4m0 5v5.5M2 4h9.5L14 6.5 11.5 9H2z",
  settings:
    "M2 5h3m4 0h5M2 11h6m4 0h2M5 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0m3 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
  code: "M5 4 1.5 8 5 12M11 4l3.5 4-3.5 4M9.25 2.5l-2.5 11",
  filter: "M2 3h12L9.5 8v4L6.5 14V8Z",
  "sort-ascending": "M2 4h6M2 8h4M2 12h2M11.5 13V3M9 5.5 11.5 3 14 5.5",
  "sort-descending": "M2 4h2M2 8h4M2 12h6M11.5 3v10M9 10.5l2.5 2.5 2.5-2.5",
  print: "M5 6V2h6v4M4 11H2V6h12v5h-2M5 9h6v5H5Z",
  export: "M2 9v4h12V9M8 10V2M4.5 5.5 8 2l3.5 3.5",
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
    Object.freeze({ attributes: name === "more" ? dots : attributes, d }),
  ]),
);
