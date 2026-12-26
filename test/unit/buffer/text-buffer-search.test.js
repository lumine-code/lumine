const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("@lumine-code/fs-plus");
const createRandom = require("../../../spec/helpers/seeded-random");
const Point = require("../../../src/text/point");
const Range = require("../../../src/text/range");
const {
  buildRandomLines,
  getRandomBufferRange,
} = require("../../../spec/text-buffer-helpers/random");
const { createBuffer } = require("../../helpers/text-buffer");

describe("TextBuffer", () => {
  let buffer;
  const sample = fs.readFileSync(require.resolve("../../../spec/fixtures/sample.js"), "utf8");
  describe("::scan(regex, fn)", function () {
    beforeEach((t) => {
      buffer = createBuffer(t, sample);
    });

    it("calls the given function with the information about each match", function () {
      const matches = [];
      buffer.scan(/current/g, (match) => matches.push(match));
      assert.equal(matches.length, 5);

      assert.equal(matches[0].matchText, "current");
      assert.deepEqual(matches[0].range.serialize(), [
        [3, 31],
        [3, 38],
      ]);
      assert.equal(
        matches[0].lineText,
        "    var pivot = items.shift(), current, left = [], right = [];",
      );
      assert.equal(matches[0].lineTextOffset, 0);
      assert.equal(matches[0].leadingContextLines.length, 0);
      assert.equal(matches[0].trailingContextLines.length, 0);

      assert.equal(matches[1].matchText, "current");
      assert.deepEqual(matches[1].range.serialize(), [
        [5, 6],
        [5, 13],
      ]);
      assert.equal(matches[1].lineText, "      current = items.shift();");
      assert.equal(matches[1].lineTextOffset, 0);
      assert.equal(matches[1].leadingContextLines.length, 0);
      assert.equal(matches[1].trailingContextLines.length, 0);
    });

    it("calls the given function with the information about each match including context lines", function () {
      const matches = [];
      buffer.scan(
        /current/g,
        { leadingContextLineCount: 1, trailingContextLineCount: 2 },
        (match) => matches.push(match),
      );
      assert.equal(matches.length, 5);

      assert.equal(matches[0].matchText, "current");
      assert.deepEqual(matches[0].range.serialize(), [
        [3, 31],
        [3, 38],
      ]);
      assert.equal(
        matches[0].lineText,
        "    var pivot = items.shift(), current, left = [], right = [];",
      );
      assert.equal(matches[0].lineTextOffset, 0);
      assert.equal(matches[0].leadingContextLines.length, 1);
      assert.equal(matches[0].leadingContextLines[0], "    if (items.length <= 1) return items;");
      assert.equal(matches[0].trailingContextLines.length, 2);
      assert.equal(matches[0].trailingContextLines[0], "    while(items.length > 0) {");
      assert.equal(matches[0].trailingContextLines[1], "      current = items.shift();");

      assert.equal(matches[1].matchText, "current");
      assert.deepEqual(matches[1].range.serialize(), [
        [5, 6],
        [5, 13],
      ]);
      assert.equal(matches[1].lineText, "      current = items.shift();");
      assert.equal(matches[1].lineTextOffset, 0);
      assert.equal(matches[1].leadingContextLines.length, 1);
      assert.equal(matches[1].leadingContextLines[0], "    while(items.length > 0) {");
      assert.equal(matches[1].trailingContextLines.length, 2);
      assert.equal(
        matches[1].trailingContextLines[0],
        "      current < pivot ? left.push(current) : right.push(current);",
      );
      assert.equal(matches[1].trailingContextLines[1], "    }");
    });

    it("includes every occupied row in lineText and starts trailing context after the match", function (t) {
      buffer = createBuffer(t, "before\r\nxx first\r\nsecond yy\r\nafter\r\nlast");
      const matches = [];

      buffer.scan(
        /first\r\nsecond/g,
        { leadingContextLineCount: 1, trailingContextLineCount: 2 },
        (match) => matches.push(match),
      );

      assert.equal(matches.length, 1);
      assert.equal(matches[0].lineText, "xx first\nsecond yy");
      assert.deepEqual(matches[0].leadingContextLines, ["before"]);
      assert.deepEqual(matches[0].trailingContextLines, ["after", "last"]);
    });

    it("does not treat a match ending at column zero as occupying the next row", function (t) {
      buffer = createBuffer(t, "before\nfirst\nsecond\nafter");
      const matches = [];

      buffer.scan(
        /first\n/g,
        { leadingContextLineCount: 1, trailingContextLineCount: 2 },
        (match) => matches.push(match),
      );

      assert.equal(matches.length, 1);
      assert.deepEqual(matches[0].range.serialize(), [
        [1, 0],
        [2, 0],
      ]);
      assert.equal(matches[0].lineText, "first");
      assert.deepEqual(matches[0].leadingContextLines, ["before"]);
      assert.deepEqual(matches[0].trailingContextLines, ["second", "after"]);
    });
  });

  describe("::backwardsScan(regex, fn)", function () {
    beforeEach((t) => {
      buffer = createBuffer(t, sample);
    });

    it("calls the given function with the information about each match in backwards order", function () {
      const matches = [];
      buffer.backwardsScan(/current/g, (match) => matches.push(match));
      assert.equal(matches.length, 5);

      assert.equal(matches[0].matchText, "current");
      assert.deepEqual(matches[0].range.serialize(), [
        [6, 56],
        [6, 63],
      ]);
      assert.equal(
        matches[0].lineText,
        "      current < pivot ? left.push(current) : right.push(current);",
      );
      assert.equal(matches[0].lineTextOffset, 0);
      assert.equal(matches[0].leadingContextLines.length, 0);
      assert.equal(matches[0].trailingContextLines.length, 0);

      assert.equal(matches[1].matchText, "current");
      assert.deepEqual(matches[1].range.serialize(), [
        [6, 34],
        [6, 41],
      ]);
      assert.equal(
        matches[1].lineText,
        "      current < pivot ? left.push(current) : right.push(current);",
      );
      assert.equal(matches[1].lineTextOffset, 0);
      assert.equal(matches[1].leadingContextLines.length, 0);
      assert.equal(matches[1].trailingContextLines.length, 0);
    });
  });

  describe("::scanInRange(range, regex, fn)", function () {
    beforeEach(function (t) {
      buffer = createBuffer(t, sample);
    });

    describe("when given a regex with a ignore case flag", () => {
      it("does a case-insensitive search", function () {
        const matches = [];
        buffer.scanInRange(
          /cuRRent/i,
          [
            [0, 0],
            [12, 0],
          ],
          ({ match, range: _range }) => matches.push(match),
        );
        assert.equal(matches.length, 1);
      });
    });

    describe("when given a regex with no global flag", () => {
      it("calls the iterator with the first match for the given regex in the given range", function () {
        const matches = [];
        const ranges = [];
        buffer.scanInRange(
          /cu(rr)ent/,
          [
            [4, 0],
            [6, 44],
          ],
          function ({ match, range }) {
            matches.push(match);
            ranges.push(range);
          },
        );

        assert.equal(matches.length, 1);
        assert.equal(ranges.length, 1);

        assert.equal(matches[0][0], "current");
        assert.equal(matches[0][1], "rr");
        assert.deepEqual(ranges[0].serialize(), [
          [5, 6],
          [5, 13],
        ]);
      });
    });

    describe("when given a regex with a global flag", () => {
      it("calls the iterator with each match for the given regex in the given range", function () {
        const matches = [];
        const ranges = [];
        buffer.scanInRange(
          /cu(rr)ent/g,
          [
            [4, 0],
            [6, 59],
          ],
          function ({ match, range }) {
            matches.push(match);
            ranges.push(range);
          },
        );

        assert.equal(matches.length, 3);
        assert.equal(ranges.length, 3);

        assert.equal(matches[0][0], "current");
        assert.equal(matches[0][1], "rr");
        assert.deepEqual(ranges[0].serialize(), [
          [5, 6],
          [5, 13],
        ]);

        assert.equal(matches[1][0], "current");
        assert.equal(matches[1][1], "rr");
        assert.deepEqual(ranges[1].serialize(), [
          [6, 6],
          [6, 13],
        ]);

        assert.equal(matches[2][0], "current");
        assert.equal(matches[2][1], "rr");
        assert.deepEqual(ranges[2].serialize(), [
          [6, 34],
          [6, 41],
        ]);
      });
    });

    describe("when the last regex match exceeds the end of the range", function () {
      describe("when the portion of the match within the range also matches the regex", () => {
        it("calls the iterator with the truncated match", function () {
          const matches = [];
          const ranges = [];
          buffer.scanInRange(
            /cu(r*)/g,
            [
              [4, 0],
              [6, 9],
            ],
            function ({ match, range }) {
              matches.push(match);
              ranges.push(range);
            },
          );

          assert.equal(matches.length, 2);
          assert.equal(ranges.length, 2);

          assert.equal(matches[0][0], "curr");
          assert.equal(matches[0][1], "rr");
          assert.deepEqual(ranges[0].serialize(), [
            [5, 6],
            [5, 10],
          ]);

          assert.equal(matches[1][0], "cur");
          assert.equal(matches[1][1], "r");
          assert.deepEqual(ranges[1].serialize(), [
            [6, 6],
            [6, 9],
          ]);
        });
      });

      describe("when the portion of the match within the range does not matches the regex", () => {
        it("does not call the iterator with the truncated match", function () {
          const matches = [];
          const ranges = [];
          buffer.scanInRange(
            /cu(r*)e/g,
            [
              [4, 0],
              [6, 9],
            ],
            function ({ match, range }) {
              matches.push(match);
              ranges.push(range);
            },
          );

          assert.equal(matches.length, 1);
          assert.equal(ranges.length, 1);

          assert.equal(matches[0][0], "curre");
          assert.equal(matches[0][1], "rr");
          assert.deepEqual(ranges[0].serialize(), [
            [5, 6],
            [5, 11],
          ]);
        });
      });
    });

    describe("when the iterator calls the 'replace' control function with a replacement string", function () {
      it("replaces each occurrence of the regex match with the string", function () {
        const ranges = [];
        buffer.scanInRange(
          /cu(rr)ent/g,
          [
            [4, 0],
            [6, 59],
          ],
          function ({ range, replace }) {
            ranges.push(range);
            replace("foo");
          },
        );

        assert.deepEqual(ranges[0].serialize(), [
          [5, 6],
          [5, 13],
        ]);
        assert.deepEqual(ranges[1].serialize(), [
          [6, 6],
          [6, 13],
        ]);
        assert.deepEqual(ranges[2].serialize(), [
          [6, 30],
          [6, 37],
        ]);

        assert.equal(buffer.lineForRow(5), "      foo = items.shift();");
        assert.equal(
          buffer.lineForRow(6),
          "      foo < pivot ? left.push(foo) : right.push(current);",
        );
      });

      it("allows the match to be replaced with the empty string", function () {
        buffer.scanInRange(
          /current/g,
          [
            [4, 0],
            [6, 59],
          ],
          ({ replace }) => replace(""),
        );

        assert.equal(buffer.lineForRow(5), "       = items.shift();");
        assert.equal(buffer.lineForRow(6), "       < pivot ? left.push() : right.push(current);");
      });
    });

    describe("when the iterator calls the 'stop' control function", () => {
      it("stops the traversal", function () {
        const ranges = [];
        buffer.scanInRange(
          /cu(rr)ent/g,
          [
            [4, 0],
            [6, 59],
          ],
          function ({ range, stop }) {
            ranges.push(range);
            if (ranges.length === 2) {
              stop();
            }
          },
        );

        assert.equal(ranges.length, 2);
      });
    });

    it("returns the same results as a regex match on a regular string", function (t) {
      const regexps = [
        /\w+/g, // 1 word
        /\w+\n\s*\w+/g, // 2 words separated by an newline (escape sequence)
        // eslint-disable-next-line no-control-regex -- matches literal control characters on purpose
        RegExp("\\w+\n\\s*\\w+", "g"), // 2 words separated by a newline (literal)
        /\w+\s+\w+/g, // 2 words separated by some whitespace
        /\w+[^\w]+\w+/g, // 2 words separated by anything
        /\w+\n\s*\w+\n\s*\w+/g, // 3 words separated by newlines (escape sequence)
        // eslint-disable-next-line no-control-regex -- matches literal control characters on purpose
        RegExp("\\w+\n\\s*\\w+\n\\s*\\w+", "g"), // 3 words separated by newlines (literal)
        /\w+[^\w]+\w+[^\w]+\w+/g, // 3 words separated by anything
      ];

      const initialSeed = createRandom.seed() >>> 0;
      let matched = 0;
      // Some generated ranges have no matches. Keep comparing empty results
      // too, but bound the search for 20 nonempty examples.
      for (let trial = 0; trial < 500 && matched < 20; trial++) {
        const seed = initialSeed + trial;
        const random = createRandom(seed);
        const text = buildRandomLines(random, 40);
        buffer = createBuffer(t, { text });
        buffer.backwardsScanChunkSize = random.intBetween(100, 1000);

        const range = getRandomBufferRange(random, buffer)
          .union(getRandomBufferRange(random, buffer))
          .union(getRandomBufferRange(random, buffer));
        const regex = regexps[random(regexps.length)];
        const expectedMatches = buffer.getTextInRange(range).match(regex) ?? [];
        if (expectedMatches.length) matched++;
        const message = `LUMINE_TEST_SEED=${seed}, pattern ${regex}`;
        const forwardRanges = [];
        const forwardMatches = [];
        buffer.scanInRange(regex, range, function ({ range, matchText }) {
          forwardRanges.push(range);
          forwardMatches.push(matchText);
        });
        assert.deepEqual(forwardMatches, expectedMatches, message);

        const backwardRanges = [];
        const backwardMatches = [];
        buffer.backwardsScanInRange(regex, range, function ({ range, matchText }) {
          backwardRanges.push(range);
          backwardMatches.push(matchText);
        });
        assert.deepEqual(backwardMatches, expectedMatches.toReversed(), message);
        assert.deepEqual(backwardRanges, forwardRanges.toReversed(), message);
      }
      assert.equal(
        matched,
        20,
        `Insufficient nonempty examples for LUMINE_TEST_SEED=${initialSeed}`,
      );
    });

    it("does not return empty matches at the end of the range", function () {
      const ranges = [];
      buffer.scanInRange(
        /[ ]*/gm,
        [
          [0, 29],
          [1, 2],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [0, 29],
            [0, 29],
          ],
          [
            [1, 0],
            [1, 2],
          ],
        ],
      );

      ranges.length = 0;
      buffer.scanInRange(
        /[ ]*/gm,
        [
          [1, 0],
          [1, 2],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [1, 0],
            [1, 2],
          ],
        ],
      );

      ranges.length = 0;
      buffer.scanInRange(
        /\s*/gm,
        [
          [0, 29],
          [1, 2],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [0, 29],
            [1, 2],
          ],
        ],
      );

      ranges.length = 0;
      buffer.scanInRange(
        /\s*/gm,
        [
          [1, 0],
          [1, 2],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [1, 0],
            [1, 2],
          ],
        ],
      );
    });

    it("allows empty matches at the end of a range, when the range ends at column 0", function () {
      const ranges = [];
      buffer.scanInRange(
        /^[ ]*/gm,
        [
          [9, 0],
          [10, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [9, 0],
            [9, 2],
          ],
          [
            [10, 0],
            [10, 0],
          ],
        ],
      );

      ranges.length = 0;
      buffer.scanInRange(
        /^[ ]*/gm,
        [
          [10, 0],
          [10, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [10, 0],
            [10, 0],
          ],
        ],
      );

      ranges.length = 0;
      buffer.scanInRange(
        /^\s*/gm,
        [
          [9, 0],
          [10, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [9, 0],
            [9, 2],
          ],
          [
            [10, 0],
            [10, 0],
          ],
        ],
      );

      ranges.length = 0;
      buffer.scanInRange(
        /^\s*/gm,
        [
          [10, 0],
          [10, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [10, 0],
            [10, 0],
          ],
        ],
      );

      ranges.length = 0;
      buffer.scanInRange(
        /^\s*/gm,
        [
          [11, 0],
          [12, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [11, 0],
            [11, 2],
          ],
          [
            [12, 0],
            [12, 0],
          ],
        ],
      );
    });

    it("handles multi-line patterns", function () {
      const matchStrings = [];

      // The '\s' character class
      buffer.scan(/{\s+var/, ({ matchText }) => matchStrings.push(matchText));
      assert.deepEqual(matchStrings, ["{\n  var"]);

      // A literal newline character
      matchStrings.length = 0;
      // eslint-disable-next-line no-control-regex, no-regex-spaces -- matches literal control characters on purpose
      buffer.scan(RegExp("{\n  var"), ({ matchText }) => matchStrings.push(matchText));
      assert.deepEqual(matchStrings, ["{\n  var"]);

      // A '\n' escape sequence
      matchStrings.length = 0;
      buffer.scan(/{\n {2}var/, ({ matchText }) => matchStrings.push(matchText));
      assert.deepEqual(matchStrings, ["{\n  var"]);

      // A negated character class in the middle of the pattern
      matchStrings.length = 0;
      buffer.scan(/{[^a] {2}var/, ({ matchText }) => matchStrings.push(matchText));
      assert.deepEqual(matchStrings, ["{\n  var"]);

      // A negated character class at the beginning of the pattern
      matchStrings.length = 0;
      buffer.scan(/[^a] {2}var/, ({ matchText }) => matchStrings.push(matchText));
      assert.deepEqual(matchStrings, ["\n  var"]);
    });
  });

  describe("::find(regex)", () => {
    it("resolves with the first range that matches the given regex", async (t) => {
      buffer = createBuffer(t, "abc\ndefghi");
      const range = await buffer.find(/\wf\w*/);

      assert.deepEqual(range, { start: { row: 1, column: 1 }, end: { row: 1, column: 6 } });
    });
  });

  describe("::findAllSync(regex)", () => {
    it("returns all the ranges that match the given regex", function (t) {
      buffer = createBuffer(t, "abc\ndefghi");
      assert.deepEqual(buffer.findAllSync(/[bf]\w+/), [
        { start: { row: 0, column: 1 }, end: { row: 0, column: 3 } },
        { start: { row: 1, column: 2 }, end: { row: 1, column: 6 } },
      ]);
    });
  });

  describe("searching range-compatible arrays", function () {
    it("restricts synchronous and asynchronous regex searches to the given range", async function (t) {
      buffer = createBuffer(t, "abc def abc");
      const range = [
        [0, 8],
        [0, 11],
      ];
      const expected = { start: { row: 0, column: 8 }, end: { row: 0, column: 11 } };
      assert.deepEqual(buffer.findInRangeSync(/abc/, range), expected);
      assert.deepEqual(buffer.findAllInRangeSync(/abc/g, range), [expected]);
      assert.deepEqual(await buffer.findInRange(/abc/, range), expected);
      assert.deepEqual(await buffer.findAllInRange(/abc/g, range), [expected]);
      assert.equal(buffer.findInRangeSync(/def/, range), null);
      assert.deepEqual(await buffer.findAllInRange(/def/g, range), []);
    });

    it("resolves fuzzy matches within an array of point-compatible positions", async function (t) {
      buffer = createBuffer(t, "ghi def ghi");
      const results = await buffer.findWordsWithSubsequenceInRange("ghi", "", 10, [
        Point(0, 8),
        Point(0, 11),
      ]);
      assert.equal(results.length, 1);
      assert.equal(results[0].word, "ghi");
      assert.equal(results[0].positions.length, 1);
    });
  });

  describe("::findAndMarkAllInRangeSync marker exclusivity", function () {
    for (const options of [
      {},
      { invalidate: "inside" },
      { exclusive: true },
      { invalidate: "inside", exclusive: false },
      { invalidate: "touch", exclusive: false },
    ]) {
      it(`uses consistent reported and indexed exclusivity for ${JSON.stringify(options)}`, function (t) {
        buffer = createBuffer(t, " abc ");
        const layer = buffer.addMarkerLayer();
        const [marker] = buffer.findAndMarkAllInRangeSync(
          layer,
          /abc/g,
          buffer.getRange(),
          options,
        );
        const exclusive = options.exclusive ?? options.invalidate === "inside";
        assert.equal(marker.isExclusive(), exclusive);

        buffer.insert([0, 1], "x");
        assert.deepEqual(marker.getRange(), Range([0, exclusive ? 2 : 1], [0, 5]));
        buffer.insert([0, 5], "y");
        assert.deepEqual(marker.getRange(), Range([0, exclusive ? 2 : 1], [0, exclusive ? 5 : 6]));
      });
    }
  });

  describe("::findAndMarkAllInRangeSync(markerLayer, regex, range, options)", () => {
    it("populates the marker index with the matching ranges", function (t) {
      buffer = createBuffer(t, "abc def\nghi jkl\n");
      const layer = buffer.addMarkerLayer();
      let markers = buffer.findAndMarkAllInRangeSync(
        layer,
        /\w+/g,
        [
          [0, 1],
          [1, 6],
        ],
        { invalidate: "inside" },
      );
      assert.deepEqual(
        markers.map((marker) => marker.getRange().serialize()),
        [
          [
            [0, 1],
            [0, 3],
          ],
          [
            [0, 4],
            [0, 7],
          ],
          [
            [1, 0],
            [1, 3],
          ],
          [
            [1, 4],
            [1, 6],
          ],
        ],
      );
      assert.equal(markers[0].getInvalidationStrategy(), "inside");
      assert.equal(markers[0].isExclusive(), true);

      markers = buffer.findAndMarkAllInRangeSync(
        layer,
        /abc/g,
        [
          [0, 0],
          [1, 0],
        ],
        { invalidate: "touch" },
      );
      assert.deepEqual(
        markers.map((marker) => marker.getRange().serialize()),
        [
          [
            [0, 0],
            [0, 3],
          ],
        ],
      );
      assert.equal(markers[0].getInvalidationStrategy(), "touch");
      assert.equal(markers[0].isExclusive(), false);
    });
  });

  describe("::findWordsWithSubsequence and ::findWordsWithSubsequenceInRange", function () {
    it("resolves with all words matching the given query", async (t) => {
      buffer = createBuffer(t, "banana bandana ban_ana bandaid band bNa\nbanana");
      const results = await buffer.findWordsWithSubsequence("bna", "_", 4);

      const expected = [
        {
          score: 29,
          matchIndices: [0, 1, 2],
          positions: [{ row: 0, column: 36 }],
          word: "bNa",
        },
        {
          score: 16,
          matchIndices: [0, 2, 4],
          positions: [{ row: 0, column: 15 }],
          word: "ban_ana",
        },
        {
          score: 12,
          matchIndices: [0, 2, 3],
          positions: [
            { row: 0, column: 0 },
            { row: 1, column: 0 },
          ],
          word: "banana",
        },
        {
          score: 7,
          matchIndices: [0, 5, 6],
          positions: [{ row: 0, column: 7 }],
          word: "bandana",
        },
      ];
      // JSON serialization doesn't work properly with `SubsequenceMatch`
      // results, so we use another strategy to test deep equality.
      for (var i in results) {
        var result = results[i];
        for (var value = 0; value < result.length; value++) {
          var prop = result[value];
          assert.deepEqual(value, expected[i][prop]);
        }
      }
    });

    it("resolves with all words matching the given query and range", async (t) => {
      const range = { start: { column: 0, row: 0 }, end: { column: 22, row: 0 } };
      buffer = createBuffer(t, "banana bandana ban_ana bandaid band bNa\nbanana");
      const results = await buffer.findWordsWithSubsequenceInRange("bna", "_", 3, range);

      const expected = [
        {
          score: 16,
          matchIndices: [0, 2, 4],
          positions: [{ row: 0, column: 15 }],
          word: "ban_ana",
        },
        {
          score: 12,
          matchIndices: [0, 2, 3],
          positions: [{ row: 0, column: 0 }],
          word: "banana",
        },
        {
          score: 7,
          matchIndices: [0, 5, 6],
          positions: [{ row: 0, column: 7 }],
          word: "bandana",
        },
      ];
      // JSON serialization doesn't work properly with `SubsequenceMatch`
      // results, so we use another strategy to test deep equality.
      for (var i in results) {
        var result = results[i];
        for (var value = 0; value < result.length; value++) {
          var prop = result[value];
          assert.deepEqual(value, expected[i][prop]);
        }
      }
    });
  });

  describe("::backwardsScanInRange(range, regex, fn)", function () {
    beforeEach(function (t) {
      buffer = createBuffer(t, sample);
    });

    describe("when given a regex with no global flag", () => {
      it("calls the iterator with the last match for the given regex in the given range", function () {
        const matches = [];
        const ranges = [];
        buffer.backwardsScanInRange(
          /cu(rr)ent/,
          [
            [4, 0],
            [6, 44],
          ],
          function ({ match, range }) {
            matches.push(match);
            ranges.push(range);
          },
        );

        assert.equal(matches.length, 1);
        assert.equal(ranges.length, 1);

        assert.equal(matches[0][0], "current");
        assert.equal(matches[0][1], "rr");
        assert.deepEqual(ranges[0].serialize(), [
          [6, 34],
          [6, 41],
        ]);
      });
    });

    describe("when given a regex with a global flag", () => {
      it("calls the iterator with each match for the given regex in the given range, starting with the last match", function () {
        const matches = [];
        const ranges = [];
        buffer.backwardsScanInRange(
          /cu(rr)ent/g,
          [
            [4, 0],
            [6, 59],
          ],
          function ({ match, range }) {
            matches.push(match);
            ranges.push(range);
          },
        );

        assert.equal(matches.length, 3);
        assert.equal(ranges.length, 3);

        assert.equal(matches[0][0], "current");
        assert.equal(matches[0][1], "rr");
        assert.deepEqual(ranges[0].serialize(), [
          [6, 34],
          [6, 41],
        ]);

        assert.equal(matches[1][0], "current");
        assert.equal(matches[1][1], "rr");
        assert.deepEqual(ranges[1].serialize(), [
          [6, 6],
          [6, 13],
        ]);

        assert.equal(matches[2][0], "current");
        assert.equal(matches[2][1], "rr");
        assert.deepEqual(ranges[2].serialize(), [
          [5, 6],
          [5, 13],
        ]);
      });
    });

    describe("when the last regex match starts at the beginning of the range", () => {
      it("calls the iterator with the match", function () {
        let matches = [];
        let ranges = [];
        buffer.scanInRange(
          /quick/g,
          [
            [0, 4],
            [2, 0],
          ],
          function ({ match, range }) {
            matches.push(match);
            ranges.push(range);
          },
        );

        assert.equal(matches.length, 1);
        assert.equal(ranges.length, 1);

        assert.equal(matches[0][0], "quick");
        assert.deepEqual(ranges[0].serialize(), [
          [0, 4],
          [0, 9],
        ]);

        matches = [];
        ranges = [];
        buffer.scanInRange(
          /^/,
          [
            [0, 0],
            [2, 0],
          ],
          function ({ match, range }) {
            matches.push(match);
            ranges.push(range);
          },
        );

        assert.equal(matches.length, 1);
        assert.equal(ranges.length, 1);

        assert.equal(matches[0][0], "");
        assert.deepEqual(ranges[0].serialize(), [
          [0, 0],
          [0, 0],
        ]);
      });
    });

    describe("when the first regex match exceeds the end of the range", function () {
      describe("when the portion of the match within the range also matches the regex", () => {
        it("calls the iterator with the truncated match", function () {
          const matches = [];
          const ranges = [];
          buffer.backwardsScanInRange(
            /cu(r*)/g,
            [
              [4, 0],
              [6, 9],
            ],
            function ({ match, range }) {
              matches.push(match);
              ranges.push(range);
            },
          );

          assert.equal(matches.length, 2);
          assert.equal(ranges.length, 2);

          assert.equal(matches[0][0], "cur");
          assert.equal(matches[0][1], "r");
          assert.deepEqual(ranges[0].serialize(), [
            [6, 6],
            [6, 9],
          ]);

          assert.equal(matches[1][0], "curr");
          assert.equal(matches[1][1], "rr");
          assert.deepEqual(ranges[1].serialize(), [
            [5, 6],
            [5, 10],
          ]);
        });
      });

      describe("when the portion of the match within the range does not matches the regex", () => {
        it("does not call the iterator with the truncated match", function () {
          const matches = [];
          const ranges = [];
          buffer.backwardsScanInRange(
            /cu(r*)e/g,
            [
              [4, 0],
              [6, 9],
            ],
            function ({ match, range }) {
              matches.push(match);
              ranges.push(range);
            },
          );

          assert.equal(matches.length, 1);
          assert.equal(ranges.length, 1);

          assert.equal(matches[0][0], "curre");
          assert.equal(matches[0][1], "rr");
          assert.deepEqual(ranges[0].serialize(), [
            [5, 6],
            [5, 11],
          ]);
        });
      });
    });

    describe("when the iterator calls the 'replace' control function with a replacement string", () => {
      it("replaces each occurrence of the regex match with the string", function () {
        const ranges = [];
        buffer.backwardsScanInRange(
          /cu(rr)ent/g,
          [
            [4, 0],
            [6, 59],
          ],
          function ({ range, replace }) {
            ranges.push(range);
            if (!range.start.isEqual([6, 6])) {
              replace("foo");
            }
          },
        );

        assert.deepEqual(ranges[0].serialize(), [
          [6, 34],
          [6, 41],
        ]);
        assert.deepEqual(ranges[1].serialize(), [
          [6, 6],
          [6, 13],
        ]);
        assert.deepEqual(ranges[2].serialize(), [
          [5, 6],
          [5, 13],
        ]);

        assert.equal(buffer.lineForRow(5), "      foo = items.shift();");
        assert.equal(
          buffer.lineForRow(6),
          "      current < pivot ? left.push(foo) : right.push(current);",
        );
      });
    });

    describe("when the iterator calls the 'stop' control function", () => {
      it("stops the traversal", function () {
        const ranges = [];
        buffer.backwardsScanInRange(
          /cu(rr)ent/g,
          [
            [4, 0],
            [6, 59],
          ],
          function ({ range, stop }) {
            ranges.push(range);
            if (ranges.length === 2) {
              stop();
            }
          },
        );

        assert.equal(ranges.length, 2);
        assert.deepEqual(ranges[0].serialize(), [
          [6, 34],
          [6, 41],
        ]);
        assert.deepEqual(ranges[1].serialize(), [
          [6, 6],
          [6, 13],
        ]);
      });
    });

    describe("when called with a random range", () => {
      it("returns the same results as ::scanInRange, but in the opposite order", (t) => {
        const initialSeed = createRandom.seed() >>> 0;
        for (let i = 0; i < 49; i++) {
          // Replacements accumulate, so replay the entire sequence.
          const random = createRandom(initialSeed + i);
          const message = `LUMINE_TEST_SEED=${initialSeed}, trial ${i + 1}`;

          buffer.backwardsScanChunkSize = random.intBetween(1, 80);

          const [startRow, endRow] = [
            random(buffer.getLineCount()),
            random(buffer.getLineCount()),
          ].sort((a, b) => a - b);
          const startColumn = random(buffer.lineForRow(startRow).length);
          const endColumn = random(buffer.lineForRow(endRow).length);
          const range = [
            [startRow, startColumn],
            [endRow, endColumn],
          ];

          const regex = [/\w/g, /\w{2}/g, /\w{3}/g, /.{5}/g][random(4)];

          if (random(2) > 0) {
            const forwardRanges = [];
            const backwardRanges = [];
            const forwardMatches = [];
            const backwardMatches = [];

            buffer.scanInRange(regex, range, function ({ range, matchText }) {
              forwardMatches.push(matchText);
              forwardRanges.push(range);
            });

            buffer.backwardsScanInRange(regex, range, function ({ range, matchText }) {
              backwardMatches.unshift(matchText);
              backwardRanges.unshift(range);
            });

            assert.deepEqual(backwardRanges, forwardRanges, message);
            assert.deepEqual(backwardMatches, forwardMatches, message);
          } else {
            const referenceBuffer = createBuffer(t, { text: buffer.getText() });
            referenceBuffer.scanInRange(regex, range, ({ matchText, replace }) =>
              replace(matchText + "."),
            );

            buffer.backwardsScanInRange(regex, range, ({ matchText, replace }) =>
              replace(matchText + "."),
            );

            assert.equal(buffer.getText(), referenceBuffer.getText(), message);
          }
        }
      });
    });

    it("does not return empty matches at the end of the range", function () {
      const ranges = [];

      buffer.backwardsScanInRange(
        /[ ]*/gm,
        [
          [1, 0],
          [1, 2],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [1, 0],
            [1, 2],
          ],
        ],
      );

      ranges.length = 0;
      buffer.backwardsScanInRange(
        /[ ]*/m,
        [
          [0, 29],
          [1, 2],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [1, 0],
            [1, 2],
          ],
        ],
      );

      ranges.length = 0;
      buffer.backwardsScanInRange(
        /\s*/gm,
        [
          [1, 0],
          [1, 2],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [1, 0],
            [1, 2],
          ],
        ],
      );

      ranges.length = 0;
      buffer.backwardsScanInRange(
        /\s*/m,
        [
          [0, 29],
          [1, 2],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [0, 29],
            [1, 2],
          ],
        ],
      );
    });

    it("allows empty matches at the end of a range, when the range ends at column 0", function () {
      const ranges = [];
      buffer.backwardsScanInRange(
        /^[ ]*/gm,
        [
          [9, 0],
          [10, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [10, 0],
            [10, 0],
          ],
          [
            [9, 0],
            [9, 2],
          ],
        ],
      );

      ranges.length = 0;
      buffer.backwardsScanInRange(
        /^[ ]*/gm,
        [
          [10, 0],
          [10, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [10, 0],
            [10, 0],
          ],
        ],
      );

      ranges.length = 0;
      buffer.backwardsScanInRange(
        /^\s*/gm,
        [
          [9, 0],
          [10, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [10, 0],
            [10, 0],
          ],
          [
            [9, 0],
            [9, 2],
          ],
        ],
      );

      ranges.length = 0;
      buffer.backwardsScanInRange(
        /^\s*/gm,
        [
          [10, 0],
          [10, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.deepEqual(
        ranges.map((range) => range.serialize()),
        [
          [
            [10, 0],
            [10, 0],
          ],
        ],
      );
    });
  });
});
