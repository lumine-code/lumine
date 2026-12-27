"use strict";

const parseCoreFileURI = require("../core-file-uri");

exports.create = function create({ workspace }) {
  return function coreURIHandler(parsed) {
    const target = parseCoreFileURI(parsed);
    if (!target) return;
    const { filename, initialLine, initialColumn } = target;
    return workspace.open(filename, { initialLine, initialColumn, searchAllPanes: true });
  };
};
