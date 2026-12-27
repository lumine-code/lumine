"use strict";

const { normalizePathOpening } = require("./path-opener-registry");

const FILE_OPEN_WARNINGS = new Set([
  "EACCES",
  "EPERM",
  "EBUSY",
  "ENXIO",
  "EIO",
  "ENOTCONN",
  "UNKNOWN",
  "ECONNRESET",
  "EINVAL",
  "EMFILE",
  "ENOTDIR",
  "EAGAIN",
]);

// One creation attempt shares its opener choice with pane lookup. The caller
// owns the await points so cancellation can reclaim late items immediately.
module.exports = class ItemCreation {
  constructor(workspace, uri, options, { registry, requests, reuseRequest, openRequest }) {
    ({ uri, options } = normalizePathOpening(uri, options));
    this.workspace = workspace;
    this.uri = uri;
    this.options = options;
    this.registry = registry;
    this.requests = requests;
    this.reuseRequest = reuseRequest;
    this.openRequest = openRequest;
    this.pathOpener =
      openRequest && Object.hasOwn(openRequest, "pathOpener")
        ? openRequest.pathOpener
        : workspace.resolvePathOpener(uri, options);
    this.openers =
      uri == null
        ? []
        : this.pathOpener
          ? registry.callbacksFor(this.pathOpener)
          : workspace.getOpeners();
    // A package can select a grammar during construction. Plain text reads
    // can start earlier because Project already gates buffer publication.
    if (this.openers.length)
      this.activation = workspace.packageManager.getPendingInitialActivation();
  }

  isCurrent() {
    return (
      (!this.openRequest || this.requests.isCurrent(this.openRequest)) &&
      !this.reuseRequest?.controller.signal.aborted
    );
  }

  offerPreview(opener) {
    const { registry, reuseRequest, uri, options } = this;
    const candidate = reuseRequest?.item;
    if (!candidate || reuseRequest.pane.getPendingItem() !== candidate || candidate.isDestroyed?.())
      return;
    const reuse = registry.openerReuseCapabilities.get(opener);
    if (!reuse?.canReusePendingItem?.(candidate, uri, options)) return;
    this.requests.activate(reuseRequest);
    const { signal } = reuseRequest.controller;
    return { candidate, signal, reuse };
  }

  acceptPreview(candidate) {
    this.reuseRequest.reused = true;
    this.workspace.didChangePaneItemURI(candidate, this.reuseRequest.pane);
    return candidate;
  }

  invoke(opener) {
    // A synchronous error is observable even if the opener closed the pane.
    try {
      return opener(this.uri, this.options);
    } catch (error) {
      if (this.openRequest) this.openRequest.synchronousFailure = { error };
      throw error;
    }
  }

  claimTextEditor() {
    const { registry, pathOpener, uri, options, reuseRequest, workspace } = this;
    // Refusal by the selected handler must never change the type of the item.
    if (!registry.canOpenAsText(pathOpener)) return false;
    if (uri != null && options.fallbackToTextEditor === false && options.opener !== "text-editor")
      return false;
    if (!this.isCurrent()) return false;
    this.requests.activate(reuseRequest, options.pane || workspace.getCenter().getActivePane());
    return !reuseRequest?.controller.signal.aborted;
  }

  handleTextFileError(error) {
    const { openRequest, requests, workspace, uri } = this;
    const synchronousFailure = openRequest?.synchronousFailure;
    if (
      openRequest &&
      !requests.isCurrent(openRequest) &&
      !(synchronousFailure && synchronousFailure.error === error)
    )
      return;
    if (error?.code === "CANCELLED") return;
    if (!FILE_OPEN_WARNINGS.has(error?.code)) throw error;
    workspace.notificationManager.addWarning("Unable to open file", {
      detail: `Path: ${error.path ?? uri}\n${error.message}`,
    });
  }
};
