exports.mockLocalStorage = function (mock) {
  const items = new Map();
  const storage = global.localStorage;
  mock.method(storage, "setItem", (key, item) => {
    items.set(String(key), String(item));
  });
  mock.method(storage, "getItem", (key) => items.get(String(key)) ?? null);
  mock.method(storage, "removeItem", (key) => {
    items.delete(String(key));
  });
};
