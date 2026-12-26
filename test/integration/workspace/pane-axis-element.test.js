const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const PaneAxis = require("../../../src/workspace/panes/pane-axis");
const PaneContainer = require("../../../src/workspace/panes/pane-container");
const Pane = require("../../../src/workspace/panes/pane");

const buildPane = () =>
  new Pane({
    applicationDelegate: lumine.applicationDelegate,
    config: lumine.config,
    deserializerManager: lumine.deserializers,
    notificationManager: lumine.notifications,
    viewRegistry: lumine.views,
  });

describe("PaneAxisElement", () => {
  it("correctly subscribes and unsubscribes to the underlying model events on attach/detach", function () {
    const container = new PaneContainer({
      config: lumine.config,
      applicationDelegate: lumine.applicationDelegate,
      viewRegistry: lumine.views,
    });
    const axis = new PaneAxis({}, lumine.views);
    axis.setContainer(container);
    const axisElement = axis.getElement();

    const panes = [buildPane(), buildPane(), buildPane()];

    globalThis.attachToDOM(axisElement);
    axis.addChild(panes[0]);
    assert.equal(axisElement.children[0], panes[0].getElement());

    axisElement.remove();
    axis.addChild(panes[1]);
    assert.equal(axisElement.children[2], undefined);

    globalThis.attachToDOM(axisElement);
    assert.equal(axisElement.children[2], panes[1].getElement());

    axis.addChild(panes[2]);
    assert.equal(axisElement.children[4], panes[2].getElement());
  });
});
