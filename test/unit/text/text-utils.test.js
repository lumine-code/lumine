const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const textUtils = require("../../../src/text/unicode");

describe("text utilities", () => {
  describe(".hasPairedCharacter(string)", () =>
    it("returns true when the string contains a surrogate pair, variation sequence, or combined character", () => {
      assert.equal(textUtils.hasPairedCharacter("abc"), false);
      assert.equal(textUtils.hasPairedCharacter("a\uD835\uDF97b\uD835\uDF97c"), true);
      assert.equal(textUtils.hasPairedCharacter("\uD835\uDF97"), true);
      assert.equal(textUtils.hasPairedCharacter("\u2714\uFE0E"), true);
      assert.equal(textUtils.hasPairedCharacter("e\u0301"), true);

      assert.equal(textUtils.hasPairedCharacter("\uD835"), false);
      assert.equal(textUtils.hasPairedCharacter("\uDF97"), false);
      assert.equal(textUtils.hasPairedCharacter("\uFE0E"), false);
      assert.equal(textUtils.hasPairedCharacter("\u0301"), false);

      assert.equal(textUtils.hasPairedCharacter("\uFE0E\uFE0E"), false);
      assert.equal(textUtils.hasPairedCharacter("\u0301\u0301"), false);
    }));

  describe(".isPairedCharacter(string, index)", () =>
    it("returns true when the index is the start of a high/low surrogate pair, variation sequence, or combined character", () => {
      assert.equal(textUtils.isPairedCharacter("a\uD835\uDF97b\uD835\uDF97c", 0), false);
      assert.equal(textUtils.isPairedCharacter("a\uD835\uDF97b\uD835\uDF97c", 1), true);
      assert.equal(textUtils.isPairedCharacter("a\uD835\uDF97b\uD835\uDF97c", 2), false);
      assert.equal(textUtils.isPairedCharacter("a\uD835\uDF97b\uD835\uDF97c", 3), false);
      assert.equal(textUtils.isPairedCharacter("a\uD835\uDF97b\uD835\uDF97c", 4), true);
      assert.equal(textUtils.isPairedCharacter("a\uD835\uDF97b\uD835\uDF97c", 5), false);
      assert.equal(textUtils.isPairedCharacter("a\uD835\uDF97b\uD835\uDF97c", 6), false);

      assert.equal(textUtils.isPairedCharacter("a\u2714\uFE0E", 0), false);
      assert.equal(textUtils.isPairedCharacter("a\u2714\uFE0E", 1), true);
      assert.equal(textUtils.isPairedCharacter("a\u2714\uFE0E", 2), false);
      assert.equal(textUtils.isPairedCharacter("a\u2714\uFE0E", 3), false);

      assert.equal(textUtils.isPairedCharacter("\uD835"), false);
      assert.equal(textUtils.isPairedCharacter("\uDF97"), false);
      assert.equal(textUtils.isPairedCharacter("\uFE0E"), false);
      assert.equal(textUtils.isPairedCharacter("\uFE0E"), false);

      assert.equal(textUtils.isPairedCharacter("\uFE0E\uFE0E"), false);

      assert.equal(textUtils.isPairedCharacter("ae\u0301c", 0), false);
      assert.equal(textUtils.isPairedCharacter("ae\u0301c", 1), true);
      assert.equal(textUtils.isPairedCharacter("ae\u0301c", 2), false);
      assert.equal(textUtils.isPairedCharacter("ae\u0301c", 3), false);
      assert.equal(textUtils.isPairedCharacter("ae\u0301c", 4), false);
    }));

  describe(".isDoubleWidthCharacter(character)", () =>
    it("returns true when the character is either japanese, chinese or a full width form", () => {
      assert.equal(textUtils.isDoubleWidthCharacter("我"), true);

      assert.equal(textUtils.isDoubleWidthCharacter("私"), true);

      assert.equal(textUtils.isDoubleWidthCharacter("Ｂ"), true);
      assert.equal(textUtils.isDoubleWidthCharacter("，"), true);
      assert.equal(textUtils.isDoubleWidthCharacter("￠"), true);

      assert.equal(textUtils.isDoubleWidthCharacter("a"), false);
    }));

  describe(".isHalfWidthCharacter(character)", () =>
    it("returns true when the character is an half width form", () => {
      assert.equal(textUtils.isHalfWidthCharacter("ﾊ"), true);
      assert.equal(textUtils.isHalfWidthCharacter("ﾋ"), true);
      assert.equal(textUtils.isHalfWidthCharacter("ﾬ"), true);
      assert.equal(textUtils.isHalfWidthCharacter("￭"), true);

      assert.equal(textUtils.isHalfWidthCharacter("B"), false);
    }));

  describe(".isKoreanCharacter(character)", () =>
    it("returns true when the character is a korean character", () => {
      assert.equal(textUtils.isKoreanCharacter("우"), true);
      assert.equal(textUtils.isKoreanCharacter("가"), true);
      assert.equal(textUtils.isKoreanCharacter("ㅢ"), true);
      assert.equal(textUtils.isKoreanCharacter("ㄼ"), true);

      assert.equal(textUtils.isKoreanCharacter("O"), false);
    }));

  describe(".isWrapBoundary(previousCharacter, character)", () =>
    it("returns true when the character is CJK or when the previous character is a space/tab", () => {
      const anyCharacter = "x";
      assert.equal(textUtils.isWrapBoundary(anyCharacter, "我"), true);
      assert.equal(textUtils.isWrapBoundary(anyCharacter, "私"), true);
      assert.equal(textUtils.isWrapBoundary(anyCharacter, "Ｂ"), true);
      assert.equal(textUtils.isWrapBoundary(anyCharacter, "，"), true);
      assert.equal(textUtils.isWrapBoundary(anyCharacter, "￠"), true);
      assert.equal(textUtils.isWrapBoundary(anyCharacter, "ﾊ"), true);
      assert.equal(textUtils.isWrapBoundary(anyCharacter, "ﾋ"), true);
      assert.equal(textUtils.isWrapBoundary(anyCharacter, "ﾬ"), true);
      assert.equal(textUtils.isWrapBoundary(anyCharacter, "￭"), true);
      assert.equal(textUtils.isWrapBoundary(anyCharacter, "우"), true);
      assert.equal(textUtils.isWrapBoundary(anyCharacter, "가"), true);
      assert.equal(textUtils.isWrapBoundary(anyCharacter, "ㅢ"), true);
      assert.equal(textUtils.isWrapBoundary(anyCharacter, "ㄼ"), true);

      assert.equal(textUtils.isWrapBoundary(" ", "h"), true);
      assert.equal(textUtils.isWrapBoundary("\t", "h"), true);
      assert.equal(textUtils.isWrapBoundary("a", "h"), false);
    }));
});
