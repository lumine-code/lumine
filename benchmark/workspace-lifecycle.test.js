"use strict";

const { test } = require("node:test");
const { exercise } = require("./helpers/workspace-lifecycle");

test(
  "release documents, repositories and subscriptions across workspace cycles",
  { timeout: 180000 },
  async (t) => {
    const grammars = lumine.grammars;
    const previous = grammars.syntaxExecution;
    const service = grammars.syntaxWorkerService;
    grammars.syntaxExecution = "worker";
    t.after(() => {
      if (grammars.syntaxWorkerService !== service) {
        grammars.syntaxWorkerService?.dispose();
        grammars.syntaxWorkerService = service;
      }
      grammars.syntaxExecution = previous;
    });
    const first = [];
    const result = await exercise(5, (cycle, state, refs) => {
      if (cycle === 0) first.push(...refs);
    });
    // GC scheduling varies. Report reachability, but only enforce resources
    // whose lifecycle has a synchronous or explicitly awaited end.
    result.metrics.uncollectedFirstCycleCount = first.filter((ref) => ref.deref()).length;
    console.log("LUMINE_PERF=" + JSON.stringify(result));
  },
);
