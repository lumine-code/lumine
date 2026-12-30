const fs = require("fs");
const path = require("path");
const FileWatchSourcePlanner = require("./source-planner");
const FileWatchSourceRoutes = require("./source-routes");
const {
  absolutePath,
  containsPath,
  relativePath,
  ancestors,
  isMissingPathError,
  fileIdentity,
  watchSourceKey,
} = require("./paths");
const {
  MAX_QUEUED_EVENTS,
  deferred,
  abortError,
  serializeError,
  mergeChange,
} = require("./protocol");

const { createFileWatchTrace, summarizeFileWatchPayload } = require("./trace");

const DIRECTORY_PROBE_CONCURRENCY = 16;

function fingerprint(stat) {
  return stat ? `${fileIdentity(stat)}:${stat.size}:${stat.mtimeNs ?? stat.mtimeMs}` : null;
}

// Only compare keys after the plan signature has verified the descriptors,
// including canonical paths, identities, guard paths and main bindings.
function sameBindingKeys(previous, next) {
  if (!previous || previous.size !== next.size) return false;
  const keys = previous.keys();
  for (const key of next.keys()) if (keys.next().value !== key) return false;
  return true;
}

/** Logical fixed-path subscriptions and canonical directory source pooling. */
class FileWatchWorker {
  #sourcePlanner;

  constructor({
    engine,
    sendEvent,
    filesystem = fs.promises,
    platform = process.platform,
    settleDelay = 35,
    retryDelay = 30000,
  }) {
    this.engine = engine;
    this.sendEvent = sendEvent;
    this.fs = filesystem;
    this.platform = platform;
    this.settleDelay = settleDelay;
    this.retryDelay = retryDelay;
    this.sources = new Map();
    this.subscriptions = new Map();
    this.nextIncident = 0;
    this.pendingIncidents = new Map();
    this.#sourcePlanner = new FileWatchSourcePlanner({
      getFilesystem: () => this.fs,
      getPlatform: () => this.platform,
      stat: (targetPath, filesystem) => this.stat(targetPath, filesystem),
    });
    this.effectiveBindings = new WeakMap();
    this.closed = false;
    this.trace = createFileWatchTrace("worker");
  }

  get planningReads() {
    return this.#sourcePlanner.planningReads;
  }

  planningFilesystem() {
    return this.#sourcePlanner.planningFilesystem();
  }

  async stat(targetPath, filesystem = this.fs) {
    try {
      return await filesystem.stat(targetPath, { bigint: true });
    } catch (error) {
      if (isMissingPathError(error)) return null;
      throw error;
    }
  }

  waitFor(logical, operation) {
    const { signal } = logical.cancel;
    let cancel;
    return new Promise((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      Promise.resolve(operation).then(resolve, reject);
      if (signal.aborted) cancel();
    }).finally(() => signal.removeEventListener("abort", cancel));
  }

  resolveTarget(targetPath, filesystem) {
    return this.#sourcePlanner.resolveTarget(targetPath, filesystem);
  }

  plan(logical, coalesce) {
    return this.#sourcePlanner.plan(logical, coalesce);
  }

  refreshMember(logical, source) {
    source.routes = null;
    const committed = logical.bindings.get(source);
    const pending = logical.acquiring?.bindings.get(source);
    const descriptors =
      committed && pending ? new Map([...committed, ...pending]) : committed || pending;
    if (!descriptors?.size) {
      source.members.delete(logical);
      return;
    }
    // Plans own these immutable descriptors. A single binding map can also
    // serve membership unless a wider physical root adds relocation guards.
    if (
      !source.recursive ||
      [...descriptors.values()].every((descriptor) => descriptor.directory === source.path)
    ) {
      source.members.set(logical, descriptors);
      return;
    }
    const bindings = new Map();
    for (const [key, descriptor] of descriptors) {
      if (descriptor.directory === source.path) {
        bindings.set(key, descriptor);
        continue;
      }
      const cached = this.effectiveBindings.get(descriptor);
      if (cached?.coveringDirectory === source.path) {
        bindings.set(key, cached);
        continue;
      }
      const guardPaths = new Set(descriptor.guardPaths);
      if (source.recursive && descriptor.directory !== source.path) {
        // The physical parent receives relocation events for descendant
        // ancestors instead of a descendant stream's RootChanged signal.
        let current = source.path;
        for (const component of relativePath(source.path, descriptor.directory).split(path.sep)) {
          current = path.join(current, component);
          guardPaths.add(current);
        }
      }
      const effective = { ...descriptor, guardPaths, coveringDirectory: source.path };
      this.effectiveBindings.set(descriptor, effective);
      bindings.set(key, effective);
    }
    if (bindings.size) source.members.set(logical, bindings);
    else source.members.delete(logical);
  }

  coveringSource(logical, descriptor, excluded) {
    // Canonical ancestor keys avoid scanning every native source for each
    // descriptor, including fleets of unrelated fixed-file subscriptions.
    const candidates = ancestors(descriptor.directory)
      .map((directory) => this.sources.get(watchSourceKey(directory, true, false)))
      .filter(
        (source) =>
          source?.recursive &&
          source !== excluded &&
          !source.guard &&
          !source.invalid &&
          containsPath(source.path, descriptor.directory, true) &&
          (source.path !== descriptor.directory || source.identity === descriptor.identity),
      );
    const findFrom = (index) => {
      for (; index < candidates.length; index++) {
        const source = candidates[index];
        const descriptors = logical?.acquiring?.plan?.descriptors;
        const planned =
          descriptors?.get(watchSourceKey(source.path, false, false)) ||
          descriptors?.get(watchSourceKey(source.path, true, false)) ||
          descriptors?.get(watchSourceKey(source.path, false, true));
        if (planned) {
          // Preliminary identities can choose a candidate synchronously.
          // Final verification and migration still read afresh.
          if (
            planned.identity === source.identity &&
            !source.invalid &&
            this.sources.get(source.key) === source
          )
            return source;
          continue;
        }
        // macOS plans can omit a covering ancestor; late native readiness has
        // no logical plan at all. Both still need their own metadata probe.
        const read = this.stat(source.path, this.planningFilesystem());
        const pending = logical ? this.waitFor(logical, read) : read;
        return pending.then((stat) => {
          if (
            stat?.isDirectory() &&
            fileIdentity(stat) === source.identity &&
            !source.invalid &&
            this.sources.get(source.key) === source
          )
            return source;
          return findFrom(index + 1);
        });
      }
      return null;
    };
    return findFrom(0);
  }

  acquire(logical, descriptor) {
    const covering = this.coveringSource(logical, descriptor);
    return typeof covering?.then === "function"
      ? covering.then((source) => this.bindSource(logical, descriptor, source))
      : this.bindSource(logical, descriptor, covering);
  }

  bindSource(logical, descriptor, covering) {
    let source = covering || this.sources.get(descriptor.key);
    if (logical.cancelled) throw abortError(logical.path);
    if (!source || source.invalid || (!covering && source.identity !== descriptor.identity)) {
      source = {
        key: descriptor.key,
        path: descriptor.directory,
        identity: descriptor.identity,
        recursive: descriptor.recursive,
        guard: descriptor.guard,
        members: new Map(),
        ready: deferred(),
        armed: false,
        invalid: false,
      };
      this.trace?.("source-open", { id: logical.id, path: logical.path, source: descriptor });
      source.handle = this.engine.watchDirectory(
        source.path,
        { recursive: descriptor.recursive, guard: descriptor.guard },
        (message) => this.sourceEvent(source, message),
      );
      this.sources.set(source.key, source);
      source.handle.ready
        .then(async () => {
          source.armed = true;
          // A parent can finish arming while an earlier descendant lookup is
          // still in flight. Recheck after native readiness to adopt that late
          // source before its logical subscribers are acknowledged as ready.
          const parent = await this.coveringSource(
            null,
            { directory: source.path, identity: source.identity },
            source,
          );
          if (parent?.armed && !source.invalid) await this.consolidate(parent);
          else await this.consolidate(source);
          if (!source.coveredBy) source.ready.resolve();
        })
        .catch((error) => {
          if (!source.coveredBy) source.ready.reject(error);
        });
    }
    this.addBinding(logical, source, descriptor);
    return source;
  }

  addBinding(logical, source, descriptor) {
    const attempt = logical.acquiring;
    let bindings = attempt.bindings.get(source);
    if (!bindings) attempt.bindings.set(source, (bindings = new Map()));
    bindings.set(descriptor.key, descriptor);
    attempt.sources.set(source.key, source);
    // The committed binding already routes events during this acquisition.
    // A different physical source still needs immediate coverage.
    if (attempt.samePlan && logical.bindings.get(source)?.has(descriptor.key)) return;
    this.refreshMember(logical, source);
  }

  async consolidate(parent) {
    if (
      !parent.armed ||
      !parent.recursive ||
      parent.guard ||
      parent.invalid ||
      !parent.members.size ||
      this.sources.get(parent.key) !== parent
    )
      return;
    const stat = await this.stat(parent.path);
    if (!stat?.isDirectory() || fileIdentity(stat) !== parent.identity) {
      throw Object.assign(new Error("File watch covering root changed before migration"), {
        code: "ENOENT",
      });
    }
    if (parent.invalid || !parent.members.size || this.sources.get(parent.key) !== parent) return;
    const closing = [];
    for (const source of [...this.sources.values()]) {
      if (
        source === parent ||
        source.invalid ||
        !containsPath(parent.path, source.path, true) ||
        (source.path === parent.path && source.identity !== parent.identity)
      )
        continue;
      // The parent is armed before ownership moves. Retire the old generation
      // before cancellation can report ABORT_ERR or deliver a queued callback.
      source.invalid = true;
      source.coveredBy = parent;
      if (this.sources.get(source.key) === source) this.sources.delete(source.key);
      for (const logical of source.members.keys()) {
        for (const owner of [logical, logical.acquiring].filter(Boolean)) {
          if (owner.sources.get(source.key) !== source) continue;
          owner.sources.delete(source.key);
          owner.sources.set(parent.key, parent);
          const previous = owner.bindings.get(source);
          owner.bindings.delete(source);
          owner.bindings.set(
            parent,
            new Map([...(owner.bindings.get(parent) || []), ...(previous || [])]),
          );
        }
        this.refreshMember(logical, parent);
      }
      source.members.clear();
      source.routes = null;
      // Pending descendants can become ready through this armed parent even
      // when cancellation rejects their original native readiness promise.
      source.handle.dispose();
      const retired = Promise.all([source.handle.closed, source.retiredClosed]);
      Promise.all([parent.ready.promise, retired]).then(source.ready.resolve, source.ready.reject);
      closing.push(retired);
    }
    // Awaiting the new parent's ready is also a relocation barrier on Windows:
    // no retired descendant directory handles remain open after it resolves.
    parent.retiredClosed = Promise.all([parent.retiredClosed, ...closing]);
    await parent.retiredClosed;
  }

  async release(logical, source) {
    source.members.delete(logical);
    source.routes = null;
    if (source.members.size) return;
    this.trace?.("source-close-start", {
      id: logical.id,
      path: logical.path,
      sourcePath: source.path,
    });
    source.invalid = true;
    if (this.sources.get(source.key) === source) this.sources.delete(source.key);
    source.handle.dispose();
    await Promise.all([source.handle.closed, source.retiredClosed]);
    this.trace?.("source-close-done", {
      id: logical.id,
      path: logical.path,
      sourcePath: source.path,
    });
  }

  sourceEvent(source, message) {
    this.trace?.("native-event", {
      sourcePath: source.path,
      sourceKey: source.key,
      invalid: source.invalid,
      subscriptions: [...source.members].map(([logical, bindings]) => ({
        id: logical.id,
        path: logical.path,
        canonicalTarget: logical.plan?.canonicalTarget,
        bindings: [...bindings.values()].map((descriptor) => ({
          directory: descriptor.directory,
          main: descriptor.main,
          guard: descriptor.guard,
          recursive: descriptor.recursive,
          guardPaths: [...descriptor.guardPaths],
        })),
        cancelled: logical.cancelled,
      })),
      type: message.type,
      reason: message.reason,
      error: message.error,
      ...summarizeFileWatchPayload(message.events || []),
    });
    if (source.coveredBy) return;
    if (message.type === "invalidate" || message.type === "error") {
      const reason = message.reason || "source-lost";
      const incident =
        message.incident == null
          ? `runtime:${this.incident(reason)}`
          : `native:${message.incident}`;
      source.invalid = true;
      if (this.sources.get(source.key) === source) this.sources.delete(source.key);
      for (const logical of source.members.keys()) {
        if (logical.cancelled) continue;
        if (message.type === "error") {
          this.emit(logical, "error", serializeError(message.error, logical.path));
        }
        logical.invalidation = { reason, incident };
        logical.rebind = true;
        this.schedule(logical);
      }
      return;
    }
    if (message.type === "guard" && !source.invalid) {
      for (const logical of source.members.keys()) {
        if (logical.cancelled) continue;
        logical.rebind = true;
        logical.checkFile = true;
        this.schedule(logical);
      }
      return;
    }
    if (message.type !== "changes" || source.invalid) return;
    let fileStatReads;
    let queuedAt;
    const routes = (source.routes ??= new FileWatchSourceRoutes(source));
    const knownCreations = routes.knownCreations(message.events);
    const touched = new Set();
    for (const event of message.events) {
      const { members, guards, removals } = routes.matches(event);
      for (const route of members) {
        const { logical, main } = route;
        if (logical.cancelled) continue;
        touched.add(logical);
        const guarded = guards?.has(route);
        if (guarded) {
          logical.rebind = true;
          logical.checkFile = true;
        }
        if (logical.kind === "file") {
          if (removals?.has(route)) {
            logical.nativePresence = false;
            logical.presenceVersion = (logical.presenceVersion || 0) + 1;
            logical.rebind = true;
            logical.checkFile = true;
          }
          if (main.length && event.path === logical.plan?.canonicalTarget) {
            if (event.action === "created") {
              logical.nativePresence = true;
              logical.presenceVersion = (logical.presenceVersion || 0) + 1;
            }
            logical.checkFile = true;
            if (event.contentChanged === true) {
              logical.contentVersion = (logical.contentVersion || 0) + 1;
              logical.contentChanged = true;
            }
            if (event.action !== "updated") logical.rebind = true;
            // Share only this native batch, and leave baselines and topology
            // verification on their own fresh reads.
            logical.fileStatReads =
              source.members.size > 1 &&
              !logical.initializing &&
              !logical.acquiring &&
              !logical.rebind
                ? (fileStatReads ??= new Map())
                : null;
          }
        } else {
          const eventPath = routes.directoryPath(route, event.path, guarded);
          if (eventPath === null) continue;
          this.queueDirectoryChange(
            logical,
            { action: knownCreations.has(event) ? "updated" : event.action, path: eventPath },
            event.action,
            (queuedAt ??= performance.now()),
          );
          if (logical.events.size > MAX_QUEUED_EVENTS) {
            logical.events.clear();
            logical.invalidation = {
              reason: "subscription-queue-overflow",
              incident: this.incident("subscription-queue-overflow"),
            };
          }
          if (eventPath === logical.path) logical.rebind = true;
        }
      }
    }
    for (const logical of touched) {
      if (logical.rebind || logical.checkFile || logical.events.size || logical.invalidation)
        this.schedule(logical);
    }
  }

  queueDirectoryChange(logical, event, nativeAction, queuedAt) {
    const { events } = logical;
    const previous = events.get(event.path);
    // A write cannot change a queued directory membership transition.
    // Keep its age and any exchange evidence without copying the entry.
    if (previous && nativeAction === "updated") return;
    // Keep the first hint's age across repeated writes. A recreation after
    // a transient Linux entry (no remaining action) starts a new interval.
    event.queuedAt = previous?.action ? (previous.queuedAt ?? queuedAt) : queuedAt;
    if (this.platform !== "linux") {
      mergeChange(events, event);
      return;
    }

    if (previous?.ifPresent) {
      if (nativeAction === "deleted") {
        // A later removal can delete an exchanged entry outright. Refresh
        // the queued entry so an in-flight metadata read is discarded.
        const action = previous.ifPresent === "updated" ? "deleted" : previous.action;
        events.set(event.path, { ...previous, action });
        return;
      }
      if (!previous.action) events.delete(event.path);
    }

    // Keep the raw creation evidence even if it merged into an update, or
    // a fixed-file subscriber already supplied a present baseline.
    const creations = previous?.creations || 0;
    if (nativeAction === "created") event.creations = creations + 1;
    mergeChange(events, event);
    if (nativeAction === "deleted" && creations) {
      // RENAME_EXCHANGE can produce a create followed by a delete for a
      // name whose directory entry still exists. Keep that ambiguity in the
      // bounded settle queue until we can distinguish it from a temporary
      // entry that was actually removed. A second creation can be the move
      // into a name that this same batch had already introduced.
      events.set(event.path, {
        path: event.path,
        action: events.get(event.path)?.action,
        queuedAt: event.queuedAt,
        ifPresent: previous.action === "created" && creations > 1 ? "created" : "updated",
      });
    }
  }

  async reconcileDirectory(logical, cutoff) {
    const pending = [];
    for (const event of logical.events.values()) {
      if (event.ifPresent && event.queuedAt <= cutoff) pending.push(event);
    }
    if (!pending.length) return;

    // A checkout can leave the entire queue ambiguous. Keep the filesystem
    // pool available to live documents and skip work retired by newer hints.
    const presence = new Uint8Array(pending.length);
    let next = 0;
    const probe = async () => {
      while (!logical.cancelled && next < pending.length) {
        const index = next++;
        const event = pending[index];
        if (logical.events.get(event.path) !== event) continue;
        try {
          // A dangling symlink is still a member of its directory.
          await this.fs.lstat(event.path);
          presence[index] = 1;
        } catch (error) {
          if (isMissingPathError(error) || logical.events.get(event.path) !== event) continue;
          next = pending.length;
          throw error;
        }
      }
    };
    const length = Math.min(pending.length, DIRECTORY_PROBE_CONCURRENCY);
    await this.waitFor(logical, Promise.all(Array.from({ length }, probe)));
    // Preserve queue order and publish nothing from a failed pass.
    for (const [index, event] of pending.entries()) {
      if (logical.events.get(event.path) !== event) continue;
      const action = presence[index] ? event.ifPresent : event.action;
      if (action) logical.events.set(event.path, { action, path: event.path });
      else logical.events.delete(event.path);
    }
  }

  emit(logical, type, payload) {
    this.trace?.("emit", {
      id: logical.id,
      path: logical.path,
      type,
      cancelled: logical.cancelled,
      payload: summarizeFileWatchPayload(payload),
    });
    if (!logical.cancelled) this.sendEvent({ id: logical.id, type, payload });
  }

  incident(reason) {
    // One OS overflow can invalidate several native sources in the same turn.
    // Share the recovery identity so multi-root consumers restart only once.
    let incident = this.pendingIncidents.get(reason);
    if (!incident) {
      incident = ++this.nextIncident;
      this.pendingIncidents.set(reason, incident);
      setImmediate(() => this.pendingIncidents.delete(reason));
    }
    return incident;
  }

  schedule(logical, delay = this.settleDelay) {
    this.trace?.("schedule", {
      id: logical.id,
      path: logical.path,
      delay,
      existingTimer: Boolean(logical.timer),
      processing: Boolean(logical.processing),
      initializing: logical.initializing,
      rebind: logical.rebind,
      checkFile: logical.checkFile,
      contentChanged: logical.contentChanged,
      invalidation: logical.invalidation,
      pending: [...logical.events.values()],
    });
    if (logical.timer && delay < logical.timerDelay) {
      // Fresh topology evidence should not wait out a previous permission or
      // broken-link retry backoff. Ordinary event coalescing keeps its timer.
      clearTimeout(logical.timer);
      logical.timer = null;
      this.trace?.("timer-fired", { id: logical.id, path: logical.path });
    }
    if (logical.cancelled || logical.timer || logical.initializing || logical.processing) return;
    logical.timerDelay = delay;
    logical.timer = setTimeout(() => {
      logical.timer = null;
      // Another path may have started this timer just before a save. Count
      // a full interval from each path's first hint, including both endpoints
      // of a rename delivered in the same native batch.
      const cutoff = logical.kind === "directory" ? performance.now() - this.settleDelay : Infinity;
      logical.nextSettleAt = null;
      logical.processing = this.update(logical, cutoff)
        .catch((error) => {
          if (logical.cancelled) return;
          this.emit(logical, "error", serializeError(error, logical.path));
          logical.invalidation = { reason: "source-lost", incident: this.incident("source-lost") };
          logical.rebind = true;
          logical.retry = true;
        })
        .finally(() => {
          logical.processing = null;
          if (
            !logical.cancelled &&
            (logical.rebind || logical.checkFile || logical.events.size || logical.invalidation)
          ) {
            // Reuse a single timer for the remaining group. Later arrivals
            // cannot move this deadline and a lone path waits only the balance.
            let delay = this.settleDelay;
            if (logical.retry) delay = this.retryDelay;
            else if (logical.nextSettleAt != null)
              delay = Math.max(1, Math.ceil(logical.nextSettleAt - performance.now()));
            logical.retry = false;
            this.schedule(logical, delay);
          }
        });
    }, delay);
  }

  async rebind(logical, initial = false) {
    let attempts = 0;
    while (!logical.cancelled) {
      let next;
      const acquired = new Map();
      const bindings = new Map();
      const attempt = { sources: acquired, bindings };
      logical.acquiring = attempt;
      try {
        // Share only concurrent preliminary reads. The verification below
        // must start fresh after every source is armed, so an earlier read
        // can never hide a topology change in the observation gap.
        next = await this.waitFor(logical, this.plan(logical, true));
        attempt.plan = next;
        attempt.samePlan = logical.plan?.signature === next.signature;
        // A deletion on an existing source can reach the new target even
        // before acquisition of its first binding.
        if (logical.kind === "file" && logical.plan?.canonicalTarget !== next.canonicalTarget)
          for (const source of logical.sources.values()) source.routes = null;
        this.trace?.("rebind-plan", {
          id: logical.id,
          path: logical.path,
          initial,
          exists: Boolean(next.stat),
          canonicalTarget: next.canonicalTarget,
          sources: [...next.descriptors.values()].map((source) => ({
            ...source,
            guardPaths: [...source.guardPaths],
          })),
        });
        for (const descriptor of next.descriptors.values()) {
          if (logical.cancelled) throw abortError(logical.path);
          const acquisition = this.acquire(logical, descriptor);
          const source =
            typeof acquisition?.then === "function"
              ? await this.waitFor(logical, acquisition)
              : acquisition;
          // Ancestors arm before their descendants. A second plan after all
          // ready acknowledgements closes creation/rename races during setup.
          await this.waitFor(logical, source.ready.promise);
        }
        if (logical.cancelled) throw abortError(logical.path);
        const verified = await this.waitFor(logical, this.plan(logical));
        this.trace?.("rebind-verified", {
          id: logical.id,
          path: logical.path,
          initial,
          exists: Boolean(verified.stat),
          canonicalTarget: verified.canonicalTarget,
          matches: verified.signature === next.signature,
          topologyChanged: logical.plan?.topology !== verified.topology,
        });
        if (verified.signature !== next.signature) {
          throw Object.assign(new Error("File watch target changed while arming"), {
            code: "ENOENT",
          });
        }
        for (const source of acquired.values()) {
          // A physical recursive ancestor need not occur in the logical plan.
          // Check its own root after arming, using a fresh metadata read.
          const verifiedRoot = [...verified.descriptors.values()].find(
            (descriptor) => descriptor.directory === source.path,
          );
          if (verifiedRoot?.identity === source.identity && !source.invalid) continue;
          const stat = await this.waitFor(logical, this.stat(source.path));
          if (!stat?.isDirectory() || fileIdentity(stat) !== source.identity || source.invalid) {
            throw Object.assign(new Error("File watch covering root changed while arming"), {
              code: "ENOENT",
            });
          }
        }
        const previous = logical.sources;
        const previousBindings = logical.bindings;
        logical.sources = acquired;
        logical.bindings = bindings;
        logical.acquiring = null;
        for (const source of acquired.values()) {
          // A recursive ancestor may have taken over while verification was
          // pending. The same plan alone does not imply the same routing.
          const prior = previousBindings.get(source);
          if (attempt.samePlan && sameBindingKeys(prior, bindings.get(source))) {
            bindings.set(source, prior);
          } else this.refreshMember(logical, source);
        }
        const oldPlan = logical.plan;
        logical.plan = verified;
        if (!initial && oldPlan?.topology !== verified.topology) {
          logical.invalidation ||= {
            reason: "target-changed",
            incident: this.incident("target-changed"),
          };
          if (logical.kind === "directory" && Boolean(oldPlan?.stat) !== Boolean(verified.stat)) {
            // A covered directory can receive timestamp updates while its new
            // main binding is being verified. Its known missing/present state
            // determines the root transition before those incidental updates.
            logical.events.set(logical.path, {
              path: logical.path,
              action: verified.stat ? "created" : "deleted",
            });
          } else if (
            logical.kind === "directory" &&
            verified.stat &&
            logical.events.get(logical.path)?.action === "deleted"
          ) {
            // On a case-insensitive volume the old spelling still names the
            // directory after a rename. Report activity on that fixed path
            // without claiming that its still-present root was deleted.
            logical.events.set(logical.path, { path: logical.path, action: "updated" });
          }
        }
        await Promise.all(
          [...previous.values()]
            .filter((source) => acquired.get(source.key) !== source)
            .map((source) => this.release(logical, source)),
        );
        return;
      } catch (error) {
        if (logical.acquiring === attempt) logical.acquiring = null;
        if (logical.kind === "file" && logical.plan?.canonicalTarget !== next?.canonicalTarget)
          for (const source of logical.sources.values()) source.routes = null;
        this.trace?.("rebind-error", {
          id: logical.id,
          path: logical.path,
          initial,
          error: serializeError(error),
        });
        await Promise.all(
          [...acquired.values()].map((source) => {
            if (logical.sources.get(source.key) !== source) return this.release(logical, source);
            this.refreshMember(logical, source);
          }),
        );
        // The filesystem may move between stat, realpath and native startup.
        // Retry its topology, but do not turn permission/resource errors into
        // an apparently armed watcher or spin indefinitely on a busy tree.
        if (!logical.cancelled && isMissingPathError(error) && ++attempts < 8) continue;
        throw error;
      } finally {
        if (logical.acquiring === attempt) logical.acquiring = null;
      }
    }
    throw abortError(logical.path);
  }

  async reconcileFile(logical, initial = false, contentChanged = false, fileStatReads) {
    const contentVersion = logical.contentVersion || 0;
    const presenceVersion = logical.presenceVersion || 0;
    let statRead = fileStatReads?.get(logical.path);
    if (!statRead) {
      statRead = this.stat(logical.path);
      if (fileStatReads) {
        fileStatReads.set(logical.path, statRead);
        const forget = () => fileStatReads.delete(logical.path);
        statRead.then(forget, forget);
      }
    }
    let stat = await this.waitFor(logical, statRead);
    if (!stat && logical.fingerprint !== null && !initial) {
      // Editors commonly replace a file via rename. A short second check keeps
      // the transient absence inside one update rather than closing its tab.
      await new Promise((resolve) => {
        logical.missingTimer = setTimeout(resolve, this.settleDelay);
        logical.finishMissing = resolve;
      });
      logical.missingTimer = null;
      logical.finishMissing = null;
      if (logical.cancelled) return;
      stat = await this.waitFor(logical, this.stat(logical.path));
    }
    const current = fingerprint(stat);
    this.trace?.("file-stat", {
      id: logical.id,
      path: logical.path,
      initial,
      before: logical.fingerprint,
      after: current,
      contentChanged,
      contentVersionBefore: contentVersion,
      contentVersionAfter: logical.contentVersion,
      plannedExists: Boolean(logical.plan?.stat),
    });
    if (initial && contentVersion === (logical.contentVersion || 0)) {
      // A content hint received before the baseline stat is already covered
      // by that initial read. Keep hints arriving during the stat operation:
      // their write may not be represented by its returned metadata.
      logical.contentChanged = false;
    }
    // Native backends distinguish reads from content activity. Trust their
    // content hints even when a write preserves size/mtime or also changes
    // atime; a second metadata heuristic here can discard genuine writes.
    if (!initial && (current !== logical.fingerprint || (current !== null && contentChanged))) {
      const action =
        current === null ? "deleted" : logical.fingerprint === null ? "created" : "updated";
      mergeChange(logical.events, { action, path: logical.path });
    }
    logical.fingerprint = current;
    if (presenceVersion === (logical.presenceVersion || 0)) {
      logical.nativePresence = current !== null;
    }
  }

  async update(logical, cutoff = Infinity) {
    this.trace?.("update-start", {
      id: logical.id,
      path: logical.path,
      rebind: logical.rebind,
      checkFile: logical.checkFile,
      contentChanged: logical.contentChanged,
      invalidation: logical.invalidation,
    });
    const rebind = logical.rebind;
    const checkFile = logical.checkFile;
    const contentChanged = logical.contentChanged;
    const fileStatReads = logical.fileStatReads;
    logical.rebind = false;
    logical.checkFile = false;
    logical.contentChanged = false;
    logical.fileStatReads = null;
    if (rebind) await this.rebind(logical);
    if (logical.cancelled) return;
    if (logical.kind === "file" && (rebind || checkFile))
      await this.reconcileFile(logical, false, contentChanged, rebind ? null : fileStatReads);
    if (logical.cancelled) return;
    if (this.platform === "linux" && logical.kind === "directory") {
      await this.reconcileDirectory(logical, cutoff);
      if (logical.cancelled) return;
    }
    if (logical.kind === "file" && Boolean(logical.plan?.stat) !== (logical.fingerprint !== null)) {
      // Creation/deletion can race the verified topology while old sources
      // are draining. Publish its change only after the matching content or
      // missing-target source is armed; a second handoff invalidation must
      // not erase that change while the renderer is acknowledging the first.
      logical.rebind = true;
      this.trace?.("handoff-deferred", {
        id: logical.id,
        path: logical.path,
        plannedExists: Boolean(logical.plan?.stat),
        currentExists: logical.fingerprint !== null,
        pending: [...logical.events.values()],
      });
      return;
    }
    if (logical.invalidation) {
      const invalidation = logical.invalidation;
      logical.invalidation = null;
      this.emit(logical, "invalidate", { path: logical.path, ...invalidation });
    }
    if (logical.events.size) {
      const events = [];
      for (const [path, event] of logical.events) {
        if (event.queuedAt > cutoff) {
          logical.nextSettleAt = Math.max(
            logical.nextSettleAt ?? 0,
            event.queuedAt + this.settleDelay,
          );
          continue;
        }
        if (event.ifPresent) continue;
        events.push({ action: event.action, path });
        logical.events.delete(path);
      }
      if (events.length) this.emit(logical, "changes", events);
    }
  }

  subscribe({ id, kind, path: targetPath, recursive = false }) {
    if (this.closed) return Promise.reject(new Error("The file watch worker is closed"));
    if (this.subscriptions.has(id)) return Promise.reject(new Error("Duplicate subscription id"));
    const logical = {
      id,
      kind,
      path: absolutePath(targetPath),
      recursive,
      sources: new Map(),
      bindings: new Map(),
      events: new Map(),
      fingerprint: null,
      nativePresence: null,
      presenceVersion: 0,
      rebind: false,
      checkFile: false,
      fileStatReads: null,
      invalidation: null,
      initializing: true,
      cancelled: false,
      cancel: new AbortController(),
    };
    this.subscriptions.set(id, logical);
    this.trace?.("subscribe", { id, path: logical.path, kind, recursive });
    logical.ready = (async () => {
      try {
        await this.rebind(logical, true);
        if (kind === "file") await this.reconcileFile(logical, true);
        if (logical.cancelled) throw abortError(logical.path);
        logical.initializing = false;
        this.trace?.("ready", {
          id,
          path: logical.path,
          rebind: logical.rebind,
          checkFile: logical.checkFile,
          fingerprint: logical.fingerprint,
          invalidation: logical.invalidation,
        });
        // Mutations arriving while we armed the last source still need to be
        // reconciled. Never reset these dirty flags at the end of startup.
        if (logical.rebind || logical.checkFile || logical.events.size || logical.invalidation) {
          this.schedule(logical);
        }
      } catch (error) {
        logical.cancelled = true;
        await this.releaseAll(logical);
        this.subscriptions.delete(id);
        throw error;
      }
    })();
    return logical.ready;
  }

  async releaseAll(logical) {
    clearTimeout(logical.timer);
    clearTimeout(logical.missingTimer);
    logical.finishMissing?.();
    const sources = [...logical.sources.values()];
    logical.sources.clear();
    logical.bindings.clear();
    await Promise.all(sources.map((source) => this.release(logical, source)));
  }

  unsubscribe(id) {
    const logical = this.subscriptions.get(id);
    if (!logical) return Promise.resolve();
    this.trace?.("unsubscribe", { id, path: logical.path, cancelled: logical.cancelled });
    if (logical.closed) return logical.closed;
    logical.cancelled = true;
    logical.cancel.abort(abortError(logical.path));
    clearTimeout(logical.timer);
    clearTimeout(logical.missingTimer);
    logical.finishMissing?.();
    logical.events.clear();
    // Cancel pending native arms too; waiting for ready before cancelling
    // would deadlock dispose-before-ready on an unavailable native source.
    // Both maps follow consolidation. Looking through every pooled source
    // here makes closing many independent directories quadratic.
    const owned = logical.acquiring
      ? new Set([...logical.sources.values(), ...logical.acquiring.sources.values()])
      : logical.sources.values();
    for (const source of owned) {
      if (this.sources.get(source.key) !== source) continue;
      if (source.members.size === 1 && source.members.has(logical)) {
        // ready stays fulfilled after a running source begins closing. Remove
        // it from the pool before cancellation so another logical subscriber
        // cannot borrow that promise and appear armed on the dying source.
        source.invalid = true;
        this.sources.delete(source.key);
        this.trace?.("source-retired", { id, path: logical.path, sourcePath: source.path });
        source.handle.dispose();
      }
    }
    logical.closed = (async () => {
      await logical.ready.catch(() => {});
      await logical.processing;
      await this.releaseAll(logical);
      this.subscriptions.delete(id);
    })();
    return logical.closed;
  }

  diagnostics() {
    return {
      rssBytes: process.memoryUsage().rss,
      subscriptions: this.subscriptions.size,
      sources: [...this.sources.values()].map((source) => ({
        path: source.path,
        subscribers: source.members.size,
        recursive: source.recursive,
        guard: source.guard,
      })),
    };
  }

  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = (async () => {
      await Promise.all([...this.subscriptions.keys()].map((id) => this.unsubscribe(id)));
      await this.engine.close();
    })();
    return this.closing;
  }
}

module.exports = FileWatchWorker;
