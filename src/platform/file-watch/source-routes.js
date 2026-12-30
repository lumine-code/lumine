const path = require("node:path");
const { ancestors, relativePath } = require("./paths");

function add(index, key, route) {
  let matches = index.get(key);
  if (!matches) index.set(key, (matches = new Set()));
  matches.add(route);
}

function include(members, routes) {
  if (routes) for (const route of routes) members.add(route);
}

// A recursive native source can cover hundreds of expanded folders and
// documents. Build its reverse lookup only on first delivery after the set
// of bindings changes. Presence and cancellation remain live on the member.
module.exports = class FileWatchSourceRoutes {
  files = new Map();
  removals = new Map();
  shallow = new Map();
  recursive = new Map();
  guards = new Map();

  constructor(source) {
    this.root = source.path;
    for (const [logical, bindings] of source.members) {
      const route = { logical, main: [] };
      for (const descriptor of bindings.values()) {
        for (const guard of descriptor.guardPaths) add(this.guards, guard.toLowerCase(), route);
        if (!descriptor.main) continue;
        route.main.push(descriptor);
        if (logical.kind === "directory")
          add(logical.recursive ? this.recursive : this.shallow, descriptor.directory, route);
      }
      if (logical.kind !== "file") continue;
      const target = logical.plan?.canonicalTarget;
      if (target) add(this.files, target, route);
      // A single directory removal can stand for all its descendants. During
      // handoff both the old and prospective file lose their baseline.
      for (const file of new Set([target, logical.acquiring?.plan?.canonicalTarget])) {
        if (!file) continue;
        for (let current = file; ;) {
          const parent = path.dirname(current);
          if (source.recursive || current === this.root || parent === this.root)
            add(this.removals, current, route);
          if (current === this.root || parent === current) break;
          current = parent;
        }
      }
    }
  }

  matches(event) {
    const guards =
      event.action === "updated" || !this.guards.size
        ? null
        : this.guards.get(event.path.toLowerCase());
    const removals = event.action === "deleted" ? this.removals.get(event.path) : null;
    const files = this.files.get(event.path);
    const shallow = this.shallow.get(event.path);
    const recursive = this.recursive.get(event.path);
    const parent =
      event.path !== this.root && (this.shallow.size || this.recursive.size)
        ? path.dirname(event.path)
        : null;
    // Siblings share only inherited directory routes. Never cache an exact
    // match, a folded guard or a pending removal. Rebinding replaces this
    // entire index, and the worker still checks each member's live state.
    const sibling = parent && !guards && !removals && !files && !shallow && !recursive;
    if (sibling && this.lastParent === parent) {
      return { members: this.lastMembers, guards, removals };
    }

    // A member may be reached through several bindings. Preserve the order
    // of first matches while delivering each native hint just once.
    const members = new Set();
    include(members, guards);
    include(members, removals);
    include(members, files);
    include(members, shallow);
    if (parent) include(members, this.shallow.get(parent));
    include(members, recursive);
    if (parent && this.recursive.size) {
      let current = parent;
      while (true) {
        include(members, this.recursive.get(current));
        if (current === this.root) break;
        const next = path.dirname(current);
        if (next === current) break;
        current = next;
      }
    }
    if (sibling) {
      this.lastParent = parent;
      this.lastMembers = members;
    }
    return { members, guards, removals };
  }

  directoryPath({ logical, main }, eventPath, guarded) {
    // The directory index already checked scope. Most subscriptions use the
    // native spelling, so no path conversion is needed. A guard may match
    // outside that scope, and overlapping aliases must prefer the first main
    // binding as they did before consolidation.
    if (!guarded && main.length === 1 && main[0].directory === logical.path) return eventPath;
    for (const binding of main) {
      const relative = relativePath(binding.directory, eventPath);
      if (relative === null || (!logical.recursive && relative.includes(path.sep))) continue;
      return relative ? path.join(logical.path, relative) : logical.path;
    }
    return null;
  }

  // FSEvents can retain ItemCreated on later writes. Consult only fixed files
  // named by this batch, before any member changes its presence. A previous
  // deletion of the file or a containing directory cancels that evidence.
  knownCreations(events) {
    const known = new Set();
    if (!this.files.size) return known;
    const removed = new Set();
    for (const event of events) {
      if (event.action === "deleted") removed.add(event.path);
      if (event.action !== "created") continue;
      const files = this.files.get(event.path);
      if (!files || (removed.size && ancestors(event.path).some((entry) => removed.has(entry))))
        continue;
      for (const { logical } of files) {
        if (
          !logical.cancelled &&
          logical.plan.stat &&
          logical.fingerprint !== null &&
          logical.nativePresence !== false
        ) {
          known.add(event);
          break;
        }
      }
    }
    return known;
  }
};
