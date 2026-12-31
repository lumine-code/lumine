"use strict";

// Keep the source and bundled workers on exactly the same TeX extension
// allowlist. No HTML, autoload or user-directed module loading.
const { mathjax } = require("@mathjax/src/mjs/mathjax.js");
const { TeX } = require("@mathjax/src/mjs/input/tex.js");
const { SVG } = require("@mathjax/src/mjs/output/svg.js");
const { liteAdaptor } = require("@mathjax/src/mjs/adaptors/liteAdaptor.js");
const { HTMLHandler } = require("@mathjax/src/mjs/handlers/html/HTMLHandler.js");
const { FindTeX } = require("@mathjax/src/mjs/input/tex/FindTeX.js");
const { Configuration } = require("@mathjax/src/mjs/input/tex/Configuration.js");
const { CommandMap } = require("@mathjax/src/mjs/input/tex/TokenMap.js");
const { default: TexError } = require("@mathjax/src/mjs/input/tex/TexError.js");

const configurations = [
  require("@mathjax/src/mjs/input/tex/base/BaseConfiguration.js").BaseConfiguration,
  require("@mathjax/src/mjs/input/tex/ams/AmsConfiguration.js").AmsConfiguration,
  require("@mathjax/src/mjs/input/tex/newcommand/NewcommandConfiguration.js")
    .NewcommandConfiguration,
  require("@mathjax/src/mjs/input/tex/configmacros/ConfigMacrosConfiguration.js")
    .ConfigMacrosConfiguration,
  require("@mathjax/src/mjs/input/tex/noundefined/NoUndefinedConfiguration.js")
    .NoUndefinedConfiguration,
  require("@mathjax/src/mjs/input/tex/action/ActionConfiguration.js").ActionConfiguration,
  require("@mathjax/src/mjs/input/tex/color/ColorConfiguration.js").ColorConfiguration,
  require("@mathjax/src/mjs/input/tex/boldsymbol/BoldsymbolConfiguration.js")
    .BoldsymbolConfiguration,
  require("@mathjax/src/mjs/input/tex/braket/BraketConfiguration.js").BraketConfiguration,
  require("@mathjax/src/mjs/input/tex/cancel/CancelConfiguration.js").CancelConfiguration,
  require("@mathjax/src/mjs/input/tex/mathtools/MathtoolsConfiguration.js").MathtoolsConfiguration,
  require("@mathjax/src/mjs/input/tex/mhchem/MhchemConfiguration.js").MhchemConfiguration,
  require("@mathjax/src/mjs/input/tex/textcomp/TextcompConfiguration.js").TextcompConfiguration,
  require("@mathjax/src/mjs/input/tex/textmacros/TextMacrosConfiguration.js")
    .TextMacrosConfiguration,
  require("@mathjax/src/mjs/input/tex/unicode/UnicodeConfiguration.js").UnicodeConfiguration,
  require("@mathjax/src/mjs/input/tex/upgreek/UpgreekConfiguration.js").UpgreekConfiguration,
];

module.exports = {
  mathjax,
  TeX,
  SVG,
  liteAdaptor,
  HTMLHandler,
  FindTeX,
  Configuration,
  CommandMap,
  TexError,
  configurations,
};
