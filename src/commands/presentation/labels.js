"use strict";

// Match whole segments only. Domain-specific casing belongs in a package's
// displayName. Keep settings, command search and static checks in agreement.
const ACRONYMS = new Map([
  ["ansi", "ANSI"],
  ["api", "API"],
  ["bibtex", "BibTeX"],
  ["ci", "CI"],
  ["csharp", "C#"],
  ["css", "CSS"],
  ["csv", "CSV"],
  ["docx", "DOCX"],
  ["dxf", "DXF"],
  ["eol", "EOL"],
  ["eslint", "ESLint"],
  ["gfm", "GFM"],
  ["github", "GitHub"],
  ["graphql", "GraphQL"],
  ["hcl", "HCL"],
  ["hsl", "HSL"],
  ["html", "HTML"],
  ["http", "HTTP"],
  ["ide", "IDE"],
  ["ifc", "IFC"],
  ["ini", "INI"],
  ["javascript", "JavaScript"],
  ["json", "JSON"],
  ["kdl", "KDL"],
  ["latex", "LaTeX"],
  ["lsp", "LSP"],
  ["mcp", "MCP"],
  ["noqa", "NOQA"],
  ["pdf", "PDF"],
  ["php", "PHP"],
  ["png", "PNG"],
  ["repl", "REPL"],
  ["rgb", "RGB"],
  ["sofistik", "SOFiSTiK"],
  ["sql", "SQL"],
  ["sqlite", "SQLite"],
  ["svg", "SVG"],
  ["synctex", "SyncTeX"],
  ["tcl", "Tcl"],
  ["tex", "TeX"],
  ["toml", "TOML"],
  ["typescript", "TypeScript"],
  ["ui", "UI"],
  ["uri", "URI"],
  ["url", "URL"],
  ["vscode", "VS Code"],
  ["xml", "XML"],
  ["yaml", "YAML"],
]);

function capitalize(word) {
  if (!word) return "";
  if (word.toLowerCase() === "github") return "GitHub";
  return word[0].toUpperCase() + word.slice(1);
}

function title(name) {
  return name
    .split("-")
    .map((word) => ACRONYMS.get(word.toLowerCase()) ?? capitalize(word))
    .join(" ");
}

function formatCommandName(name) {
  const [namespace, command] = name.split(":");
  return command === undefined ? title(namespace) : title(namespace) + ": " + title(command);
}

/**
 * @public
 * @status extended
 *
 * Format a package identifier for settings and package lists.
 *
 * @memberof require('lumine')
 * @param {String} name - The package name, for example `github-panel`.
 * @returns {String} The display name, for example `GitHub Panel`.
 */
function formatPackageName(name) {
  if (!name) return "";
  const words = name.replace(/([A-Z])|_+/g, " $1").trim();
  return title(capitalize(words));
}

const MAC_KEYS = {
  cmd: "\u2318",
  ctrl: "\u2303",
  alt: "\u2325",
  option: "\u2325",
  shift: "\u21e7",
  enter: "\u23ce",
  left: "\u2190",
  right: "\u2192",
  up: "\u2191",
  down: "\u2193",
  cmdorctrl: "\u2318",
};

const KEYS = {
  cmd: "Cmd",
  ctrl: "Ctrl",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
  enter: "Enter",
  left: "Left",
  right: "Right",
  up: "Up",
  down: "Down",
  cmdorctrl: "Ctrl",
};

// Display shifted punctuation with an explicit Shift modifier.
const SHIFTED = {
  "~": "`",
  _: "-",
  "+": "=",
  "|": "\\",
  "{": "[",
  "}": "]",
  ":": ";",
  '"': "'",
  "<": ",",
  ">": ".",
  "?": "/",
};

function formatStroke(stroke, mac) {
  const names = mac ? MAC_KEYS : KEYS;
  const keys = new Set();
  const parts = stroke.split("-");
  for (let i = 0; i < parts.length; i++) {
    // A bare hyphen and the key at the end of "ctrl--" both parse as two empty parts.
    const key = parts[i] || (parts[i - 1] === "" ? "-" : "");
    if (!key) continue;
    if (Object.hasOwn(names, key)) {
      keys.add(names[key]);
    } else if (Object.hasOwn(SHIFTED, key)) {
      keys.add(names.shift);
      keys.add(SHIFTED[key]);
    } else if (key.length === 1 || /^f\d{1,2}$/.test(key)) {
      keys.add(key.toUpperCase());
    } else {
      keys.add(mac ? key : capitalize(key));
    }
  }
  return [...keys].join(mac ? "" : "+");
}

/**
 * @public
 * @status extended
 *
 * Format a normalized key binding or chord for display as plain text.
 *
 * @memberof require('lumine')
 * @param {String} keystrokes - One or more space-separated keystrokes.
 * @param {String} [platform=process.platform] - The target platform.
 * @returns {String} The platform-specific keyboard shortcut label.
 */
function formatKeystroke(keystrokes, platform = process.platform) {
  if (!keystrokes) return keystrokes;
  return keystrokes
    .split(" ")
    .map((stroke) => formatStroke(stroke, platform === "darwin"))
    .join(" ");
}

module.exports = { formatCommandName, formatPackageName, formatKeystroke };
