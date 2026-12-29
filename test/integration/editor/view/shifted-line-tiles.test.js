"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  useEditorComponents,
  setEditorHeightInLines,
  setEditorWidthInCharacters,
} = require("../../../helpers/editor-component");
const TextEditor = require("../../../../src/editor/text-editor");

const text = Array.from({ length: 600 }, (_, row) => "Line " + row + " example").join("\n");

function assertMounted(view) {
  const seen = new Set();
  const first = view.getRenderedStartRow();
  const last = view.getRenderedEndRow();
  for (const [slot, id] of view.idsByTileStartRow) {
    const tile = view.lineTileComponentsById.get(id);
    const { tileStartRow, tileEndRow } = tile.props;
    assert.ok(tileStartRow <= slot && slot < tileEndRow);
    assert.ok(slot - tileStartRow < view.getRowsPerTile());
    assert.equal(tile.lineComponents.length, tileEndRow - tileStartRow);
    for (let row = tileStartRow; row < tileEndRow; row++) {
      assert.ok(row >= first && row < last && !seen.has(row));
      seen.add(row);
      const line = tile.lineComponents[row - tileStartRow];
      assert.equal(line.props.screenRow, row);
      assert.equal(line.element.dataset.screenRow, String(row));
      assert.ok(line.element.parentNode === tile.element);
      assert.ok(line.ownsElement());
      assert.ok(view.lineComponentForRow(row) === line);
      assert.equal(line.element.textContent, view.renderedScreenLineForRow(row).lineText || " ");
    }
  }
  assert.equal(seen.size, last - first);
}

describe("Shifted text tiles", () => {
  const { buildComponent } = useEditorComponents();
  for (const delta of [1, 3, 6, 9, -1, -3, -6, -9]) {
    it(`keeps unchanged rows in their original DOM parents across a ${delta} row shift and undo`, () => {
      const { component: view, editor } = buildComponent({ text, height: 1100, rowsPerTile: 6 });
      view.updateSync();
      const row = 29;
      const original = view.lineComponentForRow(row);
      const token = original.element.firstChild;
      const parent = original.element.parentNode;
      const check = (target) => {
        view.updateSync();
        assertMounted(view);
        const line = view.lineComponentForRow(target);
        assert.ok(line === original);
        assert.ok(line.element.firstChild === token);
        assert.ok(line.element.parentNode === parent);
        assert.equal(line.element.textContent, "Line 29 example");
      };
      if (delta > 0) editor.getBuffer().insert([3, 0], "added\n".repeat(delta));
      else
        editor.getBuffer().delete([
          [3, 0],
          [3 - delta, 0],
        ]);
      check(row + delta);
      editor.undo();
      check(row);
      editor.redo();
      check(row + delta);
    });
  }

  it("keeps wrapped rows contiguous through a replacement, edits near a tile edge and a reflow", () => {
    const source = Array.from(
      { length: 120 },
      (_, i) => "let value" + i + " = ['left', 'middle', 'right'];",
    ).join("\r\n");
    const { component: view, editor } = buildComponent({
      text: source,
      height: 900,
      softWrapped: true,
      rowsPerTile: 6,
    });
    setEditorWidthInCharacters(view, 26);
    assert.ok(editor.getScreenLineCount() > editor.getLineCount());
    const check = () => {
      view.updateSync();
      assertMounted(view);
      for (let row = view.getFirstVisibleRow(); row <= view.getLastVisibleRow(); row++) {
        const node = view.lineComponentForRow(row).element;
        const top =
          node.getBoundingClientRect().top - view.refs.lineTiles.getBoundingClientRect().top;
        assert.ok(Math.abs(top - view.pixelPositionAfterBlocksForRow(row)) <= 1);
      }
    };
    editor.getBuffer().setTextInRange(
      [
        [2, 3],
        [5, 4],
      ],
      "x",
    );
    check();
    for (let i = 0; i < 10; i++) {
      editor.getBuffer().insert([3, 0], "inserted\n");
      check();
    }
    setEditorWidthInCharacters(view, 52);
    check();
    for (let i = 0; i < 11; i++) {
      editor.undo();
      check();
    }
    assert.equal(editor.getText(), source);
  });

  it("keeps surviving lines when a replacement and a smaller viewport retire their tile IDs", () => {
    const { component: view, editor } = buildComponent({ text, height: 1100, rowsPerTile: 6 });
    view.updateSync();
    setEditorHeightInLines(view, 86);
    const original = view.lineComponentForRow(54);
    const token = original.element.firstChild;
    const parent = original.element.parentNode;
    const retired = view.lineComponentForRow(80);
    const check = (row) => {
      view.updateSync();
      assertMounted(view);
      assert.equal(view.lineTileComponentsById.size, view.idsByTileStartRow.size);
      assert.ok(view.lineComponentForRow(row) === original);
      assert.ok(original.element.firstChild === token);
      assert.ok(original.element.parentNode === parent);
    };

    editor.getBuffer().setTextInRange(
      [
        [3, 0],
        [40, 0],
      ],
      "",
    );
    setEditorHeightInLines(view, 30);
    check(17);
    assert.ok(retired.destroyed);
    editor.undo();
    setEditorHeightInLines(view, 86);
    check(54);
    assert.equal(editor.getText(), text);
    editor.redo();
    setEditorHeightInLines(view, 30);
    check(17);
  });

  it("remeasures glyphs and color boundaries when selectors depend on the new screen row", (t) => {
    const style = document.createElement("style");
    style.textContent = `
      .line[data-screen-row="18"] {letter-spacing: 5px !important}
      .line[data-screen-row="21"] .shift-boundary {color: rgb(17, 246, 128) !important}
    `;
    document.head.append(style);
    t.after(() => style.remove());
    const { component: view, editor } = buildComponent({ text, height: 840, rowsPerTile: 6 });
    editor.decorateMarker(
      editor.markBufferRange([
        [20, 0],
        [20, 2],
      ]),
      { type: "text", class: "shift-boundary" },
    );
    view.updateSync();
    const pixel = (row) => view.pixelPositionForScreenPosition({ row, column: 4 }).left;
    const width = pixel(17);
    const line = view.lineComponentForRow(20);
    assert.ok(!line.shapingBoundaries);
    editor.getBuffer().insert([3, 0], "added\n");
    view.updateSync();
    assert.ok(pixel(18) > width + 10);
    assert.ok(view.lineComponentForRow(21) === line);
    assert.ok(line.shapingBoundaries?.length);
    editor.undo();
    view.updateSync();
    assert.ok(Math.abs(pixel(17) - width) < 1);
    assert.ok(!line.shapingBoundaries);
  });

  it("returns to the regular grid for block widgets without losing package children", () => {
    const { component: view, editor } = buildComponent({ text, height: 840, rowsPerTile: 6 });
    view.updateSync();
    editor.getBuffer().insert([3, 0], "added\n".repeat(3));
    view.updateSync();
    assertMounted(view);
    const item = document.createElement("div");
    item.style.height = "24px";
    const marker = editor.markBufferPosition([18, 0]);
    editor.decorateMarker(marker, { type: "block", position: "before", item });
    view.updateSync();
    assertMounted(view);
    const line = view.lineComponentForRow(18).element;
    assert.ok(item.nextSibling === line);
    const parent = view.lineComponentForRow(8).element.parentNode;
    const extra = document.createElement("aside");
    parent.append(extra);
    marker.destroy();
    editor.getBuffer().insert([3, 0], "one\ntwo\n");
    view.updateSync();
    assertMounted(view);
    assert.ok(!item.isConnected);
    assert.ok(extra.parentNode === parent);
  });

  it("keeps a contiguous window across edits and bounded native wheel reversals", (t) => {
    require("../../../../spec/helpers/enable-scroll-motion")(t);
    const editor = new TextEditor({
      autoHeight: false,
      autoWidth: false,
      softWrapped: false,
      scrollPastEnd: false,
      wheelScrollMultiplier: 1,
    });
    editor.setText(text);
    const element = editor.getElement();
    element.style.cssText = "width:550px;height:360px;line-height:20px;font-size:16px";
    const host = document.createElement("div");
    host.className = "item-views";
    host.append(element);
    attachToDOM(host);
    t.after(() => {
      editor.destroy();
      host.remove();
    });
    element.setUpdatedSynchronously(true);
    element.setScrollTop(5000);
    const view = element.getComponent();
    const { port, recentTiles } = view.nativeScroll;
    for (let i = 0; i < 5; i++) {
      const row = view.getFirstVisibleRow() + 2;
      editor.getBuffer().insert([row, 0], "added\n".repeat(i + 1));
      assertMounted(view);
      for (const top of [5800, 6600, 5800, 5000, 4200, 5000]) {
        port.scrollTop = top;
        port.dispatchEvent(new Event("scroll"));
        assertMounted(view);
        let count = 0;
        for (const tile of recentTiles.values()) count += tile.lineComponents.length;
        assert.ok(count <= 144);
      }
      port.dispatchEvent(new Event("scrollend"));
      assert.equal(recentTiles.size, 0);
      editor.undo();
      assertMounted(view);
      assert.equal(editor.getText(), text);
    }
  });
});
