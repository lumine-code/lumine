"use strict";

function parseFrontMatter(content) {
  const opening = /^\uFEFF?---(?:(yaml|yml|json))?[ \t]*\r?\n/.exec(content);
  if (!opening) return { content, data: null };
  const remainder = content.slice(opening[0].length);
  const closing = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m.exec(remainder);
  if (!closing) return { content, data: null };

  const source = remainder.slice(0, closing.index);
  let data;
  if (opening[1] === "json") {
    data = source.trim() ? JSON.parse(source) : null;
  } else {
    data = require("yaml").parse(source);
  }
  return { content: remainder.slice(closing.index + closing[0].length), data };
}

// Nested objects render as tables in the containing cell. A repeated alias
// is valid unless it points at a table still being expanded.
function renderTable(md, variables, ancestors, env) {
  if (variables == null || typeof variables !== "object") {
    return "";
  }
  if (ancestors.has(variables)) throw new SyntaxError("Front matter contains cyclic variables");
  ancestors.add(variables);

  const entries = Object.entries(variables);

  if (!entries.length) {
    ancestors.delete(variables);
    return "";
  }

  const markdownRows = [
    entries.map((entry) => entry[0]),
    entries.map((_entry) => "--"),
    entries.map((entry) => {
      if (entry[1] !== null && typeof entry[1] === "object" && !Array.isArray(entry[1])) {
        // Remove all newlines, or they ruin formatting of parent table
        return md
          .render(renderTable(md, entry[1], ancestors, env), env && { ...env })
          .replace(/\n/g, "");
      } else {
        return entry[1];
      }
    }),
  ];

  ancestors.delete(variables);
  return markdownRows.map((row) => "| " + row.join(" | ") + " |").join("\n") + "\n";
}

module.exports = function withFrontMatter(md, content, env) {
  const { content: body, data } = parseFrontMatter(content);
  return renderTable(md, data?.vars, new Set(), env) + "\n" + body;
};
