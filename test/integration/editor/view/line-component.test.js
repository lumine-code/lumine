const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const LineComponent = require("../../../../src/editor/view/rendering/line-component");
const NodePool = require("../../../../src/editor/view/rendering/node-pool");

describe("LineComponent token markup", () => {
  const components = [];
  let id = 0;
  afterEach(() => {
    for (const component of components.splice(0)) component.destroy();
  });
  function build(
    lineText,
    tags = [-1, -3, 4, -4, 1, -5, lineText.length - 5, -6, -2],
    textDecorations,
  ) {
    const component = new LineComponent({
      screenRow: 0,
      textDecorations,
      screenLine: { id: ++id, lineText, tags },
      nodePool: new NodePool(),
      lineComponentsByScreenLineId: new Map(),
      horizontalPixelPositionsByScreenLineId: new Map(),
      displayLayer: {
        foldCharacter: "\u2026",
        isOpenTag: (tag) => tag < 0 && tag % 2 === -1,
        isCloseTag: (tag) => tag < 0 && tag % 2 === 0,
        classNameForTag: (tag) =>
          ({
            [-1]: "syntax--source syntax--js",
            [-3]: "syntax--keyword",
            [-5]: 'syntax--string quote" amp& less<',
            [-7]: "syntax--meta syntax--block",
          })[tag],
      },
    });
    components.push(component);
    return component;
  }

  it("retargets owned token spans without losing scope ancestry or decoration boundaries", () => {
    const line = build("abcd efgh", undefined, [
      { column: 2, className: "warning" },
      { column: 4, className: null },
    ]);
    const shell = line.element,
      root = shell.firstChild;
    const oldId = line.props.screenLine.id;
    const nodes = line.textNodes;
    const fresh = build("abxy zzzz", undefined, [
      { column: 1, className: "warning" },
      { column: 7, className: null },
    ]);
    assert.equal(
      line.retarget({
        ...fresh.props,
        screenRow: 90,
        lineComponentsByScreenLineId: line.props.lineComponentsByScreenLineId,
        horizontalPixelPositionsByScreenLineId: line.props.horizontalPixelPositionsByScreenLineId,
      }),
      true,
    );
    assert.equal(line.element, shell);
    assert.equal(shell.firstChild, root);
    assert.equal(shell.innerHTML, fresh.element.innerHTML);
    assert.equal(line.textNodes, nodes);
    assert.equal(nodes.map((node) => node.data).join(""), "abxy zzzz");
    assert.equal(line.props.lineComponentsByScreenLineId.has(oldId), false);
    assert.equal(line.props.lineComponentsByScreenLineId.get(fresh.props.screenLine.id), line);
  });

  it("retains token and decoration nodes when a block opens or closes on another row", () => {
    const text = "abcd efgh";
    const decorations = [
      { column: 1, className: "marked", style: { "--label": '"hint"' } },
      { column: 3 },
    ];
    const line = build(text, undefined, decorations);
    const original = line.props.screenLine.tags;
    const marked = line.element.querySelector(".marked");
    const string = line.element.querySelector(".syntax--string");
    const nodes = [...line.textNodes];
    for (const depth of [1, 3, 1, 0]) {
      const tags = [
        -1,
        ...Array(depth).fill(-7),
        ...original.slice(1, -1),
        ...Array(depth).fill(-8),
        -2,
      ];
      const next = build(text, tags, decorations);
      assert.ok(line.retarget({ ...line.props, screenLine: next.props.screenLine }));
      assert.equal(line.element.innerHTML, next.element.innerHTML);
      assert.ok(line.element.querySelector(".marked") === marked, "retained the styled span");
      assert.ok(line.element.querySelector(".syntax--string") === string, "retained the string");
      assert.equal(line.textNodes.length, nodes.length);
      assert.ok(
        nodes.every((node, i) => line.textNodes[i] === node),
        "retained the text nodes",
      );
    }
  });

  it("reconciles partial scopes and changed decorations instead of wrapping a sibling", () => {
    const text = "abcd efgh";
    const line = build(text);
    const partial = [-1, -7, -3, 4, -4, -8, 1, -5, 4, -6, -2];
    const full = [-1, -7, -3, 4, -4, 1, -5, 4, -6, -8, -2];
    for (const next of [
      build(text, partial),
      build(text),
      build(text, full, [{ column: 5, className: "different" }]),
      build(text, partial, [{ column: 1, className: "moved" }]),
    ]) {
      assert.ok(
        line.retarget({
          ...line.props,
          screenLine: next.props.screenLine,
          textDecorations: next.props.textDecorations,
        }),
      );
      assert.equal(line.element.innerHTML, next.element.innerHTML);
      assert.equal(line.textNodes.map((node) => node.data).join(""), text);
    }
  });

  it("remeasures glyph boundaries when a new enclosing scope changes inherited colors", (t) => {
    const text = "abcdwxyz";
    const plain = [-1, -3, 4, -4, -5, 4, -6, -2];
    const nested = [-1, -7, -3, 4, -4, -5, 4, -6, -8, -2];
    const line = build(text, plain);
    const host = document.createElement("div");
    const style = document.createElement("style");
    host.className = "scope-join-fixture";
    style.textContent =
      ".scope-join-fixture .syntax--keyword { color: green }" +
      ".scope-join-fixture .syntax--string, .scope-join-fixture .syntax--block .syntax--keyword { color: red }";
    host.append(style, line.element);
    document.body.appendChild(host);
    t.after(() => host.remove());
    const shaping = (line.props.shapingUpdates = new Set());
    const measure = () => line.applyShapingBoundaries(line.readShapingBoundaries(new Map()));
    measure();
    assert.ok(line.shapingBoundaries?.length);
    const keyword = line.element.querySelector(".syntax--keyword");
    for (const tags of [nested, plain]) {
      shaping.clear();
      const screenLine = { id: ++id, lineText: text, tags };
      assert.ok(line.retarget({ ...line.props, screenLine }));
      assert.ok(line.element.querySelector(".syntax--keyword") === keyword, "kept the keyword");
      assert.ok(shaping.has(line), "queued the new cascade");
      measure();
      assert.equal(Boolean(line.shapingBoundaries?.length), tags === plain);
      assert.ok(line.textNodes.every((node) => line.element.contains(node)));
      assert.equal(line.textNodes.map((node) => node.data).join(""), text);
    }
  });

  it("updates token colors in place and invalidates geometry in the same pass", () => {
    const line = build("abcd efgh");
    const { screenLine, horizontalPixelPositionsByScreenLineId: pixels } = line.props;
    const geometry = (line.props.geometryUpdates = new Set());
    const stable = line.element.querySelector(".syntax--keyword");
    const untouched = stable.firstChild;
    const nodes = line.textNodes;
    for (const textDecorations of [
      [{ column: 5, className: "first" }, { column: 8 }],
      [{ column: 5, className: "second" }, { column: 8 }],
      [{ column: 6, className: "second" }, { column: 9 }],
      [],
    ]) {
      pixels.set(screenLine.id, [0]);
      geometry.clear();
      line.update({ screenRow: 0, textDecorations });
      const fresh = build(screenLine.lineText, screenLine.tags, textDecorations);
      assert.equal(line.element.innerHTML, fresh.element.innerHTML);
      assert.ok(stable === line.element.querySelector(".syntax--keyword"), "retains keyword");
      assert.ok(nodes[0] === untouched, "retains the unaffected keyword text");
      assert.ok(nodes === line.textNodes, "retains exposed node list");
      assert.ok(nodes.every((node) => line.element.contains(node)));
      assert.equal(nodes.map((node) => node.data).join(""), screenLine.lineText);
      assert.equal(pixels.has(screenLine.id), false);
      assert.ok(geometry.has(line));
    }
  });

  it("rejects foreign token DOM and unsupported styles before changing retained content", () => {
    for (const modify of [
      (element) => element.firstChild.setAttribute("data-package", "owned"),
      (element) => element.firstChild.appendChild(document.createElement("button")),
      (element) => {
        element.firstChild.firstChild.className = "changed";
      },
    ]) {
      const line = build("abcd efgh");
      const fresh = build("wxyz 1234");
      modify(line.element);
      const before = line.element.innerHTML;
      assert.equal(line.retarget(fresh.props), false);
      assert.equal(line.element.innerHTML, before);
    }
    const line = build("abcd efgh"),
      fresh = build("abcd efgh", undefined, [{ column: 0, style: { color: "red" } }]);
    assert.equal(line.retarget(fresh.props), false);
  });

  it("keeps an unchanged, owned token under a stationary pointer when the line is published again", (t) => {
    const line = build("abcd efgh"),
      original = line.textNodes.slice();
    const token = original[0].parentElement;
    const hover = t.mock.fn();
    token.addEventListener("example", hover);
    t.mock.method(line.element, "matches", (selector) => selector.includes(":hover"));
    const next = { ...line.props.screenLine, id: ++id, tags: [...line.props.screenLine.tags] };
    assert.ok(line.retarget({ screenLine: next }));
    assert.ok(line.props.screenLine === next);
    assert.ok(line.textNodes.every((n, i) => n === original[i]));
    line.textNodes[0].parentElement.dispatchEvent(new Event("example"));
    assert.equal(hover.mock.callCount(), 1);
    assert.equal(
      line.retarget({ screenLine: { ...next, id: ++id, lineText: "abcd efgh0" } }),
      false,
    );
    assert.equal(line.retarget({ screenLine: { ...next, id: ++id }, screenRow: 2 }), false);
    assert.equal(
      line.retarget({ screenLine: { ...next, id: ++id, startScreenColumn: 13 } }),
      false,
    );
    assert.equal(
      line.retarget({ screenLine: { ...next, id: ++id, tags: [-1, -3, 3, -4, 2, -5, 4, -6, -2] } }),
      false,
    );
    assert.equal(
      line.retarget({
        screenLine: { ...next, id: ++id },
        textDecorations: [{ column: 1, className: "warning" }],
      }),
      false,
    );
    assert.equal(
      line.retarget({ screenLine: { ...next, id: ++id }, lineDecoration: "other" }),
      false,
    );
    original[1].data = "changed outside the editor";
    assert.equal(line.retarget({ screenLine: { ...next, id: ++id } }), false);
    assert.equal(original[1].data, "changed outside the editor");
  });

  it("rejects even identical markup while a pointer is pressed", (t) => {
    const line = build("abcd efgh");
    t.mock.method(line.element, "matches", (selector) => selector.includes(":active"));
    assert.equal(line.retarget({ screenLine: { ...line.props.screenLine, id: ++id } }), false);
  });

  for (const selector of [":hover", ":active", ":focus-within"]) {
    it("keeps a " + selector + " line out of the pool on replacement", (t) => {
      for (const tags of [undefined, [9]]) {
        const line = build("abcd efgh", tags);
        const shell = line.element;
        globalThis.attachToDOM(shell);
        const listener = t.mock.fn();
        const token = shell.firstElementChild;
        token.addEventListener("example", listener);
        shell.addEventListener("example", listener);
        t.mock.method(shell, "matches", (s) => s.includes(selector));
        line.destroy();
        const replacement = new LineComponent({
          ...line.props,
          screenLine: { ...line.props.screenLine, id: ++id, lineText: "wxyz 1234" },
        });
        components.push(replacement);
        assert.ok(replacement.element !== shell, "reused a pointed line");
        assert.ok(replacement.element.firstElementChild !== token, "reused a pointed token");
        replacement.element.firstElementChild.dispatchEvent(
          new Event("example", { bubbles: true }),
        );
        assert.equal(listener.mock.callCount(), 0);
      }
    });
  }

  it("retires hovered token nodes instead of moving DOM-bound interactions to unrelated text", (testContext) => {
    const line = build("abcd efgh"),
      fresh = build("wxyz 1234");
    const before = line.element.innerHTML;
    testContext.mock.method(line.element, "matches", () => true);
    assert.equal(line.retarget(fresh.props), false);
    assert.equal(line.element.innerHTML, before);
  });
  for (const text of [
    'const value = "<img src=x onerror=alert(1)> & \\"";',
    "const value = '\r\t😀אבג e\u0301';",
    "const value = '\ud800\udfff\ud800X\udfff\u0001\u000b\u000c';",
    "const value = '\0';",
    "const value = 'fold'\u2026",
  ]) {
    it(`preserves text and scope structure for ${JSON.stringify(text)}`, () => {
      const fast = build(text),
        pooled = build(text);
      pooled.element.replaceChildren();
      pooled.unpooledContents = false;
      pooled.appendPooledContents();
      assert.equal(fast.element.textContent, pooled.element.textContent);
      assert.equal(
        fast.textNodes.map((node) => node.data).join(""),
        pooled.textNodes.map((node) => node.data).join(""),
      );
      assert.deepEqual(
        [...fast.element.querySelectorAll("span")].map((node) => node.className),
        [...pooled.element.querySelectorAll("span")].map((node) => node.className),
      );
      assert.equal(fast.element.querySelector("img,script,[onerror]"), null);
      assert.equal(fast.unpooledContents, !text.includes("\0"));
    });
  }
  it("keeps the node pool bounded when token markup bypasses it", () => {
    const component = build("const value = 123;");
    const pool = component.props.nodePool;
    component.destroy();
    components.pop();
    assert.equal(pool.textNodes.length, 0);
    assert.equal(pool.elementsByType.SPAN, undefined);
    assert.equal(pool.elementsByType.DIV[0][0].childNodes.length, 0);
  });

  it("returns a retired shell to the pool only once", () => {
    const component = build("const value = 123;");
    component.destroy();
    component.destroy();
    assert.equal(component.props.nodePool.elementsByType.DIV[0].length, 1);
  });

  it("escapes scope classes and follows changed class mappings when rebuilding markup", () => {
    const component = build("const value = 123;");
    const unsafe = 'syntax--keyword" data-injected="yes';
    component.props.displayLayer.classNameForTag = () => unsafe;
    component.appendPlannedContents();
    assert.equal(component.element.querySelector("[data-injected]"), null);
    assert.equal(component.element.querySelector("span[class]").className, unsafe);
    component.props.displayLayer.classNameForTag = () => "syntax--changed";
    component.appendPlannedContents();
    assert.equal(component.element.querySelector("span[class]").className, "syntax--changed");
    assert.equal(component.element.textContent, "const value = 123;");
  });

  it("collects HTML text nodes only when a measurement first requests them", (testContext) => {
    const walk = testContext.mock.method(document, "createTreeWalker");
    const component = build("const value = 123;");
    assert.equal(walk.mock.callCount(), 0);
    const nodes = component.textNodes;
    assert.equal(nodes.map((node) => node.data).join(""), "const value = 123;");
    assert.equal(walk.mock.callCount(), 1);
    assert.equal(component.textNodes, nodes);
    assert.equal(walk.mock.callCount(), 1);
  });

  it("keeps an exposed text-node array current through HTML and decorated rebuilds", () => {
    const component = build("const value = 123;");
    const nodes = component.textNodes;
    const originalNodes = [...nodes];
    // Inline styles require a full rebuild even when a class-only change
    // could retain the surrounding syntax nodes.
    component.update({
      screenRow: 0,
      textDecorations: [{ column: 0, className: "marked", style: { color: "red" } }, { column: 2 }],
    });
    assert.equal(component.textNodes, nodes);
    assert.equal(
      nodes.every((node) => component.element.contains(node)),
      true,
    );
    assert.equal(
      originalNodes.some((node) => nodes.includes(node)),
      false,
    );
    component.update({ screenRow: 0, textDecorations: [] });
    assert.equal(component.textNodes, nodes);
    assert.equal(nodes.map((node) => node.data).join(""), "const value = 123;");
    assert.equal(
      nodes.every((node) => component.element.contains(node)),
      true,
    );
  });

  it("retains a caller-supplied text-node array when rebuilding HTML", () => {
    const component = build("const value = 123;");
    const nodes = [];
    component.textNodes = nodes;
    component.appendPlannedContents();
    assert.equal(component.textNodes, nodes);
    assert.equal(nodes.map((node) => node.data).join(""), "const value = 123;");
  });
  it("preserves deeply nested scopes beyond the HTML parser depth limit", () => {
    const component = build("x", [...new Array(600).fill(-1), 1, ...new Array(600).fill(-2)]);
    assert.equal(component.unpooledContents, false);
    let node = component.textNodes[0],
      depth = 0;
    while (node.parentElement !== component.element) {
      node = node.parentElement;
      depth++;
    }
    assert.equal(depth, 601);
    assert.equal(component.element.textContent, "x");
  });
  it("switches safely between token markup and styled text decorations", () => {
    const component = build("const value = 123;");
    const update = (textDecorations) => component.update({ screenRow: 0, textDecorations });
    update([{ column: 0, className: "marked", style: { color: "red" } }, { column: 2 }]);
    assert.equal(component.unpooledContents, false);
    assert.equal(component.element.querySelector(".marked").textContent, "co");
    assert.equal(component.element.querySelector(".marked").style.color, "red");
    update([]);
    assert.equal(component.unpooledContents, true);
    assert.equal(component.element.querySelector(".marked"), null);
    assert.equal(component.element.textContent, "const value = 123;");
  });

  for (const pooled of [false, true]) {
    it(`applies foreground shaping boundaries on ${pooled ? "pooled" : "HTML"} text`, () => {
      const text = "left#{id}";
      const tags = [-1, -3, 5, -4, -5, 4, -6, -2];
      const component = build(text, tags);
      if (pooled) {
        component.element.replaceChildren();
        component.unpooledContents = false;
        component.appendPooledContents();
      }
      document.body.appendChild(component.element);

      const nodes = component.textNodes;
      const [left, right] = nodes;
      left.parentElement.style.color = "green";
      right.parentElement.style.color = "red";
      component.props.horizontalPixelPositionsByScreenLineId.set(
        component.props.screenLine.id,
        new Map(),
      );
      component.applyShapingBoundaries(component.readShapingBoundaries(new Map()));

      const marker = component.element.querySelector('[aria-hidden="true"]');
      assert.equal(marker.style.verticalAlign, "0px");
      assert.equal(component.element.textContent, text);
      assert.equal(component.textNodes, nodes);
      assert.notEqual(nodes[0], left);
      assert.notEqual(nodes[1], right);
      assert.equal(
        component.props.horizontalPixelPositionsByScreenLineId.has(component.props.screenLine.id),
        false,
      );

      if (pooled) {
        const pool = component.props.nodePool;
        component.destroy();
        assert.ok(!pool.elementsByType.SPAN.flat().includes(marker));
      } else {
        nodes[1].parentElement.style.color = "green";
        component.applyShapingBoundaries(component.readShapingBoundaries(new Map()));
        assert.equal(component.element.querySelector("[aria-hidden]"), null);
        assert.equal(component.element.textContent, text);
      }
    });
  }

  it("checks only possible foreground joins while retaining decorated and previously shaped lines", () => {
    const tags = [-1, -3, 2, -4, -5, 2, -6, -2];
    function queued(line) {
      const updates = new Set();
      line.props.shapingUpdates = updates;
      line.queueShapingUpdate();
      return updates.has(line);
    }
    assert.equal(queued(build("a bc", tags)), false);
    assert.equal(queued(build("ab c", tags)), false);
    assert.equal(queued(build("a界bc", tags)), false);
    assert.equal(queued(build("a=>b", tags)), true);
    assert.equal(queued(build("abcd", [4], [{ column: 2, className: "marked" }])), true);
    assert.equal(
      queued(build("ab c", tags, [{ column: 0, className: "marked" }, { column: 2 }])),
      false,
    );
    assert.equal(queued(build("ab c", tags, [{ column: 1, className: "marked" }])), true);
    assert.equal(queued(build("a=>b", tags, [{ column: 0, className: "marked" }])), true);

    const line = build("a=>b", tags);
    document.body.append(line.element);
    const [left, right] = line.textNodes;
    line.applyShapingBoundaries([{ left, right }]);
    assert.ok(line.shapingBoundaries);
    const next = build("a bc", tags);
    const updates = new Set();
    assert.ok(
      line.retarget({ ...line.props, screenLine: next.props.screenLine, shapingUpdates: updates }),
    );
    assert.ok(updates.has(line));
    line.applyShapingBoundaries(line.readShapingBoundaries(new Map()));
    assert.equal(line.element.querySelector("[aria-hidden]"), null);
  });

  it("keeps unaffected shaping boundaries when a neighboring color changes", () => {
    const line = build("#{[", [-1, -3, 1, -4, -5, 1, -6, -3, 1, -4, -2]);
    document.body.appendChild(line.element);
    const [left, middle, right] = line.textNodes;
    left.parentElement.style.color = "green";
    middle.parentElement.style.color = "red";
    right.parentElement.style.color = "green";
    const apply = () => line.applyShapingBoundaries(line.readShapingBoundaries(new Map()));
    apply();
    const [removed, retained] = line.element.querySelectorAll("[aria-hidden]");
    assert.notEqual(retained, undefined);
    const [, originalMiddle, originalRight] = line.textNodes;

    line.textNodes[0].parentElement.style.color = "red";
    apply();
    assert.equal(removed.isConnected, false);
    assert.equal(line.element.querySelector("[aria-hidden]"), retained);
    assert.notEqual(line.textNodes[1], originalMiddle);
    assert.equal(line.textNodes[2], originalRight);

    const [, newMiddle] = line.textNodes;
    apply();
    assert.equal(line.textNodes[1], newMiddle);
    assert.equal(line.element.textContent, "#{[");
  });

  it("keeps the following syntax spans and their shaping markers when a label splits a text run", () => {
    const text = " values[0];";
    const tags = [-1, 7, -3, 1, -4, -5, 1, -6, -3, 1, -4, -5, 1, -6, -2];
    const line = build(text, tags);
    const fixture = document.createElement("div");
    const style = document.createElement("style");
    fixture.className = "shaping-siblings-fixture";
    style.textContent = `
      .shaping-siblings-fixture .syntax--source,
      .shaping-siblings-fixture .syntax--keyword { color: green; }
      .shaping-siblings-fixture .syntax--string { color: red; }
    `;
    fixture.append(style, line.element);
    document.body.appendChild(fixture);
    const shape = (row) => row.applyShapingBoundaries(row.readShapingBoundaries(new Map()));
    try {
      shape(line);
      const spans = [...line.element.querySelector(".syntax--source").children];
      const suffix = line.textNodes.slice(-4);
      const markers = [...line.element.querySelectorAll("[aria-hidden]")];
      assert.equal(spans.length, 4);
      assert.equal(markers.length, 3);
      for (const textDecorations of [
        [{ column: 1, className: "syntax--keyword" }, { column: 7 }],
        [{ column: 0, className: "first" }, { column: 3, className: "second" }, { column: 6 }],
        [{ column: 2, className: "nested" }, { column: 7 }],
        [],
      ]) {
        line.update({ screenRow: 0, textDecorations });
        shape(line);
        const fresh = build(text, tags, textDecorations);
        fixture.appendChild(fresh.element);
        shape(fresh);
        assert.equal(line.element.innerHTML, fresh.element.innerHTML);
        assert.ok(
          spans.every((span) => span.isConnected),
          "retains following syntax",
        );
        assert.ok(
          suffix.every((node) => node.isConnected),
          "retains measured text",
        );
        assert.ok(
          markers.every((marker) => marker.isConnected),
          "retains shaping boundaries",
        );
        assert.equal(line.textNodes.map((node) => node.data).join(""), text);
      }
    } finally {
      fixture.remove();
    }
  });

  it("updates a custom property through the DOM and validates ownership before reuse", () => {
    const text = " values[0]";
    const tags = [-1, 7, -3, 1, -4, -5, 1, -6, -3, 1, -4, -2];
    const hint = (name, value) => ({ column: 0, className: "hint", style: { [name]: value } });
    const value = '": List<str> </span><b data-extra>bad</b>"';
    const line = build(text, tags, [hint("--message", value), { column: 1 }]);
    const sibling = line.element.querySelector(".syntax--string");
    const label = line.element.querySelector(".hint");
    const nodes = line.textNodes;
    assert.equal(label.style.getPropertyValue("--message"), value);
    assert.equal(line.element.querySelector("[data-extra]"), null);
    for (const textDecorations of [
      [hint("--message", '": bool"'), { column: 1 }],
      [hint("--after", value), { column: 1, className: "name" }, { column: 7 }],
      [{ column: 0, className: "hint" }, { column: 1 }],
      [hint("--message", value), { column: 1 }],
    ]) {
      line.update({ screenRow: 0, textDecorations });
      const fresh = build(text, tags, textDecorations);
      assert.equal(line.element.innerHTML, fresh.element.innerHTML);
      assert.ok(label === line.element.querySelector(".hint"), "retains hint span");
      assert.ok(sibling === line.element.querySelector(".syntax--string"), "retains number");
      assert.ok(nodes === line.textNodes, "retains the exposed text array");
      assert.equal(nodes.map((node) => node.data).join(""), text);
    }
    label.style.setProperty("--message", '"replacement"', "important");
    line.update({ screenRow: 0, textDecorations: [hint("--message", '": int"'), { column: 1 }] });
    assert.ok(label !== line.element.querySelector(".hint"), "rejects a modified style");
    assert.equal(
      line.element.querySelector(".hint").style.getPropertyValue("--message"),
      '": int"',
    );
  });

  it("retargets rows with shaping boundaries as the scope tree changes", () => {
    const tags = [-1, -3, 5, -4, -5, 4, -6, 1, -3, 1, -4, -5, 3, -6, -2];
    const line = build("left#{id} #{x}", tags);
    const next = build("next#{id} #{x}", tags);
    const changed = build("next#{id} #{x}", [-1, -3, 5, -4, -5, 4, -6, 1, -3, 4, -4, -2]);
    const fixture = document.createElement("div");
    const style = document.createElement("style");
    fixture.className = "shaping-retarget-fixture";
    style.textContent = `
      .shaping-retarget-fixture .syntax--keyword { color: green; }
      .shaping-retarget-fixture .syntax--string { color: red; }
    `;
    fixture.append(style, line.element);
    document.body.appendChild(fixture);
    try {
      line.applyShapingBoundaries(line.readShapingBoundaries(new Map()));
      const [retained, obsolete] = line.element.querySelectorAll("[aria-hidden]");
      assert.notEqual(obsolete, undefined);
      assert.equal(line.retarget({ ...line.props, screenLine: next.props.screenLine }), true);
      assert.equal(line.element.querySelector("[aria-hidden]"), retained);
      assert.equal(line.retarget({ ...line.props, screenLine: changed.props.screenLine }), true);
      line.applyShapingBoundaries(line.readShapingBoundaries(new Map()));
      assert.deepEqual([...line.element.querySelectorAll("[aria-hidden]")], [retained]);
      assert.equal(obsolete.isConnected, false);
      assert.equal(line.textNodes.map((node) => node.data).join(""), "next#{id} #{x}");
    } finally {
      fixture.remove();
    }
  });

  describe("class-only decoration markup", () => {
    const text = "const value = '😀<&\r';";
    const cases = [
      {
        name: "inside one token",
        decorations: [{ column: 1, className: "marked" }, { column: 3 }],
      },
      {
        name: "across nested scope boundaries",
        decorations: [{ column: 0, className: "marked outer" }, { column: 7 }],
      },
      {
        name: "at token boundaries",
        decorations: [
          { column: 4, className: "marked" },
          { column: 5 },
          { column: 6, className: "second" },
        ],
      },
      {
        name: "escaped classes",
        decorations: [{ column: 0, className: 'marked" data-injected="yes <&' }, { column: 2 }],
      },
      { name: "at end of line", decorations: [{ column: text.length, className: "marked" }] },
      {
        name: "empty class transitions",
        decorations: [{ column: 0 }, { column: 2, className: "" }, { column: 6 }],
      },
    ];
    function compare(fast, pooled) {
      pooled.element.replaceChildren();
      pooled.unpooledContents = false;
      pooled.appendPooledContents();
      assert.equal(fast.element.innerHTML, pooled.element.innerHTML);
      assert.equal(
        fast.textNodes.map((node) => node.data).join(""),
        pooled.textNodes.map((node) => node.data).join(""),
      );
      assert.equal(fast.element.querySelector("[data-injected],script,img"), null);
    }
    for (const { name, decorations } of cases) {
      it("matches pooled scope and decoration ancestry " + name, () => {
        const fast = build(text, undefined, decorations);
        compare(fast, build(text, undefined, decorations));
        assert.equal(fast.unpooledContents, true);
      });
    }
    it("preserves root-level empty-line and fold measurement placeholders", () => {
      for (const [line, tags] of [
        ["", [-1, -3, 0, -4, -5, 0, -6, -2]],
        ["const value…", undefined],
      ]) {
        const decorations = [{ column: 0, className: "marked" }];
        const fast = build(line, tags, decorations);
        compare(fast, build(line, tags, decorations));
        assert.equal(fast.unpooledContents, true);
      }
    });
    it("retains empty decorated Text nodes by falling back for duplicate boundaries", () => {
      const decorations = [
        { column: 0, className: "first" },
        { column: 0, className: "second" },
        { column: 4 },
      ];
      const component = build(text, undefined, decorations);
      assert.equal(component.unpooledContents, false);
      assert.equal(component.element.querySelector(".first").firstChild.nodeType, Node.TEXT_NODE);
      assert.equal(component.element.querySelector(".first").firstChild.data, "");
      compare(component, build(text, undefined, decorations));
    });
    it("keeps arbitrary styles and custom properties on the existing pooled path", () => {
      const decorations = [
        { column: 0, className: "marked" },
        { column: 2, style: { "--value": "red", fontWeight: "bold" } },
        { column: 7 },
      ];
      const fast = build(text, undefined, decorations);
      assert.equal(fast.unpooledContents, false);
      compare(fast, build(text, undefined, decorations));
      assert.equal(fast.element.querySelector("[style]").style.getPropertyValue("--value"), "red");
    });
    it("preserves NUL in decoration classes on the existing DOM path", () => {
      const className = "marked\0tail";
      const decorations = [{ column: 0, className }, { column: 2 }];
      const component = build(text, undefined, decorations);
      assert.equal(component.unpooledContents, false);
      compare(component, build(text, undefined, decorations));
      const decorated = [...component.element.querySelectorAll("span")].find((node) =>
        node.className.includes("marked"),
      );
      assert.equal(decorated.className, className);
    });
    it("switches between class-only HTML and styled DOM without retaining old nodes", () => {
      const component = build(text, undefined, [{ column: 0, className: "first" }]);
      const nodes = component.textNodes;
      component.update({ screenRow: 0, textDecorations: [{ column: 0, style: { color: "red" } }] });
      assert.equal(component.unpooledContents, false);
      assert.equal(component.textNodes, nodes);
      component.update({
        screenRow: 0,
        textDecorations: [{ column: 0, className: "second" }, { column: 3 }],
      });
      assert.equal(component.unpooledContents, true);
      assert.equal(component.textNodes, nodes);
      assert.equal(component.element.querySelector(".first,[style]"), null);
      assert.equal(
        nodes.every((node) => component.element.contains(node)),
        true,
      );
      assert.equal(nodes.map((node) => node.data).join(""), text);
    });
    it("releases HTML decoration descendants rather than adding them to the node pool", () => {
      const component = build(text, undefined, [{ column: 0, className: "marked" }]);
      const pool = component.props.nodePool;
      component.destroy();
      components.pop();
      assert.deepEqual(pool.textNodes, []);
      assert.equal(pool.elementsByType.SPAN, undefined);
      assert.equal(pool.elementsByType.DIV[0][0].childNodes.length, 0);
    });
  });
});
