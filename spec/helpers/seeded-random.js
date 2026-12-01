const xorshift32 = require("../../src/xorshift32");

module.exports = function createRandom(seed) {
  // Spread adjacent fuzz seeds across the generator's range before the first draw.
  let state = Math.imul(seed, 0x9e3779b1) >>> 0 || 1;
  const sample = () => {
    state = xorshift32(state);
    return state / 0x100000000;
  };
  const random = (limit) => Math.floor(sample() * limit);
  random.intBetween = (min, max) => min + random(max - min + 1);
  random.floatBetween = (min, max) => min + sample() * (max - min);
  return random;
};
