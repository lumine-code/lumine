const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const LinesTileComponent = require("../../../../src/editor/view/rendering/lines-tile-component");
const NodePool = require("../../../../src/editor/view/rendering/node-pool");

describe("LinesTileComponent row replacement", () => {
  let tile,
    id = 0;
  const line = (text) => ({
    id: ++id,
    lineText: text,
    tags: [-1, -3, 3, -4, 1, -5, text.length - 4, -6, -2],
  });
  const wrapped = (lineText) => ({
    id: ++id,
    lineText,
    tags: [-1, lineText.length, -2],
    softWrapIndent: 2,
  });
  function props(screenLines, extra = {}) {
    return {
      measuredContent: false,
      height: 60,
      width: 300,
      top: 0,
      lineHeight: 20,
      renderedStartRow: 0,
      tileStartRow: 0,
      tileEndRow: screenLines.length,
      screenLines,
      lineDecorations: [],
      textDecorations: [],
      nodePool: tile?.props.nodePool ?? new NodePool(),
      lineComponentsByScreenLineId: tile?.props.lineComponentsByScreenLineId ?? new Map(),
      horizontalPixelPositionsByScreenLineId:
        tile?.props.horizontalPixelPositionsByScreenLineId ?? new Map(),
      displayLayer: {
        foldCharacter: "…",
        isOpenTag: (tag) => tag < 0 && tag % 2 === -1,
        isCloseTag: (tag) => tag < 0 && tag % 2 === 0,
        classNameForTag: (tag) => (tag === -1 ? "syntax--source" : "syntax--keyword"),
      },
      ...extra,
    };
  }

  function scrollableBlock() {
    const tag = `tile-scroll-fixture-${++id}`;
    customElements.define(
      tag,
      class extends HTMLElement {
        disconnectedCallback() {
          this.disconnects = (this.disconnects || 0) + 1;
        }
        connectedMoveCallback() {
          this.moves = (this.moves || 0) + 1;
        }
      },
    );
    const item = document.createElement(tag);
    item.style.cssText = "display:block;width:120px;height:80px;overflow:auto";
    const content = document.createElement("div");
    content.style.cssText = "width:800px;height:1000px";
    const input = document.createElement("input");
    content.appendChild(input);
    item.appendChild(content);
    return { item, input };
  }
  afterEach(() => {
    tile?.destroy();
    tile = null;
  });

  it("only detaches clean complete rows and restores their original token nodes", () => {
    const text = line("old one");
    const shapingUpdates = new Set();
    const geometryUpdates = new Set();
    tile = new LinesTileComponent(props([text], { shapingUpdates, geometryUpdates }));
    attachToDOM(tile.element);
    const component = tile.lineComponents[0];
    const token = component.element.querySelector(".syntax--keyword");
    shapingUpdates.add(component);
    assert.equal(tile.detachForScroll(), false);
    shapingUpdates.clear();
    geometryUpdates.add(component);
    assert.equal(tile.detachForScroll(), false);
    geometryUpdates.clear();
    tile.props.blockDecorations = new Map();
    assert.equal(tile.detachForScroll(), false);
    delete tile.props.blockDecorations;
    text.startScreenColumn = 7;
    assert.equal(tile.detachForScroll(), false);
    delete text.startScreenColumn;
    assert.equal(tile.detachForScroll(), true);
    assert.equal(tile.props.lineComponentsByScreenLineId.has(text.id), false);
    assert.equal(tile.restoreAfterScroll(), true);
    assert.equal(tile.props.lineComponentsByScreenLineId.get(text.id), component);
    assert.equal(component.element.querySelector(".syntax--keyword"), token);
  });

  it("retargets disjoint owned rows without replacing their shells or changing scope markup", () => {
    const old = [line("old one"), line("old two"), line("old three")];
    tile = new LinesTileComponent(props(old));
    attachToDOM(tile.element);
    const shells = [...tile.element.children];
    const cache = tile.props.horizontalPixelPositionsByScreenLineId;
    for (const item of old) cache.set(item.id, [10]);
    const observer = new MutationObserver(() => {});
    observer.observe(tile.element, { childList: true });
    const next = [line("new one"), line("new two"), line("new three")];
    try {
      tile.update(props(next));
      const records = observer.takeRecords();
      assert.equal(records.length, 0);
      assert.deepEqual([...tile.element.children], shells);
      assert.deepEqual(
        [...tile.element.children].map((node) => node.textContent),
        next.map((item) => item.lineText),
      );
      for (const component of tile.lineComponents) {
        assert.equal(
          component.element.querySelector(".syntax--source > .syntax--keyword").textContent,
          "new",
        );
        assert.equal(
          component.textNodes.map((node) => node.data).join(""),
          component.props.screenLine.lineText,
        );
        assert.equal(
          tile.props.lineComponentsByScreenLineId.get(component.props.screenLine.id),
          component,
        );
      }
      for (const item of old) {
        assert.equal(tile.props.lineComponentsByScreenLineId.has(item.id), false);
        assert.equal(cache.has(item.id), false);
      }
    } finally {
      observer.disconnect();
    }
  });

  it("checks geometry without rescanning the rows in the measured pass", () => {
    tile = new LinesTileComponent(props([line("let value")]));
    const measured = { ...tile.props, measuredContent: true };
    const lines = {
      get length() {
        throw new Error("measured pass inspected row contents");
      },
    };
    assert.ok(tile.canReuseRows(measured, lines, {}, 0, 1));
    assert.ok(!tile.canReuseRows({ ...measured, width: 400 }, lines, {}, 0, 1));
    assert.ok(!tile.canReuseRows({ ...measured, height: 100 }, lines, {}, 0, 1));
    assert.ok(!tile.canReuseRows(tile.props, [line("new value")], {}, 0, 1));
  });

  it("retains unchanged wrapped fragments when an edit replaces every screen-line ID", () => {
    const old = [wrapped("first"), wrapped("second"), wrapped("tail")];
    tile = new LinesTileComponent(props(old));
    const {
      displayLayer,
      lineComponentsByScreenLineId: lines,
      horizontalPixelPositionsByScreenLineId: pixels,
    } = tile.props;
    const [first, second, tail] = tile.lineComponents;
    const text = second.textNodes[0];
    const parent = text.parentElement;
    for (const row of old) pixels.set(row.id, [0, 10]);
    const next = [wrapped("first"), wrapped("second"), wrapped("tails")];
    tile.update(props(next, { displayLayer }));
    assert.ok(first === tile.lineComponents[0], "retains first fragment");
    assert.ok(second === tile.lineComponents[1], "retains continuation");
    assert.ok(
      text === second.textNodes[0] && text.parentElement === parent,
      "retains measured node",
    );
    assert.ok(tail !== tile.lineComponents[2], "replaces the edited tail");
    assert.equal(tile.element.textContent, "firstsecondtails");
    for (const [index, row] of old.entries()) {
      assert.equal(lines.has(row.id), false);
      assert.equal(pixels.has(row.id), false);
      assert.ok(lines.get(next[index].id) === tile.lineComponents[index], "registers current ID");
    }
  });

  it("scrolls pooled single-run lines without detaching their text or leaking old geometry", () => {
    const simple = (lineText) => ({
      id: ++id,
      lineText,
      tags: lineText ? [-1, -3, lineText.length, -4, -2] : [0],
    });
    const original = [simple("old"), simple(""), simple("same")];
    tile = new LinesTileComponent(props(original, { lineDecorations: ["removed"] }));
    attachToDOM(tile.element);
    const {
      displayLayer,
      lineComponentsByScreenLineId: lines,
      horizontalPixelPositionsByScreenLineId: pixels,
    } = tile.props;
    const nodes = tile.lineComponents.map((line) => line.textNodes[0]);
    for (const row of original) pixels.set(row.id, [0, 10]);
    const next = [simple("😀 new text"), simple(""), simple("same")];
    tile.update(
      props(next, {
        displayLayer,
        tileStartRow: 60,
        tileEndRow: 63,
        lineDecorations: [null, null, "added"],
      }),
    );
    for (const [index, line] of tile.lineComponents.entries()) {
      assert.ok(
        line.textNodes[0] === nodes[index] && nodes[index].isConnected,
        "kept the original measured text",
      );
      assert.equal(line.element.dataset.screenRow, String(60 + index));
      assert.equal(line.element.textContent, next[index].lineText || " ");
      assert.equal(lines.has(original[index].id), false);
      assert.equal(pixels.has(original[index].id), false);
      assert.ok(lines.get(next[index].id) === line, "registered the replacement row");
    }
    assert.equal(tile.lineComponents[0].element.className, "line");
    assert.equal(tile.lineComponents[2].element.className, "line added");
  });

  it("replaces hovered, decorated and externally modified pooled rows on scroll", (t) => {
    const make = (text) => Array.from({ length: 6 }, () => wrapped(text));
    tile = new LinesTileComponent(props(make("before")));
    const old = tile.lineComponents.slice();
    t.mock.method(old[0].element, "matches", () => true);
    old[1].element.firstChild.setAttribute("data-package", "test");
    old[2].textNodes[0].replaceWith(old[2].textNodes[0].cloneNode());
    const next = make("after");
    next[3].tags = [-3, 5, -4];
    const textDecorations = [];
    textDecorations[4] = [{ column: 0, className: "warning" }];
    tile.update(
      props(next, {
        displayLayer: tile.props.displayLayer,
        tileStartRow: 42,
        tileEndRow: 48,
        textDecorations,
      }),
    );
    for (let i = 0; i < 5; i++)
      assert.ok(tile.lineComponents[i] !== old[i], "retired stale row " + i);
    assert.ok(tile.lineComponents[5] === old[5], "kept the unaffected row");
    assert.equal(
      tile.lineComponents[3].element.querySelector(".syntax--keyword").textContent,
      "after",
    );
    assert.equal(tile.lineComponents[4].element.querySelector(".warning").textContent, "after");
  });

  it("rechecks scopes, external markup and text-node identity on wrapped rows", () => {
    const rows = () => [wrapped("first"), wrapped("second"), wrapped("third")];
    tile = new LinesTileComponent(props(rows()));
    const { displayLayer } = tile.props;
    const [first, second, third] = tile.lineComponents;
    first.element.firstChild.setAttribute("data-unowned", "");
    second.textNodes[0].replaceWith(second.textNodes[0].cloneNode());
    tile.update(props(rows(), { displayLayer }));
    assert.ok(first !== tile.lineComponents[0], "replaces externally modified scope");
    assert.ok(second !== tile.lineComponents[1], "drops stale measured node");
    assert.ok(third === tile.lineComponents[2], "retains untouched fragment");
    displayLayer.classNameForTag = () => "syntax--changed";
    tile.update(props(rows(), { displayLayer }));
    assert.equal(tile.element.querySelectorAll(".syntax--changed").length, 3);
    assert.equal(tile.element.querySelector(".syntax--source"), null);
    tile.update(
      props(rows(), { displayLayer, textDecorations: [[{ column: 0, style: { color: "red" } }]] }),
    );
    assert.equal(tile.element.querySelector('[style*="color: red"]').textContent, "first");
    tile.update(props(rows(), { displayLayer }));
    assert.equal(tile.element.querySelector('[style*="color: red"]'), null);
  });

  it("rechecks foreground joins in a retained fragment when the line class changes", (t) => {
    const row = () => ({ ...wrapped("=>"), tags: [-1, 1, -2, -3, 1, -4] });
    const shapingUpdates = new Set();
    tile = new LinesTileComponent(props([row()], { shapingUpdates }));
    const { displayLayer } = tile.props;
    const style = document.createElement("style");
    style.textContent = `
      .wrapped-join-test .syntax--source { color: red; }
      .wrapped-join-test .syntax--keyword { color: green; }
      .wrapped-join-test .joined .syntax--keyword { color: red; }
    `;
    document.head.append(style);
    t.after(() => style.remove());
    tile.element.classList.add("wrapped-join-test");
    attachToDOM(tile.element);
    const [fragment] = tile.lineComponents;
    const measure = () => {
      assert.ok(shapingUpdates.has(fragment), "checks the retained row before painting");
      fragment.applyShapingBoundaries(fragment.readShapingBoundaries(new Map()));
      shapingUpdates.clear();
    };
    measure();
    const marker = fragment.element.querySelector("[aria-hidden]");
    assert.ok(marker?.isConnected);
    tile.update(props([row()], { displayLayer, shapingUpdates, lineDecorations: ["joined"] }));
    assert.ok(tile.lineComponents[0] === fragment, "keeps the original fragment");
    measure();
    assert.equal(marker.isConnected, false);
    assert.equal(fragment.element.textContent, "=>");
    tile.update(props([row()], { displayLayer, shapingUpdates }));
    measure();
    assert.ok(fragment.element.querySelector("[aria-hidden]")?.isConnected);
  });

  it("keeps a batched replacement fallback for rows requiring arbitrary inline styles", () => {
    tile = new LinesTileComponent(props([line("old one"), line("old two")]));
    const observer = new MutationObserver(() => {});
    observer.observe(tile.element, { childList: true });
    try {
      tile.update(
        props([line("new one"), line("new two")], {
          textDecorations: [0, 1].map(() => [{ column: 0, style: { color: "red" } }]),
        }),
      );
      const records = observer.takeRecords();
      assert.equal(records.length, 2);
      assert.equal(records[0].removedNodes.length, 2);
      assert.equal(records[1].addedNodes.length, 2);
      assert.equal(tile.element.textContent, "new onenew two");
      assert.ok(tile.element.querySelectorAll('[style*="color: red"]').length > 0);
    } finally {
      observer.disconnect();
    }
  });

  it("edits one highlighted row in place and retires only its old measurements", () => {
    const first = line("old one");
    const before = line("let value");
    const last = line("old two");
    tile = new LinesTileComponent(props([first, before, last]));
    const edited = tile.lineComponents[1];
    const token = edited.textNodes.at(-1);
    const {
      horizontalPixelPositionsByScreenLineId: positions,
      lineComponentsByScreenLineId: lines,
    } = tile.props;
    positions.set(first.id, [10]);
    positions.set(before.id, [20]);
    const after = line("let values");
    tile.update(props([first, after, last]));
    assert.equal(tile.lineComponents[1], edited);
    assert.equal(edited.textNodes.at(-1), token);
    assert.equal(token.data, "values");
    assert.equal(edited.element.textContent, "let values");
    assert.equal(lines.has(before.id), false);
    assert.equal(lines.get(after.id), edited);
    assert.equal(positions.has(before.id), false);
    assert.deepEqual(positions.get(first.id), [10]);
  });

  it("replaces a single edited row when a package has changed its markup", () => {
    const first = line("old one");
    tile = new LinesTileComponent(props([first, line("let value")]));
    const edited = tile.lineComponents[1];
    edited.element.firstChild.setAttribute("data-external", "");
    tile.update(props([first, line("let values")]));
    assert.notEqual(tile.lineComponents[1], edited);
    assert.equal(tile.lineComponents[1].element.textContent, "let values");
    assert.equal(tile.element.querySelector("[data-external]"), null);
  });

  it("keeps existing row elements when rows overlap", () => {
    const first = line("old one"),
      retained = line("old two");
    tile = new LinesTileComponent(props([first, retained]));
    const element = tile.lineComponents[1].element;
    tile.update(props([retained, line("new one")]));
    assert.equal(tile.lineComponents[0].element, element);
  });

  it("resolves recycled rows through the replacement model's scope table", () => {
    tile = new LinesTileComponent(props([line("old one")]));
    const next = props([line("new one")]);
    next.displayLayer.classNameForTag = () => "syntax--replacement";
    tile.update(next);
    assert.equal(tile.lineComponents[0].props.displayLayer, next.displayLayer);
    assert.notEqual(tile.element.querySelector(".syntax--replacement"), null);
    assert.equal(tile.element.querySelector(".syntax--source"), null);
  });

  it("repairs detached rows before a resize uses them as insertion anchors", () => {
    const old = props([line("old one"), line("old two")]);
    tile = new LinesTileComponent(old);
    const extra = document.createElement("aside");
    tile.element.appendChild(extra);
    tile.lineComponents[0].element.remove();
    const next = [line("new one"), old.screenLines[1]];
    assert.doesNotThrow(() => tile.update(props(next, { height: 80 })));
    assert.deepEqual(
      tile.lineComponents.map((c) => c.element.textContent),
      next.map((l) => l.lineText),
    );
    assert.equal(
      tile.lineComponents.every((c) => c.element.parentNode === tile.element),
      true,
    );
    assert.equal(extra.parentNode, tile.element);
    assert.equal(extra.previousSibling, tile.lineComponents[1].element);
  });

  it("does not remove a reused shell owned by another tile when repairing a retired row", () => {
    const shared = props([line("old one")]);
    tile = new LinesTileComponent(shared);
    const retired = tile.lineComponents[0];
    retired.destroy();
    const neighbor = new LinesTileComponent({ ...shared, screenLines: [line("neighbor")] });
    try {
      assert.equal(neighbor.lineComponents[0].element, retired.element);
      assert.doesNotThrow(() => tile.update(props([line("new one")])));
      assert.equal(neighbor.lineComponents[0].element.parentNode, neighbor.element);
      assert.equal(neighbor.element.textContent, "neighbor");
      assert.equal(tile.element.textContent, "new one");
    } finally {
      neighbor.destroy();
    }
  });

  it("inserts before the local row while another tile has registered its replacement", () => {
    const retained = line("retained row");
    const shared = props([retained]);
    tile = new LinesTileComponent(shared);
    const neighbor = new LinesTileComponent({ ...shared, screenLines: [line("old neighbor")] });
    const retainedElement = tile.lineComponents[0].element;
    try {
      neighbor.update({ ...shared, screenLines: [retained] });
      const inserted = line("new row");
      tile.update({ ...shared, screenLines: [inserted, retained] });
      assert.deepEqual(
        [...tile.element.children].map((node) => node.textContent),
        ["new row", "retained row"],
      );
      assert.equal(tile.lineComponents[1].element, retainedElement);
      assert.equal(neighbor.lineComponents[0].element.parentNode, neighbor.element);
    } finally {
      neighbor.destroy();
    }
  });

  it("keeps incremental replacement when a package has focused content inside a row", () => {
    tile = new LinesTileComponent(props([line("old one"), line("old two"), line("old three")]));
    attachToDOM(tile.element);
    const input = document.createElement("input");
    tile.lineComponents[0].element.appendChild(input);
    input.focus();
    assert.equal(document.activeElement, input);
    const observer = new MutationObserver(() => {});
    observer.observe(tile.element, { childList: true });
    try {
      tile.update(props([line("new one"), line("new two"), line("new three")]));
      assert.equal(observer.takeRecords().length, 6);
    } finally {
      observer.disconnect();
    }
  });

  for (const kind of ["element", "text"]) {
    it(`preserves an extra package-owned ${kind} child`, () => {
      tile = new LinesTileComponent(props([line("old one"), line("old two")]));
      const extra =
        kind === "text" ? document.createTextNode("extra") : document.createElement("span");
      tile.element.appendChild(extra);
      tile.update(props([line("new one"), line("new two")]));
      assert.equal(extra.parentNode, tile.element);
      assert.equal(tile.element.childNodes.length, 3);
    });
  }

  it("reuses a projected tile only while its ordered block descriptors match", () => {
    const lines = [line("old one"), line("old two")];
    const before = { position: "before", item: document.createElement("div") };
    const after = { position: "after", item: document.createElement("div") };
    tile = new LinesTileComponent(
      props(lines, {
        blockDecorations: new Map([[lines[0].id, [before, after]]]),
      }),
    );
    const reusable = (row, blocks) =>
      tile.canReuseRows(
        { ...tile.props, blockDecorations: new Map([[lines[row].id, blocks]]) },
        lines,
        { lines: [], text: [] },
        0,
        lines.length,
      );
    assert.ok(reusable(0, [before, after]));
    assert.ok(!reusable(1, [before, after]));
    assert.ok(!reusable(0, [after, before]));
    assert.ok(!reusable(0, [before]));
    assert.ok(!reusable(0, [before, { ...after }]));
  });

  it("recycles text across a block refill and reversal without moving an unchanged control", () => {
    const old = [wrapped("one"), wrapped("two")];
    const next = [wrapped("three"), wrapped("four")];
    const { item } = scrollableBlock();
    const before = { position: "before", item };
    tile = new LinesTileComponent(props(old));
    attachToDOM(tile.element);
    const rows = tile.lineComponents.map((component) => component.element);
    const texts = tile.lineComponents.map((component) => component.textNodes[0]);
    const refill = (lines, start, blocks) => {
      tile.update(
        props(lines, {
          displayLayer: tile.props.displayLayer,
          tileStartRow: start,
          tileEndRow: start + 2,
          blockDecorations: blocks ? new Map([[lines[1].id, [before]]]) : undefined,
          lineDecorations: ["changed"],
        }),
      );
      for (const [i, component] of tile.lineComponents.entries()) {
        assert.ok(component.element === rows[i], "retained the row shell");
        assert.ok(component.textNodes[0] === texts[i], "retained the text node");
        assert.equal(component.element.textContent, lines[i].lineText);
        assert.equal(component.element.dataset.screenRow, String(start + i));
        assert.ok(
          tile.props.lineComponentsByScreenLineId.get(lines[i].id) === component,
          "updated lookup",
        );
      }
      assert.equal(tile.props.lineComponentsByScreenLineId.size, 2);
      assert.equal(item.isConnected, blocks);
      if (blocks) assert.ok(item.nextSibling === rows[1], "the block precedes the second line");
    };
    refill(next, 12, true);
    item.scrollTop = 137;
    refill(old, 0, true);
    assert.equal(item.scrollTop, 137);
    assert.equal(item.disconnects || 0, 0);
    refill(next, 12, false);
    assert.equal(item.disconnects, 1);
  });

  it("preserves the block decoration reconciliation path", () => {
    const first = line("old one"),
      second = line("new one"),
      item = document.createElement("div");
    const decoration = { position: "after", item };
    tile = new LinesTileComponent(
      props([first], { blockDecorations: new Map([[first.id, [decoration]]]) }),
    );
    attachToDOM(tile.element);
    tile.update(props([second], { blockDecorations: new Map([[second.id, [decoration]]]) }));
    assert.equal(item.parentNode, tile.element);
    assert.equal(item.previousSibling, tile.lineComponents[0].element);
  });

  for (const change of ["screen line", "descriptor", "screen line and descriptor"]) {
    it(`preserves a live block's scroll, focus and connection through ${change} replacement`, () => {
      const first = line("old one");
      const next = change.includes("screen line") ? line("new one") : first;
      const { item, input } = scrollableBlock();
      const decoration = { position: "after", item };
      const replacement = change.includes("descriptor") ? { ...decoration } : decoration;
      tile = new LinesTileComponent(
        props([first], { blockDecorations: new Map([[first.id, [decoration]]]) }),
      );
      attachToDOM(tile.element);
      input.focus({ preventScroll: true });
      item.scrollTo({ left: 200, top: 200, behavior: "instant" });
      assert.equal(document.activeElement, input);
      assert.equal(item.scrollLeft, 200);
      assert.equal(item.scrollTop, 200);
      tile.update(props([next], { blockDecorations: new Map([[next.id, [replacement]]]) }));
      assert.equal(item.scrollLeft, 200);
      assert.equal(item.scrollTop, 200);
      assert.equal(document.activeElement, input);
      assert.equal(item.disconnects || 0, 0);
      assert.equal(item.parentNode, tile.element);
      assert.equal(item.previousSibling, tile.lineComponents[0].element);
    });
  }

  it("removes a block whose resolved item is no longer present", () => {
    const first = line("old one");
    const { item } = scrollableBlock();
    tile = new LinesTileComponent(
      props([first], {
        blockDecorations: new Map([[first.id, [{ position: "after", item }]]]),
      }),
    );
    attachToDOM(tile.element);
    tile.update(props([first], { blockDecorations: new Map() }));
    assert.equal(item.isConnected, false);
    assert.equal(item.parentNode, null);
    assert.equal(item.disconnects, 1);
    assert.equal(tile.element.childNodes.length, 1);
  });

  it("reorders retained blocks before and after a replacement row without disconnecting them", () => {
    const first = line("old one");
    const next = line("new one");
    const blocks = [scrollableBlock(), scrollableBlock(), scrollableBlock()];
    const [before, after, moved] = blocks.map(({ item }) => item);
    tile = new LinesTileComponent(
      props([first], {
        blockDecorations: new Map([
          [
            first.id,
            [
              { position: "before", item: before },
              { position: "after", item: after },
              { position: "after", item: moved },
            ],
          ],
        ]),
      }),
    );
    attachToDOM(tile.element);
    tile.update(
      props([next], {
        blockDecorations: new Map([
          [
            next.id,
            [
              { position: "before", item: moved },
              { position: "before", item: before },
              { position: "after", item: after },
            ],
          ],
        ]),
      }),
    );
    assert.deepEqual(
      [...tile.element.children],
      [moved, before, tile.lineComponents[0].element, after],
    );
    for (const { item } of blocks) assert.equal(item.disconnects || 0, 0);
  });

  it("does not move already ordered blocks when only their descriptors are replaced", () => {
    const first = line("old one");
    const blocks = [scrollableBlock(), scrollableBlock(), scrollableBlock()];
    const decorations = blocks.map(({ item }, index) => ({
      position: index < 2 ? "before" : "after",
      item,
    }));
    tile = new LinesTileComponent(
      props([first], { blockDecorations: new Map([[first.id, decorations]]) }),
    );
    attachToDOM(tile.element);
    tile.update(
      props([first], {
        blockDecorations: new Map([
          [first.id, decorations.map((decoration) => ({ ...decoration }))],
        ]),
      }),
    );
    for (const { item } of blocks) {
      assert.equal(item.moves || 0, 0);
      assert.equal(item.disconnects || 0, 0);
    }
  });

  it("uses its local row anchor for a retained block when a neighbor replaced the shared lookup", () => {
    const retained = line("retained row");
    const { item, input } = scrollableBlock();
    const decoration = { position: "before", item };
    const shared = props([retained], {
      blockDecorations: new Map([[retained.id, [decoration]]]),
    });
    tile = new LinesTileComponent(shared);
    attachToDOM(tile.element);
    const neighbor = new LinesTileComponent({
      ...shared,
      screenLines: [line("old neighbor")],
      blockDecorations: undefined,
    });
    attachToDOM(neighbor.element);
    try {
      neighbor.update({ ...shared, blockDecorations: undefined });
      assert.equal(
        shared.lineComponentsByScreenLineId.get(retained.id).element.parentNode,
        neighbor.element,
      );
      input.focus({ preventScroll: true });
      item.scrollTo({ left: 200, top: 200, behavior: "instant" });
      assert.doesNotThrow(() => tile.update({ ...shared, height: 80 }));
      assert.equal(item.nextSibling, tile.lineComponents[0].element);
      assert.equal(item.scrollLeft, 200);
      assert.equal(item.scrollTop, 200);
      assert.equal(document.activeElement, input);
      assert.equal(item.disconnects || 0, 0);
      assert.equal(neighbor.lineComponents[0].element.parentNode, neighbor.element);
    } finally {
      neighbor.destroy();
    }
  });
});
