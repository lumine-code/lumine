const prepareEditor = require("./prepare-editor");

exports.register = (env) => {
  env.beforeEach(() => prepareEditor((object, key, fn) => spyOn(object, key).and.callFake(fn)));
};

jasmine.unspy = function (object, methodName) {
  object[methodName].and.callThrough();
};
