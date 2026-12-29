const { it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

it("loads a local image with URL punctuation and keeps the canvas readable", async () => {
  const file = path.join(globalThis.createTempDirectory("media"), "żółć #1% & 2.png");
  fs.copyFileSync(
    path.join(lumine.application.getResourcePath(), "resources/app-icons/lumine.png"),
    file,
  );
  const image = new Image();
  image.crossOrigin = "anonymous";
  image.src = lumine.application.getMediaURL(file) + "?v=1";
  await image.decode();
  assert.ok(image.naturalWidth > 0);
  const context = document.createElement("canvas").getContext("2d");
  context.drawImage(image, 0, 0);
  assert.equal(context.getImageData(0, 0, 1, 1).data.length, 4);
});
