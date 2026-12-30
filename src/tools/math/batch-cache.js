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

// A small first request lets a preview paint its first equations quickly.
// Larger follow-ups amortize worker dispatch and TeX document creation.
const FIRST_GROUPS = 16;
const NEXT_GROUPS = 64;

async function fill(groups, pending, missing, request, sanitize, check, report) {
  const fresh = Array.from(pending.values());
  let units = 0;
  let tokens = 0;
  let ready = 0;

  function chargeReady() {
    while (ready < groups.length && groups[ready].runs) {
      const group = groups[ready++];
      units += group.units;
      tokens += group.tokens;
      if (units > MAX_OUTPUT_UNITS || tokens > MAX_MARKUP_TOKENS)
        throw Object.assign(new RangeError("Rendered math exceeds the output budget."), {
          code: "ERR_MATH_OUTPUT_LIMIT",
        });
    }
  }
  chargeReady();
  if (!fresh.length) return;

  function load(start) {
    // Split only BETWEEN cache groups. A stateful suffix belongs to one TeX
    // document even if the group alone exceeds the normal slice length.
    const end = report
      ? Math.min(fresh.length, start + (start ? NEXT_GROUPS : FIRST_GROUPS))
      : fresh.length;
    const offset = fresh[start].start;
    const limit = fresh[end]?.start ?? missing.length;
    const input = offset || limit < missing.length ? missing.slice(offset, limit) : missing;
    // Observe speculative failures immediately while the previous reply is
    // still being filtered. Only one future request can be outstanding.
    const outcome = request(input).then(
      (runs) => ({ runs }),
      (error) => ({ error }),
    );
    return { start, end, offset, limit, outcome };
  }

  let part = load(0);
  let delivered = 0;
  if (report && ready) {
    await report(groups.slice(0, ready));
    check();
    delivered = ready;
  }
  while (part) {
    const { start, end, offset, limit, outcome } = part;
    const result = await outcome;
    check();
    if ("error" in result) throw result.error;
    const raw = result.runs;
    if (raw.length !== limit - offset) throw new Error("Incomplete math worker result");
    for (let i = start; i < end; i++) {
      const group = fresh[i];
      const index = group.start - offset;
      group.runs = raw.slice(index, index + group.count);
      measure(group);
    }
    chargeReady();
    part = end < fresh.length ? load(end) : null;
    await sanitize(raw);
    check();
    if (part) {
      await report(groups.slice(delivered, ready));
      check();
      delivered = ready;
    }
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

  async render(expressions, request, sanitize, check, report) {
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

    await fill(groups, pending, missing, request, sanitize, check, report);
    check();
    // Never let an aborted preview leave a partial batch in the cache.
    for (const [key, group] of pending) this.remember(key, group);

    return groups;
  }
}

module.exports = { BatchCache };
