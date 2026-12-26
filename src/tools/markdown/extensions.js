"use strict";

function addGitHubHeadingLinks(markdown) {
  const sluggerModule = require("github-slugger");
  const slugger = new (sluggerModule.default ?? sluggerModule)();
  let Token;
  markdown.core.ruler.push("github_heading_links", (state) => {
    Token = state.Token;
  });

  markdown.renderer.rules.heading_open = (tokens, index, options, env, renderer) => {
    const children = tokens[index + 1].children;
    if (children?.length) {
      // Slug emoji aliases and preserve the spacing between rendered text fragments.
      const inline = children.map((token) =>
        token.type === "emoji" ? { ...token, content: token.markup } : token,
      );
      const text = renderer
        .renderInline(inline, options, env)
        .split(/<[^>]+>/)
        .map((fragment) => fragment.trim())
        .filter(Boolean)
        .join(" ")
        .replace(/&[a-z#][a-z0-9]{1,31};/gi, (entity) => markdown.utils.unescapeAll(entity))
        .replace(/[<>]/g, "");
      const slug = slugger.slug(text);
      const link = new Token("link_open", "a", 1);
      // Prefix the id so it survives DOMPurify. GitHub links keep the bare fragment.
      link.attrSet("id", `user-content-${slug}`);
      link.attrSet("class", "anchor");
      link.attrSet("href", `#${slug}`);
      link.attrSet("aria-hidden", "true");
      children.unshift(link, new Token("link_close", "a", -1));
    }

    return renderer.renderToken(tokens, index, options);
  };
}

function addTaskListCheckboxes(markdown, { taskCheckboxDisabled, taskCheckboxDivWrap }) {
  markdown.core.ruler.after("inline", "task_list_checkboxes", ({ tokens, Token }) => {
    const makeToken = (type, tag, nesting, attrs = null) =>
      Object.assign(new Token(type, tag, nesting), { attrs });
    let nextId = 0;
    for (let index = 2; index < tokens.length; index++) {
      const inline = tokens[index];
      const item = tokens[index - 2];
      if (
        inline.type !== "inline" ||
        tokens[index - 1].type !== "paragraph_open" ||
        item.type !== "list_item_open"
      ) {
        continue;
      }
      const marker = /^\[([xX \u00a0])\][ \u00a0]/.exec(inline.content);
      if (!marker) continue;

      const id = `cbx_${nextId++}`;
      const checkbox = makeToken("checkbox_input", "input", 0, [
        ["type", "checkbox"],
        ["id", id],
      ]);
      if (marker[1].toLowerCase() === "x") checkbox.attrPush(["checked", "true"]);
      if (taskCheckboxDisabled === true) checkbox.attrPush(["disabled", "true"]);
      const children = inline.children;
      children[0].content = children[0].content.slice(3);
      children.unshift(checkbox, makeToken("label_open", "label", 1, [["for", id]]));
      children.push(makeToken("label_close", "label", -1));
      if (taskCheckboxDivWrap) {
        children.unshift(makeToken("checkbox_open", "div", 0, [["class", "checkbox"]]));
        children.push(makeToken("checkbox_close", "div", -1));
      }
      item.attrSet("class", "task-list-item");
      for (let parent = index - 3; parent >= 0; parent--) {
        if (tokens[parent].level !== item.level - 1) continue;
        tokens[parent].attrSet("class", "task-list");
        break;
      }
    }
  });
}

module.exports = function applyExtensions(md, opts) {
  for (const plugin of opts.plugins) {
    md.use(plugin);
  }
  if (opts.useDefaultEmoji) {
    md.use(require("markdown-it-emoji").full, {});
  }
  if (opts.useGitHubHeadings) {
    addGitHubHeadingLinks(md);
  }
  if (opts.useTaskCheckbox) {
    addTaskListCheckboxes(md, opts);
  }
};
