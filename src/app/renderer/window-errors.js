const util = require("util");
const { Disposable } = require("@lumine-code/event-kit");
const { mapSourcePosition } = require("source-map-support");

// A promise can be rejected with anything at all, but everything downstream of
// an uncaught error — the notifications package first — expects an Error.
function asError(reason) {
  if (reason instanceof Error) return reason;
  return untraceableError(`Promise rejected with ${util.inspect(reason)}`);
}

function isAbortError(reason) {
  return reason?.name === "AbortError" || reason?.code === "ABORT_ERR";
}

const isBenignResizeObserverNotification = require("../../ui/is-benign-resize-observer-notification");

// An Error standing in for one there is nothing more to say about. It carries
// no stack: a synthesized one would describe this reporter rather than
// whatever went wrong, and a handler that decides by stack would read that as
// a fault in core.
function untraceableError(message) {
  const error = new Error(message);
  error.stack = undefined;
  return error;
}

const STACK_FRAME = /^\s*at (?:.*\()?(.+?):(\d+):(\d+)\)?$/;

// Where a stack says the error came from, in the shape `window.onerror` would
// have reported it. Returns undefined when the stack says nothing usable.
function firstStackFrame(stack) {
  for (const frame of String(stack || "").split("\n")) {
    const match = STACK_FRAME.exec(frame);
    if (match) return { source: match[1], line: Number(match[2]), column: Number(match[3]) };
  }
}

function installWindowErrorHandlers(domWindow, report) {
  const previousError = domWindow.onerror;
  const onError = (message, url, line, column, originalError) => {
    if (isBenignResizeObserverNotification(message)) return;

    const mapping = mapSourcePosition({ source: url, line, column });
    line = mapping.line;
    column = mapping.column;

    report({
      message,
      url,
      line,
      column,
      // Chromium hands over no error object at all for one it could not
      // marshal — thrown across an origin, or an `ErrorEvent` dispatched
      // without one — and every handler downstream reads this without
      // asking. A value that merely is not an Error is left alone: whatever
      // was thrown still describes the fault better than anything made up
      // here would.
      originalError: originalError ?? untraceableError(message),
    });
  };

  // A promise nobody handled is as much a fault as a thrown one, and on its
  // own it reaches no one: no notification, and no dev tools unless the
  // window already had them open. Where it came from has to be read back out
  // of the stack, since a rejection carries no position of its own.
  const previousRejection = domWindow.onunhandledrejection;
  const onRejection = (event) => {
    const { reason } = event;
    if (isAbortError(reason)) {
      // AbortError is the completion signal for work deliberately cancelled
      // during teardown or superseded by newer work. It is not a fault, and
      // preventing the browser's default handling keeps that expected
      // cancellation out of both the notification system and the console.
      event.preventDefault?.();
      return;
    }
    const originalError = asError(reason);
    const origin = firstStackFrame(originalError.stack);
    const { source, line, column } = origin
      ? mapSourcePosition(origin)
      : { source: undefined, line: undefined, column: undefined };

    report({
      message: `Uncaught (in promise) ${originalError}`,
      url: source,
      line,
      column,
      originalError,
    });
  };
  domWindow.onerror = onError;
  domWindow.onunhandledrejection = onRejection;
  return new Disposable(() => {
    if (domWindow.onerror === onError) domWindow.onerror = previousError;
    if (domWindow.onunhandledrejection === onRejection)
      domWindow.onunhandledrejection = previousRejection;
  });
}

module.exports = installWindowErrorHandlers;
