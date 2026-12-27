const Grim = require("@lumine-code/grim");

exports.warnIfLeakingPathSubscriptions = async function (
  specName = "",
  strict = process.env.LUMINE_TEST_LEAKS === "1",
) {
  const client = globalThis.lumine?.fileWatchClient;
  if (!client || client.isClosed) return;
  // Owners suppress callbacks synchronously. Settle their queued releases before
  // checking only this environment, never another window or main configuration.
  await client.settlePendingTeardown();
  const paths = [...client.handles.values()]
    .filter((handle) => !handle.isDisposed)
    .map((handle) => handle.path);
  await client.disposeAll();
  if (!paths.length) return;
  const message = `Leaking file watchers${specName ? ` in ${specName}` : ""}`;
  if (strict) throw new Error(message + ": " + paths.join(", "));
  console.error("WARNING: " + message + ":", paths);
};

exports.ensureNoDeprecatedFunctionCalls = function () {
  const deprecations = Grim.getDeprecations();
  Grim.clearDeprecations();
  if (!deprecations.length) return;

  const output = [];
  for (const deprecation of deprecations) {
    const title = `${deprecation.originName} is deprecated. ${deprecation.message}`;
    output.push(title, "-".repeat(title.length));
    for (const stack of deprecation.getStacks()) {
      for (const { functionName, location } of stack) {
        output.push(`${functionName} -- ${location}`);
      }
    }
    output.push("");
  }
  const names = deprecations.map(({ originName }) => originName).join(", ");
  const error = new Error(`Deprecated function(s) ${names} were called.`);
  error.stack = output.join("\n");
  throw error;
};
