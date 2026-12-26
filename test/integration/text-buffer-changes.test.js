const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const { useFileBuffers, assertChangesEqual } = require("../helpers/text-buffer");
const { createBuffer, loadBufferSync, loadBuffer } = useFileBuffers();

describe("TextBuffer", () => {
  let buffer;
  describe("::setTextInRange(range, string)", function () {
    let changeHandler = null;

    beforeEach(async (t) => {
      const filePath = require.resolve("../../spec/fixtures/sample.js");

      buffer = await loadBuffer(filePath);
      changeHandler = t.mock.fn();
      buffer.onDidChange(changeHandler);
    });

    describe("when used to insert (called with an empty range and a non-empty string)", function () {
      describe("when the given string has no newlines", () => {
        it("inserts the string at the location of the given range", function () {
          const range = [
            [3, 4],
            [3, 4],
          ];
          buffer.setTextInRange(range, "foo");

          assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
          assert.equal(
            buffer.lineForRow(3),
            "    foovar pivot = items.shift(), current, left = [], right = [];",
          );
          assert.equal(buffer.lineForRow(4), "    while(items.length > 0) {");

          assert.notEqual(changeHandler.mock.callCount(), 0);
          const [event] = globalThis.callArgs(changeHandler)[0];
          assert.ok(isEqual(event.oldRange, range));
          assert.ok(
            isEqual(event.newRange, [
              [3, 4],
              [3, 7],
            ]),
          );
          assert.equal(event.oldText, "");
          assert.equal(event.newText, "foo");
        });
      });

      describe("when the given string has newlines", () => {
        it("inserts the lines at the location of the given range", function () {
          const range = [
            [3, 4],
            [3, 4],
          ];

          buffer.setTextInRange(range, "foo\n\nbar\nbaz");

          assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
          assert.equal(buffer.lineForRow(3), "    foo");
          assert.equal(buffer.lineForRow(4), "");
          assert.equal(buffer.lineForRow(5), "bar");
          assert.equal(
            buffer.lineForRow(6),
            "bazvar pivot = items.shift(), current, left = [], right = [];",
          );
          assert.equal(buffer.lineForRow(7), "    while(items.length > 0) {");

          assert.notEqual(changeHandler.mock.callCount(), 0);
          const [event] = globalThis.callArgs(changeHandler)[0];
          assert.ok(isEqual(event.oldRange, range));
          assert.ok(
            isEqual(event.newRange, [
              [3, 4],
              [6, 3],
            ]),
          );
          assert.equal(event.oldText, "");
          assert.equal(event.newText, "foo\n\nbar\nbaz");
        });
      });
    });

    describe("when used to remove (called with a non-empty range and an empty string)", function () {
      describe("when the range is contained within a single line", () => {
        it("removes the characters within the range", function () {
          const range = [
            [3, 4],
            [3, 7],
          ];
          buffer.setTextInRange(range, "");

          assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
          assert.equal(
            buffer.lineForRow(3),
            "     pivot = items.shift(), current, left = [], right = [];",
          );
          assert.equal(buffer.lineForRow(4), "    while(items.length > 0) {");

          assert.notEqual(changeHandler.mock.callCount(), 0);
          const [event] = globalThis.callArgs(changeHandler)[0];
          assert.ok(isEqual(event.oldRange, range));
          assert.ok(
            isEqual(event.newRange, [
              [3, 4],
              [3, 4],
            ]),
          );
          assert.equal(event.oldText, "var");
          assert.equal(event.newText, "");
        });
      });

      describe("when the range spans 2 lines", () => {
        it("removes the characters within the range and joins the lines", function () {
          const range = [
            [3, 16],
            [4, 4],
          ];
          buffer.setTextInRange(range, "");

          assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
          assert.equal(buffer.lineForRow(3), "    var pivot = while(items.length > 0) {");
          assert.equal(buffer.lineForRow(4), "      current = items.shift();");

          assert.notEqual(changeHandler.mock.callCount(), 0);
          const [event] = globalThis.callArgs(changeHandler)[0];
          assert.ok(isEqual(event.oldRange, range));
          assert.ok(
            isEqual(event.newRange, [
              [3, 16],
              [3, 16],
            ]),
          );
          assert.equal(event.oldText, "items.shift(), current, left = [], right = [];\n    ");
          assert.equal(event.newText, "");
        });
      });

      describe("when the range spans more than 2 lines", () => {
        it("removes the characters within the range, joining the first and last line and removing the lines in-between", function () {
          buffer.setTextInRange(
            [
              [3, 16],
              [11, 9],
            ],
            "",
          );

          assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
          assert.equal(buffer.lineForRow(3), "    var pivot = sort(Array.apply(this, arguments));");
          assert.equal(buffer.lineForRow(4), "};");
        });
      });
    });

    describe("when used to replace text with other text (called with non-empty range and non-empty string)", () => {
      it("replaces the old text with the new text", function () {
        const range = [
          [3, 16],
          [11, 9],
        ];
        const oldText = buffer.getTextInRange(range);

        buffer.setTextInRange(range, "foo\nbar");

        assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
        assert.equal(buffer.lineForRow(3), "    var pivot = foo");
        assert.equal(buffer.lineForRow(4), "barsort(Array.apply(this, arguments));");
        assert.equal(buffer.lineForRow(5), "};");

        assert.notEqual(changeHandler.mock.callCount(), 0);
        const [event] = globalThis.callArgs(changeHandler)[0];
        assert.ok(isEqual(event.oldRange, range));
        assert.ok(
          isEqual(event.newRange, [
            [3, 16],
            [4, 3],
          ]),
        );
        assert.equal(event.oldText, oldText);
        assert.equal(event.newText, "foo\nbar");
      });
    });

    it("allows a change to be undone safely from an ::onDidChange callback", function () {
      buffer.onDidChange(() => buffer.undo());
      buffer.setTextInRange(
        [
          [0, 0],
          [0, 0],
        ],
        "hello",
      );
      assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
    });
  });

  describe("::setText(text) change events", function () {
    beforeEach(function () {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
    });

    describe("when the buffer contains newlines", () => {
      it("changes the entire contents of the buffer and emits a change event", function (t) {
        const lastRow = buffer.getLastRow();
        const expectedPreRange = [
          [0, 0],
          [lastRow, buffer.lineForRow(lastRow).length],
        ];
        const changeHandler = t.mock.fn();
        buffer.onDidChange(changeHandler);

        const newText = "I know you are.\nBut what am I?";
        buffer.setText(newText);

        assert.equal(buffer.getText(), newText);
        assert.notEqual(changeHandler.mock.callCount(), 0);

        const [event] = globalThis.callArgs(changeHandler)[0];
        assert.equal(event.newText, newText);
        assert.ok(isEqual(event.oldRange, expectedPreRange));
        assert.ok(
          isEqual(event.newRange, [
            [0, 0],
            [1, 14],
          ]),
        );
      });
    });

    describe("with windows newlines", () => {
      it("changes the entire contents of the buffer", function (t) {
        buffer = createBuffer("first\r\nlast");
        const lastRow = buffer.getLastRow();
        const expectedPreRange = [
          [0, 0],
          [lastRow, buffer.lineForRow(lastRow).length],
        ];
        const changeHandler = t.mock.fn();
        buffer.onDidChange(changeHandler);

        const newText = "new first\r\nnew last";
        buffer.setText(newText);

        assert.equal(buffer.getText(), newText);
        assert.notEqual(changeHandler.mock.callCount(), 0);

        const [event] = globalThis.callArgs(changeHandler)[0];
        assert.equal(event.newText, newText);
        assert.ok(isEqual(event.oldRange, expectedPreRange));
        assert.ok(
          isEqual(event.newRange, [
            [0, 0],
            [1, 8],
          ]),
        );
      });
    });
  });

  describe("::setTextViaDiff(text)", function () {
    beforeEach(async () => {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      buffer = await loadBuffer(filePath);
    });

    it("can change the entire contents of the buffer when there are no newlines", function () {
      buffer.setText("BUFFER CHANGE");
      const newText = "DISK CHANGE";
      buffer.setTextViaDiff(newText);
      assert.equal(buffer.getText(), newText);
    });

    it("can change a buffer that contains lone carriage returns", function () {
      const oldText = "one\rtwo\nthree\rfour\n";
      const newText = "one\rtwo and\nthree\rfour\n";
      buffer.setText(oldText);
      buffer.setTextViaDiff(newText);
      assert.equal(buffer.getText(), newText);
      buffer.undo();
      assert.equal(buffer.getText(), oldText);
    });

    it("preserves markers outside the changed regions", function () {
      buffer.setText("aaa\nbbb\nccc\nddd\neee");
      const layer = buffer.addMarkerLayer();
      const marker = layer.markRange([
        [3, 0],
        [3, 3],
      ]);
      buffer.setTextViaDiff("aaa\nBBB\nccc\nddd\neee");
      assert.equal(buffer.getText(), "aaa\nBBB\nccc\nddd\neee");
      assert.equal(
        marker.getRange().isEqual([
          [3, 0],
          [3, 3],
        ]),
        true,
      );
    });

    it("preserves markers on unchanged lines when both bounded diff deadlines expire", function (t) {
      const oldLines = [];
      const newLines = [];
      for (let i = 0; i < 30; i++) {
        oldLines.push(`line ${i}`);
        newLines.push(i < 10 || i >= 20 ? `LINE ${i}` : `line ${i}`);
      }
      buffer.setText(oldLines.join("\n"));
      const layer = buffer.addMarkerLayer();
      const marker = layer.markRange([
        [15, 0],
        [15, 4],
      ]);
      let now = Date.now();
      const clock = t.mock.method(Date, "now", () => (now += 2000));
      buffer.setTextViaDiff(newLines.join("\n"));
      clock.mock.restore();
      assert.equal(buffer.getText(), newLines.join("\n"));
      assert.equal(
        marker.getRange().isEqual([
          [15, 0],
          [15, 4],
        ]),
        true,
      );
    });

    for (const [heading, eol, cases] of [
      [
        "with standard newlines",
        "\n",
        [
          [
            "can change the entire contents of the buffer with no newline at the end",
            () => "I know you are.\nBut what am I?",
          ],
          [
            "can change the entire contents of the buffer with a newline at the end",
            () => "I know you are.\nBut what am I?\n",
          ],
          [
            "can change a few lines at the beginning in the buffer",
            (text) => text.replace(/function/g, "omgwow"),
          ],
          [
            "can change a few lines in the middle of the buffer",
            (text) => text.replace(/shift/g, "omgwow"),
          ],
          ["can adds a newline at the end", (text) => text + "\n"],
        ],
      ],
      [
        "with windows newlines",
        "\r\n",
        [
          ["adds a newline at the end", (text) => text + "\r\n"],
          [
            "changes the entire contents of the buffer with smaller content with no newline at the end",
            () => "I know you are.\r\nBut what am I?",
          ],
          [
            "changes the entire contents of the buffer with smaller content with newline at the end",
            () => "I know you are.\r\nBut what am I?\r\n",
          ],
          [
            "changes a few lines at the beginning in the buffer",
            (text) => text.replace(/function/g, "omgwow"),
          ],
          [
            "changes a few lines in the middle of the buffer",
            (text) => text.replace(/shift/g, "omgwow"),
          ],
        ],
      ],
    ]) {
      describe(heading, () => {
        if (eol === "\r\n") beforeEach(() => buffer.setText(buffer.getText().replace(/\n/g, eol)));
        for (const [name, edit] of cases)
          it(name, () => {
            const expected = edit(buffer.getText());
            buffer.setTextViaDiff(expected);
            assert.equal(buffer.getText(), expected);
          });
      });
    }
  });

  describe("::onWillChange(callback)", () => {
    it("notifies observers before a transaction, an undo or a redo", function () {
      let changeCount = 0;
      let expectedText = "";

      buffer = createBuffer();
      const checkpoint = buffer.createCheckpoint();

      buffer.onWillChange(function (_change) {
        assert.equal(buffer.getText(), expectedText);
        changeCount++;
      });

      buffer.append("a");
      assert.equal(changeCount, 1);
      expectedText = "a";

      buffer.transact(function () {
        buffer.append("b");
        buffer.append("c");
      });
      assert.equal(changeCount, 2);
      expectedText = "abc";

      // Empty transactions do not cause onWillChange listeners to be called
      buffer.transact(function () {});
      assert.equal(changeCount, 2);

      buffer.undo();
      assert.equal(changeCount, 3);
      expectedText = "a";

      buffer.redo();
      assert.equal(changeCount, 4);
      expectedText = "abc";

      buffer.revertToCheckpoint(checkpoint);
      assert.equal(changeCount, 5);
    });
  });

  describe("::onDidChange(callback)", function () {
    beforeEach(function () {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
    });

    it("notifies observers after a transaction, an undo or a redo", function () {
      let textChanges = [];
      buffer.onDidChange(({ changes }) => textChanges.push(...(changes || [])));

      buffer.insert([0, 0], "abc");
      buffer.delete([
        [0, 0],
        [0, 1],
      ]);

      assertChangesEqual(textChanges, [
        {
          oldRange: [
            [0, 0],
            [0, 0],
          ],
          newRange: [
            [0, 0],
            [0, 3],
          ],
          oldText: "",
          newText: "abc",
        },
        {
          oldRange: [
            [0, 0],
            [0, 1],
          ],
          newRange: [
            [0, 0],
            [0, 0],
          ],
          oldText: "a",
          newText: "",
        },
      ]);

      textChanges = [];
      buffer.transact(function () {
        buffer.insert([1, 0], "v");
        buffer.insert([1, 1], "x");
        buffer.insert([1, 2], "y");
        buffer.insert([2, 3], "zw");
        buffer.delete([
          [2, 3],
          [2, 4],
        ]);
      });

      assertChangesEqual(textChanges, [
        {
          oldRange: [
            [1, 0],
            [1, 0],
          ],
          newRange: [
            [1, 0],
            [1, 3],
          ],
          oldText: "",
          newText: "vxy",
        },
        {
          oldRange: [
            [2, 3],
            [2, 3],
          ],
          newRange: [
            [2, 3],
            [2, 4],
          ],
          oldText: "",
          newText: "w",
        },
      ]);

      textChanges = [];
      buffer.undo();
      assertChangesEqual(textChanges, [
        {
          oldRange: [
            [1, 0],
            [1, 3],
          ],
          newRange: [
            [1, 0],
            [1, 0],
          ],
          oldText: "vxy",
          newText: "",
        },
        {
          oldRange: [
            [2, 3],
            [2, 4],
          ],
          newRange: [
            [2, 3],
            [2, 3],
          ],
          oldText: "w",
          newText: "",
        },
      ]);

      textChanges = [];
      buffer.redo();
      assertChangesEqual(textChanges, [
        {
          oldRange: [
            [1, 0],
            [1, 0],
          ],
          newRange: [
            [1, 0],
            [1, 3],
          ],
          oldText: "",
          newText: "vxy",
        },
        {
          oldRange: [
            [2, 3],
            [2, 3],
          ],
          newRange: [
            [2, 3],
            [2, 4],
          ],
          oldText: "",
          newText: "w",
        },
      ]);

      textChanges = [];
      buffer.transact(() => buffer.transact(() => buffer.insert([0, 0], "j")));

      // we emit only one event for nested transactions
      assertChangesEqual(textChanges, [
        {
          oldRange: [
            [0, 0],
            [0, 0],
          ],
          newRange: [
            [0, 0],
            [0, 1],
          ],
          oldText: "",
          newText: "j",
        },
      ]);
    });

    it("doesn't notify observers after an empty transaction", function (t) {
      const didChangeTextSpy = t.mock.fn();
      buffer.onDidChange(didChangeTextSpy);
      buffer.transact(function () {});
      assert.equal(didChangeTextSpy.mock.callCount(), 0);
    });

    it("doesn't throw an error when clearing the undo stack within a transaction", function (t) {
      let didChangeTextSpy;
      buffer.onDidChange((didChangeTextSpy = t.mock.fn()));
      assert.doesNotThrow(() => buffer.transact(() => buffer.clearUndoStack()));
      assert.equal(didChangeTextSpy.mock.callCount(), 0);
    });
  });

  describe("::onDidStopChanging(callback)", function () {
    let delay, didStopChangingCallback;

    const wait = (milliseconds, callback) => setTimeout(callback, milliseconds);

    beforeEach(function (t) {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
      delay = buffer.stoppedChangingDelay;
      didStopChangingCallback = t.mock.fn();
      buffer.onDidStopChanging(didStopChangingCallback);
    });

    it("notifies observers after a delay passes following changes", async () => {
      const finished = Promise.withResolvers();

      buffer.insert([0, 0], "a");
      assert.equal(didStopChangingCallback.mock.callCount(), 0);

      wait(delay / 2, function () {
        buffer.transact(() =>
          buffer.transact(function () {
            buffer.insert([0, 0], "b");
            buffer.insert([1, 0], "c");
            buffer.insert([1, 1], "d");
          }),
        );
        assert.equal(didStopChangingCallback.mock.callCount(), 0);

        wait(delay / 2, function () {
          assert.equal(didStopChangingCallback.mock.callCount(), 0);

          wait(delay, function () {
            assert.notEqual(didStopChangingCallback.mock.callCount(), 0);
            assertChangesEqual(didStopChangingCallback.mock.calls.at(-1).arguments[0].changes, [
              {
                oldRange: [
                  [0, 0],
                  [0, 0],
                ],
                newRange: [
                  [0, 0],
                  [0, 2],
                ],
                oldText: "",
                newText: "ba",
              },
              {
                oldRange: [
                  [1, 0],
                  [1, 0],
                ],
                newRange: [
                  [1, 0],
                  [1, 2],
                ],
                oldText: "",
                newText: "cd",
              },
            ]);

            didStopChangingCallback.mock.resetCalls();
            buffer.undo();
            buffer.undo();
            wait(delay * 2, function () {
              assert.notEqual(didStopChangingCallback.mock.callCount(), 0);
              assertChangesEqual(didStopChangingCallback.mock.calls.at(-1).arguments[0].changes, [
                {
                  oldRange: [
                    [0, 0],
                    [0, 2],
                  ],
                  newRange: [
                    [0, 0],
                    [0, 0],
                  ],
                  oldText: "ba",
                  newText: "",
                },
                {
                  oldRange: [
                    [1, 0],
                    [1, 2],
                  ],
                  newRange: [
                    [1, 0],
                    [1, 0],
                  ],
                  oldText: "cd",
                  newText: "",
                },
              ]);
              finished.resolve();
            });
          });
        });
      });

      await finished.promise;
    });

    it("provides the correct changes when the buffer is mutated in the onDidChange callback", async () => {
      const finished = Promise.withResolvers();

      buffer.onDidChange(function ({ changes }) {
        switch (changes[0].newText) {
          case "a":
            buffer.insert(changes[0].newRange.end, "b");
            break;
          case "b":
            buffer.insert(changes[0].newRange.end, "c");
            break;
          case "c":
            buffer.insert(changes[0].newRange.end, "d");
            break;
        }
      });

      buffer.insert([0, 0], "a");

      wait(delay * 2, function () {
        assert.notEqual(didStopChangingCallback.mock.callCount(), 0);
        assertChangesEqual(didStopChangingCallback.mock.calls.at(-1).arguments[0].changes, [
          {
            oldRange: [
              [0, 0],
              [0, 0],
            ],
            newRange: [
              [0, 0],
              [0, 4],
            ],
            oldText: "",
            newText: "abcd",
          },
        ]);
        finished.resolve();
      });

      await finished.promise;
    });
  });

  describe("::append(text)", function () {
    beforeEach(function () {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
    });

    it("adds text to the end of the buffer", function () {
      buffer.setText("");
      buffer.append("a");
      assert.equal(buffer.getText(), "a");
      buffer.append("b\nc");
      assert.equal(buffer.getText(), "ab\nc");
    });
  });
});
