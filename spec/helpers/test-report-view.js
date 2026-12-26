"use strict";

// Keep the interactive reporter out of the headless path. Test names and
// diagnostics can contain markup, so render them as ordinary text nodes.
module.exports = function testReportView(document, reload) {
  const container = document.createElement("section");
  container.className = "spec-reporter-container";
  const report = document.createElement("div");
  report.className = "spec-reporter padded";
  const button = document.createElement("button");
  button.className = "btn btn-small reload-button pull-right";
  button.textContent = "Reload tests";
  button.addEventListener("click", reload);
  const summary = document.createElement("h2");
  summary.textContent = "Running tests";
  summary.setAttribute("role", "status");
  const failures = document.createElement("pre");
  const details = document.createElement("details");
  const title = document.createElement("summary");
  title.textContent = "Test log";
  const output = document.createElement("pre");
  details.append(title, output);
  report.append(button, summary, failures, details);
  container.append(report);
  document.body.append(container);
  return {
    write(line) {
      const log = line.startsWith("PASS ") || line.startsWith("SKIP ") || line.startsWith("TODO ");
      (log ? output : failures).append(line + "\n");
    },
    finish(counts, failed) {
      summary.textContent = [
        failed ? "Run failed" : "Run complete",
        counts.passed + " passed",
        counts.failed + " failed",
        counts.cancelled + " cancelled",
        counts.skipped + " skipped",
        counts.todo + " todo",
      ].join(" · ");
    },
  };
};
