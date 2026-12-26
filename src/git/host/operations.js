const SystemGitService = require("./system-git-service");
const GitBlobCache = require("./git-blob-cache");
const GitRepositoryTrust = require("../git-repository-trust");
const { normalizeGitOperationError } = require("../git-error");
const { DEFER_REPOSITORY_READ_POSTFLIGHT } = SystemGitService;

function repositoryReadOptions(context = {}, options = {}) {
  return {
    ...options,
    signal: context.signal,
    [DEFER_REPOSITORY_READ_POSTFLIGHT]: context[DEFER_REPOSITORY_READ_POSTFLIGHT] === true,
  };
}

// The git-host worker's operation registry. This layer keeps system Git and its
// output parsing outside the renderer while preserving GitRepository's payload
// and result contract.
module.exports = function createGitHostOps(
  runner,
  {
    repositoryTrust = new GitRepositoryTrust(runner),
    systemGitService = new SystemGitService({ runner, repositoryTrust }),
    blobCache = new GitBlobCache(),
  } = {},
) {
  const invoke = async (operation, callback) => {
    try {
      return await callback(systemGitService);
    } catch (error) {
      throw normalizeGitOperationError(error, { operation });
    }
  };

  return {
    [Symbol.dispose]: () => {
      repositoryTrust.dispose();
      systemGitService.dispose?.();
    },
    discoverRepository: ({ startPath }, context) => repositoryTrust.discover(startPath, context),
    trustRepository: (payload, context) => repositoryTrust.trust(payload, context),
    operation: (payload, context) => systemGitService.performOperation(payload, context),
    initialize: (payload, context) => systemGitService.initializeRepository(payload, context),
    clone: (payload, context) => systemGitService.cloneRepository(payload, context),
    snapshot: ({ descriptor, request, options = {} }, context) =>
      invoke("snapshot", (service) =>
        service.snapshot(descriptor, request, repositoryReadOptions(context, options)),
      ),

    readHead: ({ descriptor, options = {} }, context) =>
      invoke("readHead", (service) =>
        service.readHead(descriptor, repositoryReadOptions(context, options)),
      ),

    diff: ({ descriptor, request, maxBytes }, context) =>
      invoke("diff", (service) =>
        service.diff(descriptor, request, repositoryReadOptions(context, { maxBytes })),
      ),

    history: (payload, context) =>
      invoke("history", (service) => service.history(payload.descriptor, payload.request, context)),

    commit: (payload, context) =>
      invoke("commit", (service) =>
        service.commit(payload.descriptor, { revision: payload.revision }, context),
      ),

    describe: (payload, context) =>
      invoke("describe", (service) => service.describe(payload.descriptor, context)),

    branchesContaining: (payload, context) =>
      invoke("branchesContaining", (service) =>
        service.branchesContaining(payload.descriptor, payload.request, context),
      ),

    fileMode: (payload, context) =>
      invoke("fileMode", (service) => service.fileMode(payload.descriptor, payload.path, context)),

    submodulePaths: (payload, context) =>
      invoke("submodulePaths", (service) => service.submodulePaths(payload.descriptor, context)),

    readObjects: (payload, context) =>
      invoke("readObjects", async (service) => {
        const objects = await service.readObjects(payload.descriptor, payload.requests, context);
        if (!payload.encoding || payload.encoding === "buffer") return objects;
        return objects.map((object) =>
          object ? { ...object, content: object.content.toString(payload.encoding) } : null,
        );
      }),

    blame: (payload, context) =>
      invoke("blame", (service) => service.blame(payload.descriptor, payload.request, context)),

    readConfig: (payload, context) =>
      invoke("readConfig", (service) =>
        service.readConfig(payload.descriptor, payload.keys, context),
      ),

    checkIgnoredPaths: ({ descriptor, paths }, context) =>
      invoke("checkIgnoredPaths", (service) =>
        service.checkIgnoredPaths(descriptor, paths, repositoryReadOptions(context)),
      ),

    readRemotes: (payload, context) =>
      invoke("readRemotes", (service) => service.readRemotes(payload.descriptor, context)),

    compareText: ({ descriptor, oldText, newText, algorithm, timeoutMs }, { signal }) =>
      invoke("compareText", (service) =>
        service.compareText(descriptor, oldText, newText, { algorithm, timeoutMs, signal }),
      ),

    // Reuse immutable baseline blobs across edits. Mutable index expressions
    // are only a fallback before the first status snapshot identifies the blob.
    lineDiff: async (payload, { signal }) => {
      const {
        descriptor,
        relativePosixPath,
        headOid,
        base = "head",
        baselineOid,
        baselinePath = relativePosixPath,
        baselineKnownMissing = false,
        skipMissingBaseline = false,
        text,
        ignoreCrAtEol,
        algorithm,
      } = payload;
      if (base !== "head" && base !== "index") {
        throw new TypeError(`Unsupported line diff baseline: ${base}`);
      }
      signal?.throwIfAborted();
      const revision = headOid || "HEAD";
      let blob;
      const request = baselineOid
        ? { oid: baselineOid }
        : base === "index"
          ? { source: "index", path: baselinePath }
          : { revision, path: baselinePath };
      if (baselineKnownMissing) {
        blob = null;
      } else if (baselineOid || (base === "head" && headOid)) {
        const key = baselineOid
          ? `${descriptor.gitDirectory}\0blob\0${baselineOid}`
          : `${descriptor.gitDirectory}\0${baselinePath}\0${headOid}`;
        blob = await blobCache.getOrLoad(
          key,
          ({ signal: sharedSignal }) =>
            invoke("lineDiff", async (service) => {
              const [loadedBlob] = await service.readObjects(descriptor, [request], {
                signal: sharedSignal,
              });
              return loadedBlob;
            }),
          { signal },
        );
      } else {
        [blob] = await invoke("lineDiff", (service) =>
          service.readObjects(descriptor, [request], { signal }),
        );
      }
      signal?.throwIfAborted();
      if (skipMissingBaseline && blob == null) return [];
      return invoke("lineDiff", (service) =>
        service.lineDiff(blob?.content ?? "", text, {
          descriptor,
          algorithm,
          ignoreCrAtEol,
          signal,
        }),
      );
    },

    // Keep raw command errors intact: callers use their command, exitCode,
    // stderr, and ERR_GIT_COMMAND_FAILED fields directly.
    exec: (payload, context) => systemGitService.exec(payload, context),

    execRepository: (payload, context) => systemGitService.execRepository(payload, context),

    writeRepositoryCommandOutput: (payload, context) =>
      systemGitService.writeRepositoryCommandOutput(payload, context),
  };
};
