"use strict";

// Remove exactly the container being rendered, including nested blocks.
// Read its original type and level before replacing tokens with empty text.
function omitContainer(tokens, index) {
  const opener = tokens[index];
  const closing = opener.type.replace(/_open$/, "_close");
  for (let i = index; i < tokens.length; i++) {
    const token = tokens[i];
    const last = token.type === closing && token.level === opener.level;
    token.type = "text";
    token.content = "";
    if (last) break;
  }
  return "";
}

function lineBreak(state, silent) {
  if (state.src.charAt(state.pos) !== "<") return false;
  const match = state.src.slice(state.pos).match(/^<br\s*\/?>/);
  if (!match) return false;
  if (!silent) state.push("html_inline", "breakline", 0).content = "<br>";
  state.pos += match[0].length;
  return true;
}

function omitHeading(state, startLine, _end, silent) {
  const start = state.bMarks[startLine] + state.tShift[startLine];
  if (state.src.charAt(start) !== "#") return false;
  const end = state.eMarks[startLine];
  let pos = start;
  while (pos < end && state.src.charAt(pos) === "#" && pos - start <= 6) pos++;
  if (pos - start > 6 || (pos < end && ![" ", "\t"].includes(state.src.charAt(pos)))) return false;
  if (!silent) state.line = startLine + 1;
  return true;
}

module.exports = function useStrictMode(md) {
  md.disable("lheading");
  for (const type of ["code_block", "fence", "image", "html_block"])
    md.renderer.rules[type] = () => "";
  for (const type of ["blockquote_open", "bullet_list_open", "ordered_list_open"])
    md.renderer.rules[type] = omitContainer;
  md.inline.ruler.before("html_inline", "only_allow_line_breaks", lineBreak);
  md.block.ruler.before("heading", "strip_heading", omitHeading);
  md.renderer.rules.html_inline = (tokens, index) =>
    tokens[index].tag === "breakline" ? tokens[index].content : "";
};
