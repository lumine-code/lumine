const Host = require("../../src/syntax/worker/host");
const { configuration } = require("../../src/syntax/worker/environment");

module.exports = async function openSyntaxDocument({
  files = ["language-python/grammars/python.json"],
  text = "class Record:",
} = {}) {
  const host = new Host();
  try {
    for (const [key, schema] of Object.entries(require("../../src/config/schema")))
      host.config.setSchema(key, schema);
    const grammars = files.map((name) => {
      const file = require.resolve(name);
      return { file, definition: require("@lumine-code/season").readFileSync(file) };
    });
    const { definition } = grammars[0];
    await host.dispatch("environment", {
      version: 1,
      configuration: configuration(host.config),
      grammars,
      modules: [],
      specMode: true,
    });
    const data = { session: 1, revision: 9, scopeName: definition.scopeName, path: "example.py" };
    await host.dispatch("open", data);
    await host.dispatch("append", { session: 1, text });
    await host.dispatch("initialize", data);
    await host.dispatch("settle", data);
    return { host, data };
  } catch (error) {
    host.close();
    throw error;
  }
};
