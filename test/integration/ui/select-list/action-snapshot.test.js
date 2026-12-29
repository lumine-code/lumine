"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

async function actionHost(t) {
  globalThis.attachToDOM(lumine.workspace.getElement());
  let detail;
  const command = "spec:choose-row";
  const values = Array.from({ length: 8100 }, (_, i) => ({ id: i, title: "sample" + i }));
  const host = lumine.workspace.addSelectList(
    {
      items: values,
      getItemId: (item) => item.id,
      search: { getFilterText: (item) => item.title },
      renderItem: (item) => ({ primary: item.title }),
      commands: {
        [command]: {
          description: "Run the selected test action.",
          didDispatch(event) {
            detail = event.detail;
          },
        },
      },
      actions: [
        { command, context: "item", disposition: "stay", primary: true, dispatch: "local" },
      ],
    },
    { crumb: "Files" },
  );
  t.after(() => host.destroy());
  await host.show();
  const list = host.getModel();
  const records = list.model._records;
  const map = t.mock.fn(records.map);
  records.map = map;
  t.after(() => {
    delete records.map;
  });
  return { host, list, command, values, map, detail: () => detail };
}

test("does not copy the full source while dispatching a row action", async (t) => {
  const { list, command, values, map, detail } = await actionHost(t);
  const completed = await list.runAction(command);
  assert.equal(completed.status, "success");
  assert.ok(detail().item === values[0], "The command received a different item");
  assert.equal(map.mock.callCount(), 0, "row dispatch materialized items");
  const refreshed = { id: 0, title: "fresh" };
  await list.setItems([refreshed]);
  assert.equal(map.mock.callCount(), 0);
  assert.equal(detail().items.length, values.length);
  assert.ok(detail().items[0] === values[0], "Lost the items captured at invocation");
  assert.ok(detail().items === completed.context.items, "The result copied the snapshot again");
  assert.ok(Object.isFrozen(detail().items));
  assert.equal(map.mock.callCount(), 1);
  detail().items = ["custom"];
  assert.deepEqual(detail().items, ["custom"]);
  assert.ok(
    completed.context.items[0] === values[0],
    "Mutating event.detail changed the frozen action",
  );
  assert.deepEqual(list.dialogActions.snapshot(detail()).items, ["custom"]);
});

test("does not copy the original source for the action picker and revalidates the live row", async (t) => {
  const { host, list, command, values, map, detail } = await actionHost(t);
  assert.ok(await host.showActions());
  assert.equal(map.mock.callCount(), 0, "opening actions materialized items");
  const fresh = { id: 0, title: "fresh" };
  await list.setItems([fresh]);
  const actions = lumine.workspace
    .getModalPanels()
    .find((p) => p.isVisible())
    .getItem();
  await lumine.commands.dispatch(actions.getElement(), command);
  assert.ok(detail()?.item === fresh, "The command used a superseded item");
  assert.equal(map.mock.callCount(), 0, "validating a newer generation materialized old items");
  assert.ok(detail().items[0] === values[0], "The picker lost its original snapshot");
  assert.equal(map.mock.callCount(), 1);
});
