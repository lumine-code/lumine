// The syntax worker reads scalar metadata and bounded source slices.
exports.inspect = (context) => {
  const runtime = require("../src/syntax/tree-sitter/runtime");
  const scheduler = require("../src/syntax/tree-sitter/scheduler");
  const root = context.getRootSyntaxNode();
  return {
    revision: context.buffer.getTextRevision(),
    length: context.buffer.getLength(),
    rows: context.buffer.getLineCount(),
    rootEndIndex: root?.endIndex ?? null,
    rootHasError: root?.hasError ?? null,
    allocatedMemoryBytes: runtime.memory?.buffer.byteLength ?? null,
    resources: runtime.resourceState?.() ?? null,
    parserJobs: {
      activeLegacy: scheduler.active,
      queuedLegacy: scheduler.queue.length,
      scheduledSlices: scheduler.slices?.length ?? null,
    },
    processMemory: process.memoryUsage(),
  };
};

exports.inspectInjectionViewport = (context, { points }) => ({
  javascriptLayers: context
    .getLanguageLayers()
    .filter((layer) => layer.scopeName === "source.js" && layer.rootNode).length,
  nodeTypes: points.map((point) => context.getSyntaxNodeAtBufferPosition(point)?.type ?? null),
});
