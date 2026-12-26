const { afterEach } = require("node:test");
const etch = require("@lumine-code/etch");

module.exports = function useSelectList() {
  let view, host;
  function build(props) {
    view = lumine.workspace.buildSelectList(props);
    return view;
  }
  function create(props) {
    build(props);
    view.getElement();
    return view;
  }
  function addHost(options = {}) {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    host = lumine.workspace.addSelectList(view, options);
    return host;
  }
  function listElement() {
    return view.getElement();
  }

  function find(selector) {
    return listElement().querySelector(selector);
  }

  function textItems(props = {}) {
    return create({
      items: ["one", "two", "three"],
      renderItem: (item) => {
        const li = document.createElement("li");
        li.textContent = item;
        return li;
      },
      ...props,
    });
  }

  function listTexts() {
    return Array.from(listElement().querySelectorAll("li"), (li) => li.textContent);
  }

  async function nextUpdate() {
    const ranking = view?.queryWork?.promise;
    await etch.getScheduler().getNextUpdatePromise();
    await ranking;
  }
  async function destroyHost() {
    const current = host;
    host = null;
    await current?.destroy();
  }
  async function destroyView() {
    const current = view;
    view = null;
    await current?.destroy();
  }
  afterEach(async () => {
    try {
      await destroyHost();
    } finally {
      await destroyView();
    }
  });
  return {
    create,
    textItems,
    addHost,
    listElement,
    find,
    listTexts,
    nextUpdate,
    destroyHost,
    destroyView,
    get host() {
      return host;
    },
    get view() {
      return view;
    },
    build,
  };
};
