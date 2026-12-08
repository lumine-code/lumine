/** @babel */

function observer(target) {
  target.observed = true;
}

function double(_target, _key, descriptor) {
  return {
    ...descriptor,
    initializer() {
      return descriptor.initializer.call(this) * 2;
    },
  };
}

@observer
class Display {
  @double
  value = 2;
}

module.exports = Display;
