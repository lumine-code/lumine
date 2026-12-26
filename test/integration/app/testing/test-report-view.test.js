const assert = require("node:assert/strict");
const { test } = require("node:test");
const testReportView = require("../../../../spec/helpers/test-report-view");

test("interactive reports keep failures visible and render test output as text", (t) => {
  const page = document.implementation.createHTMLDocument();
  const reload = t.mock.fn();
  const report = testReportView(page, reload);
  report.write("PASS good case");
  report.write("FAIL <img src='unsafe'>");
  report.finish({ passed: 1, failed: 1, skipped: 0, todo: 0, cancelled: 0 }, true);
  assert.match(page.querySelector("[role=status]").textContent, /Run failed.*1 passed.*1 failed/);
  assert.match(page.querySelector("details").textContent, /PASS good case/);
  assert.match(page.querySelector("pre").textContent, /FAIL <img/);
  assert.equal(page.querySelector("img"), null);
  page.querySelector("button").click();
  assert.equal(reload.mock.callCount(), 1);
});
