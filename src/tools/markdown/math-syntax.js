"use strict";

// Match only at the parser's current cursor. In particular, never run a delimiter
// search over a rendered document: Markdown escapes and emphasis have already
// changed the TeX there, and URLs and code must remain opaque.
function inlineMath(source, start, end) {
  const parens = source.startsWith("\\(", start);
  if (!parens && source[start] !== "$") return;
  const quoted = !parens && source[start + 1] === "`";
  const single = !quoted && !parens;
  const from = start + (single ? 1 : 2);
  if (single && (source[from] === "$" || /\s/.test(source[from]))) return;
  const amount = single && /\d/.test(source[from]);

  // Stop on an invalid closer or another opener, so consecutive unmatched
  // delimiters never search the same suffix over and over.
  for (let i = from; i < end; i++) {
    const ch = source[i];
    if (ch === "\n" || (ch === "]" && source[i + 1] === "(")) return;
    // A currency amount must not pair with a dollar inside a later HTML
    // element. A bare pair of angle brackets may be TeX, e.g. x<y>z.
    if (
      ch === "<" &&
      amount &&
      /\s/.test(source[i - 1]) &&
      /^<\/?[a-z][\w:-]*(?:[ \t][^<>\n$]*)?\/?>/i.test(source.slice(i, end))
    )
      return;
    if (ch === "\\") {
      const next = source[i + 1];
      if (next === "\n" || (parens && next === "(")) return;
      if (!(parens && next === ")")) {
        i++;
        continue;
      }
    } else if (ch === "`") {
      if (!quoted || source[i + 1] !== "$") return;
    } else if (single && ch === "$") {
      // A currency amount in "$5 or $10" cannot close a formula.
      if (/\s/.test(source[i - 1]) || /\d/.test(source[i + 1])) return;
    } else {
      continue;
    }
    const stop = i + (single ? 1 : 2);
    if (stop > end || i === from) return;
    const tex = source.slice(from, i);
    // Don't pair a price with the opening delimiter of a later emphasized
    // expression. A digit followed by punctuation alone can be TeX (1, 2).
    if (amount && /\s[*_~[(]+$/.test(tex)) return;
    if (tex.trim()) return { tex, raw: source.slice(start, stop) };
    return;
  }
}

// Display delimiters must enclose a block, including when both are on one
// line. Obtain each line from its parser so list and quote prefixes stay out.
function displayMath(nextLine) {
  let line = nextLine();
  if (line == null) return;
  const close = line.startsWith("$$") ? "$$" : "\\]";
  const lines = [];
  while (line != null) {
    for (let i = lines.length ? 0 : 2; i < line.length; i++) {
      if (line.startsWith(close, i)) {
        if (line.slice(i + 2).trim()) return;
        lines.push(line.slice(0, i + 2));
        const source = lines.join("\n");
        const tex = source.slice(2, -2).trim();
        if (tex) return { tex, source };
        return;
      }
      if (line[i] === "\\") {
        if (line[i + 1] === "[") return;
        i++;
      }
    }
    lines.push(line);
    line = nextLine();
    if (line != null && (!line.trim() || /^ *(?:```|~~~)/.test(line))) return;
  }
}

function markdownItBlock(state, start, end, silent) {
  if (state.sCount[start] - state.blkIndent >= 4) return false;
  const pos = state.bMarks[start] + state.tShift[start];
  if (!state.src.startsWith("$$", pos) && !state.src.startsWith("\\[", pos)) return false;
  let index = start;
  const match = displayMath(() => {
    if (index >= end || state.sCount[index] < state.blkIndent) return;
    const row = index++;
    return row === start
      ? state.src.slice(pos, state.eMarks[row])
      : state.getLines(row, row + 1, state.blkIndent, false);
  });
  if (!match) return false;
  if (!silent) {
    const token = state.push("math_block", "", 0);
    token.meta = match;
    token.map = [start, index];
    state.line = index;
  }
  return true;
}

function markdownItInline(state, silent) {
  const { src, pos, posMax } = state;
  if (src.startsWith("$$", pos)) {
    // Don't let an unmatched display opener's second dollar open inline math.
    while (state.pos < posMax && src[state.pos] === "$") state.pos++;
    if (!silent) state.pending += src.slice(pos, state.pos);
    return true;
  }
  if (src[pos] === "$" && src[pos - 1] === "/" && src[pos - 2] !== "$") return false;
  const match = inlineMath(src, pos, posMax);
  if (!match) return false;
  if (!silent) {
    // markdown-it uses only the content of code_inline for image alt text.
    const token = state.push("code_inline", "code", 0);
    token.meta = { math: match.tex };
    token.content = match.raw;
  }
  state.pos += match.raw.length;
  return true;
}

// Unlike code spans, raw HTML <code> is tokenized as two unrelated tags.
// Preserve the literal delimiter text between them, including in image labels.
function keepRawCode(state) {
  if (!state.md.options.html || !state.src.includes("<")) return;
  let raw = false;
  for (const token of state.tokens) {
    if (token.type === "html_inline" && /^<\/?(?:pre|code|kbd|script)\b/i.test(token.content))
      raw = token.content[1] !== "/";
    else if (raw && token.meta?.math) token.type = "text";
  }
}

const displayOpener = /^ {0,3}(?:\$\$|\\\[)/;

function markedStart(source) {
  // Only scan the current paragraph, not each remaining suffix of a file.
  const { lheadingLineInterrupt } = this.lexer.tokenizer.rules.other;
  for (let i = source.indexOf("\n"); i >= 0; i = source.indexOf("\n", i + 1)) {
    const tail = source.slice(i + 1);
    if (displayOpener.test(tail)) return i;
    if (lheadingLineInterrupt.test(tail)) break;
  }
  return -1;
}

function markedDisplay(source) {
  const opening = displayOpener.exec(source);
  if (!opening) return;
  let pos = opening[0].length - 2;
  const match = displayMath(() => {
    if (pos >= source.length) return;
    const end = source.indexOf("\n", pos);
    const line = source.slice(pos, end < 0 ? undefined : end);
    pos = end < 0 ? source.length : end + 1;
    return line;
  });
  if (match) return { type: "math_block", raw: source.slice(0, pos), ...match };
}

function markedBlock(source) {
  const display = markedDisplay(source);
  if (display) return display;

  // Marked tries setext headings *before* startBlock. Clip ordinary
  // paragraphs here, so an "=" inside the next display cannot turn the
  // preceding prose into a heading. Bound the lookahead to this paragraph
  // instead of repeatedly scanning a long sequence of displays.
  const { tokenizer, state } = this.lexer;
  const { block, other } = tokenizer.rules;
  if (
    !state.top ||
    other.lheadingStartBlocker.test(source) ||
    other.lheadingLineInterrupt.test(source)
  )
    return;
  const index = markedStart.call(this, source);
  if (index <= 0) return;
  const prefix = source.slice(0, index);
  if (
    block.lheading.test(prefix) ||
    block.table.test(prefix) ||
    block.def.test(prefix) ||
    block.html.test(prefix) ||
    /(?:^|\n) {0,3}\[\^/.test(prefix)
  )
    return;
  if (markedDisplay(source.slice(index + 1))) return tokenizer.paragraph(prefix);
}

function markedInline(source, tokens) {
  if (this.lexer.state.inRawBlock) return;
  if (source.startsWith("$$")) {
    const raw = /^\$+/.exec(source)[0];
    return { type: "text", raw, text: raw };
  }
  const match = inlineMath(source, 0, source.length);
  if (match && source[0] === "$") {
    const previous = tokens.at(-1)?.raw;
    if (previous?.endsWith("/") && (previous !== "/" || tokens.at(-2)?.type !== "math_inline"))
      return;
  }
  if (match) return { type: "math_inline", ...match };
}

// Marked also calls extension renderers when flattening image labels. Return
// the source in that context rather than serializing placeholders into alt.
function preserveImageLabel(token) {
  for (const item of token.tokens ?? []) {
    if (item.type === "math_inline") {
      item.type = "codespan";
      item.text = item.raw;
    } else if (item.tokens) preserveImageLabel(item);
  }
  return false;
}

// Marked looks ahead for closing * and _ before parsing the inner content.
// As with its own code/link masks, alignment with the original must be exact.
function emStrongMask(source) {
  if (!source.includes("$") || !/[*_~]/.test(source)) return source;
  let result = "";
  let from = 0;
  for (let pos = source.indexOf("$"); pos >= 0; pos = source.indexOf("$", pos)) {
    const match = inlineMath(source, pos, source.length);
    if (!match) {
      pos++;
      continue;
    }
    result += source.slice(from, pos) + "x".repeat(match.raw.length);
    pos += match.raw.length;
    from = pos;
  }
  return result + source.slice(from);
}

function createMathSyntax(placeholder) {
  const block = ({ tex, source }) => placeholder(tex, true, source) + "\n";
  const isMath = (info) => /^math(?:\s|$)/i.test(info?.trimStart() ?? "");
  return {
    markdownIt(md) {
      md.block.ruler.before("fence", "math_block", markdownItBlock, {
        alt: ["paragraph", "reference", "blockquote", "list"],
      });
      md.inline.ruler.before("escape", "math_inline", markdownItInline);
      md.inline.ruler2.push("math_raw_code", keepRawCode);
      const rules = md.renderer.rules;
      const code = rules.code_inline;
      const fence = rules.fence;
      // The shared Markdown parser receives the document's placeholder
      // writer through markdown-it's per-render environment. Standalone
      // plugins keep their own writer, including when a host passes an env.
      rules.code_inline = (tokens, index, options, env, renderer) => {
        const { meta, content } = tokens[index];
        return meta?.math
          ? (placeholder ?? env.math)(meta.math, false, content)
          : code(tokens, index, options, env, renderer);
      };
      rules.math_block = (tokens, index, _options, env) => {
        const { tex, source } = tokens[index].meta;
        return (placeholder ?? env.math)(tex, true, source) + "\n";
      };
      rules.fence = (tokens, index, options, env, renderer) => {
        const { info, content, markup } = tokens[index];
        if (!isMath(info) || !content.trim()) return fence(tokens, index, options, env, renderer);
        return (
          (placeholder ?? env.math)(content.trim(), true, markup + info + "\n" + content + markup) +
          "\n"
        );
      };
    },
    marked: {
      hooks: { emStrongMask },
      extensions: [
        {
          name: "math_inline",
          level: "inline",
          start(source) {
            // Marked omits the first character. Stop at native Markdown
            // punctuation too, instead of scanning the remaining paragraph
            // again on each token when the input contains no dollars.
            const i = source.search(/[$\\<![`*_~]/);
            return source[i] === "$" ? i : -1;
          },
          tokenizer: markedInline,
          renderer: ({ tex, raw }) => placeholder(tex, false, raw),
        },
        {
          name: "math_block",
          level: "block",
          start: markedStart,
          tokenizer: markedBlock,
          renderer: block,
        },
        { name: "image", renderer: preserveImageLabel },
        {
          name: "code",
          renderer: ({ lang, text, raw }) =>
            isMath(lang) && text.trim()
              ? block({ tex: text.trim(), source: raw.trimEnd() })
              : false,
        },
      ],
    },
  };
}

module.exports = { createMathSyntax };
