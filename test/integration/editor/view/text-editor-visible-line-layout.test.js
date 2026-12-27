const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { useEditorComponents, lineNodeForScreenRow } = require("../../../helpers/editor-component");

describe("visible line layout", () => {
  const { buildComponent } = useEditorComponents();

  it("reports measured, rendered text even when the scroll geometry stays the same", async () => {
    const { editor, element, component } = buildComponent({ text: "alpha\nbeta", height: 150 });
    const events = [];
    const subscription = element.onDidLayoutVisibleLines((snapshot) => {
      events.push({ snapshot, text: lineNodeForScreenRow(component, 0).textContent });
    });
    editor.setText("gamma\nbeta");
    await element.getNextUpdatePromise();
    const { snapshot, text } = events.at(-1);
    assert.ok(Object.isFrozen(snapshot));
    assert.equal(text, "gamma");
    assert.deepEqual(snapshot, {
      firstScreenRow: 0,
      lastScreenRow: 1,
      scrollTop: 0,
      scrollLeft: 0,
    });
    const count = events.length;
    subscription.dispose();
    component.updateSync();
    assert.equal(events.length, count);
  });

  it("reports both axes once after moving retained tiles", () => {
    const { element, component } = buildComponent({
      text: ("abcdefghij".repeat(12) + "\n").repeat(100),
      height: 100,
      width: 200,
    });
    component.updateSync();
    const events = [];
    element.onDidLayoutVisibleLines((snapshot) => {
      events.push(snapshot);
      assert.equal(component.refs.content.style.transform, "translate(-4px, -6px)");
    });
    component.setScrollTop(6);
    component.setScrollLeft(4);
    assert.equal(events.length, 0);
    assert.equal(component.updateScrollAnimationFrame({ horizontal: true, vertical: true }), true);
    assert.deepEqual(events, [
      {
        firstScreenRow: element.getFirstVisibleScreenRow(),
        lastScreenRow: element.getLastVisibleScreenRow(),
        scrollTop: 6,
        scrollLeft: 4,
      },
    ]);
  });

  it("skips hidden, blink-only and reentrant updates and resumes on reveal", () => {
    const { component, element } = buildComponent({ height: 100 });
    let calls = 0;
    element.onDidLayoutVisibleLines(() => {
      if (++calls === 1) component.updateSync();
    });
    component.updateSync();
    assert.equal(calls, 1);
    component.nextUpdateOnlyBlinksCursors = true;
    component.updateSync({ useScheduler: true });
    assert.equal(calls, 1);
    element.style.display = "none";
    component.didHide();
    component.updateSync();
    assert.equal(calls, 1);
    element.style.removeProperty("display");
    component.didShow();
    assert.equal(calls, 2);
  });
});
