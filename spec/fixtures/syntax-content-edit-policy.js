module.exports = ({ before, oldText, newText }) =>
  /\S/.test(before) && /^[A-Za-z0-9_ ]*$/.test(oldText + newText);

module.exports.canStartWordOnNewLine = ({ scopeName, before }) =>
  scopeName === "source.child" && before === "ready:";

module.exports.canAppendToWordLine = ({ scopeName, before, newText }) =>
  scopeName === "source.child" && before.startsWith("    name") && "[]".includes(newText);

module.exports.canJoinWordLine = ({ scopeName, before, newText, after }) =>
  (scopeName === "source.child" || scopeName === "source.python") &&
  before === "    na" && ["m", "mł", "mło"].includes(newText) && after === "e = 1";
