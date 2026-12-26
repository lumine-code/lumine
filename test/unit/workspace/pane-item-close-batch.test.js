const { test } = require("node:test");
const assert = require("node:assert/strict");
const { confirmItemsClose } = require("../../../src/workspace/panes/pane-item-close-batch");
const TextBuffer = require("../../../src/buffer/text-buffer");
const TextEditor = require("../../../src/editor/text-editor");

function view(document = {}) {
  return {
    document,
    revision: 1,
    state: "modified",
    getPaneItemDocument() {
      return this.document;
    },
    getPaneItemRevision() {
      return this.revision;
    },
    getFileState() {
      return this.state;
    },
  };
}

function closeBatch(items, remaining, prompt) {
  const workspace = { getPaneItems: () => [...items, ...remaining] };
  const pane = {
    itemAtIndex: (index) => items[index],
    promptToSaveItem: prompt,
    shouldPromptToSaveItem: (item, { lastView }) =>
      lastView && (item.getFileState() !== "unmodified" || item.hasPendingChanges?.()),
  };
  return confirmItemsClose(
    workspace,
    items.map((item) => ({ pane, item })),
    { windowCloseRequested: false },
  );
}

test("close batches index surviving documents once per pass and confirm shared views once", async () => {
  const documents = Array.from({ length: 128 }, (_, index) => ({ index }));
  const items = documents.flatMap((document) => [view(document), view(document)]);
  let reads = 0;
  const remaining = Array.from({ length: 192 }, (_, index) => {
    const document = index === 0 ? documents[0] : {};
    return {
      getPaneItemDocument() {
        reads++;
        return document;
      },
    };
  });
  const prompts = [];
  assert.equal(
    await closeBatch(items, remaining, (item, { lastView }) => {
      prompts.push([item.document, lastView]);
      return true;
    }),
    true,
  );
  assert.deepEqual(
    prompts,
    documents.map((document, index) => [document, index !== 0]),
  );
  assert.ok(reads <= 2 * remaining.length, `Read ${reads} surviving document identities`);
});

test("changes while the user's own close prompt is pending invalidate a discard", async () => {
  const item = view();
  const answer = Promise.withResolvers();
  const closing = closeBatch([item], [], () => answer.promise);
  item.revision++;
  answer.resolve(true);
  assert.equal(await closing, false);
});

test("a second text editor can change the shared buffer while its discard is pending", async (t) => {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  const buffer = new TextBuffer("unsaved");
  const left = new TextEditor({ buffer, autoHeight: false });
  const right = new TextEditor({ buffer, autoHeight: false });
  t.after(() => {
    left.destroy();
    right.destroy();
    TextEditor.setClipboard(clipboard);
  });
  const answer = Promise.withResolvers();
  const closing = closeBatch([left, right], [], () => answer.promise);
  right.getBuffer().append(" changed");
  answer.resolve(true);
  assert.equal(await closing, false);
  assert.equal(left.getText(), "unsaved changed");
});

test("a newly queued edit invalidates an otherwise clean approval", async () => {
  const item = view();
  item.state = "unmodified";
  let pending = false;
  item.hasPendingChanges = () => pending;
  const closed = await closeBatch([item], [], () => {
    pending = true;
    return true;
  });
  assert.equal(closed, false);
});

test("a saved revision is accepted but new changes during another prompt are protected", async () => {
  for (const editAgain of [false, true]) {
    const first = view();
    const second = view();
    const closed = await closeBatch([first, second], [], (item) => {
      if (item === first) {
        first.revision++;
        first.state = "unmodified";
      } else if (editAgain) {
        first.state = "modified";
      }
      return true;
    });
    assert.equal(closed, !editAgain);
  }
});

test("a view that disappears during a later prompt cannot protect the last dirty copy", async () => {
  const first = view();
  const second = view();
  const remaining = [view(first.document)];
  const result = await closeBatch([first, second], remaining, (item, { lastView }) => {
    if (item === first) assert.equal(lastView, false);
    if (item === second) remaining.length = 0;
    return true;
  });
  assert.equal(result, false);
});

test("a previously covered split cannot silently switch to a different document", async () => {
  const first = view();
  const split = view(first.document);
  const second = view();
  const result = await closeBatch([first, split, second], [], (item) => {
    if (item === second) split.document = {};
    return true;
  });
  assert.equal(result, false);
});

test("parallel pane closes cannot each count the other split as a surviving view", async () => {
  const document = {};
  const items = [view(document), view(document)];
  const workspace = { getPaneItems: () => [...items] };
  const closes = items.map((item) => {
    const pane = {
      itemAtIndex: (i) => (i === 0 ? item : undefined),
      promptToSaveItem: (_item, { lastView }) => !lastView,
      shouldPromptToSaveItem: (_item, { lastView }) => lastView,
    };
    return confirmItemsClose(workspace, [{ item, pane }], {}, () => {
      items.splice(items.indexOf(item), 1);
      return true;
    });
  });
  assert.deepEqual(await Promise.all(closes), [true, false]);
  assert.equal(items.length, 1);
});

test("a package revision does not mask a later edit to its file editor", async (t) => {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  const buffer = new TextBuffer("unsaved");
  const editor = new TextEditor({ buffer, autoHeight: false });
  t.after(() => {
    editor.destroy();
    TextEditor.setClipboard(clipboard);
  });
  const wrapper = view();
  wrapper.getFileTextEditor = () => editor;
  const second = view();
  assert.equal(
    await closeBatch([wrapper, second], [], (item) => {
      if (item === second) buffer.append(" during another dialog");
      return true;
    }),
    false,
  );
});

test("leaving the pane while awaiting a previous prompt stops the next save", async () => {
  const items = [view(), view()];
  let prompts = 0;
  const result = await closeBatch(items, [], () => {
    prompts++;
    items.pop();
    return true;
  });
  assert.equal(result, false);
  assert.equal(prompts, 1);
});
