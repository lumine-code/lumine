const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { conditionPromise } = require("../../../../spec/helpers/async-spec-helpers");
const TextEditor = require("../../../../src/editor/text-editor");
const electron = require("electron");
const clipboardBridge = require("../../../../src/platform/os/clipboard-bridge");
const {
  assertPixels,
  useEditorComponents,
  setEditorWidthInCharacters,
  clientTopForLine,
  clientLeftForCharacter,
  setScrollTop,
  setScrollLeft,
} = require("../../../helpers/editor-component");

function clientPositionForCharacter(component, row, column) {
  return {
    clientX: clientLeftForCharacter(component, row, column),
    clientY: clientTopForLine(component, row),
  };
}

describe("TextEditorComponent", () => {
  const autoscrolled = new WeakSet();
  const { buildComponent } = useEditorComponents((editor) => {
    editor.onDidRequestAutoscroll(() => autoscrolled.add(editor));
  });

  describe("mouse input", () => {
    describe("on the lines", () => {
      describe("when there is only one cursor", () => {
        it("positions the cursor on a primary click", async () => {
          const { component, editor } = buildComponent();
          const { lineHeight } = component.measurements;

          editor.setCursorScreenPosition([Infinity, Infinity], {
            autoscroll: false,
          });
          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            clientX: clientLeftForCharacter(component, 0, 0) - 1,
            clientY: clientTopForLine(component, 0) - 1,
          });
          assert.deepEqual(editor.getCursorScreenPosition().serialize(), [0, 0]);

          const maxRow = editor.getLastScreenRow();
          editor.setCursorScreenPosition([Infinity, Infinity], {
            autoscroll: false,
          });
          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            clientX:
              clientLeftForCharacter(component, maxRow, editor.lineLengthForScreenRow(maxRow)) + 1,
            clientY: clientTopForLine(component, maxRow) + 1,
          });
          assert.deepEqual(editor.getCursorScreenPosition().serialize(), [
            maxRow,
            editor.lineLengthForScreenRow(maxRow),
          ]);

          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            clientX: clientLeftForCharacter(component, 0, editor.lineLengthForScreenRow(0)) + 1,
            clientY: clientTopForLine(component, 0) + lineHeight / 2,
          });
          assert.deepEqual(editor.getCursorScreenPosition().serialize(), [
            0,
            editor.lineLengthForScreenRow(0),
          ]);

          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            clientX:
              (clientLeftForCharacter(component, 3, 0) + clientLeftForCharacter(component, 3, 1)) /
              2,
            clientY: clientTopForLine(component, 1) + lineHeight / 2,
          });
          assert.deepEqual(editor.getCursorScreenPosition().serialize(), [1, 0]);

          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            clientX:
              (clientLeftForCharacter(component, 3, 14) +
                clientLeftForCharacter(component, 3, 15)) /
              2,
            clientY: clientTopForLine(component, 3) + lineHeight / 2,
          });
          assert.deepEqual(editor.getCursorScreenPosition().serialize(), [3, 14]);

          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            clientX:
              (clientLeftForCharacter(component, 3, 14) +
                clientLeftForCharacter(component, 3, 15)) /
                2 +
              1,
            clientY: clientTopForLine(component, 3) + lineHeight / 2,
          });
          assert.deepEqual(editor.getCursorScreenPosition().serialize(), [3, 15]);

          editor.getBuffer().setTextInRange(
            [
              [3, 14],
              [3, 15],
            ],
            "🐣",
          );
          await component.getNextUpdatePromise();

          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            clientX:
              (clientLeftForCharacter(component, 3, 14) +
                clientLeftForCharacter(component, 3, 16)) /
              2,
            clientY: clientTopForLine(component, 3) + lineHeight / 2,
          });
          assert.deepEqual(editor.getCursorScreenPosition().serialize(), [3, 14]);

          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            clientX:
              (clientLeftForCharacter(component, 3, 14) +
                clientLeftForCharacter(component, 3, 16)) /
                2 +
              1,
            clientY: clientTopForLine(component, 3) + lineHeight / 2,
          });
          assert.deepEqual(editor.getCursorScreenPosition().serialize(), [3, 16]);

          assert.equal(autoscrolled.has(editor), false);
        });
      });

      for (const platform of ["win32", "darwin", "linux"]) {
        it(`leaves middle presses to native scrolling or packages on ${platform}`, (t) => {
          lumine.config.set("editor.selectionClipboard", false);
          const { component, editor, element } = buildComponent({ platform });
          const gutter = editor.addGutter({ name: "test-markers" });
          const ranges = [
            [
              [0, 1],
              [0, 4],
            ],
            [
              [1, 2],
              [1, 5],
            ],
          ];
          editor.setSelectedBufferRanges(ranges, { reversed: true, autoscroll: false });
          component.updateSync();
          const hit = t.mock.method(component, "screenPositionForMouseEvent");
          const observed = t.mock.fn();
          element.addEventListener("mousedown", observed);
          const targets = [
            element.querySelector(".line[data-screen-row]"),
            element.querySelector(".line-number[data-screen-row]"),
            gutter.getElement(),
          ];
          assert.equal(lumine.config.get("editor.middleClickScroll"), true);
          for (const enabled of [true, false, true]) {
            lumine.config.set("editor.middleClickScroll", enabled);
            for (const target of targets) {
              const down = new MouseEvent("mousedown", {
                button: 1,
                buttons: 4,
                bubbles: true,
                cancelable: true,
              });
              target.dispatchEvent(down);
              assert.equal(down.defaultPrevented, !enabled);
              assert.deepEqual(
                editor.getSelectedBufferRanges().map((r) => r.serialize()),
                ranges,
              );
              assert.ok(editor.getSelections().every((selection) => selection.isReversed()));
            }
          }
          assert.equal(observed.mock.callCount(), targets.length * 3);
          assert.equal(hit.mock.callCount(), 0);
          assert.equal(autoscrolled.has(editor), false);
        });
      }

      it("keeps keyboard focus outside a middle-clicked editor", async () => {
        lumine.config.set("editor.selectionClipboard", false);
        const { component, element } = buildComponent({ height: 240 });
        const previous = document.createElement("button");
        globalThis.attachToDOM(previous);
        previous.focus();
        component.updateSync();
        const line = element.querySelector(".line[data-screen-row]");
        const rect = line.getBoundingClientRect();
        const x = Math.round(rect.left + 10);
        const y = Math.round(rect.top + rect.height / 2);
        assert.ok(line.contains(document.elementFromPoint(x, y)));
        let down;
        element.addEventListener(
          "mousedown",
          (event) => {
            down = event;
          },
          { once: true },
        );
        const send = (input) =>
          electron.ipcRenderer.invoke("lumine:window", "sendInputEvent", input);
        for (const type of ["mouseDown", "mouseUp"]) {
          await send({ type, x, y, globalX: x, globalY: y, button: "middle", clickCount: 1 });
        }
        await conditionPromise(() => down, "middle press in the editor");
        assert.equal(down.defaultPrevented, false);
        assert.equal(document.activeElement, previous);
        element.focus();
        assert.ok(element.contains(document.activeElement));
      });

      it("lets a package claim the middle press before Linux PRIMARY paste", (t) => {
        lumine.config.set("editor.selectionClipboard", true);
        lumine.config.set("editor.middleClickScroll", false);
        const { editor, element } = buildComponent({ platform: "linux" });
        editor.setSelectedBufferRange([
          [0, 0],
          [0, 3],
        ]);
        const read = t.mock.method(TextEditor.clipboard, "readSelectionText", () => "paste");
        element.addEventListener("mousedown", (event) => event.preventDefault(), { capture: true });
        element
          .querySelector(".line[data-screen-row]")
          .dispatchEvent(
            new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true }),
          );
        assert.equal(read.mock.callCount(), 0);
        assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
          [0, 0],
          [0, 3],
        ]);
      });

      describe("when the input is for the primary mouse button", () => {
        it("selects words on double-click", () => {
          const { component, editor } = buildComponent();
          const { clientX, clientY } = clientPositionForCharacter(component, 1, 16);
          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            clientX,
            clientY,
          });
          component.didMouseDownOnContent({
            detail: 2,
            button: 0,
            clientX,
            clientY,
          });
          assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
            [1, 13],
            [1, 21],
          ]);
          assert.equal(autoscrolled.has(editor), false);
        });

        it("selects lines on triple-click", () => {
          const { component, editor } = buildComponent();
          const { clientX, clientY } = clientPositionForCharacter(component, 1, 16);
          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            clientX,
            clientY,
          });
          component.didMouseDownOnContent({
            detail: 2,
            button: 0,
            clientX,
            clientY,
          });
          component.didMouseDownOnContent({
            detail: 3,
            button: 0,
            clientX,
            clientY,
          });
          assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
            [1, 0],
            [2, 0],
          ]);
          assert.equal(autoscrolled.has(editor), false);
        });

        it("adds or removes cursors when holding cmd or ctrl when single-clicking", () => {
          lumine.config.set("editor.multiCursorOnClick", true);
          const { component, editor } = buildComponent({ platform: "darwin" });
          assert.deepEqual(
            editor.getCursorScreenPositions().map((point) => point.serialize()),
            [[0, 0]],
          );

          // add cursor at 1, 16
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 1,
              button: 0,
              metaKey: true,
            }),
          );
          assert.deepEqual(
            editor.getCursorScreenPositions().map((point) => point.serialize()),
            [
              [0, 0],
              [1, 16],
            ],
          );

          // remove cursor at 0, 0
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 0, 0), {
              detail: 1,
              button: 0,
              metaKey: true,
            }),
          );
          assert.deepEqual(
            editor.getCursorScreenPositions().map((point) => point.serialize()),
            [[1, 16]],
          );

          // cmd-click cursor at 1, 16 but don't remove it because it's the last one
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 1,
              button: 0,
              metaKey: true,
            }),
          );
          assert.deepEqual(
            editor.getCursorScreenPositions().map((point) => point.serialize()),
            [[1, 16]],
          );

          // cmd-clicking within a selection destroys it
          editor.addSelectionForScreenRange(
            [
              [2, 10],
              [2, 15],
            ],
            {
              autoscroll: false,
            },
          );
          assert.deepEqual(
            editor.getSelectedScreenRanges().map((range) => range.serialize()),
            [
              [
                [1, 16],
                [1, 16],
              ],
              [
                [2, 10],
                [2, 15],
              ],
            ],
          );
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 2, 13), {
              detail: 1,
              button: 0,
              metaKey: true,
            }),
          );
          assert.deepEqual(
            editor.getSelectedScreenRanges().map((range) => range.serialize()),
            [
              [
                [1, 16],
                [1, 16],
              ],
            ],
          );

          // ctrl-click does not add cursors on macOS, nor does it move the cursor
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 4), {
              detail: 1,
              button: 0,
              ctrlKey: true,
            }),
          );
          assert.deepEqual(
            editor.getSelectedScreenRanges().map((range) => range.serialize()),
            [
              [
                [1, 16],
                [1, 16],
              ],
            ],
          );

          // ctrl-click adds cursors on platforms *other* than macOS
          component.props.platform = "win32";
          editor.setCursorScreenPosition([1, 4], { autoscroll: false });
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 1,
              button: 0,
              ctrlKey: true,
            }),
          );
          assert.deepEqual(
            editor.getCursorScreenPositions().map((point) => point.serialize()),
            [
              [1, 4],
              [1, 16],
            ],
          );

          assert.equal(autoscrolled.has(editor), false);
        });

        it("adds word selections when holding cmd or ctrl when double-clicking", () => {
          lumine.config.set("editor.multiCursorOnClick", true);
          const { component, editor } = buildComponent();
          editor.addCursorAtScreenPosition([1, 16], { autoscroll: false });
          assert.deepEqual(
            editor.getCursorScreenPositions().map((point) => point.serialize()),
            [
              [0, 0],
              [1, 16],
            ],
          );

          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 1,
              button: 0,
              metaKey: true,
            }),
          );
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 2,
              button: 0,
              metaKey: true,
            }),
          );
          assert.deepEqual(
            editor.getSelectedScreenRanges().map((range) => range.serialize()),
            [
              [
                [0, 0],
                [0, 0],
              ],
              [
                [1, 13],
                [1, 21],
              ],
            ],
          );
          assert.equal(autoscrolled.has(editor), false);
        });

        it("adds line selections when holding cmd or ctrl when triple-clicking", () => {
          lumine.config.set("editor.multiCursorOnClick", true);
          const { component, editor } = buildComponent();
          editor.addCursorAtScreenPosition([1, 16], { autoscroll: false });
          assert.deepEqual(
            editor.getCursorScreenPositions().map((point) => point.serialize()),
            [
              [0, 0],
              [1, 16],
            ],
          );

          const { clientX, clientY } = clientPositionForCharacter(component, 1, 16);
          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            metaKey: true,
            clientX,
            clientY,
          });
          component.didMouseDownOnContent({
            detail: 2,
            button: 0,
            metaKey: true,
            clientX,
            clientY,
          });
          component.didMouseDownOnContent({
            detail: 3,
            button: 0,
            metaKey: true,
            clientX,
            clientY,
          });

          assert.deepEqual(
            editor.getSelectedScreenRanges().map((range) => range.serialize()),
            [
              [
                [0, 0],
                [0, 0],
              ],
              [
                [1, 0],
                [2, 0],
              ],
            ],
          );
          assert.equal(autoscrolled.has(editor), false);
        });

        it("does not add cursors when holding cmd or ctrl when single-clicking", () => {
          lumine.config.set("editor.multiCursorOnClick", false);
          const { component, editor } = buildComponent({ platform: "darwin" });
          assert.deepEqual(
            editor.getCursorScreenPositions().map((point) => point.serialize()),
            [[0, 0]],
          );

          // moves cursor to 1, 16
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 1,
              button: 0,
              metaKey: true,
            }),
          );
          assert.deepEqual(
            editor.getCursorScreenPositions().map((point) => point.serialize()),
            [[1, 16]],
          );

          // ctrl-click does not add cursors on macOS, nor does it move the cursor
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 4), {
              detail: 1,
              button: 0,
              ctrlKey: true,
            }),
          );
          assert.deepEqual(
            editor.getSelectedScreenRanges().map((range) => range.serialize()),
            [
              [
                [1, 16],
                [1, 16],
              ],
            ],
          );

          // ctrl-click does not add cursors on platforms *other* than macOS
          component.props.platform = "win32";
          editor.setCursorScreenPosition([1, 4], { autoscroll: false });
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 1,
              button: 0,
              ctrlKey: true,
            }),
          );
          assert.deepEqual(
            editor.getCursorScreenPositions().map((point) => point.serialize()),
            [[1, 16]],
          );

          assert.equal(autoscrolled.has(editor), false);
        });

        it("does not add word selections when holding cmd or ctrl when double-clicking", () => {
          lumine.config.set("editor.multiCursorOnClick", false);
          const { component, editor } = buildComponent();

          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 1,
              button: 0,
              metaKey: true,
            }),
          );
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 2,
              button: 0,
              metaKey: true,
            }),
          );
          assert.deepEqual(
            editor.getSelectedScreenRanges().map((range) => range.serialize()),
            [
              [
                [1, 13],
                [1, 21],
              ],
            ],
          );
          assert.equal(autoscrolled.has(editor), false);
        });

        it("does not add line selections when holding cmd or ctrl when triple-clicking", () => {
          lumine.config.set("editor.multiCursorOnClick", false);
          const { component, editor } = buildComponent();

          const { clientX, clientY } = clientPositionForCharacter(component, 1, 16);
          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            metaKey: true,
            clientX,
            clientY,
          });
          component.didMouseDownOnContent({
            detail: 2,
            button: 0,
            metaKey: true,
            clientX,
            clientY,
          });
          component.didMouseDownOnContent({
            detail: 3,
            button: 0,
            metaKey: true,
            clientX,
            clientY,
          });

          assert.deepEqual(
            editor.getSelectedScreenRanges().map((range) => range.serialize()),
            [
              [
                [1, 0],
                [2, 0],
              ],
            ],
          );
          assert.equal(autoscrolled.has(editor), false);
        });

        it("expands the last selection on shift-click", () => {
          const { component, editor } = buildComponent();

          editor.setCursorScreenPosition([2, 18], { autoscroll: false });
          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
                shiftKey: true,
              },
              clientPositionForCharacter(component, 1, 4),
            ),
          );
          assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
            [1, 4],
            [2, 18],
          ]);

          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
                shiftKey: true,
              },
              clientPositionForCharacter(component, 4, 4),
            ),
          );
          assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
            [2, 18],
            [4, 4],
          ]);

          // reorients word-wise selections to keep the word selected regardless of
          // where the subsequent shift-click occurs
          editor.setCursorScreenPosition([2, 18], { autoscroll: false });
          editor.getLastSelection().selectWord({ autoscroll: false });
          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
                shiftKey: true,
              },
              clientPositionForCharacter(component, 1, 4),
            ),
          );
          assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
            [1, 2],
            [2, 20],
          ]);

          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
                shiftKey: true,
              },
              clientPositionForCharacter(component, 3, 11),
            ),
          );
          assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
            [2, 14],
            [3, 13],
          ]);

          // reorients line-wise selections to keep the line selected regardless of
          // where the subsequent shift-click occurs
          editor.setCursorScreenPosition([2, 18], { autoscroll: false });
          editor.getLastSelection().selectLine(null, { autoscroll: false });
          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
                shiftKey: true,
              },
              clientPositionForCharacter(component, 1, 4),
            ),
          );
          assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
            [1, 0],
            [3, 0],
          ]);

          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
                shiftKey: true,
              },
              clientPositionForCharacter(component, 3, 11),
            ),
          );
          assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
            [2, 0],
            [4, 0],
          ]);

          assert.equal(autoscrolled.has(editor), false);
        });

        it("expands the last selection on drag", (t) => {
          lumine.config.set("editor.multiCursorOnClick", true);
          const { component, editor } = buildComponent({ updatedSynchronously: true });
          t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});

          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
              },
              clientPositionForCharacter(component, 1, 4),
            ),
          );

          {
            const { didDrag, didStopDragging } =
              component.handleMouseDragUntilMouseUp.mock.calls[0].arguments[0];
            didDrag(clientPositionForCharacter(component, 8, 8));
            assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
              [1, 4],
              [8, 8],
            ]);
            didDrag(clientPositionForCharacter(component, 4, 8));
            assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
              [1, 4],
              [4, 8],
            ]);
            didStopDragging();
            assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
              [1, 4],
              [4, 8],
            ]);
          }

          // Click-drag a second selection... selections are not merged until the
          // drag stops.
          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
                metaKey: 1,
              },
              clientPositionForCharacter(component, 8, 8),
            ),
          );
          {
            const { didDrag, didStopDragging } =
              component.handleMouseDragUntilMouseUp.mock.calls[1].arguments[0];
            didDrag(clientPositionForCharacter(component, 2, 8));
            assert.deepEqual(
              editor.getSelectedScreenRanges().map((range) => range.serialize()),
              [
                [
                  [1, 4],
                  [4, 8],
                ],
                [
                  [2, 8],
                  [8, 8],
                ],
              ],
            );
            assert.notDeepEqual(
              clientLeftForCharacter(component, 6, 8),
              clientLeftForCharacter(component, 6, 0),
            );
            didDrag(clientPositionForCharacter(component, 6, 8));
            assert.deepEqual(
              editor.getSelectedScreenRanges().map((range) => range.serialize()),
              [
                [
                  [1, 4],
                  [4, 8],
                ],
                [
                  [6, 8],
                  [8, 8],
                ],
              ],
            );
            didDrag(clientPositionForCharacter(component, 2, 8));
            assert.deepEqual(
              editor.getSelectedScreenRanges().map((range) => range.serialize()),
              [
                [
                  [1, 4],
                  [4, 8],
                ],
                [
                  [2, 8],
                  [8, 8],
                ],
              ],
            );
            didStopDragging();
            assert.deepEqual(
              editor.getSelectedScreenRanges().map((range) => range.serialize()),
              [
                [
                  [1, 4],
                  [8, 8],
                ],
              ],
            );
          }
        });

        it("expands the selection word-wise on double-click-drag", (t) => {
          const { component, editor } = buildComponent();
          t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});

          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
              },
              clientPositionForCharacter(component, 1, 4),
            ),
          );
          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 2,
                button: 0,
              },
              clientPositionForCharacter(component, 1, 4),
            ),
          );

          const { didDrag } = component.handleMouseDragUntilMouseUp.mock.calls[1].arguments[0];
          didDrag(clientPositionForCharacter(component, 0, 8));
          assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
            [0, 4],
            [1, 5],
          ]);
          didDrag(clientPositionForCharacter(component, 2, 10));
          assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
            [1, 2],
            [2, 13],
          ]);
        });

        it("expands the selection line-wise on triple-click-drag", (t) => {
          const { component, editor } = buildComponent();
          t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});

          const tripleClickPosition = clientPositionForCharacter(component, 2, 8);
          component.didMouseDownOnContent(
            Object.assign({ detail: 1, button: 0 }, tripleClickPosition),
          );
          component.didMouseDownOnContent(
            Object.assign({ detail: 2, button: 0 }, tripleClickPosition),
          );
          component.didMouseDownOnContent(
            Object.assign({ detail: 3, button: 0 }, tripleClickPosition),
          );

          const { didDrag } = component.handleMouseDragUntilMouseUp.mock.calls[2].arguments[0];
          didDrag(clientPositionForCharacter(component, 1, 8));
          assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
            [1, 0],
            [3, 0],
          ]);
          didDrag(clientPositionForCharacter(component, 4, 10));
          assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
            [2, 0],
            [5, 0],
          ]);
        });

        it("destroys folds when clicking on their fold markers", async () => {
          const { component, element, editor } = buildComponent();
          editor.foldBufferRow(1);
          await component.getNextUpdatePromise();

          const target = element.querySelector(".fold-marker");
          const { clientX, clientY } = clientPositionForCharacter(
            component,
            1,
            editor.lineLengthForScreenRow(1),
          );
          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            target,
            clientX,
            clientY,
          });
          assert.equal(editor.isFoldedAtBufferRow(1), false);
          assert.deepEqual(editor.getCursorScreenPosition().serialize(), [0, 0]);
        });

        it("autoscrolls the content when dragging near the edge of the scroll container", async (t) => {
          const { component } = buildComponent({
            width: 200,
            height: 200,
          });
          t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});

          let previousScrollTop = 0;
          let previousScrollLeft = 0;
          function assertScrolledDownAndRight() {
            assert.ok(component.getScrollTop() > previousScrollTop);
            previousScrollTop = component.getScrollTop();
            assert.ok(component.getScrollLeft() > previousScrollLeft);
            previousScrollLeft = component.getScrollLeft();
          }

          function assertScrolledUpAndLeft() {
            assert.ok(component.getScrollTop() < previousScrollTop);
            previousScrollTop = component.getScrollTop();
            assert.ok(component.getScrollLeft() < previousScrollLeft);
            previousScrollLeft = component.getScrollLeft();
          }

          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            clientX: 100,
            clientY: 100,
          });
          const { didDrag } = component.handleMouseDragUntilMouseUp.mock.calls[0].arguments[0];

          didDrag({ clientX: 199, clientY: 199 });
          assertScrolledDownAndRight();
          didDrag({ clientX: 199, clientY: 199 });
          assertScrolledDownAndRight();
          didDrag({ clientX: 199, clientY: 199 });
          assertScrolledDownAndRight();
          didDrag({
            clientX: component.getGutterContainerWidth() + 1,
            clientY: 1,
          });
          assertScrolledUpAndLeft();
          didDrag({
            clientX: component.getGutterContainerWidth() + 1,
            clientY: 1,
          });
          assertScrolledUpAndLeft();
          didDrag({
            clientX: component.getGutterContainerWidth() + 1,
            clientY: 1,
          });
          assertScrolledUpAndLeft();

          // Don't artificially update scroll position beyond possible values
          assert.equal(component.getScrollTop(), 0);
          assert.equal(component.getScrollLeft(), 0);
          didDrag({
            clientX: component.getGutterContainerWidth() + 1,
            clientY: 1,
          });
          assert.equal(component.getScrollTop(), 0);
          assert.equal(component.getScrollLeft(), 0);

          const maxScrollTop = component.getMaxScrollTop();
          const maxScrollLeft = component.getMaxScrollLeft();
          setScrollTop(component, maxScrollTop);
          await setScrollLeft(component, maxScrollLeft);

          didDrag({ clientX: 199, clientY: 199 });
          didDrag({ clientX: 199, clientY: 199 });
          didDrag({ clientX: 199, clientY: 199 });
          assertPixels(component.getScrollTop(), maxScrollTop);
          assertPixels(component.getScrollLeft(), maxScrollLeft);
        });

        it("reports a diagonal autoscroll when only one axis can move", async (t) => {
          const { component } = buildComponent({
            width: 200,
            height: 200,
          });
          const maxScrollLeft = component.getMaxScrollLeft();
          await setScrollLeft(component, maxScrollLeft);
          const initialScrollTop = component.getScrollTop();
          const updateSync = t.mock.method(component, "updateSync");
          const { bottom, right } = component.refs.scrollContainer.getBoundingClientRect();
          const dragEvent = { clientX: right + 1, clientY: bottom + 1 };

          assert.equal(component.autoscrollOnMouseDrag(dragEvent), true);
          assert.ok(component.getScrollTop() > initialScrollTop);
          assert.equal(component.getScrollLeft(), maxScrollLeft);
          assert.equal(updateSync.mock.callCount(), 0);

          component.setScrollTop(component.getMaxScrollTop());
          assert.equal(component.autoscrollOnMouseDrag(dragEvent), false);
          assert.equal(updateSync.mock.callCount(), 0);
        });

        it("maps mouse positions through pending scroll on the physical-pixel grid", (t) => {
          t.mock.getter(window, "devicePixelRatio", () => 2);
          const { component } = buildComponent({
            width: 200,
            height: 200,
          });
          const { scrollContainer } = component.refs;
          const { top, left, width, height } = scrollContainer.getBoundingClientRect();
          const mousePosition = {
            clientX: left + width / 2,
            clientY: top + height / 2,
          };
          const initialPosition = component.pixelPositionForMouseEvent(mousePosition);

          component.setScrollTop(0.26);
          component.setScrollLeft(0.26);
          const pendingPosition = component.pixelPositionForMouseEvent(mousePosition);

          assert.equal(pendingPosition.top - initialPosition.top, 0.5);
          assert.equal(pendingPosition.left - initialPosition.left, 0.5);

          component.updateContentScrollTransform();
          const renderedPosition = component.pixelPositionForMouseEvent(mousePosition);
          assertPixels(renderedPosition.top, pendingPosition.top, {
            tolerance: 5e-11,
            strict: true,
          });
          assertPixels(renderedPosition.left, pendingPosition.left, {
            tolerance: 5e-11,
            strict: true,
          });
        });

        for (const [description, dragOffset, forcesTileMeasurement] of [
          ["within the rendered tiles", 30, false],
          ["after measuring a new tile", 200, true],
        ]) {
          it(`selects against the new viewport ${description} and updates once`, (t) => {
            const { component, editor } = buildComponent({
              text: `${"0123456789".repeat(30)}\n`.repeat(120),
              rowsPerTile: 2,
              width: 200,
              height: 200,
            });
            const scrollContainerRect = component.refs.scrollContainer.getBoundingClientRect();
            t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});
            component.didMouseDownOnContent({
              detail: 1,
              button: 0,
              clientX: scrollContainerRect.left + 1,
              clientY: scrollContainerRect.top + 1,
            });
            const { didDrag } = component.handleMouseDragUntilMouseUp.mock.calls[0].arguments[0];
            const dragEvent = {
              clientX: scrollContainerRect.right + dragOffset,
              clientY: scrollContainerRect.bottom + dragOffset,
            };
            const positionBeforeAutoscroll = component.screenPositionForMouseEvent(dragEvent);
            const initialRenderedStartRow = component.getRenderedStartRow();
            const initialRenderedEndRow = component.getRenderedEndRow();
            const renderedScreenLineForRow = t.mock.method(component, "renderedScreenLineForRow");
            const requestLineToMeasure = t.mock.method(component, "requestLineToMeasure");
            const updateSync = t.mock.method(component, "updateSync");

            didDrag(dragEvent);

            const headPosition = editor.getLastSelection().getHeadScreenPosition();
            assert.notDeepEqual(headPosition, positionBeforeAutoscroll);
            assert.equal(
              headPosition.row >= initialRenderedStartRow &&
                headPosition.row < initialRenderedEndRow,
              !forcesTileMeasurement,
            );
            const firstHeadRowLookup = renderedScreenLineForRow.mock.calls.find(
              ({ arguments: args }) => args[0] === headPosition.row,
            );
            assert.equal(firstHeadRowLookup.result == null, forcesTileMeasurement);
            if (forcesTileMeasurement) {
              assert.equal(
                globalThis
                  .callArgs(requestLineToMeasure)
                  .some(([screenRow]) => screenRow === headPosition.row),
                true,
              );
            }
            assert.equal(updateSync.mock.callCount(), 1);
            assert.deepEqual(headPosition, component.screenPositionForMouseEvent(dragEvent));
          });
        }
      });

      it("bounds automatic Linux PRIMARY reads and cancels an older pending gesture", async (t) => {
        const { component, editor } = buildComponent({ platform: "linux", text: "short text" });
        const write = t.mock.method(TextEditor.clipboard, "writeSelectionText", () =>
          Promise.resolve(),
        );
        editor.setSelectedBufferRange([
          [0, 0],
          [0, 5],
        ]);
        assert.notEqual(component.selectionClipboardImmediateId, null);
        t.mock.method(editor.getBuffer(), "characterIndexForPosition", (point) =>
          point.column === 0 ? 0 : 512 * 1024 * 1024,
        );
        const read = t.mock.method(editor, "getSelectedText", () => {
          throw new Error("unexpected text read");
        });

        component.didChangeSelectionRange({});
        await new Promise(setImmediate);

        assert.equal(read.mock.callCount(), 0);
        assert.equal(write.mock.callCount(), 0);
        assert.equal(component.selectionClipboardImmediateId, null);
      });

      it("keeps the automatic Linux PRIMARY limit inclusive without constructing large fixtures", async (t) => {
        const { component, editor } = buildComponent({ platform: "linux", text: "short text" });
        editor.setSelectedBufferRange([
          [0, 0],
          [0, 5],
        ]);
        const write = t.mock.method(TextEditor.clipboard, "writeSelectionText", () =>
          Promise.resolve(),
        );
        const offset = t.mock.method(editor.getBuffer(), "characterIndexForPosition", (point) =>
          point.column === 0 ? 0 : 1024 * 1024,
        );
        const read = t.mock.method(editor, "getSelectedText");
        component.didChangeSelectionRange({});
        await new Promise(setImmediate);
        assert.equal(read.mock.callCount(), 1);
        assert.deepEqual(globalThis.callArgs(write), [["short"]]);

        read.mock.resetCalls();
        write.mock.resetCalls();
        offset.mock.mockImplementation((point) => (point.column === 0 ? 0 : 1024 * 1024 + 1));
        component.didChangeSelectionRange({});
        await new Promise(setImmediate);
        assert.equal(read.mock.callCount(), 0);
        assert.equal(write.mock.callCount(), 0);
      });

      it("captures exact Unicode and CRLF text from only the last Linux PRIMARY selection", async (t) => {
        const { editor } = buildComponent({
          platform: "linux",
          text: "ignored\r\nZażółć😀\r\ne\u0301nd",
        });
        const write = t.mock.method(TextEditor.clipboard, "writeSelectionText", () =>
          Promise.resolve(),
        );
        editor.setSelectedBufferRanges([
          [
            [0, 0],
            [0, 7],
          ],
          [
            [1, 0],
            [2, 3],
          ],
        ]);
        editor.setSelectedBufferRange([
          [1, 0],
          [2, 4],
        ]);
        await new Promise(setImmediate);
        assert.deepEqual(globalThis.callArgs(write), [["Zażółć😀\r\ne\u0301nd"]]);
      });

      it("cancels a pending Linux PRIMARY gesture when the selection becomes empty", async (t) => {
        const { component, editor } = buildComponent({ platform: "linux", text: "short text" });
        const write = t.mock.method(TextEditor.clipboard, "writeSelectionText", () =>
          Promise.resolve(),
        );
        editor.setSelectedBufferRange([
          [0, 0],
          [0, 5],
        ]);
        const read = t.mock.method(editor, "getSelectedText", () => {
          throw new Error("unexpected text read");
        });
        editor.setCursorBufferPosition([0, 5]);
        await new Promise(setImmediate);
        assert.equal(read.mock.callCount(), 0);
        assert.equal(write.mock.callCount(), 0);
        assert.equal(component.selectionClipboardImmediateId, null);
      });

      it("pastes the previously selected text when clicking the middle mouse button on Linux", async (t) => {
        t.mock.method(electron.ipcRenderer, "send", function (eventName, selectedText) {
          if (eventName === "write-text-to-selection-clipboard") {
            clipboardBridge.writeText(selectedText, "selection");
          }
        });

        const { component, editor } = buildComponent({ platform: "linux" });

        // Middle mouse pasting.
        lumine.config.set("editor.selectionClipboard", true);
        editor.setSelectedBufferRange([
          [1, 6],
          [1, 10],
        ]);
        await conditionPromise(() => TextEditor.clipboard.read() === "sort");
        component.didMouseDownOnContent({
          button: 1,
          clientX: clientLeftForCharacter(component, 10, 0),
          clientY: clientTopForLine(component, 10),
        });
        assert.equal(TextEditor.clipboard.read(), "sort");
        assert.equal(editor.lineTextForBufferRow(10), "sort");
        editor.undo();

        // Doesn't paste when middle mouse button is clicked
        lumine.config.set("editor.selectionClipboard", false);
        editor.setSelectedBufferRange([
          [1, 6],
          [1, 10],
        ]);
        component.didMouseDownOnContent({
          button: 1,
          clientX: clientLeftForCharacter(component, 10, 0),
          clientY: clientTopForLine(component, 10),
        });
        assert.equal(TextEditor.clipboard.read(), "sort");
        assert.equal(editor.lineTextForBufferRow(10), "");

        // Ensure left clicks don't interfere.
        lumine.config.set("editor.selectionClipboard", true);
        editor.setSelectedBufferRange([
          [1, 2],
          [1, 5],
        ]);
        await conditionPromise(() => TextEditor.clipboard.read() === "var");
        component.didMouseDownOnContent({
          button: 0,
          detail: 1,
          clientX: clientLeftForCharacter(component, 10, 0),
          clientY: clientTopForLine(component, 10),
        });
        component.didMouseDownOnContent({
          button: 1,
          clientX: clientLeftForCharacter(component, 10, 0),
          clientY: clientTopForLine(component, 10),
        });
        assert.equal(editor.lineTextForBufferRow(10), "var");
      });

      function pendingMiddleClick(t) {
        lumine.config.set("editor.selectionClipboard", true);
        const { component, editor } = buildComponent({ platform: "linux" });
        const read = Promise.withResolvers();
        const request = t.mock.method(
          TextEditor.clipboard,
          "readSelectionText",
          () => read.promise,
        );
        const settled = [];
        editor.onDidSettleTextInput(({ kind }) => settled.push(kind));
        const pasted = component.didMouseDownOnContent({
          button: 1,
          ...clientPositionForCharacter(component, 10, 0),
        });
        assert.equal(request.mock.callCount(), 1);
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [10, 0]);
        return { editor, component, read, pasted, settled };
      }

      it("queues a Linux PRIMARY paste before later typing and preserves both input events", async (t) => {
        const { editor, component, read, pasted, settled } = pendingMiddleClick(t);
        component.element.setModel(editor);
        const typed = editor.dispatchTextInput({ kind: "insert", text: "!" }, () =>
          editor.insertText("!"),
        );
        read.resolve("before");
        await Promise.all([pasted, typed]);
        assert.equal(editor.lineTextForBufferRow(10), "before!");
        assert.deepEqual(settled, ["paste", "insert"]);
      });

      it("does not paste at a new caret or hold up its input while PRIMARY is pending", async (t) => {
        const { editor, read, pasted } = pendingMiddleClick(t);
        editor.setCursorBufferPosition([0, 0]);
        const original = editor.getText();
        const typed = editor.dispatchTextInput({ kind: "insert", text: "x" }, () =>
          editor.insertText("x"),
        );
        await typed;
        read.resolve("late");
        await pasted;
        assert.equal(editor.getText(), "x" + original);
      });

      it("cancels a pending PRIMARY read when a view leaves and returns to a model", async (t) => {
        const { editor, component, read, pasted } = pendingMiddleClick(t);
        const other = new TextEditor();
        t.after(() => other.destroy());
        const before = editor.getText();
        component.element.setModel(other);
        component.element.setModel(editor);
        await pasted;
        read.resolve("late");
        await new Promise(setImmediate);
        assert.equal(editor.getText(), before);
      });

      it("releases a pending PRIMARY read when the editor closes", async (t) => {
        const { editor, read, pasted } = pendingMiddleClick(t);
        const insert = t.mock.method(editor, "insertText");
        editor.destroy();
        await pasted;
        read.reject(new Error("late clipboard failure"));
        await new Promise(setImmediate);
        assert.equal(insert.mock.callCount(), 0);
      });

      for (const reason of [
        "editing",
        "returning to the caret",
        "read-only",
        "hiding",
        "read failure",
      ]) {
        it(`discards a pending Linux PRIMARY paste after ${reason}`, async (t) => {
          const { editor, component, read, pasted } = pendingMiddleClick(t);
          if (reason === "editing") editor.getBuffer().insert([0, 0], "prefix");
          if (reason === "returning to the caret") {
            editor.setCursorBufferPosition([0, 0]);
            editor.setCursorBufferPosition([10, 0]);
          }
          if (reason === "read-only") {
            editor.update({ readOnly: true });
            editor.update({ readOnly: false });
          }
          if (reason === "hiding") {
            component.didHide();
            component.didShow();
          }
          const before = editor.getText();
          if (reason === "read failure") read.reject(new Error("PRIMARY unavailable"));
          else read.resolve("wrong target");
          await pasted;
          await editor.whenPendingTextInputSettled();
          assert.equal(editor.getText(), before);
        });
      }

      it("does not paste into a read only editor when clicking the middle mouse button on Linux", async (t) => {
        t.mock.method(electron.ipcRenderer, "send", function (eventName, selectedText) {
          if (eventName === "write-text-to-selection-clipboard") {
            clipboardBridge.writeText(selectedText, "selection");
          }
        });

        const { component, editor } = buildComponent({
          platform: "linux",
          readOnly: true,
        });

        // Select the word 'sort' on line 2 and copy to clipboard
        editor.setSelectedBufferRange([
          [1, 6],
          [1, 10],
        ]);
        await conditionPromise(() => TextEditor.clipboard.read() === "sort");

        // Middle-click in the buffer at line 11, column 1
        component.didMouseDownOnContent({
          button: 1,
          clientX: clientLeftForCharacter(component, 10, 0),
          clientY: clientTopForLine(component, 10),
        });

        // Ensure that the correct text was copied but not pasted
        assert.equal(TextEditor.clipboard.read(), "sort");
        assert.equal(editor.lineTextForBufferRow(10), "");
        assert.equal(editor.getSelectedText(), "sort");
      });
    });

    describe("on the line number gutter", () => {
      it("selects all buffer rows intersecting the clicked screen row when a line number is clicked", async (t) => {
        const { component, editor } = buildComponent();
        t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});
        editor.setSoftWrapped(true);
        await component.getNextUpdatePromise();

        await setEditorWidthInCharacters(component, 50);
        editor.foldBufferRange([
          [4, Infinity],
          [7, Infinity],
        ]);
        await component.getNextUpdatePromise();

        // Selects entire buffer line when clicked screen line is soft-wrapped
        component.didMouseDownOnLineNumberGutter({
          button: 0,
          clientX: clientLeftForCharacter(component, 3, 0) - 15,
          clientY: clientTopForLine(component, 3),
        });
        assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
          [3, 0],
          [5, 0],
        ]);
        assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
          [3, 0],
          [4, 0],
        ]);

        // Selects entire screen line, even if folds cause that selection to
        // span multiple buffer lines
        component.didMouseDownOnLineNumberGutter({
          button: 0,
          clientX: clientLeftForCharacter(component, 5, 0) - 15,
          clientY: clientTopForLine(component, 5),
        });
        assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
          [5, 0],
          [6, 0],
        ]);
        assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
          [4, 0],
          [8, 0],
        ]);
      });

      it("adds new selections when a line number is meta-clicked", async () => {
        const { component, editor } = buildComponent();
        editor.setSoftWrapped(true);
        await component.getNextUpdatePromise();

        await setEditorWidthInCharacters(component, 50);
        editor.foldBufferRange([
          [4, Infinity],
          [7, Infinity],
        ]);
        await component.getNextUpdatePromise();

        // Selects entire buffer line when clicked screen line is soft-wrapped
        component.didMouseDownOnLineNumberGutter({
          button: 0,
          metaKey: true,
          clientX: clientLeftForCharacter(component, 3, 0) - 15,
          clientY: clientTopForLine(component, 3),
        });
        assert.deepEqual(
          editor.getSelectedScreenRanges().map((range) => range.serialize()),
          [
            [
              [0, 0],
              [0, 0],
            ],
            [
              [3, 0],
              [5, 0],
            ],
          ],
        );
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [0, 0],
              [0, 0],
            ],
            [
              [3, 0],
              [4, 0],
            ],
          ],
        );

        // Selects entire screen line, even if folds cause that selection to
        // span multiple buffer lines
        component.didMouseDownOnLineNumberGutter({
          button: 0,
          metaKey: true,
          clientX: clientLeftForCharacter(component, 3, 0) - 15,
          clientY: clientTopForLine(component, 5),
        });
        assert.deepEqual(
          editor.getSelectedScreenRanges().map((range) => range.serialize()),
          [
            [
              [0, 0],
              [0, 0],
            ],
            [
              [3, 0],
              [5, 0],
            ],
            [
              [5, 0],
              [6, 0],
            ],
          ],
        );
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [0, 0],
              [0, 0],
            ],
            [
              [3, 0],
              [4, 0],
            ],
            [
              [4, 0],
              [8, 0],
            ],
          ],
        );
      });

      it("expands the last selection when a line number is shift-clicked", async (t) => {
        const { component, editor } = buildComponent();
        t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});
        editor.setSoftWrapped(true);
        await component.getNextUpdatePromise();

        await setEditorWidthInCharacters(component, 50);
        editor.foldBufferRange([
          [4, Infinity],
          [7, Infinity],
        ]);
        await component.getNextUpdatePromise();

        editor.setSelectedScreenRange([
          [3, 4],
          [3, 8],
        ]);
        editor.addCursorAtScreenPosition([2, 10]);
        component.didMouseDownOnLineNumberGutter({
          button: 0,
          shiftKey: true,
          clientX: clientLeftForCharacter(component, 3, 0) - 15,
          clientY: clientTopForLine(component, 5),
        });

        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [3, 4],
              [3, 8],
            ],
            [
              [2, 10],
              [8, 0],
            ],
          ],
        );

        // Original selection is preserved when shift-click-dragging
        const { didDrag, didStopDragging } =
          component.handleMouseDragUntilMouseUp.mock.calls[0].arguments[0];
        didDrag({
          clientX: clientLeftForCharacter(component, 1, 0) - 15,
          clientY: clientTopForLine(component, 1),
        });
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [3, 4],
              [3, 8],
            ],
            [
              [1, 0],
              [2, 10],
            ],
          ],
        );

        didDrag({
          clientX: clientLeftForCharacter(component, 5, 0) - 15,
          clientY: clientTopForLine(component, 5),
        });

        didStopDragging();
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [2, 10],
              [8, 0],
            ],
          ],
        );
      });

      it("expands the selection when dragging", async (t) => {
        const { component, editor } = buildComponent();
        t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});
        editor.setSoftWrapped(true);
        await component.getNextUpdatePromise();

        await setEditorWidthInCharacters(component, 50);
        editor.foldBufferRange([
          [4, Infinity],
          [7, Infinity],
        ]);
        await component.getNextUpdatePromise();

        editor.setSelectedScreenRange([
          [3, 4],
          [3, 6],
        ]);

        component.didMouseDownOnLineNumberGutter({
          button: 0,
          metaKey: true,
          clientX: clientLeftForCharacter(component, 2, 0) - 15,
          clientY: clientTopForLine(component, 2),
        });

        const { didDrag, didStopDragging } =
          component.handleMouseDragUntilMouseUp.mock.calls[0].arguments[0];

        didDrag({
          clientX: clientLeftForCharacter(component, 1, 0) - 15,
          clientY: clientTopForLine(component, 1),
        });
        assert.deepEqual(
          editor.getSelectedScreenRanges().map((range) => range.serialize()),
          [
            [
              [3, 4],
              [3, 6],
            ],
            [
              [1, 0],
              [3, 0],
            ],
          ],
        );

        didDrag({
          clientX: clientLeftForCharacter(component, 5, 0) - 15,
          clientY: clientTopForLine(component, 5),
        });
        assert.deepEqual(
          editor.getSelectedScreenRanges().map((range) => range.serialize()),
          [
            [
              [3, 4],
              [3, 6],
            ],
            [
              [2, 0],
              [6, 0],
            ],
          ],
        );
        assert.equal(editor.isFoldedAtBufferRow(4), true);

        didDrag({
          clientX: clientLeftForCharacter(component, 3, 0) - 15,
          clientY: clientTopForLine(component, 3),
        });
        assert.deepEqual(
          editor.getSelectedScreenRanges().map((range) => range.serialize()),
          [
            [
              [3, 4],
              [3, 6],
            ],
            [
              [2, 0],
              [4, 4],
            ],
          ],
        );

        didStopDragging();
        assert.deepEqual(
          editor.getSelectedScreenRanges().map((range) => range.serialize()),
          [
            [
              [2, 0],
              [4, 4],
            ],
          ],
        );
      });

      it("toggles folding when clicking on the right icon of a foldable line number", async () => {
        const { component, element, editor } = buildComponent();
        let target = element.querySelectorAll(".line-number")[1].querySelector(".icon-right");
        assert.equal(editor.isFoldedAtScreenRow(1), false);

        component.didMouseDownOnLineNumberGutter({
          target,
          button: 0,
          clientX: clientLeftForCharacter(component, 1, 0) - 15,
          clientY: clientTopForLine(component, 1),
        });
        assert.equal(editor.isFoldedAtScreenRow(1), true);
        await component.getNextUpdatePromise();

        component.didMouseDownOnLineNumberGutter({
          target,
          button: 0,
          clientX: clientLeftForCharacter(component, 1, 0) - 15,
          clientY: clientTopForLine(component, 1),
        });
        await component.getNextUpdatePromise();
        assert.equal(editor.isFoldedAtScreenRow(1), false);

        editor.foldBufferRange([
          [5, 12],
          [5, 17],
        ]);
        await component.getNextUpdatePromise();
        assert.equal(editor.isFoldedAtScreenRow(5), true);

        target = element.querySelectorAll(".line-number")[4].querySelector(".icon-right");
        component.didMouseDownOnLineNumberGutter({
          target,
          button: 0,
          clientX: clientLeftForCharacter(component, 4, 0) - 15,
          clientY: clientTopForLine(component, 4),
        });
        assert.equal(editor.isFoldedAtScreenRow(4), false);
      });

      it("autoscrolls when dragging near the top or bottom of the gutter", async (t) => {
        const { component } = buildComponent({
          width: 200,
          height: 200,
        });
        t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});

        let previousScrollTop = 0;
        let previousScrollLeft = 0;
        function assertScrolledDown() {
          assert.ok(component.getScrollTop() > previousScrollTop);
          previousScrollTop = component.getScrollTop();
          assert.equal(component.getScrollLeft(), previousScrollLeft);
          previousScrollLeft = component.getScrollLeft();
        }

        function assertScrolledUp() {
          assert.ok(component.getScrollTop() < previousScrollTop);
          previousScrollTop = component.getScrollTop();
          assert.equal(component.getScrollLeft(), previousScrollLeft);
          previousScrollLeft = component.getScrollLeft();
        }

        component.didMouseDownOnLineNumberGutter({
          detail: 1,
          button: 0,
          clientX: 0,
          clientY: 100,
        });
        const { didDrag } = component.handleMouseDragUntilMouseUp.mock.calls[0].arguments[0];
        didDrag({ clientX: 199, clientY: 199 });
        assertScrolledDown();
        didDrag({ clientX: 199, clientY: 199 });
        assertScrolledDown();
        didDrag({ clientX: 199, clientY: 199 });
        assertScrolledDown();
        didDrag({
          clientX: component.getGutterContainerWidth() + 1,
          clientY: 1,
        });
        assertScrolledUp();
        didDrag({
          clientX: component.getGutterContainerWidth() + 1,
          clientY: 1,
        });
        assertScrolledUp();
        didDrag({
          clientX: component.getGutterContainerWidth() + 1,
          clientY: 1,
        });
        assertScrolledUp();

        // Don't artificially update scroll measurements beyond the minimum or
        // maximum possible scroll positions
        assert.equal(component.getScrollTop(), 0);
        assert.equal(component.getScrollLeft(), 0);
        didDrag({
          clientX: component.getGutterContainerWidth() + 1,
          clientY: 1,
        });
        assert.equal(component.getScrollTop(), 0);
        assert.equal(component.getScrollLeft(), 0);

        const maxScrollTop = component.getMaxScrollTop();
        const maxScrollLeft = component.getMaxScrollLeft();
        setScrollTop(component, maxScrollTop);
        await setScrollLeft(component, maxScrollLeft);

        didDrag({ clientX: 199, clientY: 199 });
        didDrag({ clientX: 199, clientY: 199 });
        didDrag({ clientX: 199, clientY: 199 });
        assertPixels(component.getScrollTop(), maxScrollTop);
        assertPixels(component.getScrollLeft(), maxScrollLeft);
      });
    });

    describe("on the scrollbars", () => {
      it("preserves the selection and focus when either overlay rail receives a pointer", async () => {
        const { component, editor } = buildComponent({ height: 100 });
        await setEditorWidthInCharacters(component, 6);

        const verticalScrollbar = component.refs.verticalScrollbar;
        const horizontalScrollbar = component.refs.horizontalScrollbar;
        editor.setSelectedBufferRange([
          [1, 0],
          [2, 3],
        ]);
        component.element.focus();
        const selection = editor.getSelectedBufferRange();
        const focused = document.activeElement;
        for (const rail of [verticalScrollbar, horizontalScrollbar]) {
          const rect = rail.element.getBoundingClientRect();
          rail.element.dispatchEvent(
            new PointerEvent("pointerdown", {
              bubbles: true,
              cancelable: true,
              button: 0,
              pointerId: 1,
              clientX: rect.left + rect.width / 2,
              clientY: rect.top + rect.height / 2,
            }),
          );
          rail.element.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
          assert.deepEqual(editor.getSelectedBufferRange(), selection);
          assert.equal(document.activeElement, focused);
        }
      });
    });
  });

  describe("handleMouseDragUntilMouseUp", () => {
    for (const gutter of [false, true]) {
      it(`extends a held ${gutter ? "gutter" : "text"} press on scroll without a mouse move`, async (t) => {
        const { component, editor } = buildComponent({
          height: 300,
          text: ("0123456789".repeat(8) + "\n").repeat(80),
        });
        const rect = component.refs.scrollContainer.getBoundingClientRect();
        const at = { clientX: rect.left + 90, clientY: rect.bottom - 8, detail: 1, button: 0 };
        if (gutter) component.didMouseDownOnLineNumberGutter(at);
        else component.didMouseDownOnContent(at);
        t.after(() => component.stopDragging?.());
        const start = editor.getSelectedBufferRange();
        // Both gestures project the pointer into the viewport. Only a text
        // selection needs to resolve the column in the resulting row.
        const hit = t.mock.method(component, "pixelPositionForMouseEvent");
        await getNextAnimationFramePromise();
        assert.equal(hit.mock.callCount(), 0);

        const top = 3 * component.getLineHeight();
        component.setScrollTop(top);
        await getNextAnimationFramePromise();
        await getNextAnimationFramePromise();
        assert.equal(component.getScrollTop(), top, "the press alone never starts edge scrolling");
        assert.equal(hit.mock.callCount(), 1);
        const range = editor.getSelectedBufferRange();
        assert.deepEqual(range.start, start.start);
        assert.equal(range.end.row, start.end.row + 3);
        assert.equal(range.end.column, start.end.column);

        // A second scroll can land between the last drag frame and mouseup.
        component.setScrollTop(2 * top);
        window.dispatchEvent(new MouseEvent("mouseup", at));
        assert.equal(editor.getSelectedBufferRange().end.row, start.end.row + 6);
        component.setScrollTop(0);
        await getNextAnimationFramePromise();
        assert.equal(hit.mock.callCount(), 2);
      });
    }

    for (const gutter of [false, true]) {
      for (const queued of [true, false]) {
        it(`ends a ${queued ? "queued" : "painted"} ${gutter ? "gutter" : "text"} drag at the last held point after a lost release`, async (t) => {
          const { component, editor } = buildComponent({
            height: 300,
            text: ("abcdefgh ".repeat(8) + "\n").repeat(80),
          });
          const rect = component.refs.scrollContainer.getBoundingClientRect();
          const down = {
            clientX: rect.left + 60,
            clientY: rect.top + 60,
            button: 0,
            buttons: 1,
            detail: 1,
          };
          if (gutter) component.didMouseDownOnLineNumberGutter(down);
          else component.didMouseDownOnContent(down);
          t.after(() => component.stopDragging?.());
          const held = { clientX: rect.left + 100, clientY: rect.top + 145, buttons: 1 };
          const target = component.screenPositionForMouseEvent(new MouseEvent("mousemove", held));
          window.dispatchEvent(new MouseEvent("mousemove", held));
          if (!queued) await getNextAnimationFramePromise();
          window.dispatchEvent(new MouseEvent("mouseup", { ...held, button: 2 }));
          assert.ok(component.stopDragging, "the primary button is still down");
          const outside = { clientX: rect.left + 20, clientY: rect.bottom + 50 };
          window.dispatchEvent(new MouseEvent("mousemove", outside));
          assert.ok(!component.stopDragging, "a hover must not keep dragging");
          const range = editor.getSelectedScreenRange();
          assert.equal(range.end.row, target.row + (gutter ? 1 : 0));
          if (!gutter) assert.equal(range.end.column, target.column);
          window.dispatchEvent(new MouseEvent("mousemove", down));
          await getNextAnimationFramePromise();
          assert.ok(editor.getSelectedScreenRange().isEqual(range));
          assert.equal(component.getScrollTop(), 0);
        });
      }
    }

    it("checks actual text bounds on a drag past a short row and inside a wide glyph run", (t) => {
      const { component, editor, element } = buildComponent({
        width: 650,
        height: 300,
        text: "start\nabc\nWWWWWWW\nend",
      });
      const row = component.lineComponentForRow(2).element;
      row.style.letterSpacing = "15px";
      const viewport = component.refs.scrollContainer.getBoundingClientRect();
      const at = (row, column) => ({
        clientX: clientLeftForCharacter(component, row, column),
        clientY: clientTopForLine(component, row) + component.getLineHeight() / 2,
      });
      const wide = at(2, 5);
      assert.ok(wide.clientX - viewport.left > 7 * component.getBaseCharacterWidth());
      const expected = component.screenPositionForMouseEvent(wide);
      assert.ok(expected.column < editor.lineLengthForScreenRow(2));
      component.didMouseDownOnContent({ ...at(0, 1), button: 0, buttons: 1, detail: 1 });
      t.after(() => component.stopDragging?.());
      const hit = t.mock.method(element.ownerDocument, "caretRangeFromPoint");
      const past = { ...at(1, 0), clientX: viewport.left + 280 };
      assert.deepEqual(component.screenPositionForMouseEvent(past).serialize(), [1, 3]);
      assert.equal(hit.mock.callCount(), 0);
      assert.ok(component.screenPositionForMouseEvent(wide).isEqual(expected));
    });

    it("pauses hit tests inside the viewport and wakes on scrolling or new input", async (t) => {
      const { component } = buildComponent({
        height: 300,
        text: ("0123456789".repeat(8) + "\n").repeat(80),
      });
      const rect = component.refs.scrollContainer.getBoundingClientRect();
      const at = { clientX: rect.left + 90, clientY: rect.top + 90 };
      component.didMouseDownOnContent({ ...at, detail: 1, button: 0 });
      t.after(() => component.stopDragging?.());
      const hit = t.mock.method(component, "screenPositionForMouseEvent");
      window.dispatchEvent(new MouseEvent("mousemove", { ...at, clientY: at.clientY + 50 }));
      await getNextAnimationFramePromise();
      await getNextAnimationFramePromise();
      assert.equal(hit.mock.callCount(), 1);
      window.dispatchEvent(new MouseEvent("mousemove", { ...at, clientY: at.clientY + 50 }));
      await getNextAnimationFramePromise();
      assert.equal(hit.mock.callCount(), 1, "a duplicate move keeps the settled endpoint");
      assert.equal(component.setScrollTop(component.getLineHeight()), true);
      await getNextAnimationFramePromise();
      assert.equal(hit.mock.callCount(), 2);
      window.dispatchEvent(new MouseEvent("mousemove", at));
      await getNextAnimationFramePromise();
      assert.equal(hit.mock.callCount(), 3);
      window.dispatchEvent(new MouseEvent("mouseup", at));
      component.setScrollTop(0);
      await getNextAnimationFramePromise();
      assert.equal(hit.mock.callCount(), 3);
    });

    for (const gutter of [false, true]) {
      it(`applies the last queued ${gutter ? "gutter" : "text"} move on release without an extra scroll`, () => {
        const { component, editor } = buildComponent({
          text: ("abcdefgh ".repeat(16) + "\n").repeat(30),
          width: 320,
          height: 300,
          softWrapped: true,
        });
        const rect = component.refs.scrollContainer.getBoundingClientRect();
        const start = { clientX: rect.left + 100, clientY: rect.top + 130, detail: 1, button: 0 };
        const end = new MouseEvent("mousemove", { clientX: rect.left + 70, clientY: rect.top + 4 });
        const expected = component.screenPositionForMouseEvent(end);
        assert.ok(editor.getScreenLineCount() > editor.getLineCount());
        if (gutter) component.didMouseDownOnLineNumberGutter(start);
        else component.didMouseDownOnContent(start);
        window.dispatchEvent(end);
        // Release at the queued point. Omitting both coordinates would
        // move the pointer all the way to the window origin on mouseup.
        window.dispatchEvent(new MouseEvent("mouseup", end));
        assert.equal(component.stopDragging, null);
        assert.equal(component.getScrollTop(), 0);
        assert.ok(editor.getLastSelection().isReversed());
        assert.deepEqual(
          editor.getCursorScreenPosition().serialize(),
          gutter ? [0, 0] : expected.serialize(),
        );
      });
    }

    it("does not process drag frames while the editor has no visible layout", async (t) => {
      const { component, element } = buildComponent();
      t.mock.method(console, "error", () => {});
      const didDrag = t.mock.fn((event) => component.screenPositionForMouseEvent(event));
      component.handleMouseDragUntilMouseUp({
        didDrag,
        didStopDragging: () => {},
      });

      element.style.display = "none";
      window.dispatchEvent(new MouseEvent("mousemove", { clientX: 0, clientY: 0 }));
      await getNextAnimationFramePromise();

      assert.equal(didDrag.mock.callCount(), 0);
      assert.equal(console.error.mock.callCount(), 0);
      window.dispatchEvent(new MouseEvent("mouseup"));
    });

    it("repeatedly schedules `didDrag` calls on new animation frames after moving the mouse, and calls `didStopDragging` on mouseup", async () => {
      const { component } = buildComponent();

      let dragEvents;
      let dragging = false;
      component.handleMouseDragUntilMouseUp({
        didDrag: (event) => {
          dragging = true;
          dragEvents.push(event);
        },
        didStopDragging: () => {
          dragging = false;
        },
      });
      assert.equal(dragging, false);

      dragEvents = [];
      const moveEvent1 = new MouseEvent("mousemove");
      window.dispatchEvent(moveEvent1);
      assert.equal(dragging, false);
      await getNextAnimationFramePromise();
      assert.equal(dragging, true);
      assert.equal(dragEvents.length, 1);
      assert.equal(dragEvents[0], moveEvent1);
      await getNextAnimationFramePromise();
      assert.equal(dragging, true);
      assert.equal(dragEvents.length, 2);
      assert.equal(dragEvents[0], moveEvent1);
      assert.equal(dragEvents[1], moveEvent1);

      dragEvents = [];
      const moveEvent2 = new MouseEvent("mousemove");
      window.dispatchEvent(moveEvent2);
      assert.equal(dragging, true);
      assert.deepEqual(dragEvents, []);
      await getNextAnimationFramePromise();
      assert.equal(dragging, true);
      assert.equal(dragEvents.length, 1);
      assert.equal(dragEvents[0], moveEvent2);
      await getNextAnimationFramePromise();
      assert.equal(dragging, true);
      assert.equal(dragEvents.length, 2);
      assert.equal(dragEvents[0], moveEvent2);
      assert.equal(dragEvents[1], moveEvent2);

      dragEvents = [];
      window.dispatchEvent(new MouseEvent("mouseup"));
      assert.equal(dragging, false);
      assert.deepEqual(dragEvents, []);
      window.dispatchEvent(new MouseEvent("mousemove"));
      await getNextAnimationFramePromise();
      assert.equal(dragging, false);
      assert.deepEqual(dragEvents, []);
    });

    it("calls `didStopDragging` if the user interacts with the keyboard while dragging", async () => {
      const { component, editor } = buildComponent();

      let dragging = false;
      function startDragging() {
        component.handleMouseDragUntilMouseUp({
          didDrag: (_event) => {
            dragging = true;
          },
          didStopDragging: () => {
            dragging = false;
          },
        });
      }

      startDragging();
      window.dispatchEvent(new MouseEvent("mousemove"));
      await getNextAnimationFramePromise();
      assert.equal(dragging, true);

      // Buffer changes don't cause dragging to be stopped.
      editor.insertText("X");
      assert.equal(dragging, true);

      // Keyboard interaction prevents users from dragging further.
      component.didKeydown({ code: "KeyX" });
      assert.equal(dragging, false);

      window.dispatchEvent(new MouseEvent("mousemove"));
      await getNextAnimationFramePromise();
      assert.equal(dragging, false);

      // Pressing a modifier key does not terminate dragging, (to ensure we can add new selections with the mouse)
      startDragging();
      window.dispatchEvent(new MouseEvent("mousemove"));
      await getNextAnimationFramePromise();
      assert.equal(dragging, true);
      component.didKeydown({ key: "Control" });
      component.didKeydown({ key: "Alt" });
      component.didKeydown({ key: "Shift" });
      component.didKeydown({ key: "Meta" });
      assert.equal(dragging, true);
    });

    function getNextAnimationFramePromise() {
      return new Promise((resolve) => requestAnimationFrame(resolve));
    }
  });
});
