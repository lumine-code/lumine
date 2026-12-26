const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();

// End to end on purpose: this crosses IPC into the main process, opens a real
// offscreen window and asks Chromium for a real PDF. A stub either side of that
// boundary would prove nothing about the part that can actually break.
describe("lumine.application.printToPDF", () => {
  let outputPath;

  beforeEach(() => {
    outputPath = path.join(temp.mkdirSync("lumine-print-to-pdf"), "out.pdf");
  });

  afterEach(() => {
    try {
      temp.cleanupSync();
    } catch {
      // Temp cleanup is best-effort.
    }
  });

  it("writes a PDF for the document it was given", async () => {
    const result = await lumine.application.printToPDF(
      "<!doctype html><title>t</title><h1>Printed from a spec</h1>",
      outputPath,
    );

    assert.equal(result.outcome, "success");
    assert.equal(result.result, outputPath);
    assert.equal(fs.existsSync(outputPath), true);

    // A PDF is identified by its header, not by its extension.
    const contents = fs.readFileSync(outputPath);
    assert.equal(contents.subarray(0, 5).toString("latin1"), "%PDF-");
    assert.ok(contents.length > 0);
  });

  it("replaces an existing PDF with a completed file and leaves no publishing temporary", async () => {
    fs.writeFileSync(outputPath, "%PDF-previous\n", { mode: 0o640 });
    const previous = fs.statSync(outputPath, { bigint: true });
    const result = await lumine.application.printToPDF("<h1>Replacement PDF</h1>", outputPath);

    assert.deepEqual(result, { outcome: "success", result: outputPath });
    const replacement = fs.statSync(outputPath, { bigint: true });
    assert.notDeepEqual(replacement.ino, previous.ino);
    if (process.platform !== "win32") assert.equal(replacement.mode, previous.mode);
    assert.equal(fs.readFileSync(outputPath).subarray(0, 5).toString(), "%PDF-");
    assert.deepEqual(fs.readdirSync(path.dirname(outputPath)), [path.basename(outputPath)]);
  });

  it("honours the print options it is passed", async () => {
    const portraitPath = path.join(path.dirname(outputPath), "portrait.pdf");
    await lumine.application.printToPDF("<!doctype html><title>t</title><p>x</p>", portraitPath, {
      pageSize: "A4",
    });
    await lumine.application.printToPDF("<!doctype html><title>t</title><p>x</p>", outputPath, {
      pageSize: "A4",
      landscape: true,
    });

    // Same content, same paper, different orientation — so the two files cannot
    // be identical unless the options were dropped on the floor.
    assert.notEqual(fs.readFileSync(outputPath).length, fs.readFileSync(portraitPath).length);
  });

  // A missing parent directory is not one of these: fs-plus creates it, so a
  // destination inside a folder the user has not made yet still works.
  it("reports a destination it cannot write instead of throwing", async () => {
    const result = await lumine.application.printToPDF(
      "<!doctype html><title>t</title><p>x</p>",
      path.dirname(outputPath),
    );

    assert.equal(result.outcome, "failure");
    assert.equal(result.error.code, "EISDIR");
    assert.ok(result.error.message);
  });

  it("creates the destination's directory when it does not exist yet", async () => {
    const nestedPath = path.join(path.dirname(outputPath), "not", "made", "yet", "out.pdf");

    const result = await lumine.application.printToPDF(
      "<!doctype html><title>t</title><p>x</p>",
      nestedPath,
    );

    assert.equal(result.outcome, "success");
    assert.equal(fs.existsSync(nestedPath), true);
  });

  it("refuses arguments the main process cannot use", async () => {
    await assert.rejects(lumine.application.printToPDF("", outputPath));
    await assert.rejects(lumine.application.printToPDF("<p>x</p>", ""));
    await assert.rejects(lumine.application.printToPDF("<p>x</p>", outputPath, ["not-an-object"]));
  });
});
