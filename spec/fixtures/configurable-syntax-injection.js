const { Disposable } = require("@lumine-code/event-kit");

const enabled = (grammars) => grammars.config.get("editor.showInvisibles");

function registerJsonInjection(grammars, language) {
  return grammars.addInjectionPoint("source.js", {
    type: "template_string",
    language,
    content: (node) => node.firstNamedChild,
  });
}

exports.registerDynamicInjection = (grammars) =>
  registerJsonInjection(grammars, () => (enabled(grammars) ? "json" : null));

exports.registerBroadConfigInjection = (grammars) =>
  registerJsonInjection(grammars, () =>
    grammars.config.get().editor.showInvisibles ? "json" : null,
  );

exports.registerConditionalInjection = (grammars) =>
  enabled(grammars) ? registerJsonInjection(grammars, "json") : new Disposable();

exports.registerSourceInjection = (grammars, source) =>
  registerJsonInjection(grammars, () =>
    grammars.config.getSources().includes(source) ? "json" : null,
  );

exports.registerSelectorInjection = (grammars, selector) =>
  grammars.config.getScopeSelectors().includes(selector)
    ? registerJsonInjection(grammars, "json")
    : new Disposable();
