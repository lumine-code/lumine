const { CompositeDisposable } = require("@lumine-code/event-kit");
const Client = require("./client");
const SyntaxWorkerConnection = require("./connection");
const {
  canInlineIndentation,
  canPrepareInputIndentation,
  isOpeningPaint,
  SNAPSHOT_PACKET_UNITS,
} = require("./protocol");
const waitWithSignal = require("../../base/wait-with-signal");
const insertedSource = (change) => change.newTextSource ?? change.inserted ?? change.newText;
const MAX_EDIT_PACKET_CHANGES = 128;
const MAX_EDIT_PACKET_TEXT_UNITS = 64 * 1024;

// A line transfer has two splices. Like typing, a bounded move can return
// all levels in the reply without publishing a chunk during preparation.
function canPostAfterEdit(operation, { options, changes, inline }) {
  return (
    inline &&
    (operation === "input-indent" ||
      (operation === "prepared-indent" && options?.isPastedText === false && changes?.length === 2))
  );
}

// Readiness belongs to the shared service/document. Cancel only this waiter,
// and observe late failures even after its caller has stopped waiting.
function waitForReadiness(promise, signal) {
  return waitWithSignal(promise, signal, (reason) => {
    throw reason ?? Client.abortError();
  });
}

class SyntaxWorkerService {
  #connection;
  #configurationEpoch = 0;
  #settleRequests = new WeakMap();
  #scopeRequests = new WeakMap();

  constructor(grammars, { clientFactory = () => new Client() } = {}) {
    this.grammars = grammars;
    this.clientFactory = clientFactory;
    this.sessions = new Map();
    this.nextSession = 0;
    this.syntaxEpoch = 0;
    this.#connection = new SyntaxWorkerConnection(this, () => {
      this.syntaxEpoch++;
      this.#notifyPending();
    });
    this.subscriptions = new CompositeDisposable(
      grammars.onDidAddGrammar(() => this.invalidateEnvironment()),
      grammars.onDidUpdateGrammar(() => this.invalidateEnvironment()),
      grammars.onDidRemoveGrammar(() => this.invalidateEnvironment()),
      grammars.onDidChangeSyntaxModules(() => this.invalidateEnvironment()),
      grammars.config.onDidChangeConfiguration(({ changes }) =>
        this.invalidateConfiguration(changes),
      ),
    );
    if (grammars.onDidChangeActiveBuffer)
      this.subscriptions.add(
        grammars.onDidChangeActiveBuffer((buffer) => this.focusBuffer(buffer)),
      );
    if (grammars.onDidUnloadPackage)
      this.subscriptions.add(
        grammars.onDidUnloadPackage((path) => {
          this.client?.send({ type: "control", operation: "unload-module", path });
        }),
      );
  }

  get environmentDirty() {
    return this.#connection.environmentDirty;
  }

  connect() {
    if (this.closed) throw new Error("Syntax worker service is closed");
    if (this.terminalError) throw this.terminalError;
    clearTimeout(this.idleTimer);
    return this.#connection.connect();
  }

  warmUp(filePath) {
    if (this.closed || this.terminalError || this.client || this.sessions.size) return;
    try {
      const client = this.connect();
      void this.#connection.ensureEnvironment(client, filePath).catch(() => {});
      this.idleTimer = setTimeout(() => this.disconnect(), 5000);
    } catch {
      // Optional startup must not prevent a file from opening.
    }
  }

  focusBuffer(buffer) {
    if (this.focusedBuffer?.deref() !== (buffer ?? undefined)) {
      this.focusedBuffer = buffer ? new WeakRef(buffer) : null;
      this.noteInteraction();
    }
    let id = null;
    // Constructing a replacement mode acquires its session before destroying
    // the previous one. Prioritize the newest owner of the active buffer.
    for (const session of this.sessions.values())
      if (session.buffer === buffer) {
        id = session.id;
      }
    this.client?.send({ type: "control", operation: "focus", session: id });
  }

  noteInteraction() {
    this.lastInteraction = performance.now();
  }

  invalidateEnvironment() {
    this.syntaxEpoch++;
    this.#connection.invalidateEnvironment();
    this.#notifyPending();
    this.synchronizeEnvironment();
  }

  synchronizeEnvironment() {
    if (!this.sessions.size) return;
    const client = this.client;
    try {
      void this.ensureEnvironment().catch((error) => {
        if (client === this.client) this.report(error);
      });
    } catch (error) {
      this.report(error);
    }
  }

  report(error) {
    for (const session of [...this.sessions.values()])
      this.disableSession(session, {
        code: "worker-failure",
        fatal: false,
        message: error.message,
        stack: error.stack,
      });
  }

  disableSession(session, failure) {
    if (session.closed || session.failure) return;
    session.failure = Object.freeze({
      scopeName: session.grammar.scopeName,
      revision: session.buffer.getTextRevision(),
      bufferLength: session.buffer.getLength(),
      ...failure,
    });
    session.controller.abort(Client.abortError("Syntax analysis is unavailable"));
    try {
      session.listener({ event: "unavailable", failure: session.failure });
    } finally {
      this.release(session);
    }
  }

  runtimeFailed(client, failure) {
    if (this.closed || this.client !== client) return;
    const culprit = this.sessions.get(failure.session);
    if (culprit) this.disableSession(culprit, failure);
    else for (const session of [...this.sessions.values()]) this.disableSession(session, failure);
    // Discard the poisoned module before any other document can use it. A
    // known culprit is quarantined, so reopening survivors cannot replay it.
    this.recover(client, Client.abortError("Syntax runtime was replaced"), Boolean(culprit));
  }

  invalidateConfiguration(changes) {
    this.#configurationEpoch++;
    this.#connection.invalidateConfiguration(changes);
    this.synchronizeEnvironment();
  }

  #notifyPending() {
    for (const session of this.sessions.values()) session.listener({ event: "pending" });
  }

  ensureEnvironment() {
    return this.#connection.ensureEnvironment(this.connect());
  }

  get configurationPending() {
    return this.#connection.configurationPending;
  }

  whenConfigured(signal) {
    return this.#afterConfiguration(signal, () => undefined);
  }

  #afterConfiguration(signal, callback) {
    signal.throwIfAborted();
    // The worker decides which documents used the changed settings. An older
    // response can arrive before that decision, including a paused stream.
    if (this.#connection.configurationPending)
      return waitForReadiness(this.ensureEnvironment(), signal).then(() =>
        this.#afterConfiguration(signal, callback),
      );
    return callback();
  }

  receive(event) {
    if (this.closed) return;
    if (event.event === "recycle-requested") {
      this.scheduleRecycle();
      return;
    }
    if (event.event === "runtime-failure") {
      this.runtimeFailed(this.client, event.failure);
      return;
    }
    const session = this.sessions.get(event.session);
    if (session) {
      if (event.event === "failure") {
        if (event.failure?.recycle) {
          this.runtimeFailed(this.client, event.failure);
          return;
        }
        this.disableSession(
          session,
          event.failure ?? {
            code: "analysis-failure",
            fatal: false,
            message: event.message,
          },
        );
        return;
      }
      if (session.failure) return;
      if (event.event === "paint-folds") {
        const client = this.client;
        const syntaxEpoch = this.syntaxEpoch,
          epoch = session.epoch;
        const pending = this.#afterConfiguration(session.controller.signal, () => {
          if (
            this.client === client &&
            this.syntaxEpoch === syntaxEpoch &&
            session.epoch === epoch &&
            event.generation === session.generation &&
            event.revision === session.buffer.getTextRevision()
          )
            session.listener(event);
        });
        // The shared synchronization reports connection failures. A closed
        // document can also stop waiting for this optional paint packet.
        void pending?.catch(() => {});
        return;
      }
      if (event.event === "invalidate" && event.configuration) session.epoch++;
      if (event.generation !== undefined) session.generation = event.generation;
      session.listener(event);
      return;
    }
    if (event.event === "query-changed") {
      // Forward the completed reload as metadata, without compiling another
      // query in the renderer or rebuilding the worker environment.
      this.grammars.grammarForScopeName(event.scopeName)?.emitter.emit("did-change-query", {
        filePath: event.filePath,
        queryType: event.queryType,
      });
    } else if (event.event === "watch") {
      this.#connection.watch(event);
    } else if (event.event === "unwatch") {
      this.#connection.unwatch(event.id);
    } else if (event.event === "notification") {
      const notifications = this.grammars.notificationManager;
      if (event.level === "error") notifications?.addError(event.message, event.options);
      else notifications?.addSuccess(event.message, event.options);
    }
  }

  acquire(buffer, grammar, listener, epoch = 0) {
    const policy = this.grammars.rootLanguageRangesByBuffer.get(buffer);
    if (policy && !policy.descriptor)
      throw new TypeError("Worker root ranges require a syntax module descriptor");
    const controller = new AbortController();
    const session = {
      id: ++this.nextSession,
      buffer,
      grammar,
      listener,
      controller,
      epoch,
      generation: 0,
      closed: false,
    };
    this.sessions.set(session.id, session);
    try {
      this.openSession(session);
    } catch (error) {
      session.chain = Promise.resolve();
      // initializeSyntax() starts before the deferred notification. It must
      // not create a second worker while this failed session is being retired.
      controller.abort(Client.abortError("Syntax worker failed to start"));
      // Let the caller install its mode before publishing startup failure.
      queueMicrotask(() =>
        this.disableSession(session, {
          code: "worker-failure",
          fatal: false,
          message: error.message,
          stack: error.stack,
        }),
      );
    }
    this.focusBuffer(this.grammars.getActiveBuffer?.());
    session.subscription = new CompositeDisposable(
      buffer.onDidApplyChanges((batch) => {
        if (session.closed || session.failure || session.awaitingSnapshot) return;
        const client = session.client;
        const chain = session.chain.then(() => this.sendEdits(client, session, batch, chain));
        session.chain = chain;
        this.observeChain(session, client);
      }),
      buffer.onDidChangePath(() => {
        if (session.closed || session.failure) return;
        session.epoch++;
        session.listener({ event: "pending" });
        const client = session.client;
        const path = buffer.getPath();
        session.chain = session.chain.then(() =>
          client.request("path", { session: session.id, path }, { signal: controller.signal }),
        );
        this.observeChain(session, client);
      }),
    );
    return session;
  }

  observeChain(session, client) {
    void session.chain.catch((error) => {
      if (!session.closed && this.client === client && !client.closed)
        this.disableSession(session, {
          code: "worker-failure",
          fatal: false,
          message: error.message,
          stack: error.stack,
        });
    });
  }

  async sendEdits(client, session, batch, chain) {
    this.noteInteraction();
    const changes = batch.changes,
      options = { signal: session.controller.signal };
    options.signal.throwIfAborted();
    const changeCountFits = changes.length <= MAX_EDIT_PACKET_CHANGES;
    let size = 0;
    if (changeCountFits)
      for (const change of changes) {
        size += insertedSource(change).length;
        if (size > MAX_EDIT_PACKET_TEXT_UNITS) break;
      }
    if (changeCountFits && size <= MAX_EDIT_PACKET_TEXT_UNITS) {
      const confirmed = client.request(
        "edit",
        {
          session: session.id,
          beforeRevision: batch.beforeRevision,
          revision: batch.afterRevision,
          changes: changes.map((change) => {
            const source = insertedSource(change);
            return {
              range: change.oldRange.serialize(),
              startIndex: change.startIndex,
              oldEndIndex: change.oldEndIndex,
              text: source.slice(0, source.length),
            };
          }),
        },
        options,
      );
      // The worker applies a compact edit synchronously, in message order.
      // Its successor can already be in transit while the reply travels back.
      if (!chain || chain !== session.chain) return confirmed;
      const posted = { chain, revision: batch.afterRevision, client };
      session.postedEdit = posted;
      try {
        return await confirmed;
      } finally {
        if (session.postedEdit === posted) session.postedEdit = null;
      }
    }
    let packet = [],
      units = 0;
    const flush = async () => {
      if (!packet.length) return;
      await client.request("edit-chunk", { session: session.id, changes: packet }, options);
      options.signal.throwIfAborted();
      packet = [];
      units = 0;
    };
    try {
      await client.request(
        "edit-begin",
        {
          session: session.id,
          beforeRevision: batch.beforeRevision,
          revision: batch.afterRevision,
          count: changes.length,
        },
        options,
      );
      for (const change of changes) {
        options.signal.throwIfAborted();
        const source = insertedSource(change);
        const length = source.length;
        if (length > MAX_EDIT_PACKET_TEXT_UNITS) {
          await flush();
          await client.request(
            "edit-text-begin",
            {
              session: session.id,
              startIndex: change.startIndex,
              oldEndIndex: change.oldEndIndex,
              length,
            },
            options,
          );
          options.signal.throwIfAborted();
          const chunks = typeof source === "string" ? [source] : source.chunks();
          for (const chunk of chunks)
            for (let offset = 0; offset < chunk.length; offset += MAX_EDIT_PACKET_TEXT_UNITS) {
              options.signal.throwIfAborted();
              await client.request(
                "edit-text-chunk",
                {
                  session: session.id,
                  text: chunk.slice(offset, offset + MAX_EDIT_PACKET_TEXT_UNITS),
                },
                options,
              );
              options.signal.throwIfAborted();
            }
          await client.request("edit-text-end", { session: session.id }, options);
        } else {
          if (
            packet.length >= MAX_EDIT_PACKET_CHANGES ||
            units + length > MAX_EDIT_PACKET_TEXT_UNITS
          )
            await flush();
          packet.push({
            startIndex: change.startIndex,
            oldEndIndex: change.oldEndIndex,
            text: source.slice(0, length),
          });
          units += length;
        }
      }
      await flush();
      options.signal.throwIfAborted();
      return await client.request("edit-commit", { session: session.id }, options);
    } catch (error) {
      client.send({ type: "control", operation: "release", session: session.id });
      throw error;
    }
  }

  openSession(session) {
    if (session.failure || session.closed) return;
    if (this.terminalError) {
      session.chain = Promise.resolve();
      queueMicrotask(() =>
        this.disableSession(session, {
          code: "worker-failure",
          fatal: false,
          message: this.terminalError.message,
        }),
      );
      return;
    }
    const { buffer, grammar, controller } = session;
    const client = this.connect();
    // The first mirror fulfills demand for the existing renderer revision.
    // A replacement of an already opened mirror invalidates outstanding work.
    if (session.client) session.epoch++;
    session.client = client;
    session.generation = 0;
    session.awaitingSnapshot = true;
    const rootRanges = this.grammars.rootLanguageRangesByBuffer.get(buffer);
    if (rootRanges && !rootRanges.descriptor)
      throw new TypeError("Worker root ranges require a syntax module descriptor");
    const epoch = session.epoch;
    session.opening = null;
    session.chain = (async () => {
      const environment = this.ensureEnvironment();
      // Do not wait for a renderer round trip if the host can already
      // queue the first packet. Still capture after the current edit.
      const pipeline =
        this.#connection.warming && !rootRanges && buffer.getLength() > SNAPSHOT_PACKET_UNITS;
      if (pipeline) await Promise.resolve();
      else await environment;
      const options = { signal: controller.signal };
      options.signal.throwIfAborted();
      if (session.client !== client) throw Client.abortError("Syntax worker was replaced");
      // Demand can arrive inside a synchronous renderer transaction. Capture
      // after that stack has committed; those edits belong in the snapshot.
      const snapshot = buffer.getTextSnapshot();
      const revision = buffer.getTextRevision();
      session.awaitingSnapshot = false;
      const packetSize = SNAPSHOT_PACKET_UNITS;
      // The worker receives messages in order. Posting the first bounded
      // packet with open lets a cold viewport follow it immediately.
      const initialText =
        snapshot.length > packetSize && !rootRanges ? snapshot.slice(0, packetSize) : "";
      const opened = client.request(
        "open",
        {
          session: session.id,
          initialText,
          scopeName: grammar.scopeName,
          path: buffer.getPath(),
          revision,
          rootRanges: rootRanges?.descriptor,
        },
        options,
      );
      if (initialText) session.opening = { revision, epoch };
      if (pipeline) await Promise.all([environment, opened]);
      else await opened;
      // Only bounded strings cross the boundary. Capturing this immutable root
      // does not flatten the document. Fill each packet across piece boundaries.
      for (let offset = initialText.length; offset < snapshot.length; offset += packetSize) {
        options.signal.throwIfAborted();
        if (session.client !== client) throw Client.abortError("Syntax worker was replaced");
        await client.request(
          "append",
          { session: session.id, text: snapshot.slice(offset, offset + packetSize) },
          options,
        );
      }
      if (session.client === client) session.opening = null;
      await client.request("initialize", { session: session.id }, options);
    })();
    this.observeChain(session, client);
  }

  recover(client, error, quarantined = false) {
    if (this.closed || this.client !== client) return;
    this.disconnect();
    if (![...this.sessions.values()].some((session) => !session.failure)) return;
    // A broken package or bootstrap must not create a worker crash loop.
    if (!quarantined && this.recoveryAttempted) {
      this.terminalError = error;
      this.report(error);
      return;
    }
    if (!quarantined) this.recoveryAttempted = true;
    for (const session of this.sessions.values())
      if (!session.failure) session.listener({ event: "recovering" });
    try {
      for (const session of this.sessions.values()) {
        if (session.failure) continue;
        this.openSession(session);
        const replacement = session.client;
        void session.chain.then(
          () => {
            if (!session.closed && this.client === replacement)
              session.listener({ event: "recovered" });
          },
          (failure) => {
            if (!session.closed && this.client === replacement) this.report(failure);
          },
        );
      }
      this.focusBuffer(this.grammars.getActiveBuffer?.());
    } catch (failure) {
      this.terminalError = failure;
      this.report(failure);
    }
  }

  updateRootRanges(session) {
    if (session.failure) return;
    session.epoch++;
    session.listener({ event: "pending" });
    const descriptor = this.grammars.rootLanguageRangesByBuffer.get(session.buffer)?.descriptor;
    const client = session.client;
    session.chain = session.chain.then(() =>
      client.request(
        "root-ranges",
        {
          session: session.id,
          descriptor,
        },
        { signal: session.controller.signal },
      ),
    );
    this.observeChain(session, client);
  }

  async request(session, operation, data = {}, options = {}) {
    if (operation !== "view") this.noteInteraction();
    const client = this.client;
    try {
      return await this.requestCurrent(session, operation, data, options);
    } catch (error) {
      if (session.failure || session.closed || client !== this.client)
        throw Client.abortError("Syntax analysis is unavailable or was replaced");
      throw error;
    }
  }

  stream(session, operation, data, options = {}) {
    return require("./result-stream")(
      (onChunk, signal) => this.request(session, operation, data, { ...options, signal, onChunk }),
      options,
    );
  }

  scanPreparedIndentation(session, changes, ranges, tabLength, options = {}) {
    return require("./result-stream")(
      (onChunk, signal) =>
        this.prepareIndentation(
          session,
          changes,
          ranges,
          tabLength,
          { ...options, signal },
          onChunk,
        ),
      options,
    );
  }

  async prepareInputIndentation(
    session,
    { changes, ranges, tabLength, options = {}, signal, isCurrent },
  ) {
    if (!canPrepareInputIndentation(changes, ranges))
      throw new RangeError("Interactive indentation exceeds its request budget");
    let levels;
    const result = await this.prepareIndentation(
      session,
      changes,
      ranges,
      tabLength,
      { ...options, signal, isCurrent },
      (batch) => {
        levels = batch;
      },
      "input-indent",
    );
    if (!levels || result.count !== levels.length)
      throw new TypeError("Incomplete interactive indentation plan");
    return { kind: "ready", levels };
  }

  async prepareIndentation(
    session,
    changes,
    ranges,
    tabLength,
    options,
    onChunk,
    operation = "prepared-indent",
  ) {
    const signal = options.signal
      ? AbortSignal.any([options.signal, session.controller.signal])
      : session.controller.signal;
    const id = ++this.nextSession;
    const revision = session.buffer.getTextRevision();
    const epoch = session.epoch,
      syntaxEpoch = this.syntaxEpoch;
    let client;
    const check = () => {
      signal.throwIfAborted();
      if (
        session.closed ||
        session.failure ||
        session.buffer.getTextRevision() !== revision ||
        session.epoch !== epoch ||
        this.syntaxEpoch !== syntaxEpoch ||
        (client && client !== this.client) ||
        options.isCurrent?.() === false
      )
        throw Client.abortError("Prepared paste is obsolete");
    };
    const deliver = (batch) =>
      this.#afterConfiguration(signal, async () => {
        check();
        await onChunk(batch);
        check();
      });
    try {
      const units =
        changes.length <= 128
          ? changes.reduce((total, change) => total + insertedSource(change).length, 0)
          : Infinity;
      if (units <= 64 * 1024) {
        const { signal: _signal, isCurrent: _isCurrent, ...parameters } = options;
        const inline = canInlineIndentation(ranges);
        const result = await this.request(
          session,
          operation,
          {
            target: id,
            ranges,
            tabLength,
            inline,
            options: parameters,
            changes: changes.map((change) => {
              const source = insertedSource(change);
              return {
                range: change.oldRange.serialize(),
                startIndex: change.startIndex,
                oldEndIndex: change.oldEndIndex,
                text: source.slice(0, source.length),
              };
            }),
          },
          {
            signal,
            revision,
            onChunk: canPostAfterEdit(operation, { options, changes, inline })
              ? undefined
              : deliver,
          },
        );
        check();
        if (result.levels?.length) {
          // requestCurrent has already checked the response revision and
          // generation. Keep the iterator's local backpressure/cancellation
          // contract without holding a worker-side acknowledgement open.
          await deliver(result.levels);
        }
        return result;
      }
      await this.request(
        session,
        "fork",
        { target: id, purpose: options.isPastedText === false ? "input" : undefined },
        { signal, revision },
      );
      client = this.client;
      check();
      await this.sendEdits(
        client,
        { id, controller: { signal } },
        {
          beforeRevision: 0,
          afterRevision: 1,
          changes,
        },
      );
      check();
      await client.request(
        "initialize",
        {
          session: id,
          indentationRanges: ranges,
          indentationOptions: {
            isPastedText: options.isPastedText,
            rowOptions: options.rowOptions,
          },
        },
        { signal },
      );
      check();
      const { signal: _signal, isCurrent: _isCurrent, ...parameters } = options;
      const result = await client.request(
        "prepared-indent",
        {
          session: id,
          revision: 1,
          ranges,
          tabLength,
          options: parameters,
        },
        { signal, onChunk: deliver },
      );
      return this.#afterConfiguration(signal, () => {
        check();
        return result.value;
      });
    } finally {
      // The id is known before requesting the fork, including cancellation
      // after the worker created it but before its reply was delivered.
      (client ?? this.client)?.send({ type: "control", operation: "release", session: id });
    }
  }

  async requestCurrent(
    session,
    operation,
    data = {},
    { signal, onChunk, revision = session.buffer.getTextRevision() } = {},
  ) {
    const combined = signal
      ? AbortSignal.any([signal, session.controller.signal])
      : session.controller.signal;
    combined.throwIfAborted();
    if (this.terminalError) throw this.terminalError;
    const syntaxEpoch = this.syntaxEpoch,
      sessionEpoch = session.epoch;
    if (!this.#connection.warming || !isOpeningPaint(operation, data))
      await waitForReadiness(this.ensureEnvironment(), combined);
    else await Promise.resolve();
    // Only cold paint may observe a partial document transfer.
    const early =
      session.opening &&
      isOpeningPaint(operation, data) &&
      session.opening.revision === revision &&
      session.opening.epoch === sessionEpoch;
    // At a single caret we can include the complete scope path in the reply.
    // Post it directly behind the compact edit, as for a bounded input plan.
    // No consumer can observe either result until the edit is confirmed.
    // An intervening edit, path update or new mirror replaces the chain.
    const singleScope =
      operation === "points" &&
      data.kind === "scopes" &&
      data.positions instanceof Float64Array &&
      data.positions.length === 2 &&
      typeof onChunk === "function";
    const edit = session.postedEdit;
    const predecessor =
      edit &&
      (singleScope || (canPostAfterEdit(operation, data) && data.target != null && !onChunk)) &&
      edit.chain === session.chain &&
      edit.client === this.client &&
      edit.revision === revision
        ? edit.chain
        : null;
    if (!early && !predecessor) await waitForReadiness(session.chain, combined);
    return this.#afterConfiguration(combined, async () => {
      const client = this.client,
        generation = session.generation,
        configurationEpoch = this.#configurationEpoch;
      const check = () => {
        if (
          client !== this.client ||
          syntaxEpoch !== this.syntaxEpoch ||
          sessionEpoch !== session.epoch ||
          revision !== session.buffer.getTextRevision() ||
          generation !== session.generation ||
          // A package processor may read arbitrary configuration, and a
          // shared settlement belongs to the configuration it was sent for.
          ((operation === "analyze" || operation === "settle") &&
            configurationEpoch !== this.#configurationEpoch)
        )
          throw Client.abortError("Syntax response is obsolete");
      };
      check();
      const reply =
        operation === "settle" || singleScope
          ? this.#sharedRequest(
              session,
              { client, syntaxEpoch, sessionEpoch, revision, generation, configurationEpoch },
              combined,
              singleScope ? data.positions : null,
            )
          : client.request(
              operation,
              { ...data, session: session.id, revision },
              {
                signal: combined,
                onChunk:
                  onChunk &&
                  ((packet) =>
                    this.#afterConfiguration(combined, () => {
                      check();
                      return onChunk(packet);
                    })),
              },
            );
      // Even if an input reply wins the race, it cannot publish before the
      // mirror confirms the edit and all normal currency checks pass.
      const result = predecessor
        ? (await Promise.all([reply, waitForReadiness(predecessor, combined)]))[0]
        : await reply;
      const checkResult = () => {
        check();
        if (result.revision !== revision || result.generation !== generation)
          throw Client.abortError("Syntax response is obsolete");
      };
      if (singleScope) {
        await this.#afterConfiguration(combined, () => {
          checkResult();
          // A consumer may freeze its dictionary, fail or stop waiting.
          // Only the transport is shared, never the streamed packet or its acknowledgement.
          const packet = { labels: new Uint32Array([0]), values: [result.value.scopes.slice()] };
          return waitForReadiness(Promise.resolve(onChunk(packet)), combined);
        });
      }
      return this.#afterConfiguration(combined, () => {
        checkResult();
        if (result.syntaxReady) session.listener({ event: "settled", revision });
        return singleScope ? { count: 1 } : result.value;
      });
    });
  }

  async #sharedRequest(session, stamp, signal, positions) {
    // Autocomplete and bracket matching can ask about the very same edit.
    // Keep at most one joinable request of each kind per session.
    const requests = positions ? this.#scopeRequests : this.#settleRequests;
    let flight = requests.get(session);
    if (
      !flight ||
      flight.client !== stamp.client ||
      flight.syntaxEpoch !== stamp.syntaxEpoch ||
      flight.sessionEpoch !== stamp.sessionEpoch ||
      flight.revision !== stamp.revision ||
      flight.generation !== stamp.generation ||
      flight.row !== positions?.[0] ||
      flight.column !== positions?.[1] ||
      flight.configurationEpoch !== stamp.configurationEpoch
    ) {
      const controller = new AbortController();
      const pending = {
        ...stamp,
        row: positions?.[0],
        column: positions?.[1],
        controller,
        waiters: 0,
        settled: false,
      };
      const data = { session: session.id, revision: stamp.revision };
      pending.promise = stamp.client
        .request(
          positions ? "points" : "settle",
          positions
            ? { ...data, kind: "scopes", positions, inline: true }
            : { ...data, typingRows: session.typingRows },
          { signal: AbortSignal.any([controller.signal, session.controller.signal]) },
        )
        .finally(() => {
          pending.settled = true;
          if (requests.get(session) === pending) requests.delete(session);
        });
      requests.set(session, pending);
      flight = pending;
    }
    flight.waiters++;
    try {
      return await waitForReadiness(flight.promise, signal);
    } finally {
      if (--flight.waiters === 0 && !flight.settled) {
        if (requests.get(session) === flight) requests.delete(session);
        flight.controller.abort(Client.abortError());
      }
    }
  }

  async settle(session, signal) {
    while (!session.closed && !signal?.aborted) {
      try {
        return await this.request(session, "settle", {}, { signal });
      } catch (error) {
        if (
          error.name !== "AbortError" ||
          this.closed ||
          this.terminalError ||
          error.code === "ERR_SYNTAX_QUERY_BUDGET" ||
          session.closed ||
          signal?.aborted
        )
          throw error;
      }
    }
    throw Client.abortError();
  }

  release(session) {
    if (session.closed) return;
    session.closed = true;
    session.controller.abort(Client.abortError("Syntax document was closed"));
    session.subscription.dispose();
    this.sessions.delete(session.id);
    this.client?.send({ type: "control", operation: "release", session: session.id });
    if (!this.sessions.size) this.idleTimer = setTimeout(() => this.disconnect(), 5000);
  }

  scheduleRecycle() {
    if (this.recycleTimer || !this.client || this.closed) return;
    const client = this.client;
    const check = () => {
      this.recycleTimer = null;
      if (this.closed || this.client !== client) return;
      if (!this.sessions.size) {
        this.disconnect();
        return;
      }
      if (performance.now() - (this.lastInteraction ?? -Infinity) < 750 || client.pending?.size) {
        this.recycleTimer = setTimeout(check, 250);
        return;
      }
      // Freed allocations can remain reserved by WASM. Restore the small live
      // documents in a new owner once interactive work has become quiet.
      this.recover(client, Client.abortError("Syntax resources were recycled"), true);
    };
    this.recycleTimer = setTimeout(check, 750);
  }

  disconnect() {
    clearTimeout(this.idleTimer);
    clearTimeout(this.recycleTimer);
    this.recycleTimer = null;
    this.#connection.disconnect();
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    for (const session of [...this.sessions.values()]) this.release(session);
    this.disconnect();
    this.subscriptions.dispose();
  }
}

module.exports = SyntaxWorkerService;
