const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const Clipboard = require("../../src/clipboard");
const clipboardBridge = require("../../src/clipboard-bridge");

function createClipboardData(initialData = {}) {
  const data = new Map(Object.entries(initialData));
  return {
    getData(type) {
      return data.get(type) || "";
    },
    setData(type, value) {
      data.set(type, value);
    },
    clearData(type) {
      data.delete(type);
    },
    get types() {
      return Array.from(data.keys());
    },
  };
}

describe("Clipboard", () => {
  let clipboardContent;

  beforeEach(() => {
    clipboardContent = "initial clipboard content";
    clipboardBridge.writeText.mock.mockImplementation(async (text) => {
      clipboardContent = text;
    });
    clipboardBridge.readText.mock.mockImplementation(async () => clipboardContent);
  });

  describe("write(text, metadata) and read()", () => {
    it("writes and reads text to/from the native clipboard", async () => {
      assert.equal(await lumine.clipboard.read(), "initial clipboard content");
      await lumine.clipboard.write("next");
      assert.equal(await lumine.clipboard.read(), "next");
    });

    it("returns metadata if the item on the native clipboard matches the last written item", async () => {
      await lumine.clipboard.write("next", { meta: "data" });
      assert.equal(await lumine.clipboard.read(), "next");
      assert.equal((await lumine.clipboard.readWithMetadata()).text, "next");
      assert.deepEqual((await lumine.clipboard.readWithMetadata()).metadata, {
        meta: "data",
      });
    });
  });

  describe("line endings", () => {
    let originalPlatform = process.platform;

    const eols = new Map([
      ["win32", "\r\n"],
      ["darwin", "\n"],
      ["linux", "\n"],
    ]);
    for (let [platform, eol] of eols) {
      it(`converts line endings to the OS's native line endings on ${platform}`, async () => {
        Object.defineProperty(process, "platform", { value: platform });

        await lumine.clipboard.write("next\ndone\r\n\n", { meta: "data" });
        assert.deepEqual(await lumine.clipboard.readWithMetadata(), {
          text: `next${eol}done${eol}${eol}`,
          metadata: { meta: "data" },
        });

        Object.defineProperty(process, "platform", { value: originalPlatform });
      });
    }
  });

  describe("ClipboardEvent data", () => {
    it("keeps exact plain text and clears old optional formats when metadata exceeds its budget", () => {
      const clipboardData = createClipboardData();
      lumine.clipboard.writeToDataTransfer(clipboardData, "previous", { fullLine: true });
      lumine.clipboard.writeToDataTransfer(clipboardData, "complete 😀 text", {
        selections: [{ text: "\u0000".repeat(200000) }, { text: "tail" }],
      });
      assert.deepEqual(clipboardData.types, ["text/plain"]);
      assert.equal(clipboardData.getData("text/plain"), "complete 😀 text");
    });

    it("writes plain text, current VS Code metadata, and Lumine editor metadata", () => {
      const clipboardData = createClipboardData();
      const metadata = { indentBasis: 0, fullLine: true };

      lumine.clipboard.createDataTransferClipboard(clipboardData).write("next\n", metadata);

      assert.deepEqual(clipboardData.types, [
        "text/plain",
        "application/vnd.code.copymetadata",
        "application/lumine-text-editor",
      ]);
      assert.equal(clipboardData.getData("text/plain").replace(/\r\n/g, "\n"), "next\n");

      assert.deepEqual(JSON.parse(clipboardData.getData("application/vnd.code.copymetadata")), {
        defaultPastePayload: {
          multicursorText: null,
          pasteOnNewLine: true,
          mode: null,
        },
      });

      const lumineData = JSON.parse(clipboardData.getData("application/lumine-text-editor"));
      assert.equal(lumineData.version, 1);
      assert.equal(typeof lumineData.signature, "string");
      assert.deepEqual(lumineData.metadata, metadata);
    });

    it("reads Lumine metadata in a different clipboard instance", () => {
      const clipboardData = createClipboardData();
      const metadata = {
        selections: [
          { text: "one", indentBasis: 0, fullLine: false },
          { text: "two", indentBasis: 1, fullLine: true },
        ],
      };
      lumine.clipboard.createDataTransferClipboard(clipboardData).write("one\ntwo", metadata);

      const otherRendererClipboard = new Clipboard();
      assert.deepEqual(
        otherRendererClipboard.createDataTransferClipboard(clipboardData).readWithMetadata(),
        {
          text: clipboardData.getData("text/plain"),
          metadata,
        },
      );
    });

    it("reads current VS Code copy metadata", () => {
      const clipboardData = createClipboardData({
        "text/plain": "one\ntwo",
        "application/vnd.code.copymetadata": JSON.stringify({
          defaultPastePayload: {
            pasteOnNewLine: true,
            multicursorText: ["one", "two"],
            mode: null,
          },
        }),
      });

      assert.deepEqual(
        new Clipboard().createDataTransferClipboard(clipboardData).readWithMetadata(),
        {
          text: "one\ntwo",
          metadata: {
            fullLine: true,
            selections: [
              { text: "one", fullLine: true },
              { text: "two", fullLine: true },
            ],
          },
        },
      );
    });

    it("falls back to this window's metadata when the custom formats are stripped", () => {
      const clipboardData = createClipboardData();
      lumine.clipboard
        .createDataTransferClipboard(clipboardData)
        .write("stripped formats", { fullLine: true });

      const textOnly = createClipboardData({
        "text/plain": clipboardData.getData("text/plain"),
      });
      assert.deepEqual(lumine.clipboard.createDataTransferClipboard(textOnly).readWithMetadata(), {
        text: "stripped formats",
        metadata: { fullLine: true },
      });
    });

    it("does not reuse this window's metadata once the plain text differs", () => {
      const clipboardData = createClipboardData();
      lumine.clipboard
        .createDataTransferClipboard(clipboardData)
        .write("stripped formats", { fullLine: true });

      const textOnly = createClipboardData({ "text/plain": "something else" });
      assert.deepEqual(lumine.clipboard.createDataTransferClipboard(textOnly).readWithMetadata(), {
        text: "something else",
      });
    });

    it("ignores stale Lumine metadata when the plain text has changed", () => {
      const clipboardData = createClipboardData();
      lumine.clipboard
        .createDataTransferClipboard(clipboardData)
        .write("original", { fullLine: true });
      clipboardData.setData("text/plain", "replacement");

      assert.deepEqual(
        new Clipboard().createDataTransferClipboard(clipboardData).readWithMetadata(),
        {
          text: "replacement",
        },
      );
    });
  });

  describe("images", () => {
    it("reads the image the main process holds", async (t) => {
      const image = { isEmpty: () => false };
      t.mock.method(
        clipboardBridge,
        "readImage",
        ((value) => () => {
          return value;
        })(Promise.resolve(image)),
      );

      assert.equal(await lumine.clipboard.readImage(), image);
    });

    it("writes a NativeImage as the PNG bytes the main process expects", async (t) => {
      const png = Buffer.from("png image data");
      t.mock.method(
        clipboardBridge,
        "writeImage",
        ((value) => () => {
          return value;
        })(Promise.resolve()),
      );

      await lumine.clipboard.writeImage({ toPNG: () => png });
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          clipboardBridge.writeImage.mock.calls,
          [png],
        ),
      );
    });

    it("writes PNG bytes as they are", async (t) => {
      const png = Buffer.from("png image data");
      t.mock.method(
        clipboardBridge,
        "writeImage",
        ((value) => () => {
          return value;
        })(Promise.resolve()),
      );

      await lumine.clipboard.writeImage(png);
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          clipboardBridge.writeImage.mock.calls,
          [png],
        ),
      );
    });
  });

  describe("the primary selection", () => {
    it("reads the selection rather than the clipboard", async () => {
      await lumine.clipboard.readSelectionText();
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          clipboardBridge.readText.mock.calls,
          ["selection"],
        ),
      );
    });

    it("writes through the asynchronous selection clipboard", async (t) => {
      t.mock.method(
        clipboardBridge,
        "writeSelectionText",
        ((value) => () => {
          return value;
        })(Promise.resolve()),
      );

      await lumine.clipboard.writeSelectionText("selected");
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          clipboardBridge.writeSelectionText.mock.calls,
          ["selected"],
        ),
      );
      assert.ok(!(clipboardBridge.writeText.mock.callCount() > 0));
    });
  });

  describe("native custom-format data", () => {
    it("writes text and a web custom format through the async clipboard API", async (t) => {
      t.mock.method(
        navigator.clipboard,
        "write",
        ((value) => () => {
          return value;
        })(Promise.resolve()),
      );

      const written = await lumine.clipboard.writeNativeData(
        "one two",
        "application/lumine-probe",
        {
          version: 1,
          value: "data",
        },
      );

      assert.equal(written, true);
      const [items] = navigator.clipboard.write.mock.calls.at(-1).arguments;
      assert.equal(items.length, 1);
      assert.deepEqual(Array.from(items[0].types), ["text/plain", "web application/lumine-probe"]);
      assert.equal(await (await items[0].getType("text/plain")).text(), "one two");
      assert.deepEqual(
        JSON.parse(await (await items[0].getType("web application/lumine-probe")).text()),
        { version: 1, value: "data" },
      );
    });

    it("falls back to plain text when the async clipboard API is unavailable", async (t) => {
      t.mock.method(
        navigator.clipboard,
        "write",
        ((value) => () => {
          return value;
        })(Promise.reject(new Error("Document is not focused."))),
      );

      const written = await lumine.clipboard.writeNativeData(
        "fallback text",
        "application/lumine-probe",
        {
          version: 1,
        },
      );

      assert.equal(written, false);
      assert.equal(await lumine.clipboard.read(), "fallback text");
    });

    it("reads back the payload for the requested format", async (t) => {
      const payload = { version: 1, value: "data" };
      t.mock.method(
        navigator.clipboard,
        "read",
        ((value) => () => {
          return value;
        })(
          Promise.resolve([
            { types: ["text/plain"] },
            {
              types: ["web application/lumine-probe"],
              getType: async () => new Blob([JSON.stringify(payload)]),
            },
          ]),
        ),
      );

      assert.deepEqual(await lumine.clipboard.readNativeData("application/lumine-probe"), payload);
    });

    it("returns null for missing formats, invalid payloads, and read failures", async (t) => {
      const read = t.mock.method(navigator.clipboard, "read", () => {});

      read.mock.mockImplementation(
        ((value) => () => {
          return value;
        })(Promise.resolve([{ types: ["text/plain"] }])),
      );
      assert.equal(await lumine.clipboard.readNativeData("application/lumine-probe"), null);

      read.mock.mockImplementation(
        ((value) => () => {
          return value;
        })(
          Promise.resolve([
            {
              types: ["web application/lumine-probe"],
              getType: async () => new Blob(["not json"]),
            },
          ]),
        ),
      );
      assert.equal(await lumine.clipboard.readNativeData("application/lumine-probe"), null);

      read.mock.mockImplementation(
        ((value) => () => {
          return value;
        })(
          Promise.resolve([
            {
              types: ["web application/lumine-probe"],
              getType: async () => new Blob(["[1, 2]"]),
            },
          ]),
        ),
      );
      assert.equal(await lumine.clipboard.readNativeData("application/lumine-probe"), null);

      read.mock.mockImplementation(
        ((value) => () => {
          return value;
        })(Promise.reject(new Error("Document is not focused."))),
      );
      assert.equal(await lumine.clipboard.readNativeData("application/lumine-probe"), null);
    });
  });
});
