"use strict";

// Run outside the editor's event loop. Directory entries already contain their
// type, so collecting link hints never needs a second walk or a stat per file.
const fs = require("node:fs/promises");
const { once } = require("node:events");
const path = require("node:path");
const os = require("node:os");
const ignore = require("ignore");
const { compile } = require("../directories/ignored-names");

const parallelism = 12;
const posix = (name) => name.split(path.sep).join("/");

async function entryInfo(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

async function readOptional(file) {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR", "EACCES", "EPERM"].includes(error.code)) return "";
    throw error;
  }
}

async function globalExcludeFile({ root, home, xdg }) {
  const config = path.resolve(root, xdg || path.join(home, ".config"), "git");
  for (const file of [path.join(home, ".gitconfig"), path.join(config, "config")]) {
    const text = await readOptional(file);
    const value = /^\s*excludesfile\s*=\s*(.+)$/im.exec(text)?.[1].trim().replace(/^"|"$/g, "");
    if (value) return path.resolve(root, value.replace(/^~(?=[/\\])/, home));
  }
  return path.join(config, "ignore");
}

async function repositoryExcludeFile(marker, type) {
  let base = marker;
  if (type.isFile()) {
    const target = /^gitdir: (.+)/.exec(await readOptional(marker))?.[1].trim();
    if (!target) return;
    base = path.resolve(path.dirname(marker), target);
    const common = (await readOptional(path.join(base, "commondir"))).trim();
    if (common) base = path.resolve(base, common);
  }
  return path.join(base, "info", "exclude");
}

// Ripgrep accepts brace alternatives in ignore files. Keep them in their
// original position among ordinary Git rules, without expanding combinations.
function matchers(text) {
  const groups = [];
  let ordinary = [];
  const flush = () => {
    if (ordinary.length) groups.push({ matcher: ignore({ ignorecase: false }).add(ordinary) });
    ordinary = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    if (!/(?<!\\)\{[^,{}]*,[^{}]*\}/.test(line)) {
      ordinary.push(line);
      continue;
    }
    flush();
    const pattern = line.replace(/^!/, "").trimEnd().replace(/\/$/, "");
    const match = require("picomatch")(pattern.replace(/^\//, ""), {
      dot: true,
      noext: true,
      nonegate: true,
      basename: !pattern.includes("/"),
    });
    groups.push({ match, directoryOnly: line.endsWith("/"), negative: line.startsWith("!") });
  }
  flush();
  return groups.reverse();
}

// Higher-priority ignore sources win even over lower-priority rules in a
// deeper directory. Within each family test the nearest directory first.
async function extendRules(parent, directory, entries, vcs, context, project) {
  const files = [".rgignore", ".ignore", ".gitignore"];
  const present = entries && new Map();
  if (entries) {
    for (const item of entries) {
      if (item.name[0] === "." && (files.includes(item.name) || item.name === ".git"))
        present.set(item.name, item);
    }
    if (!present.size) return parent;
  }
  const marker = path.join(directory, ".git");
  const git = vcs && (present ? present.get(".git") : await entryInfo(marker));
  const inRepo = Boolean(git || parent.inRepo);
  const rules = [];
  if (git) {
    files.push(await repositoryExcludeFile(marker, git), await globalExcludeFile(context));
  }
  for (const [priority, name] of files.entries()) {
    if (!name || (priority >= 2 && !inRepo)) continue;
    const file = priority < 3 ? path.join(directory, name) : name;
    const info = priority < 3 && present ? present.get(name) : await entryInfo(file);
    if (!info?.isFile()) continue;
    let text = await readOptional(file);
    if (project && text) {
      // Discard literal, rooted rules for sibling trees above the project.
      const branch = path.relative(directory, project).split(path.sep)[0];
      text = text
        .split(/\r?\n/)
        .filter((line) => {
          const anchored = /^!?\/([\w.-]+)\//.exec(line);
          return !anchored || anchored[1] === branch;
        })
        .join("\n");
    }
    if (text) {
      for (const group of matchers(text)) rules.push({ priority, directory, ...group });
    }
  }
  for (const rule of parent.rules) {
    if (!git || rule.priority < 2) rules.push(rule);
  }
  rules.sort((a, b) => a.priority - b.priority);
  return { inRepo, rules };
}

function directoryRules(policy, directory) {
  return policy.rules.map(({ directory: base, matcher, ...rule }) => {
    const prefix = base === directory ? "" : posix(path.relative(base, directory)) + "/";
    if (matcher && prefix && matcher.ignores(prefix)) {
      // We reached this directory through a higher-priority exception or an
      // explicit project root. Do not let a lower rule prune its parents again.
      // This copy is local to this directory. Rules for children still apply.
      matcher = ignore({ ignorecase: false }).add(matcher);
      let pattern = "!/";
      for (const _part of prefix.slice(0, -1).split("/")) {
        pattern += "*/";
        matcher.add(pattern);
      }
    }
    return { ...rule, prefix, matcher };
  });
}

function excluded(rules, name, isDirectory) {
  for (const { prefix, matcher, match, directoryOnly, negative } of rules) {
    const relative = prefix + name;
    if (match) {
      if ((!directoryOnly || isDirectory) && match(relative)) return !negative;
      continue;
    }
    const result = matcher.test(isDirectory ? relative + "/" : relative);
    if (result.ignored || result.unignored) return result.ignored;
  }
  return false;
}

// A scope is literal. Read only the requested names at each ancestor, while
// still loading ignore files along that path. An empty map means a full walk.
function scopeTree(scopes) {
  const root = new Map();
  for (const scope of scopes ?? []) {
    let node = root;
    const parts = scope.split(path.sep);
    for (const [i, part] of parts.entries()) {
      if (!part || part === "." || part === ".." || path.isAbsolute(scope))
        throw new Error("Expected a project-relative scope");
      if (i === parts.length - 1) node.set(part, null);
      else if (!node.has(part)) node.set(part, new Map());
      node = node.get(part);
      if (!node) break;
    }
  }
  return root;
}

async function scopedEntries(directory, scope) {
  const entries = [];
  for (const name of scope.keys()) {
    const info = await entryInfo(path.join(directory, name));
    if (info) entries.push({ name, info });
  }
  return entries;
}

function write(value) {
  if (!process.stdout.write(value)) return once(process.stdout, "drain");
}

// Each root owns its own ignore context. A worker can walk independent
// directories concurrently without ever changing the process cwd.
async function walk(
  { ignoredNames, excludeVcsIgnoredPaths, scopes },
  {
    root = process.cwd(),
    output = write,
    signal,
    home = os.homedir(),
    xdg = process.env.XDG_CONFIG_HOME,
  } = {},
) {
  const context = { root, home, xdg };
  const vcs = excludeVcsIgnoredPaths !== false;
  const { rules: core, caseInsensitive } = compile(ignoredNames);
  const key = caseInsensitive ? (file) => file.toLowerCase() : (file) => file;
  const parents = [];
  for (let dir = path.dirname(root); dir !== root; dir = path.dirname(dir)) {
    parents.push(dir);
    if (dir === path.dirname(dir)) break;
  }
  let inherited = { inRepo: false, rules: [] };
  for (const dir of parents.reverse()) {
    signal?.throwIfAborted();
    inherited = await extendRules(inherited, dir, null, vcs, context, root);
  }

  const queue = [
    {
      directory: root,
      prefix: "",
      inherited,
      scope: scopeTree(scopes),
      real: await fs.realpath(root),
      parent: null,
    },
  ];
  let buffer = "";
  let needsPolicyCheck = false;
  const emit = (kind, relative) => {
    buffer += kind + relative + "\0";
    if (buffer.length < 32768) return;
    const text = buffer;
    buffer = "";
    return output(text);
  };
  async function visit(item) {
    signal?.throwIfAborted();
    const { directory, prefix, scope } = item;
    const entries = scope?.size
      ? await scopedEntries(directory, scope)
      : await fs.readdir(directory, { withFileTypes: true });
    const policy = await extendRules(
      item.inherited,
      directory,
      scope?.size ? null : entries,
      vcs,
      context,
    );
    // Git's check-ignore cannot answer non-VCS rules or brace alternatives.
    // Ask the index to use literal scoped checks for subsequent additions.
    if (!needsPolicyCheck && policy.rules.some((rule) => rule.priority < 2 || rule.match)) {
      needsPolicyCheck = true;
      const pending = emit("i", "");
      if (pending) await pending;
    }
    const rules = directoryRules(policy, directory);
    for (const entry of entries) {
      const { name } = entry;
      signal?.throwIfAborted();
      const relative = prefix + name;
      if (core.some(({ anchored, regex }) => regex.test(anchored ? posix(relative) : name)))
        continue;
      const next = scope?.get(name);
      const publish = !next?.size;
      let info = entry.info ?? entry;
      const linked = info.isSymbolicLink();
      const file = linked || info.isDirectory() ? path.join(directory, name) : null;
      if (linked) {
        try {
          info = await fs.stat(file);
        } catch (error) {
          if (error.code === "ELOOP") continue;
          if (
            ![
              "ENOENT",
              "ENOTDIR",
              "ENODEV",
              "ENXIO",
              "ENETUNREACH",
              "EHOSTUNREACH",
              "EACCES",
              "EPERM",
            ].includes(error.code)
          )
            throw error;
          const pending = publish && emit("m", relative);
          if (pending) await pending;
          continue;
        }
      }
      const folder = info.isDirectory();
      if (rules.length && excluded(rules, name, folder)) continue;
      if (folder) {
        const real = linked ? await fs.realpath(file) : path.join(item.real, name);
        if (linked) {
          let ancestor = item;
          while (ancestor && key(ancestor.real) !== key(real)) ancestor = ancestor.parent;
          if (ancestor) continue;
          const pending = publish && emit("d", relative);
          if (pending) await pending;
        }
        queue.push({
          directory: file,
          prefix: relative + path.sep,
          scope: next,
          inherited: policy,
          real,
          parent: item,
        });
      } else if (publish && info.isFile()) {
        const pending = emit(linked ? "l" : "f", relative);
        if (pending) await pending;
      }
    }
  }
  while (queue.length) {
    const batch = queue.splice(-parallelism);
    const work = batch.map(visit);
    try {
      await Promise.all(work);
    } catch (error) {
      await Promise.allSettled(work);
      throw error;
    }
  }
  if (buffer) await output(buffer);
}

module.exports = walk;

if (require.main === module)
  process.once("message", (options) => {
    process.disconnect();
    walk(options).catch((error) => {
      console.error(error.message);
      process.exitCode = 2;
    });
  });
