"use strict";

const { isIndependent } = require("./independent");
const { MAX_EXPRESSIONS, MAX_OUTPUT_UNITS, MAX_MARKUP_TOKENS } = require("./limits");

// Count the original worker markup, including repeated uses of a cached
// expression. A hit must not let a document exceed the worker's limits.
function measure(group) {
  group.units = 0;
  group.tokens = 0;
  for (const { svg } of group.runs) {
    group.units += svg.length;
    for (let i = svg.indexOf("<"); i >= 0; i = svg.indexOf("<", i + 1)) group.tokens++;
  }
}

function checkOutput(groups) {
  let units = 0;
  let tokens = 0;
  for (const group of groups) {
    units += group.units;
    tokens += group.tokens;
    if (units > MAX_OUTPUT_UNITS || tokens > MAX_MARKUP_TOKENS)
      throw Object.assign(new RangeError("Rendered math exceeds the output budget."), {
        code: "ERR_MATH_OUTPUT_LIMIT",
      });
  }
}

// Owned by one renderer environment. Only portable SVGs have no dependencies
// on a mounting location, generated IDs, or a persistent session's history.
class BatchCache {
  constructor({ maxUnits = 4 * 1024 * 1024, maxExpressions = MAX_EXPRESSIONS } = {}) {
    this.maxUnits = maxUnits;
    this.maxExpressions = maxExpressions;
    this.entries = new Map();
    this.clear();
  }

  clear() {
    this.entries.clear();
    this.units = 0;
    this.expressions = 0;
  }

  remember(key, group) {
    const units =
      key.length + group.runs.reduce((sum, run) => sum + run.tex.length + run.svg.length, 0);
    if (units > this.maxUnits || group.runs.length > this.maxExpressions) return;

    // Another request can populate this key while this conversion yields.
    this.forget(key);
    while (
      this.units + units > this.maxUnits ||
      this.expressions + group.runs.length > this.maxExpressions
    )
      this.forget(this.entries.keys().next().value);
    group.weight = units;
    this.entries.set(key, group);
    this.units += units;
    this.expressions += group.runs.length;
  }

  forget(key) {
    const old = this.entries.get(key);
    if (!old) return;
    this.entries.delete(key);
    this.units -= old.weight;
    this.expressions -= old.runs.length;
  }

  async render(expressions, request, sanitize, check) {
    const pending = new Map();
    const missing = [];
    const groups = [];

    for (let i = 0; i < expressions.length; i++) {
      const expression = expressions[i];
      // Once TeX can change state, even a familiar symbol such as \gamma
      // could be redefined. Keep that entire suffix together, in order.
      const tail = isIndependent(expression.tex) ? null : expressions.slice(i);
      // A serialized key owns its bytes. Keeping a slice of a Markdown
      // source as a key can retain the entire previous document.
      const key = JSON.stringify(tail ?? expression);
      let group = this.entries.get(key);
      if (group) {
        this.entries.delete(key);
        this.entries.set(key, group);
      } else {
        group = pending.get(key);
        if (!group) {
          group = { start: missing.length, count: tail?.length ?? 1 };
          pending.set(key, group);
          if (tail) missing.push(...tail);
          else missing.push(expression);
        }
      }
      groups.push(group);
      if (tail) break;
    }

    if (missing.length) {
      const raw = await request(missing);
      check();
      if (raw.length !== missing.length) throw new Error("Incomplete math worker result");
      for (const group of pending.values()) {
        group.runs = raw.slice(group.start, group.start + group.count);
        measure(group);
      }
      checkOutput(groups);
      await sanitize(raw);
      check();
      // Publish only after the entire request passed validation. A caller
      // can cancel during any slice, including the last one.
      for (const [key, group] of pending) this.remember(key, group);
    } else checkOutput(groups);

    return groups;
  }
}

module.exports = { BatchCache };
