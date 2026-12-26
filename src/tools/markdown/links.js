"use strict";

const path = require("path");
const fs = require("fs");
const { pathToFileURL } = require("url");

const currentDir = /^\.\//;
const rootDir = /^\//;
const base64 = /^data:image\/.*;base64/i;

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function installImageRule(md, opts, hasFilePath, root) {
  const defaultImageRenderer = md.renderer.rules.image;
  const hasGitHubRoot = !!root && opts.rootDomain.includes("github.");
  const resolveLocalImage = (source) => {
    if (!hasFilePath) return null;

    if (rootDir.test(source)) {
      if (isFile(source)) return pathToFileURL(source).href;

      const [rootDirectory] = lumine.project.relativizePath(opts.filePath);
      if (!rootDirectory) return null;

      const candidate = path.join(rootDirectory, source.replace(rootDir, ""));
      return isFile(candidate) ? pathToFileURL(candidate).href : null;
    }

    const candidate = path.resolve(path.dirname(opts.filePath), source.replace(currentDir, ""));
    return isFile(candidate) ? pathToFileURL(candidate).href : null;
  };

  const resolveRemoteImage = (source) => {
    if (root == null) return null;

    const relativeSource = source.replace(currentDir, "").replace(rootDir, "");
    if (hasGitHubRoot) {
      return `${root}/raw/HEAD/${relativeSource}`;
    }
    return `${root}/${relativeSource}`;
  };

  md.renderer.rules.image = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const source = token.attrGet("src");
    const isRelative = !source.startsWith("http") && !base64.test(source);

    if (isRelative) {
      token.attrSet("src", resolveLocalImage(source) ?? resolveRemoteImage(source) ?? source);
    } else if (source.startsWith("https://github.com") && source.includes("/blob/")) {
      token.attrSet("src", source.replace("/blob/", "/raw/"));
    }

    // pass token to default renderer
    return defaultImageRenderer(tokens, idx, options, env, self);
  };
}

function resolveLink(root, link) {
  if (currentDir.test(link) || rootDir.test(link))
    return root + "/blob/HEAD/" + link.replace(currentDir.test(link) ? currentDir : rootDir, "");
  if (!link.startsWith("http") && !link.startsWith("#"))
    return root + "/blob/HEAD/" + link.replace(".git", "");
  return link;
}

module.exports = function applyLinks(md, opts) {
  const root =
    typeof opts.rootDomain === "string" && opts.rootDomain.length > 1
      ? opts.rootDomain.replace(".git", "").replace(/\/$/, "")
      : null;
  const hasFilePath = typeof opts.filePath === "string" && opts.filePath.length > 1;
  if (opts.transformImageLinks && (root != null || hasFilePath))
    installImageRule(md, opts, hasFilePath, root);
  if (root == null || !opts.transformNonFqdnLinks) return;
  md.core.ruler.after("inline", "fix-links", ({ tokens }) => {
    for (const block of tokens) {
      if (block.type !== "inline" || !block.children) continue;
      for (const token of block.children) {
        if (token.type !== "link_open") continue;
        for (const attr of token.attrs)
          if (attr[0] === "href") attr[1] = resolveLink(root, attr[1]);
      }
    }
  });
};
