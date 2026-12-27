const path = require("node:path");
const { ancestors, relativePath } = require("./paths");

function add(index, key, route) {
  let matches = index.get(key);
  if (!matches) index.set(key, (matches = new Set()));
  matches.add(route);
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
    // A member can match multiple guards, a guard and its main binding, or
    // both directory bindings during a rebind. Deliver each native hint once.
    const members = new Set();
    const include = (routes) => {
      if (routes) for (const route of routes) members.add(route);
    };
    const guards = event.action === "updated" ? null : this.guards.get(event.path.toLowerCase());
    const removals = event.action === "deleted" ? this.removals.get(event.path) : null;
    include(guards);
    include(removals);
    include(this.files.get(event.path));
    include(this.shallow.get(event.path));
    let current = event.path;
    if (this.shallow.size && current !== this.root)
      include(this.shallow.get(path.dirname(current)));
    if (this.recursive.size) {
      while (true) {
        include(this.recursive.get(current));
        if (current === this.root) break;
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
      }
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
