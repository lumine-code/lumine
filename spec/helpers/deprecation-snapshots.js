const _ = require("@lumine-code/underscore-plus");
const Grim = require("@lumine-code/grim");

let grimDeprecationsSnapshot = null;
let stylesDeprecationsSnapshot = null;

function snapshotDeprecations() {
  grimDeprecationsSnapshot = _.clone(Grim.deprecations);
  return (stylesDeprecationsSnapshot = _.clone(lumine.styles.deprecationsBySourcePath));
}

function restoreDeprecationsSnapshot() {
  Grim.deprecations = grimDeprecationsSnapshot;
  return (lumine.styles.deprecationsBySourcePath = stylesDeprecationsSnapshot);
}

module.exports = { snapshotDeprecations, restoreDeprecationsSnapshot };
if (globalThis.jasmine) Object.assign(globalThis.jasmine, module.exports);
