const xorshift32 = require("../../src/base/xorshift32");

function seed() {
  const value = process.env.LUMINE_TEST_SEED ?? process.env.LUMINE_SPEC_SEED;
  if (value === undefined) return 0x5eed1234;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error("Invalid test seed " + value);
  return Number(value);
}

module.exports = function createRandom(initial = seed()) {
  // Spread adjacent fuzz seeds across the generator's range before the first draw.
  let state = Math.imul(initial, 0x9e3779b1) >>> 0 || 1;
  const sample = () => {
    state = xorshift32(state);
    return state / 0x100000000;
  };
  const random = (limit) => Math.floor(sample() * limit);
  random.intBetween = (min, max) => min + random(max - min + 1);
  random.floatBetween = (min, max) => min + sample() * (max - min);
  return random;
};
module.exports.seed = seed;
